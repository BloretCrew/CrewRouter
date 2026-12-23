'use strict';

// 路由策略扩展：provider:select / proxy:select。
// 插件只返回候选排序（数组、{ order } 或 { candidates }），宿主始终按原候选集合作安全归一化：
// - 只允许原候选的排列或子集，重复/非法/越界项被丢弃，未出现的候选按原顺序追加（fail-open）。
// - 插件异常或返回无效结果时回退原顺序，绝不让请求因路由策略失败。
// - 传给插件的候选字段经过白名单清洗，不含密钥、代理凭据等敏感字段。

const Logger = require('../logger');
const pluginHooks = require('../plugins/hooks');

const SECRET_KEY_RE = /(api[_-]?key|secret|token|password|authorization|credential|proxy_pool|proxy_url|proxy_subscription)/i;

function safeCandidate(candidate) {
  const out = {};
  if (!candidate || typeof candidate !== 'object') return out;
  for (const [key, value] of Object.entries(candidate)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

function candidateId(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  return candidate.id ?? candidate.provider_id ?? candidate.name ?? null;
}

function capabilityOf(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const cooldownUntil = Number(candidate.cooldownUntil || 0);
  return {
    id: candidateId(candidate),
    name: candidate.name || null,
    format: candidate.format || null,
    healthy: candidate.enabled !== false && (!cooldownUntil || cooldownUntil <= Date.now()),
    enabled: candidate.enabled !== false,
    weight: Number(candidate.weight || 1),
    cooldownRemainingMs: cooldownUntil > Date.now() ? cooldownUntil - Date.now() : 0,
    group: candidate.grp || candidate.group || null,
  };
}

function orderFromHookResult(out, candidates) {
  let requested;
  if (Array.isArray(out)) requested = out;
  else if (out && Array.isArray(out.order)) requested = out.order;
  else if (out && Array.isArray(out.candidates)) requested = out.candidates;
  else return null;
  const byId = new Map(candidates.map(item => [String(candidateId(item)), item]));
  const used = new Set();
  const ordered = [];
  for (const entry of requested) {
    const id = entry && typeof entry === 'object' ? candidateId(entry) : entry;
    const key = String(id ?? '');
    if (!key || used.has(key) || !byId.has(key)) continue;
    used.add(key);
    ordered.push(byId.get(key));
  }
  for (const item of candidates) {
    const key = String(candidateId(item));
    if (!used.has(key)) ordered.push(item);
  }
  return ordered;
}

async function applyProviderSelect({ candidates, group = '', providerId = null, context = {}, peek = false } = {}) {
  const original = Array.isArray(candidates) ? candidates : [];
  if (!original.length || !pluginHooks.hasSubscribers('provider:select')) return original;
  try {
    const safe = original.map(safeCandidate);
    const out = await pluginHooks.apply('provider:select', {
      candidates: safe,
      peek,
      capabilities: safe.map(capabilityOf),
    }, {
      providerId,
      group,
      peek,
      requestType: context.requestType || 'gateway',
      model: context.model || null,
      userId: context.userId ?? null,
      teamId: context.teamId ?? null,
    });
    const ordered = orderFromHookResult(out, original);
    return ordered || original;
  } catch (error) {
    Logger.warn(`[provider:select] 钩子异常，回退原顺序: ${error.message}`);
    return original;
  }
}

async function applyProxySelect({ candidates, providerId = null, context = {} } = {}) {
  const original = Array.isArray(candidates) ? candidates : [];
  if (!original.length || !pluginHooks.hasSubscribers('proxy:select')) return original;
  try {
    const safe = original.map(item => ({
      id: item.id ?? null,
      name: item.name || null,
      enabled: item.enabled !== false,
      weight: Number(item.weight || 1),
      index: item.index ?? null,
    }));
    const out = await pluginHooks.apply('proxy:select', {
      candidates: safe,
      capabilities: original.map(item => ({
        id: item.id ?? null,
        enabled: item.enabled !== false,
        weight: Number(item.weight || 1),
      })),
    }, {
      providerId,
      requestType: context.requestType || 'gateway',
      model: context.model || null,
    });
    let requested;
    if (Array.isArray(out)) requested = out;
    else if (out && Array.isArray(out.order)) requested = out.order;
    else if (out && Array.isArray(out.candidates)) requested = out.candidates;
    if (!requested) return original;
    const byId = new Map(original.map(item => [String(item.id), item]));
    const used = new Set();
    const ordered = [];
    for (const entry of requested) {
      const id = entry && typeof entry === 'object' ? (entry.id ?? entry.index) : entry;
      if (entry && typeof entry === 'object' && entry.index !== undefined && entry.id === undefined) {
        const byIndex = original.find(item => item.index === entry.index);
        if (byIndex && !used.has(String(byIndex.id))) {
          used.add(String(byIndex.id));
          ordered.push(byIndex);
        }
        continue;
      }
      const key = String(id ?? '');
      if (!key || used.has(key) || !byId.has(key)) continue;
      used.add(key);
      ordered.push(byId.get(key));
    }
    for (const item of original) {
      const key = String(item.id);
      if (!used.has(key)) ordered.push(item);
    }
    return ordered.length ? ordered : original;
  } catch (error) {
    Logger.warn(`[proxy:select] 钩子异常，回退原顺序: ${error.message}`);
    return original;
  }
}

module.exports = {
  applyProviderSelect,
  applyProxySelect,
  orderFromHookResult,
  capabilityOf,
  safeCandidate,
};
