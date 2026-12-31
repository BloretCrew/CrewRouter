'use strict';

// 自动系统：按用户最近用量选取模型/最近使用的自建组合，生成多条系统托管快捷指令
// （virtual/<auto-id> 及带变体后缀的 virtual/<auto-id>-<variant>）。
// 计算函数保持纯函数，I/O 集中在 refresh/get/update 服务中，便于测试。

const { loadUserCatalog } = require('./shortcut-route-engine');
const { NON_CHAT_RE, TEMPLATE_DESCS } = require('./shortcut-route-templates');
const { normalizeRule } = require('./shortcut-route-rules');
const { INTENT_HARD, INTENT_EASY, strongest } = require('./shortcut-route-templates');
const {
  MERGE_DEFAULT_PREFERENCES,
  TEMPLATE_GROUP_SPECS,
  sameModelKey,
  computeTemplateAutoGroups,
  computeMergedModelGroups,
} = require('./auto-group-discover');
const { loadQuotaSignals, QUOTA_ROUTINGS } = require('./auto-quota');

const AUTO_WINDOW_DAYS = 14;
const AUTO_TOP_N = 3;
const AUTO_VARIANT_TOP_N = 5;
const AUTO_MIN_MEMBERS = 2;
const AUTO_REFRESH_MS = 60 * 60 * 1000;
const AUTO_SHORTCUT_NAME = '自动组合';
const AUTO_DESCRIPTION = '根据最近 14 天使用较多的模型自动合并';
const AUTO_TRIGGER_ID_PREFIX = 'auto-vm-';
const AUTO_STRATEGIES = Object.freeze(['order', 'weighted', 'rotate', 'fastest', ...QUOTA_ROUTINGS]);
const DEFAULT_PREFERENCES = Object.freeze({ strategy: 'weighted', rules_enabled: true, stays: true });
const AUTO_META_VERSION = 2;
const DYNAMIC_VARIANT_RE = /^(?:merge|tpl)-[a-z0-9][a-z0-9-]{0,64}$/;
const TEMPLATE_GROUP_BY_VARIANT = new Map(TEMPLATE_GROUP_SPECS.map(spec => [spec.variant, spec]));

const AUTO_VARIANTS = Object.freeze([
  Object.freeze({
    variant: 'main',
    suffix: '',
    name: AUTO_SHORTCUT_NAME,
    description: AUTO_DESCRIPTION,
    defaults: DEFAULT_PREFERENCES,
    emptyReason: '最近 14 天使用较多的模型达到 2 个后自动生成',
  }),
  Object.freeze({
    variant: 'fast',
    suffix: 'fast',
    name: '自动组合·极速',
    description: '根据最近 14 天常用模型按响应速度排序',
    defaults: Object.freeze({ strategy: 'fastest', rules_enabled: false, stays: true }),
    emptyReason: '最近 14 天使用较多的模型达到 2 个后自动生成极速组合',
  }),
  Object.freeze({
    variant: 'thrifty',
    suffix: 'thrifty',
    name: '自动组合·省钱',
    description: '根据最近 14 天常用模型按低成本优先排序',
    defaults: Object.freeze({ strategy: 'order', rules_enabled: true, stays: true }),
    emptyReason: '最近 14 天使用较多的模型达到 2 个后自动生成省钱组合',
  }),
  Object.freeze({
    variant: 'combo',
    suffix: 'combo',
    name: '自动组合·最近组合',
    description: '根据最近 14 天使用过的组合自动合并',
    defaults: Object.freeze({ strategy: 'weighted', rules_enabled: true, stays: true }),
    emptyReason: '最近 14 天使用过自建组合后自动生成',
  }),
]);

const VARIANT_BY_KIND = new Map(AUTO_VARIANTS.map(def => [def.variant, def]));
const AUTO_VARIANT_KINDS = Object.freeze(AUTO_VARIANTS.map(def => def.variant));

function isDynamicVariantKind(value) {
  const v = String(value || '').trim().toLowerCase();
  return DYNAMIC_VARIANT_RE.test(v);
}

function isValidAutoVariant(value) {
  const v = String(value || '').trim().toLowerCase();
  return VARIANT_BY_KIND.has(v) || DYNAMIC_VARIANT_RE.test(v);
}

function normalizeVariant(value) {
  const v = String(value || '').trim().toLowerCase();
  if (VARIANT_BY_KIND.has(v)) return v;
  return DYNAMIC_VARIANT_RE.test(v) ? v : 'main';
}

function variantDef(variant, meta = null) {
  const kind = normalizeVariant(variant);
  const fixed = VARIANT_BY_KIND.get(kind);
  if (fixed) return fixed;
  const tplSpec = TEMPLATE_GROUP_BY_VARIANT.get(kind);
  if (tplSpec) {
    return {
      variant: kind,
      name: tplSpec.name,
      description: TEMPLATE_DESCS[tplSpec.kind] || tplSpec.name,
      defaults: tplSpec.defaults,
      emptyReason: `当前模型目录暂不满足「${tplSpec.name}」的生成条件`,
    };
  }
  const defaults = meta && meta.defaults && typeof meta.defaults === 'object'
    ? normalizePreferences(meta.defaults, MERGE_DEFAULT_PREFERENCES)
    : MERGE_DEFAULT_PREFERENCES;
  return {
    variant: kind,
    name: String((meta && meta.name) || kind),
    description: String((meta && meta.description) || '同款模型跨供应商自动合并'),
    defaults,
    emptyReason: '同款模型至少需要 2 个不同供应商提供后自动合并',
  };
}

function autoShortcutId(userId, variant = 'main') {
  const kind = normalizeVariant(variant);
  const base = `auto-${Number(userId)}`;
  return kind === 'main' ? base : `${base}-${kind}`;
}

function isAutoShortcutId(id) {
  return /^auto-\d+(?:-[a-z0-9-]+)?$/.test(String(id || ''));
}

function autoVariantOfId(id) {
  const m = /^auto-\d+(?:-([a-z0-9-]+))?$/.exec(String(id || ''));
  if (!m) return '';
  if (!m[1]) return 'main';
  return isValidAutoVariant(m[1]) ? m[1] : '';
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return {}; }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizePreferences(raw, defaults = DEFAULT_PREFERENCES) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const fallback = defaults && typeof defaults === 'object' ? defaults : DEFAULT_PREFERENCES;
  const strategy = AUTO_STRATEGIES.includes(String(input.strategy || '').toLowerCase())
    ? String(input.strategy).toLowerCase()
    : fallback.strategy;
  return {
    strategy,
    rules_enabled: input.rules_enabled !== undefined ? input.rules_enabled !== false : fallback.rules_enabled !== false,
    stays: input.stays !== undefined ? input.stays !== false : fallback.stays !== false,
  };
}

