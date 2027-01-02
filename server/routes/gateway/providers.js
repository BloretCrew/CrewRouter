'use strict';

// 网关实现：getProvider, getProviderForRequest, applyProviderSelect, getModelConfig, pluginMetaFrom, buildUsagePluginMeta

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const {
  clientMetaFromReq,
  isHarnessSource,
  normalizeRequestSource,
} = require('../../utils/request-source');
const { extractCustomInstructions } = require('../../utils/custom-instructions-extractor');
const pluginHooks = require('../../plugins/hooks');
const { extractAttribution, classifyCompaction } = require('../../utils/attribution');
const { extractRequestIdentity } = require('../../utils/session-identity');
const { classifyRequestSemantics } = require('../../utils/request-semantics');
const { readProviderCandidates } = require('../../utils/provider-candidates');
const { selectHealthyWeighted } = require('../../utils/provider-selector');
const { applyProviderSelect: applyProviderSelectStrategy } = require('../../utils/provider-routing');

async function getProvider(providerId) {
  return (await readProviderCandidates(pool, providerId, { selectGroup: false }))?.provider ?? null;
}

// 获取供应商（支持同组负载均衡）
async function getProviderForRequest(providerId) {
  const snapshot = await readProviderCandidates(pool, providerId);
  if (!snapshot) return null;
  const { provider } = snapshot;
  let { candidates } = snapshot;
  const group = provider.grp;
  if (candidates.length === 1) return applyProviderSelect(provider);

  // 加权轮询前，插件 provider:select 以纯排序策略重排候选；无效结果 fail-open 回退原顺序。
  candidates = await applyProviderSelectStrategy({
    candidates,
    group,
    providerId: provider.id,
    context: { model: provider._requestedModel || null, userId: provider._userId ?? null },
  });
  const selected = selectHealthyWeighted(candidates, `provider:${group}`);
  Logger.info(`[负载均衡] 供应商组 "${group}": 从 ${candidates.length} 个中选择 ${selected?.id || selected?.provider_id || '?'}`);
  return selected || null;
}

// 单个供应商（无组）场景的 provider:select 收口：返回所选或 null
async function applyProviderSelect(provider) {
  if (!pluginHooks.hasSubscribers('provider:select')) return provider;
  const ordered = await applyProviderSelectStrategy({
    candidates: [{ ...provider }],
    providerId: provider.id,
    group: provider.grp || '',
  });
  return ordered[0] || provider;
}

async function getModelConfig(modelId, userId) {
  const access = require('../../utils/resolved-model-access');
  return userId === undefined
    ? access.resolveModelConfig(pool, modelId)
    : access.resolveAuthorizedModelConfig(pool, userId, modelId);
}

// 用量落库前的统计元数据：stats:record 钩子可附加维度（写入 usage_records.plugin_meta）
async function pluginMetaFrom(ctxMeta) {
  try {
    const meta = await pluginHooks.applyStatsRecord({}, ctxMeta);
    return (meta && Object.keys(meta).length) ? meta : null;
  } catch (err) {
    Logger.warn(`[stats:record] 钩子异常: ${err.message}`);
    return null;
  }
}

// 在 plugin_meta 上合并「自定义提示词文件」提取结果（键 customInstructions）。
// 只在 messages 存在时执行；提取无命中时保持 pluginMeta 原样（无键、零额外开销）；
// 超大 messages 时标记 customInstructions = { skipped: 'size' }。
async function buildUsagePluginMeta(ctxMeta, messages, system, req) {
  const pluginMeta = await pluginMetaFrom(ctxMeta);
  const attribution = req ? extractAttribution(req) : null;
  const isCompaction = req ? classifyCompaction(req.body) : false;
  const requestSource = req ? clientMetaFromReq(req).requestSource : null;
  const identity = req ? extractRequestIdentity(req, { requestSource, attribution }) : null;
  const requestSemantics = req
    ? classifyRequestSemantics({ body: req.body, headers: req.headers, requestSource, url: req.originalUrl || req.url, userId: ctxMeta?.userId ?? null })
    : null;
  const hasAttribution = !!(attribution && (attribution.parentThreadId || attribution.subagent || attribution.sessionId || attribution.source.length));
  const withAttribution = (hasAttribution || isCompaction)
    ? { ...(pluginMeta || {}), attribution: { ...(attribution || {}), isCompaction } }
    : pluginMeta;
  const withIdentity = identity
    ? { ...(withAttribution || {}), session_identity: identity }
    : withAttribution;
  const withSemantics = requestSemantics
    ? { ...(withIdentity || {}), request_semantics: requestSemantics }
    : withIdentity;
  const callPurpose = String(
    req?._upstreamAttemptContext?.purpose
    || req?._callPurpose
    || req?.headers?.['x-crewrouter-call-purpose']
    || ''
  ).trim();
  const withPurpose = callPurpose && callPurpose !== 'user_request'
    ? { ...(withSemantics || {}), call_purpose: callPurpose }
    : withSemantics;
  // 隐私脱敏摘要：只记录类型/首字符/长度/次数，绝不记录原值
  let maskMeta = null;
  try { maskMeta = require('../../utils/masking/request').maskingMeta(req); } catch { /* 可选 */ }
  const withMasking = maskMeta ? { ...(withPurpose || {}), masking: maskMeta } : withPurpose;
  const shortcutMeta = req?._shortcutMeta
    ? { shortcut: { ...req._shortcutMeta, requestedMember: req._upstreamAttemptContext?.quotaModel?.id || null } }
    : null;
  const withRoutingGroup = shortcutMeta ? { ...(withMasking || {}), ...shortcutMeta } : withMasking;
  // 路由来源透明化：记录 Key 绑定/组合展开/Harness 覆盖等绑定引用与实际命中的成员，
  // 便于用量详情解释“为什么不是绑定的那个模型”。
  const routingMeta = req?._routingMeta && typeof req._routingMeta === 'object'
    ? {
      routing: {
        ...req._routingMeta,
        selected_model: req._upstreamAttemptContext?.quotaModel?.id || null,
      },
    }
    : null;
  const withRouting = routingMeta ? { ...(withRoutingGroup || {}), ...routingMeta } : withRoutingGroup;
  if (messages == null) return withRouting;
  const res = extractCustomInstructions(messages, system, { requestSource });
  if (res.skipped === 'size') {
    return { ...(withRouting || {}), customInstructions: { skipped: 'size' } };
  }
  if (res.items && res.items.length) {
    return { ...(withRouting || {}), customInstructions: res.items };
  }
  return withRouting;
}

module.exports = {
  getProvider,
  getProviderForRequest,
  applyProviderSelect,
  getModelConfig,
  pluginMetaFrom,
  buildUsagePluginMeta,
};
