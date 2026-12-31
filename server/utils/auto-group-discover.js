'use strict';

// 自动路由动态分组纯函数：
// 1) 跨供应商同款模型合并（参考 magpie SameModel / autoGroupsOf：归一化厂商拼写差异，≥2 家供应商各取 1 个代表模型）；
// 2) 常用组合模板（复用 shortcut-route-templates 的 smart / thrifty / steady / plan / even）。
// 全部为纯函数，不落库、不读写外部状态。

const crypto = require('node:crypto');
const { NON_CHAT_RE, templatesOf, TEMPLATE_DESCS } = require('./shortcut-route-templates');

const AUTO_MAX_MERGE_GROUPS = 24;
const AUTO_MERGE_MAX_MEMBERS = 8;
const AUTO_MERGE_MIN_PROVIDERS = 2;

// 供应商自建的通用路由别名，并非同一款具体模型，不参与跨供应商合并
const GENERIC_ALIAS_KEYS = new Set([
  'auto', 'auto-model', 'auto-chat', 'auto-router', 'router', 'router-model', 'route',
  'default', 'default-model', 'model', 'chat-model', 'chat', 'smart', 'smart-model',
  'balanced', 'balanced-model', 'deep-model', 'fast-model', 'cheap-model', 'free-model',
  'flash', 'pro', 'max', 'mini', 'turbo', 'plus', 'standard', 'premium', 'free',
]);

const BRAND_PREFIX_RE = /^(deepseek|claude|glm|gpt|kimi|qwen|gemini|grok|doubao|llama|mistral|minimax)(?=[-a-z0-9]|$)/;
const BRAND_CASING = {
  deepseek: 'DeepSeek', claude: 'Claude', glm: 'GLM', gpt: 'GPT', kimi: 'Kimi',
  qwen: 'Qwen', gemini: 'Gemini', grok: 'Grok', doubao: 'Doubao', llama: 'Llama',
  mistral: 'Mistral', minimax: 'MiniMax',
};

const MERGE_DEFAULT_PREFERENCES = Object.freeze({
  strategy: 'smart',
  rules_enabled: false,
  stays: true,
});

const TEMPLATE_GROUP_SPECS = Object.freeze([
  Object.freeze({
    kind: 'smart',
    variant: 'tpl-smart',
    name: '常用组合·难易分流',
    defaults: Object.freeze({ strategy: 'order', rules_enabled: true, stays: true }),
    useTemplateRules: true,
    priority: 10,
  }),
  Object.freeze({
    kind: 'thrifty',
    variant: 'tpl-thrifty',
    name: '常用组合·低价兜底',
    defaults: Object.freeze({ strategy: 'order', rules_enabled: true, stays: true }),
    useTemplateRules: true,
    priority: 20,
  }),
  Object.freeze({
    kind: 'steady',
    variant: 'tpl-steady',
    name: '常用组合·多源容灾',
    defaults: Object.freeze({ strategy: 'order', rules_enabled: false, stays: true }),
    useTemplateRules: false,
    priority: 30,
  }),
  Object.freeze({
    kind: 'plan',
    variant: 'tpl-plan',
    name: '常用组合·套餐优先',
    defaults: Object.freeze({ strategy: 'order', rules_enabled: false, stays: true }),
    useTemplateRules: false,
    priority: 40,
  }),
  Object.freeze({
    kind: 'even',
    variant: 'tpl-even',
    name: '常用组合·旗舰轮询',
    defaults: Object.freeze({ strategy: 'rotate', rules_enabled: false, stays: true }),
    useTemplateRules: false,
    priority: 50,
  }),
]);

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function windowTokens(modelId) {
  const m = /@(\d+(?:\.\d+)?)(k|m)?$/i.exec(String(modelId || ''));
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'm') return n * 1000000;
  if (unit === 'k') return n * 1000;
  return n < 1000 ? n * 1000 : n;
}

/** 去掉 @ 后的上下文窗口标识（@1m、@300k、@131072）；非窗口后缀原样保留。 */
function windowlessModel(id) {
  const s = String(id || '').trim();
  const m = /^(.+)@(\d+(?:\.\d+)?[km]?)$/i.exec(s);
  return m ? m[1] : s;
}