function usageRowCount(row) {
  return Math.max(0, Number(row.requests ?? row.request_count ?? 0) || 0);
}

function usageRowTokens(row) {
  return Math.max(0, Number(row.tokens ?? row.tokens_used ?? 0) || 0);
}

function usageRowTime(row) {
  if (row.last_used == null) return 0;
  const t = new Date(row.last_used).getTime();
  return Number.isFinite(t) ? t : 0;
}

function mergeUsageRows(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const modelId = String(row.model_id || '').trim();
    if (!modelId) continue;
    const prev = map.get(modelId) || { model_id: modelId, requests: 0, tokens: 0, last_used: null };
    prev.requests += usageRowCount(row);
    prev.tokens += usageRowTokens(row);
    const rowTime = usageRowTime(row);
    const prevTime = prev.last_used ? new Date(prev.last_used).getTime() : 0;
    if (rowTime > prevTime) prev.last_used = row.last_used;
    map.set(modelId, prev);
  }
  return [...map.values()];
}

/** 纯函数：按用量排序并过滤当前目录/隐藏/非聊天模型，取 Top N。 */
function rankUsageCandidates({ usageRows, catalog, hiddenModelIds, topN = AUTO_TOP_N }) {
  const hidden = hiddenModelIds instanceof Set ? hiddenModelIds : new Set(hiddenModelIds || []);
  const catalogById = new Map((catalog || []).map(m => [m.id, m]));
  const merged = mergeUsageRows(usageRows);
  const candidates = [];
  const totalRequests = merged.reduce((sum, row) => sum + row.requests, 0);
  for (const row of merged) {
    if (row.requests <= 0) continue;
    const item = catalogById.get(row.model_id);
    if (!item) continue;
    if (hidden.has(row.model_id)) continue;
    if (NON_CHAT_RE.test(String(item.model || item.id || '').toLowerCase())) continue;
    if (NON_CHAT_RE.test(String(item.name || '').toLowerCase())) continue;
    candidates.push({
      model_id: row.model_id,
      model: item.model || item.id,
      name: item.name || item.model || row.model_id,
      provider_id: item.providerId || '',
      provider_name: item.providerName || '',
      requests: row.requests,
      tokens: row.tokens,
      last_used: row.last_used || null,
      supports_images: item.supportsImages,
      reasoning: item.reasoning,
      out_price: item.out,
    });
  }
  candidates.sort((a, b) => {
    if (b.requests !== a.requests) return b.requests - a.requests;
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    const at = a.last_used ? new Date(a.last_used).getTime() : 0;
    const bt = b.last_used ? new Date(b.last_used).getTime() : 0;
    if (bt !== at) return bt - at;
    return String(a.model_id).localeCompare(String(b.model_id));
  });
  const top = candidates.slice(0, Math.max(1, topN));
  return { candidates: top, all_candidates: candidates, total_requests: totalRequests };
}

function attachWeights(members) {
  const maxRequests = Math.max(1, ...(members || []).map(m => Number(m.requests) || 0));
  const total = Math.max(1, (members || []).reduce((sum, m) => sum + (Number(m.requests) || 0), 0));
  return (members || []).map(m => ({
    ...m,
    weight: Math.max(1, Math.min(1000, Math.round(((Number(m.requests) || 0) / maxRequests) * 1000))),
    share: Number((((Number(m.requests) || 0) / total) * 100).toFixed(2)),
  }));
}

function cheapestMember(members) {
  const priced = (members || []).filter(m => Number(m.out_price) > 0)
    .sort((a, b) => Number(a.out_price) - Number(b.out_price));
  if (priced.length) return priced[0];
  return (members || [])[0] || null;
}

/** 纯函数：省钱变体按输出价格从低到高排序（未知价格排最后，保持用量顺序）。 */
function rankThriftyCandidates(candidates) {
  return (candidates || [])
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ap = Number(a.item.out_price) > 0 ? Number(a.item.out_price) : Infinity;
      const bp = Number(b.item.out_price) > 0 ? Number(b.item.out_price) : Infinity;
      if (ap !== bp) return ap - bp;
      return a.index - b.index;
    })
    .map(entry => entry.item);
}

/** 纯函数：按成员能力推导任务规则；缺少能力成员/分类器时跳过。 */
function deriveAutoRules(members, catalog) {
  const memberIds = (members || []).map(m => m.model_id);
  const memberSet = new Set(memberIds);
  const catalogById = new Map((catalog || []).map(m => [m.id, m]));
  const rules = [];
  const pushRule = (rule) => {
    if (!rule || !memberSet.has(rule.use)) return;
    const normalized = normalizeRule(rule, memberIds);
    if (!normalized.error) rules.push(normalized.rule);
  };

  const visual = (members || []).find(m => m.supports_images === true || catalogById.get(m.model_id)?.supportsImages === true);
  if (visual) pushRule({ use: visual.model_id, images: true });

  const reasoning = (members || []).find(m => m.reasoning === true || catalogById.get(m.model_id)?.reasoning === true);
  if (reasoning) pushRule({ use: reasoning.model_id, effort: 'high' });

  const cheap = cheapestMember(members);
  if (cheap) pushRule({ use: cheap.model_id, compact: true });

  const memberCatalog = (members || []).map(m => catalogById.get(m.model_id)).filter(Boolean);
  const strong = strongest(memberCatalog)[0] || members?.[0] || null;
  const classifierCandidates = (catalog || [])
    .filter(m => Number(m.out) > 0 && m.reasoning !== true && m.tiny !== true)
    .sort((a, b) => Number(a.out) - Number(b.out));
  const classifier = classifierCandidates[0]?.id || '';
  if (classifier && strong && cheap) {
    pushRule({ use: strong.id || strong.model_id, intent: INTENT_HARD });
    pushRule({ use: cheap.model_id, intent: INTENT_EASY });
  }
  return { rules, classifier };
}

/** 纯函数：省钱变体只保留高推理强度请求走最强成员兜底。 */
function deriveThriftyRules(members, catalog) {
  const memberIds = (members || []).map(m => m.model_id);
  if (!memberIds.length) return { rules: [], classifier: '' };
  const catalogById = new Map((catalog || []).map(m => [m.id, m]));
  const memberCatalog = (members || []).map(m => catalogById.get(m.model_id)).filter(Boolean);
  const strong = strongest(memberCatalog)[0];
  const strongId = strong?.id || (members || [])[members.length - 1]?.model_id || memberIds[0];
  const normalized = normalizeRule({ use: strongId, effort: 'high' }, memberIds);
  return { rules: normalized.error ? [] : [normalized.rule], classifier: '' };
}

function buildAutoRouteConfig({ members, preferences, rules, classifier }) {
  const prefs = normalizePreferences(preferences);
  return {
    id: 'route',
    type: 'route',
    config: {
      routing: prefs.strategy,
      members: (members || []).map(m => ({ model_id: m.model_id, enabled: true, weight: Math.max(1, Number(m.weight) || 1) })),
      rules: Array.isArray(rules) ? rules : [],
      classifier: classifier || '',
      template: '',
      stays: prefs.stays ? 'session' : 'off',
    },
  };
}

function shortcutConfig(actions) {
  return { version: 1, variables: {}, actions: Array.isArray(actions) ? actions : [], output: {} };
}

function rowMeta(row) {
  return parseJsonObject(row?.auto_meta);
}

function rowShortcutId(userId, variant = 'main') {
  return autoShortcutId(userId, variant);
}

async function loadAutoRow(db, userId, variant = 'main') {
  try {
    const r = await db.query(
      `SELECT id, user_id, name, description, icon, enabled, config, managed_by, auto_meta, draft
         FROM shortcuts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [rowShortcutId(userId, variant), userId]
    );
    return r.rows[0] || null;
  } catch (_) {
    return null;
  }
}

async function loadAutoRows(db, userId) {
  const map = new Map();
  const base = autoShortcutId(userId, 'main');
  try {
    const r = await db.query(
      `SELECT id, user_id, name, description, icon, enabled, config, managed_by, auto_meta, draft
         FROM shortcuts
        WHERE user_id = $2 AND managed_by = 'auto_system' AND (id = $1 OR id LIKE $3)`,
      [base, userId, `${base}-%`]
    );
    for (const row of r.rows || []) {
      const variant = autoVariantOfId(row.id);
      if (variant) map.set(variant, row);
    }
  } catch (_) {}
  return map;
}

async function saveAutoShortcut(db, userId, { variant = 'main', enabled, actions, autoMeta, trigger, now }) {
  const meta = autoMeta && typeof autoMeta === 'object' ? autoMeta : {};
  const def = variantDef(variant, meta);
  const id = autoShortcutId(userId, def.variant);
  const config = shortcutConfig(actions);
  const name = String(meta.name || def.name);
  const description = String(meta.reason || meta.description || def.description || '').slice(0, 2000);
  const icon = 'flash-20-regular';
  try {
    await db.query(
      `INSERT INTO shortcuts (id, user_id, name, description, icon, enabled, config, draft, managed_by, auto_meta, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, FALSE, 'auto_system', $8::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description, icon = EXCLUDED.icon,
         enabled = EXCLUDED.enabled, config = EXCLUDED.config, managed_by = 'auto_system',
         auto_meta = EXCLUDED.auto_meta, updated_at = CURRENT_TIMESTAMP`,
      [id, userId, name, description, icon, enabled !== false, JSON.stringify(config), JSON.stringify({ ...meta, variant: def.variant })]
    );
  } catch (_) {
    return { id, saved: false };
  }
  const triggerId = def.variant === 'main'
    ? `${AUTO_TRIGGER_ID_PREFIX}${userId}`
    : `${AUTO_TRIGGER_ID_PREFIX}${userId}-${def.variant}`;
  try {
    await db.query('DELETE FROM shortcut_triggers WHERE shortcut_id = $1 AND type = $2 AND id <> $3', [id, 'virtual_model', triggerId]);
    if (trigger) {
      await db.query(
        `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config, created_at, updated_at)
         VALUES ($1, $2, 'virtual_model', TRUE, $3::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO UPDATE SET enabled = TRUE, config = EXCLUDED.config, updated_at = CURRENT_TIMESTAMP`,
        [triggerId, id, JSON.stringify({
          name: meta.name || def.name,
          description: meta.description || def.description,
          icon: 'flash-20-regular',
          ...(trigger || {}),
        })]
      );
    } else {
      await db.query('DELETE FROM shortcut_triggers WHERE shortcut_id = $1 AND type = $2', [id, 'virtual_model']);
    }
  } catch (_) { /* 触发器表异常时保留快捷指令本身 */ }
  try {
    const { invalidateTurnLocksForGroup } = require('./shortcut-route-engine');
    invalidateTurnLocksForGroup(id);
  } catch (_) {}
  return { id, saved: true, triggerId };
}

async function loadHiddenModelIds(db, userId) {
  try {
    const r = await db.query(
      'SELECT DISTINCT model_id FROM user_model_library_hidden_models WHERE user_id = $1',
      [userId]
    );
    return new Set((r.rows || []).map(row => String(row.model_id || '')).filter(Boolean));
  } catch (_) {
    return new Set();
  }
}

function localDateString(date) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 读取最近组合调用：来自 usage_records.plugin_meta.shortcut 的快捷指令/虚拟模型标识。 */
async function loadRecentComboUsage(db, userId, { days = AUTO_WINDOW_DAYS } = {}) {
  const windowDays = Math.max(1, Number(days) || AUTO_WINDOW_DAYS);
  try {
    const r = await db.query(
      `SELECT COALESCE(plugin_meta->'shortcut'->>'shortcut_id', plugin_meta->'shortcut'->>'virtual_model_id', '') AS shortcut_id,
              COUNT(*)::int AS requests,
              COALESCE(SUM(tokens_used), 0)::bigint AS tokens,
              MAX(created_at) AS last_used
         FROM usage_records
        WHERE user_id = $1 AND model_id IS NOT NULL AND model_id <> ''
          AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
          AND COALESCE(request_type, 'chat') !~* '(embed|rerank|image|video|audio|tts|whisper|speech|moderation|transcribe)'
          AND plugin_meta ? 'shortcut'
          AND COALESCE(plugin_meta->'shortcut'->>'shortcut_id', plugin_meta->'shortcut'->>'virtual_model_id', '') <> ''
        GROUP BY 1`,
      [userId, windowDays]
    );
    return (r.rows || []).map(row => ({
      shortcut_id: String(row.shortcut_id || ''),
      requests: usageRowCount(row),
      tokens: usageRowTokens(row),
      last_used: row.last_used || null,
    })).filter(row => row.shortcut_id && row.requests > 0);
  } catch (_) {
    // 明细表缺少 plugin_meta 或表不可用时，组合维度为空，不影响模型用量计算
    return [];
  }
}

/** 读取最近用量：优先明细，按天用日聚合补齐明细缺失的日期；同时读取最近使用的组合。 */
async function loadRecentModelUsage(db, userId, { days = AUTO_WINDOW_DAYS, now = new Date() } = {}) {
  const windowDays = Math.max(1, Number(days) || AUTO_WINDOW_DAYS);
  const rows = [];
  const detailDays = new Set();
  let usageError = null;
  let detailOk = false;
  let aggOk = false;
  try {
    const r = await db.query(
      `SELECT model_id, DATE(created_at)::text AS day, COUNT(*)::int AS requests,
              COALESCE(SUM(tokens_used), 0)::bigint AS tokens, MAX(created_at) AS last_used
         FROM usage_records
        WHERE user_id = $1 AND model_id IS NOT NULL AND model_id <> ''
          AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
          AND COALESCE(request_type, 'chat') !~* '(embed|rerank|image|video|audio|tts|whisper|speech|moderation|transcribe)'
        GROUP BY model_id, DATE(created_at)`,
      [userId, windowDays]
    );
    detailOk = true;
    for (const row of r.rows || []) {
      rows.push(row);
      if (row.day) detailDays.add(String(row.day));
    }
  } catch (error) {
    usageError = error;
  }
  try {
    const r = await db.query(
      `SELECT model_id, SUM(request_count)::bigint AS requests,
              COALESCE(SUM(tokens_used), 0)::bigint AS tokens, MAX(agg_date) AS last_used
         FROM usage_daily_agg
        WHERE user_id = $1 AND model_id <> ''
          AND agg_date >= CURRENT_DATE - $2::int AND agg_date <= CURRENT_DATE
          AND NOT (to_char(agg_date, 'YYYY-MM-DD') = ANY($3::text[]))
        GROUP BY model_id`,
      [userId, windowDays, [...detailDays]]
    );
    aggOk = true;
    for (const row of r.rows || []) rows.push(row);
  } catch (error) {
    if (!usageError) usageError = error;
  }
  if (!detailOk && !aggOk) throw usageError || new Error('无法读取用户用量');
  const combos = await loadRecentComboUsage(db, userId, { days: windowDays });
  return { models: mergeUsageRows(rows), combos };
}

function routeMembersOfConfig(config) {
  const parsed = parseJsonObject(config);
  const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
  const route = actions.find(action => action && action.type === 'route');
  const raw = Array.isArray(route?.config?.members) ? route.config.members : [];
  return raw
    .filter(item => item && (typeof item === 'string' || item.enabled !== false))
    .map(item => String(typeof item === 'string' ? item : (item.model_id ?? item.modelId ?? '')).trim())
    .filter(Boolean);
}

/** 展开最近使用的自建组合：排除自动系统托管组，过滤不可用/隐藏/非聊天成员。 */
async function resolveRecentCombos(db, userId, comboRows, { catalog, hiddenModelIds } = {}) {
  const rows = (comboRows || []).filter(row => row.shortcut_id && row.requests > 0);
  if (!rows.length) return [];
  let shortcuts = [];
  try {
    const r = await db.query(
      `SELECT id, name, config, enabled, draft, managed_by
         FROM shortcuts
        WHERE user_id = $1 AND id = ANY($2::text[]) AND draft = FALSE AND enabled = TRUE
          AND COALESCE(managed_by, 'user') <> 'auto_system'`,
      [userId, rows.map(row => row.shortcut_id)]
    );
    shortcuts = r.rows || [];
  } catch (_) {
    return [];
  }
  const shortcutById = new Map(shortcuts.map(row => [row.id, row]));
  const catalogById = new Map((catalog || []).map(m => [m.id, m]));
  const hidden = hiddenModelIds instanceof Set ? hiddenModelIds : new Set(hiddenModelIds || []);
  const resolved = [];
  for (const row of rows) {
    const shortcut = shortcutById.get(row.shortcut_id);
    if (!shortcut) continue;
    const members = routeMembersOfConfig(shortcut.config).filter(id => {
      const item = catalogById.get(id);
      if (!item) return false;
      if (hidden.has(id)) return false;
      if (NON_CHAT_RE.test(String(item.model || item.id || '').toLowerCase())) return false;
      if (NON_CHAT_RE.test(String(item.name || '').toLowerCase())) return false;
      return true;
    });
    if (!members.length) continue;
    resolved.push({
      shortcut_id: row.shortcut_id,
      name: shortcut.name || row.shortcut_id,
      requests: row.requests,
      tokens: row.tokens,
      last_used: row.last_used || null,
      members,
    });
  }
  return resolved;
}

/** 纯函数：把组合调用次数按成员数均摊，得到成员归因用量行。 */
function comboAttributionRows(combos) {
  const map = new Map();
  for (const combo of combos || []) {
    const members = Array.isArray(combo.members) ? combo.members : [];
    if (!members.length) continue;
    const shareRequests = (Number(combo.requests) || 0) / members.length;
    const shareTokens = (Number(combo.tokens) || 0) / members.length;
    for (const modelId of members) {
      const prev = map.get(modelId) || { model_id: modelId, requests: 0, tokens: 0, last_used: null };
      prev.requests += shareRequests;
      prev.tokens += shareTokens;
      const rowTime = usageRowTime(combo);
      const prevTime = prev.last_used ? new Date(prev.last_used).getTime() : 0;
      if (rowTime > prevTime) prev.last_used = combo.last_used || null;
      map.set(modelId, prev);
    }
  }
  return [...map.values()];
}

/** 纯函数：最近组合变体的成员候选（按组合调用量加权后的成员用量）。 */
function rankComboCandidates({ combos, catalog, hiddenModelIds, topN = AUTO_TOP_N }) {
  const rows = comboAttributionRows(combos);
  const ranked = rankUsageCandidates({ usageRows: rows, catalog, hiddenModelIds, topN });
  const totalRequests = (combos || []).reduce((sum, combo) => sum + (Number(combo.requests) || 0), 0);
  return { ...ranked, total_requests: totalRequests };
}

function quotaStateForMembers(memberIds, signals) {
  const out = {};
  for (const id of memberIds || []) {
    const s = signals?.get?.(id);
    if (!s) continue;
    out[id] = {
      known: s.known === true,
      plan: s.plan === true,
      exhausted: s.exhausted === true,
      remaining_percent: s.percent == null ? null : Math.round(s.percent * 10) / 10,
      resets_at: s.resetsAt ? s.resetsAt.toISOString() : null,
    };
  }
  return out;
}

function stateFromMeta(meta, row, extra = {}) {
  const variant = normalizeVariant(extra.variant || meta.variant);
  const def = variantDef(variant, meta);
  const prefs = normalizePreferences(meta.preferences, def.defaults);
  const status = row?.enabled === false ? 'disabled' : (meta.status || (meta.members?.length ? 'ready' : 'empty'));
  const members = Array.isArray(meta.members) ? meta.members : [];
  const id = autoShortcutId(extra.userId, variant);
  return {
    id,
    ref: `virtual/${id}`,
    variant,
    name: meta.name || def.name,
    description: meta.reason || meta.description || def.description,
    enabled: row ? row.enabled !== false : true,
    status,
    callable: status === 'ready' || status === 'degraded',
    reason: meta.reason || '',
    window_days: Number(meta.window_days) || AUTO_WINDOW_DAYS,
    computed_at: meta.computed_at || null,
    preferences: prefs,
    strategy: prefs.strategy,
    rules_enabled: prefs.rules_enabled,
    stays: prefs.stays,
    members: status === 'empty' ? [] : members,
    snapshot_members: status === 'unavailable' ? members : undefined,
    available_members: Array.isArray(meta.available_members) ? meta.available_members : [],
    generated_rules: Array.isArray(meta.generated_rules) ? meta.generated_rules : [],
    rules: Array.isArray(meta.rules) ? meta.rules : [],
    classifier: meta.classifier || '',
    total_requests: Number(meta.total_requests) || 0,
    stale: meta.stale === true,
    last_error: meta.last_error || '',
    quota: meta.quota && typeof meta.quota === 'object' ? meta.quota : {},
    has_shortcut: Boolean(row),
    ...extra.extra,
  };
}

function emptyState(userId, prefs, reason = '', variant = 'main') {
  const def = variantDef(variant);
  return stateFromMeta({
    variant: def.variant,
    status: 'empty',
    reason: reason || def.emptyReason,
    preferences: normalizePreferences(prefs, def.defaults),
    members: [],
    available_members: [],
    window_days: AUTO_WINDOW_DAYS,
  }, null, { userId, variant: def.variant });
}

function aggregateState(userId, groups) {
  const variants = {};
  for (const group of groups) variants[group.variant] = group;
  const main = variants.main || emptyState(userId, DEFAULT_PREFERENCES, '', 'main');
  return {
    ...main,
    enabled: main.enabled !== false && main.status !== 'disabled',
    variant: 'main',
    groups,
    variants,
  };
}

function isFresh(meta, now = Date.now()) {
  const t = meta?.computed_at ? new Date(meta.computed_at).getTime() : 0;
  return Number.isFinite(t) && t > 0 && now - t < AUTO_REFRESH_MS;
}

function variantStatusResult({ variant, candidates, limit, existingMeta, emptyReason, singleReason, unavailableReason }) {
  const def = variantDef(variant);
  const previousMembers = Array.isArray(existingMeta.members) ? existingMeta.members : [];
  const previouslyCallable = ['ready', 'degraded', 'unavailable'].includes(existingMeta.status) && previousMembers.length > 0;
  if ((candidates || []).length >= AUTO_MIN_MEMBERS) {
    return {
      status: 'ready',
      members: attachWeights((candidates || []).slice(0, limit)),
      reason: '',
    };
  }
  if ((candidates || []).length === 1 && previouslyCallable) {
    return {
      status: 'degraded',
      members: attachWeights(candidates),
      reason: singleReason || '当前仅剩 1 个可用常用模型，已降级为单成员',
    };
  }
  if ((candidates || []).length === 1) {
    return {
      status: 'empty',
      members: [],
      reason: def.variant === 'main'
        ? '最近 14 天使用较多的模型中只有 1 个可用，至少需要 2 个后自动生成'
        : (emptyReason || def.emptyReason),
    };
  }
  if (previouslyCallable) {
    return {
      status: 'unavailable',
      members: previousMembers,
      reason: unavailableReason || '最近的常用模型当前都不可用，保留上次快照并暂停自动路由',
    };
  }
  return { status: 'empty', members: [], reason: emptyReason || def.emptyReason };
}

function buildVariantMeta({ variant, status, reason, members, availableMembers, rules, generatedRules, classifier, totalRequests, preferences, computedAt, stale, lastError, name, description, defaults, priority }) {
  return {
    version: AUTO_META_VERSION,
    variant,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(defaults && typeof defaults === 'object' ? { defaults } : {}),
    ...(priority != null && Number.isFinite(Number(priority)) ? { priority: Number(priority) } : {}),
    status,
    reason,
    window_days: AUTO_WINDOW_DAYS,
    computed_at: computedAt,
    preferences,
    members,
    available_members: (availableMembers || []).map(m => ({
      model_id: m.model_id,
      name: m.name,
      provider_name: m.provider_name,
      requests: m.requests,
      tokens: m.tokens,
      last_used: m.last_used,
    })),
    rules,
    generated_rules: generatedRules,
    classifier,
    total_requests: totalRequests,
    ...(stale ? { stale: true } : {}),
    ...(lastError ? { last_error: lastError } : {}),
  };
}

function buildVariantActions({ status, members, preferences, rules, classifier }) {
  const routeMembersForConfig = status === 'ready' || status === 'degraded' || status === 'unavailable'
    ? members
    : [];
  if (!routeMembersForConfig.length) return [];
  const usableRules = status === 'ready' || status === 'degraded';
  return [buildAutoRouteConfig({
    members: routeMembersForConfig,
    preferences,
    rules: usableRules ? rules : [],
    classifier: usableRules ? classifier : '',
  })];
}

function variantTrigger(variant, status, meta = null) {
  if (status !== 'ready' && status !== 'degraded' && status !== 'unavailable') return null;
  const def = variantDef(variant, meta);
  return { name: (meta && meta.name) || def.name, description: (meta && meta.description) || def.description };
}

function normalizeTemplateRules(rawRules, members, fallbackClassifier) {
  const memberIds = (members || []).map(m => m.model_id);
  const rules = [];
  for (const raw of rawRules || []) {
    if (!raw || !raw.use) continue;
    const normalized = normalizeRule(raw, memberIds);
    if (!normalized.error) rules.push(normalized.rule);
  }
  return { rules, classifier: rules.some(r => r.intent) ? String(fallbackClassifier || '') : '' };
}

/**
 * 刷新系统自动组并落库；返回聚合状态（顶层字段指向主组合，groups/variants 包含全部变体）。
 * @param {object} db
 * @param {number} userId
 * @param {{force?: boolean, now?: Date}} options
 */
async function refreshAutoGroup(db, userId, { force = false, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const rows = await loadAutoRows(db, userId);
  const mainRow = rows.get('main') || null;
  const mainMeta = rowMeta(mainRow);
  const allRowsPresent = AUTO_VARIANTS.every(def => rows.has(def.variant));

  if (!force && mainRow && mainRow.enabled !== false && allRowsPresent
      && Number(mainMeta.version) === AUTO_META_VERSION && isFresh(mainMeta, nowMs)) {
    return getAutoGroupState(db, userId, { refresh: false, now });
  }

  if (mainRow && mainRow.enabled === false) {
    const groups = [];
    for (const def of AUTO_VARIANTS) {
      const existing = rows.get(def.variant) || null;
      const existingMeta = rowMeta(existing);
      const preferences = normalizePreferences(existingMeta.preferences, def.defaults);
      const meta = {
        ...existingMeta,
        variant: def.variant,
        status: 'disabled',
        preferences,
        computed_at: existingMeta.computed_at || now.toISOString(),
        window_days: existingMeta.window_days || AUTO_WINDOW_DAYS,
      };
      await saveAutoShortcut(db, userId, { variant: def.variant, enabled: false, actions: [], autoMeta: meta, trigger: null, now });
      groups.push(stateFromMeta(meta, { ...(existing || {}), enabled: false }, { userId, variant: def.variant }));
    }
    for (const [variant, row] of rows) {
      if (!isDynamicVariantKind(variant) || !row) continue;
      const meta = { ...rowMeta(row), variant, status: 'disabled' };
      await saveAutoShortcut(db, userId, { variant, enabled: false, actions: [], autoMeta: meta, trigger: null, now });
    }
    return aggregateState(userId, groups);
  }

  let usage;
  try {
    usage = await loadRecentModelUsage(db, userId, { days: AUTO_WINDOW_DAYS, now });
  } catch (error) {
    // 计算失败保留各变体上一份快照，记录 stale 供界面/排障
    const groups = [];
    for (const def of AUTO_VARIANTS) {
      const existing = rows.get(def.variant) || null;
      const existingMeta = rowMeta(existing);
      const preferences = normalizePreferences(existingMeta.preferences, def.defaults);
      const previousMembers = Array.isArray(existingMeta.members) ? existingMeta.members : [];
      const lastError = String(error.message || error).slice(0, 500);
      const previous = existing && previousMembers.length
        ? {
          ...existingMeta,
          variant: def.variant,
          status: existingMeta.status === 'disabled' ? 'disabled' : existingMeta.status,
          preferences,
          stale: true,
          last_error: lastError,
        }
        : {
          variant: def.variant,
          status: 'empty',
          reason: '用量读取失败，稍后自动重试',
          preferences,
          stale: true,
          last_error: lastError,
          window_days: AUTO_WINDOW_DAYS,
        };
      const existingActions = existing ? (parseJsonObject(existing.config).actions || []) : [];
      await saveAutoShortcut(db, userId, {
        variant: def.variant,
        enabled: existing ? existing.enabled !== false : true,
        actions: existingActions,
        autoMeta: previous,
        trigger: existing && previousMembers.length ? variantTrigger(def.variant, previous.status) : null,
        now,
      });
      groups.push(stateFromMeta(previous, existing || { enabled: true }, { userId, variant: def.variant }));
    }
    for (const [variant, row] of rows) {
      if (!isDynamicVariantKind(variant) || !row || row.enabled === false) continue;
      groups.push(stateFromMeta(rowMeta(row), row, { userId, variant }));
    }
    return aggregateState(userId, groups);
  }

  const [catalogResult, hiddenIds] = await Promise.all([
    loadUserCatalog(db, userId).catch(() => ({ catalog: [], models: [], providers: [] })),
    loadHiddenModelIds(db, userId),
  ]);
  const catalog = (catalogResult.catalog || []).map(item => ({
    ...item,
    name: (catalogResult.models || []).find(m => m.id === item.id)?.name || item.name || item.model || item.id,
  }));
  const recentCombos = await resolveRecentCombos(db, userId, usage.combos, { catalog, hiddenModelIds: hiddenIds });
  const attributedRows = [...usage.models, ...comboAttributionRows(recentCombos)];
  const ranked = rankUsageCandidates({ usageRows: attributedRows, catalog, hiddenModelIds: hiddenIds, topN: AUTO_TOP_N });
  const comboRanked = rankComboCandidates({ combos: recentCombos, catalog, hiddenModelIds: hiddenIds, topN: AUTO_TOP_N });
  const variantPool = ranked.all_candidates.slice(0, AUTO_VARIANT_TOP_N);

  const builders = {
    main: () => ({
      ...variantStatusResult({ variant: 'main', candidates: ranked.candidates, limit: AUTO_TOP_N, existingMeta: rowMeta(rows.get('main')), emptyReason: variantDef('main').emptyReason }),
      availableMembers: ranked.candidates,
      totalRequests: ranked.total_requests,
    }),
    fast: () => ({
      ...variantStatusResult({ variant: 'fast', candidates: variantPool, limit: AUTO_VARIANT_TOP_N, existingMeta: rowMeta(rows.get('fast')) }),
      availableMembers: variantPool,
      totalRequests: ranked.total_requests,
    }),
    thrifty: () => {
      const ordered = rankThriftyCandidates(variantPool);
      return {
        ...variantStatusResult({ variant: 'thrifty', candidates: ordered, limit: AUTO_VARIANT_TOP_N, existingMeta: rowMeta(rows.get('thrifty')) }),
        availableMembers: ordered,
        totalRequests: ranked.total_requests,
      };
    },
    combo: () => ({
      ...variantStatusResult({
        variant: 'combo',
        candidates: comboRanked.candidates,
        limit: AUTO_TOP_N,
        existingMeta: rowMeta(rows.get('combo')),
        emptyReason: recentCombos.length
          ? '最近使用的组合展开后可用成员不足 2 个，暂不生成'
          : variantDef('combo').emptyReason,
        unavailableReason: '最近使用的组合当前都不可用，保留上次快照并暂停自动路由',
      }),
      availableMembers: comboRanked.candidates,
      totalRequests: comboRanked.total_requests,
    }),
  };

  const built = [];
  for (const def of AUTO_VARIANTS) {
    const existing = rows.get(def.variant) || null;
    const existingMeta = rowMeta(existing);
    const preferences = normalizePreferences(existingMeta.preferences, def.defaults);
    const result = builders[def.variant]();
    const usableForRules = result.status === 'ready' || result.status === 'degraded';
    let derived = { rules: [], classifier: '' };
    if (usableForRules && preferences.rules_enabled) {
      if (def.variant === 'thrifty') derived = deriveThriftyRules(result.members, catalog);
      else derived = deriveAutoRules(result.members, catalog);
    }
    const meta = buildVariantMeta({
      variant: def.variant,
      status: result.status,
      reason: result.reason,
      members: result.members,
      availableMembers: result.availableMembers,
      rules: derived.rules,
      generatedRules: derived.rules,
      classifier: derived.classifier,
      totalRequests: result.totalRequests,
      preferences,
      computedAt: now.toISOString(),
    });
    built.push({ def, meta, preferences });
  }

  const hiddenSet = hiddenIds instanceof Set ? hiddenIds : new Set(hiddenIds || []);
  const tplGroups = computeTemplateAutoGroups(catalog, attributedRows);
  const mergeGroups = computeMergedModelGroups({ catalog, usageRows: attributedRows, hiddenModelIds: hiddenSet });
  const dynamicBuilt = [];
  for (const g of [...tplGroups, ...mergeGroups]) {
    const existingMeta = rowMeta(rows.get(g.variant));
    const preferences = normalizePreferences(existingMeta.preferences, g.defaults);
    const members = attachWeights(g.candidates);
    let rules = [];
    let classifier = '';
    if (preferences.rules_enabled) {
      if (g.useTemplateRules) {
        const normalized = normalizeTemplateRules(g.rules, members, g.classifier);
        rules = normalized.rules;
        classifier = normalized.classifier;
      } else {
        const derived = deriveAutoRules(members, catalog);
        rules = derived.rules;
        classifier = derived.classifier;
      }
    }
    const meta = buildVariantMeta({
      variant: g.variant,
      status: 'ready',
      reason: '',
      members,
      availableMembers: g.availableCandidates || g.candidates,
      rules,
      generatedRules: rules,
      classifier,
      totalRequests: g.totalRequests,
      preferences,
      computedAt: now.toISOString(),
      name: g.name,
      description: g.description,
      defaults: g.defaults,
      priority: g.priority,
    });
    dynamicBuilt.push({ def: variantDef(g.variant, meta), meta, preferences });
  }
  const allBuilt = [...built, ...dynamicBuilt];
  const activeVariants = new Set(allBuilt.map(item => item.meta.variant));

  const allMemberIds = [...new Set(allBuilt.flatMap(item => (item.meta.members || []).map(m => m.model_id)))];
  const signals = await loadQuotaSignals(db, allMemberIds, nowMs).catch(() => new Map());

  const groups = [];
  for (const { def, meta, preferences } of allBuilt) {
    const memberIds = (meta.members || []).map(m => m.model_id);
    meta.quota = quotaStateForMembers(memberIds, signals);
    const actions = buildVariantActions({
      status: meta.status,
      members: meta.members,
      preferences,
      rules: meta.rules,
      classifier: meta.classifier,
    });
    await saveAutoShortcut(db, userId, {
      variant: def.variant,
      enabled: true,
      actions,
      autoMeta: meta,
      trigger: variantTrigger(def.variant, meta.status, meta),
      now,
    });
    const state = stateFromMeta(meta, { enabled: true }, { userId, variant: def.variant });
    state.quota = meta.quota;
    groups.push(state);
  }
  for (const [variant, row] of rows) {
    if (!isDynamicVariantKind(variant) || activeVariants.has(variant)) continue;
    await db.query("DELETE FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [row.id]).catch(() => {});
    await db.query('UPDATE shortcuts SET enabled = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2', [row.id, userId]).catch(() => {});
  }
  return aggregateState(userId, groups);
}

async function getAutoGroupState(db, userId, { refresh = true, force = false, now = new Date() } = {}) {
  if (refresh) return refreshAutoGroup(db, userId, { force, now });
  const rows = await loadAutoRows(db, userId);
  const groups = [];
  const allMemberIds = [];
  for (const def of AUTO_VARIANTS) {
    const row = rows.get(def.variant) || null;
    const meta = rowMeta(row);
    if (!row) {
      groups.push(emptyState(userId, def.defaults, def.emptyReason, def.variant));
      continue;
    }
    const state = stateFromMeta(meta, row, { userId, variant: def.variant });
    if (state.enabled) allMemberIds.push(...(meta.members || []).map(m => m.model_id));
    groups.push(state);
  }
  const dynamicEntries = [];
  for (const [variant, row] of rows) {
    if (!isDynamicVariantKind(variant) || !row || row.enabled === false) continue;
    const meta = rowMeta(row);
    if (!meta.name) continue;
    dynamicEntries.push({ variant, row, meta, priority: Number(meta.priority) || 999 });
  }
  dynamicEntries.sort((a, b) => a.priority - b.priority || a.variant.localeCompare(b.variant));
  for (const item of dynamicEntries) {
    const state = stateFromMeta(item.meta, item.row, { userId, variant: item.variant });
    if (state.enabled) allMemberIds.push(...(item.meta.members || []).map(m => m.model_id));
    groups.push(state);
  }
  if (allMemberIds.length) {
    const signals = await loadQuotaSignals(db, [...new Set(allMemberIds)], now.getTime()).catch(() => new Map());
    for (const group of groups) {
      if (!group.enabled) continue;
      const ids = (group.members || []).map(m => m.model_id);
      group.quota = { ...group.quota, ...quotaStateForMembers(ids, signals) };
    }
  }
  return aggregateState(userId, groups);
}

async function updateAutoPreferences(db, userId, patch = {}, { now = new Date(), variant = 'main' } = {}) {
  const kind = normalizeVariant(patch.variant || variant);
  const existing = await loadAutoRow(db, userId, kind);
  const existingMeta = rowMeta(existing);
  const def = variantDef(kind, existingMeta);
  const preferences = normalizePreferences({
    ...normalizePreferences(existingMeta.preferences, def.defaults),
    ...(patch.strategy !== undefined ? { strategy: patch.strategy } : {}),
    ...(patch.rules_enabled !== undefined ? { rules_enabled: patch.rules_enabled !== false } : {}),
    ...(patch.stays !== undefined ? { stays: patch.stays !== false } : {}),
  }, def.defaults);

  if (patch.enabled === false) {
    const groups = [];
    const rows = await loadAutoRows(db, userId);
    for (const item of AUTO_VARIANTS) {
      const row = rows.get(item.variant) || null;
      const meta = rowMeta(row);
      const prefs = item.variant === kind ? preferences : normalizePreferences(meta.preferences, item.defaults);
      const nextMeta = {
        ...meta,
        variant: item.variant,
        status: 'disabled',
        preferences: prefs,
        computed_at: meta.computed_at || now.toISOString(),
        window_days: meta.window_days || AUTO_WINDOW_DAYS,
      };
      await saveAutoShortcut(db, userId, { variant: item.variant, enabled: false, actions: [], autoMeta: nextMeta, trigger: null, now });
      groups.push(stateFromMeta(nextMeta, { ...(row || {}), enabled: false }, { userId, variant: item.variant }));
    }
    for (const [variant, row] of rows) {
      if (!isDynamicVariantKind(variant) || !row || row.enabled === false) continue;
      const meta = rowMeta(row);
      await saveAutoShortcut(db, userId, {
        variant, enabled: false, actions: [],
        autoMeta: { ...meta, variant, status: 'disabled', computed_at: meta.computed_at || now.toISOString() },
        trigger: null, now,
      });
    }
    return aggregateState(userId, groups);
  }

  if (patch.enabled === true) {
    const mainRow = await loadAutoRow(db, userId, 'main');
    const wasDisabled = mainRow?.enabled === false;
    const meta = {
      ...rowMeta(mainRow),
      variant: 'main',
      preferences: kind === 'main' ? preferences : normalizePreferences(rowMeta(mainRow).preferences, variantDef('main').defaults),
      status: rowMeta(mainRow).status === 'disabled' || wasDisabled ? 'empty' : rowMeta(mainRow).status,
      reason: wasDisabled ? '' : (rowMeta(mainRow).reason || ''),
    };
    await saveAutoShortcut(db, userId, { variant: 'main', enabled: true, actions: [], autoMeta: meta, trigger: null, now });
    if (kind !== 'main') {
      const variantRow = await loadAutoRow(db, userId, kind);
      if (variantRow) {
        await db.query(
          'UPDATE shortcuts SET auto_meta = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $3',
          [rowShortcutId(userId, kind), JSON.stringify({ ...rowMeta(variantRow), variant: kind, preferences }), userId]
        ).catch(() => {});
      } else if (!isDynamicVariantKind(kind)) {
        await saveAutoShortcut(db, userId, {
          variant: kind,
          enabled: true,
          actions: [],
          autoMeta: {
            variant: kind, status: 'empty', reason: def.emptyReason, preferences,
            members: [], available_members: [], window_days: AUTO_WINDOW_DAYS,
          },
          trigger: null,
          now,
        });
      }
    }
    return refreshAutoGroup(db, userId, { force: true, now });
  }

  if (existing) {
    // 策略/规则/会话保持偏好写入对应变体 meta，再由 refresh 生成对应 route 配置
    const nextMeta = { ...existingMeta, variant: kind, preferences };
    await db.query(
      'UPDATE shortcuts SET auto_meta = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $3',
      [rowShortcutId(userId, kind), JSON.stringify(nextMeta), userId]
    ).catch(() => {});
  } else {
    // 变体尚未落库时先保存空态偏好，确保 refresh 读取到用户选择
    const meta = {
      variant: kind,
      status: 'empty',
      reason: def.emptyReason,
      preferences,
      members: [],
      available_members: [],
      window_days: AUTO_WINDOW_DAYS,
    };
    await saveAutoShortcut(db, userId, { variant: kind, enabled: true, actions: [], autoMeta: meta, trigger: null, now });
  }
  return refreshAutoGroup(db, userId, { force: true, now });
}

async function copyAutoGroup(db, userId, { now = new Date(), variant = 'main' } = {}) {
  const kind = normalizeVariant(variant);
  const def = variantDef(kind);
  const state = await getAutoGroupState(db, userId, { refresh: false, now });
  const target = state.variants?.[kind] || state;
  const members = (target.members && target.members.length ? target.members : (target.snapshot_members || []))
    .filter(m => m && m.model_id);
  if (!members.length) return { status: 400, error: '自动组合暂无可复制的成员' };
  const baseId = `auto-copy-${userId}-${now.getTime().toString(36)}`;
  let id = baseId;
  let suffix = 2;
  // 仅在极端并发下防碰撞
  for (;;) {
    const exists = await db.query('SELECT 1 FROM shortcuts WHERE id = $1 LIMIT 1', [id]).catch(() => ({ rows: [] }));
    if (!exists.rows?.length) break;
    id = `${baseId}-${suffix++}`;
  }
  const label = target.name || def.name;
  const nameBase = kind === 'main' ? '自动组合（副本）' : `${label}（副本）`;
  let name = nameBase;
  let nameSuffix = 2;
  for (;;) {
    const taken = await db.query('SELECT 1 FROM shortcuts WHERE user_id = $1 AND name = $2 LIMIT 1', [userId, name]).catch(() => ({ rows: [] }));
    if (!taken.rows?.length) break;
    name = `${nameBase} ${nameSuffix++}`;
  }
  const prefs = target.preferences || def.defaults;
  const route = buildAutoRouteConfig({
    members, preferences: prefs, rules: target.rules || [], classifier: target.classifier || '',
  });
  const config = shortcutConfig([route]);
  const triggerId = `copy-vm-${userId}-${now.getTime().toString(36)}`;
  await db.query(
    `INSERT INTO shortcuts (id, user_id, name, description, icon, enabled, config, draft, managed_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6::jsonb, FALSE, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [id, userId, name, `从${label}复制，可自由编辑`, 'flash-20-regular', JSON.stringify(config)]
  );
  await db.query(
    `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config)
     VALUES ($1, $2, 'virtual_model', TRUE, $3::jsonb)`,
    [triggerId, id, JSON.stringify({ name, description: `从${label}复制`, icon: 'flash-20-regular' })]
  );
  return { status: 200, id, ref: `virtual/${id}`, name, members, variant: kind };
}

module.exports = {
  AUTO_WINDOW_DAYS,
  AUTO_TOP_N,
  AUTO_VARIANT_TOP_N,
  AUTO_MIN_MEMBERS,
  AUTO_REFRESH_MS,
  AUTO_SHORTCUT_NAME,
  AUTO_DESCRIPTION,
  AUTO_STRATEGIES,
  AUTO_VARIANTS,
  AUTO_VARIANT_KINDS,
  AUTO_META_VERSION,
  DEFAULT_PREFERENCES,
  isValidAutoVariant,
  isDynamicVariantKind,
  sameModelKey,
  computeTemplateAutoGroups,
  computeMergedModelGroups,
  autoShortcutId,
  isAutoShortcutId,
  autoVariantOfId,
  normalizeVariant,
  variantDef,
  normalizePreferences,
  mergeUsageRows,
  rankUsageCandidates,
  rankThriftyCandidates,
  rankComboCandidates,
  comboAttributionRows,
  resolveRecentCombos,
  attachWeights,
  deriveAutoRules,
  deriveThriftyRules,
  buildAutoRouteConfig,
  loadRecentModelUsage,
  loadRecentComboUsage,
  refreshAutoGroup,
  getAutoGroupState,
  updateAutoPreferences,
  copyAutoGroup,
  loadQuotaSignals,
};