function isCompactSnapshotDate(s) {
  if (!/^\d+$/.test(s)) return false;
  if (s.length === 8 && s.startsWith('20')) return true;
  if (s.length === 6) {
    const yy = Number(s.slice(0, 2));
    const mm = Number(s.slice(2, 4));
    const dd = Number(s.slice(4, 6));
    return yy >= 23 && yy <= 39 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
  }
  return false;
}

/**
 * 与 magpie catalog.SameModel 对齐的模型名归一化：
 * 去厂商路径前缀与 @窗口、空白/下划线/连续横线合一、版本点/p 转横线、去紧凑快照日期；
 * 保留 :batch 等变体、-flash/-thinking、4 位版本（-2507 / -0905）与完整 -YYYY-MM-DD 日期。
 */
function sameModelKey(rawId) {
  let k = String(rawId || '').toLowerCase().trim();
  if (!k) return '';
  const slash = k.lastIndexOf('/');
  if (slash >= 0) k = k.slice(slash + 1);
  k = windowlessModel(k);
  k = k.replace(/[\s_\-]+/g, '-').replace(/^-+|-+$/g, '');
  const chars = k.split('');
  for (let i = 1; i + 1 < chars.length; i += 1) {
    if ((chars[i] === '.' || chars[i] === 'p') && isDigit(chars[i - 1]) && isDigit(chars[i + 1])) {
      chars[i] = '-';
    }
  }
  k = chars.join('');
  const sep = Math.max(k.lastIndexOf('-'), k.lastIndexOf('@'));
  if (sep > 0 && isCompactSnapshotDate(k.slice(sep + 1))) k = k.slice(0, sep);
  return k;
}

/** 归一化 key -> 稳定、可拼接进 auto-<uid>-merge-<slug> 的短 slug（碰撞安全）。 */
function slugifyVariantPart(key) {
  const raw = String(key || '').toLowerCase();
  const slug = raw.replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  if (slug && slug.length <= 48 && slug === raw) return slug;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  const head = (slug.slice(0, 39).replace(/-+$/, '')) || 'm';
  return `${head}-${hash}`;
}

function isChatCatalogItem(item) {
  if (!item || !item.id || !item.providerId) return false;
  if (NON_CHAT_RE.test(String(item.model || item.id || '').toLowerCase())) return false;
  if (NON_CHAT_RE.test(String(item.name || '').toLowerCase())) return false;
  return true;
}

function toCandidate(item, usageByModel) {
  const usage = usageByModel.get(item.id) || {};
  return {
    model_id: item.id,
    model: item.model || item.id,
    name: item.name || item.model || item.id,
    provider_id: item.providerId || '',
    provider_name: item.providerName || item.providerId || '',
    requests: Math.max(0, Number(usage.requests) || 0),
    tokens: Math.max(0, Number(usage.tokens) || 0),
    last_used: usage.last_used || null,
    supports_images: item.supportsImages,
    reasoning: item.reasoning,
    out_price: item.out,
    billing_kind: item.billingKind || '',
  };
}

function formatModelLabel(key) {
  let s = String(key || '');
  let dateSuffix = '';
  const dateMatch = /-(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (dateMatch) {
    dateSuffix = ` (${dateMatch[1]})`;
    s = s.slice(0, -dateMatch[0].length);
  }
  s = s.replace(/(\d)-(\d{1,2})(?=$|-)/g, '$1.$2');
  s = s.replace(BRAND_PREFIX_RE, m => BRAND_CASING[m] || m);
  s = s.replace(/-(flash|pro|max|ultra|turbo|mini|plus|lite|air|preview|code)(?=-|$)/gi, (_, w) => '-' + w[0].toUpperCase() + w.slice(1).toLowerCase());
  return s + dateSuffix;
}

function isHumanDisplayName(item) {
  const name = String(item?.name || '').trim();
  if (!name || name.includes('/')) return false;
  if (name === item.model || name === item.id) return false;
  return /[A-Z\s]/.test(name);
}

/** 模板价格兼容：真实价格无区分度（全相同或均为 >=1000 的占位价）时按未知价处理，让模板回退到型号/厂商推导。 */
function catalogForTemplates(chatCatalog) {
  const positive = chatCatalog.map(m => Number(m.out) || 0).filter(v => v > 0 && v < 1000);
  const uniquePositive = new Set(positive);
  const undifferentiated = positive.length === chatCatalog.length && uniquePositive.size <= 1;
  return chatCatalog.map(item => ({
    ...item,
    out: undifferentiated || Number(item.out) >= 1000 ? 0 : item.out,
  }));
}

function priceAscValue(out) {
  const n = Number(out);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}

/** 比较同一供应商同一合并 key 下的两个条目：无窗口优先，否则更长窗口优先（magpie autoGroupsOf 规则）。 */
function preferEntry(current, next) {
  const curWindowed = windowTokens(current.model) > 0 || String(current.model).includes('@');
  const nextWindowed = windowTokens(next.model) > 0 || String(next.model).includes('@');
  if (curWindowed && !nextWindowed) return next;
  if (nextWindowed && !curWindowed) return current;
  if (curWindowed && nextWindowed) {
    const cw = windowTokens(current.model);
    const nw = windowTokens(next.model);
    if (nw !== cw) return nw > cw ? next : current;
  }
  if (next.maker !== current.maker) return next.maker ? next : current;
  return current;
}

/** 常用组合模板：只产出当前目录可生成（≥2 成员）的模板组。 */
function computeTemplateAutoGroups(catalog, usageRows = []) {
  const chatCatalog = (catalog || []).filter(isChatCatalogItem);
  const catalogById = new Map(chatCatalog.map(item => [item.id, item]));
  const usageByModel = new Map();
  for (const row of usageRows || []) {
    const id = String(row.model_id || '');
    if (!id) continue;
    const prev = usageByModel.get(id) || { requests: 0, tokens: 0, last_used: null };
    prev.requests += Math.max(0, Number(row.requests ?? row.request_count ?? 0) || 0);
    prev.tokens += Math.max(0, Number(row.tokens ?? row.tokens_used ?? 0) || 0);
    usageByModel.set(id, prev);
  }
  const byKind = new Map(templatesOf(catalogForTemplates(chatCatalog)).map(t => [t.kind, t]));
  const out = [];
  for (const spec of TEMPLATE_GROUP_SPECS) {
    const t = byKind.get(spec.kind);
    if (!t || !t.group) continue;
    const ids = [...new Set((t.group.members || []).map(String).filter(Boolean))];
    if (ids.length < 2) continue;
    const candidates = ids.map(id => catalogById.get(id)).filter(Boolean).map(item => toCandidate(item, usageByModel));
    if (candidates.length < 2) continue;
    out.push({
      variant: spec.variant,
      kind: spec.kind,
      name: spec.name,
      description: t.desc || TEMPLATE_DESCS[spec.kind] || spec.name,
      defaults: spec.defaults,
      priority: spec.priority,
      candidates,
      availableCandidates: candidates.slice(0, 12),
      totalRequests: candidates.reduce((sum, m) => sum + m.requests, 0),
      useTemplateRules: spec.useTemplateRules,
      rules: (t.group.rules || []).map(rule => ({ ...rule })),
      classifier: t.group.classifier || '',
    });
  }
  return out;
}

/** 跨供应商同款模型合并组：每个合并 key 至少 2 个不同供应商、每家供应商 1 个代表成员。 */
function computeMergedModelGroups({
  catalog,
  usageRows = [],
  hiddenModelIds = new Set(),
  maxGroups = AUTO_MAX_MERGE_GROUPS,
  maxMembersPerGroup = AUTO_MERGE_MAX_MEMBERS,
} = {}) {
  const hidden = hiddenModelIds instanceof Set ? hiddenModelIds : new Set(hiddenModelIds || []);
  const usageByModel = new Map();
  for (const row of usageRows || []) {
    const id = String(row.model_id || '');
    if (!id) continue;
    const prev = usageByModel.get(id) || { requests: 0, tokens: 0, last_used: null };
    prev.requests += Math.max(0, Number(row.requests ?? row.request_count ?? 0) || 0);
    prev.tokens += Math.max(0, Number(row.tokens ?? row.tokens_used ?? 0) || 0);
    usageByModel.set(id, prev);
  }

  // key -> Map(providerId -> item)
  const buckets = new Map();
  for (const item of catalog || []) {
    if (!isChatCatalogItem(item)) continue;
    if (hidden.has(item.id)) continue;
    const key = sameModelKey(item.model || item.id);
    if (!key || key.length < 2 || /^\d+$/.test(key) || GENERIC_ALIAS_KEYS.has(key)) continue;
    let byProvider = buckets.get(key);
    if (!byProvider) {
      byProvider = new Map();
      buckets.set(key, byProvider);
    }
    const prev = byProvider.get(item.providerId);
    byProvider.set(item.providerId, prev ? preferEntry(prev, item) : item);
  }

  const groups = [];
  for (const [key, byProvider] of buckets) {
    if (byProvider.size < AUTO_MERGE_MIN_PROVIDERS) continue;
    const items = [...byProvider.values()];
    const entries = items.map(item => toCandidate(item, usageByModel));
    entries.sort((a, b) => {
      if (b.requests !== a.requests) return b.requests - a.requests;
      const planDiff = Number(b.billing_kind === 'plan') - Number(a.billing_kind === 'plan');
      if (planDiff) return planDiff;
      const priceDiff = priceAscValue(a.out_price) - priceAscValue(b.out_price);
      if (priceDiff !== 0 && Number.isFinite(priceDiff)) return priceDiff;
      return String(a.provider_id).localeCompare(String(b.provider_id));
    });

    // 组名优先取厂商给的显示名（出现频次高、长度短优先），否则用归一化模型名
    const nameCounts = new Map();
    for (const item of items) {
      if (!isHumanDisplayName(item)) continue;
      const label = String(item.name).trim();
      if (sameModelKey(label) !== key) continue;
      const rec = nameCounts.get(label) || { count: 0, label };
      rec.count += 1;
      nameCounts.set(label, rec);
    }
    const bestNamed = [...nameCounts.values()].sort((a, b) => b.count - a.count || a.label.length - b.label.length)[0];
    const label = bestNamed?.label || formatModelLabel(key);

    const providerNames = entries.map(m => m.provider_name || m.provider_id).filter(Boolean);
    const shownNames = providerNames.slice(0, 4).join(' / ');
    const providerCount = entries.length;
    const members = entries.slice(0, Math.max(AUTO_MERGE_MIN_PROVIDERS, maxMembersPerGroup));
    groups.push({
      key,
      variant: `merge-${slugifyVariantPart(key)}`,
      label,
      name: `合并·${label}`,
      description: `同款模型合并 ${providerCount} 家供应商（${shownNames}${providerCount > 4 ? ' …' : ''}），单家故障或额度耗尽自动切换`,
      defaults: MERGE_DEFAULT_PREFERENCES,
      candidates: members,
      availableCandidates: members.slice(0, 12),
      totalRequests: entries.reduce((sum, m) => sum + m.requests, 0),
      maxReleased: items.reduce((max, item) => Math.max(max, Number(item.released) || 0), 0),
      maxOut: items.reduce((max, item) => Math.max(max, Number(item.out) || 0), 0),
    });
  }

  groups.sort((a, b) => {
    if (b.totalRequests !== a.totalRequests) return b.totalRequests - a.totalRequests;
    if (b.maxReleased !== a.maxReleased) return b.maxReleased - a.maxReleased;
    if (b.maxOut !== a.maxOut) return b.maxOut - a.maxOut;
    return a.key.localeCompare(b.key);
  });

  return groups.slice(0, Math.max(0, Number(maxGroups) || 0)).map((group, index) => ({
    ...group,
    priority: 100 + index,
  }));
}

module.exports = {
  AUTO_MAX_MERGE_GROUPS,
  AUTO_MERGE_MAX_MEMBERS,
  AUTO_MERGE_MIN_PROVIDERS,
  MERGE_DEFAULT_PREFERENCES,
  TEMPLATE_GROUP_SPECS,
  sameModelKey,
  windowlessModel,
  slugifyVariantPart,
  computeTemplateAutoGroups,
  computeMergedModelGroups,
};
