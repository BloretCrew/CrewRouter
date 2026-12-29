'use strict';

// 自动系统：按用户最近用量选取 Top 模型，生成系统托管快捷指令（virtual/<auto-userId>）。
// 计算函数保持纯函数，I/O 集中在 refresh/get/update 服务中，便于测试。

const { loadUserCatalog } = require('./shortcut-route-engine');
const { NON_CHAT_RE } = require('./shortcut-route-templates');
const { normalizeRule } = require('./shortcut-route-rules');
const { INTENT_HARD, INTENT_EASY, strongest } = require('./shortcut-route-templates');
const { loadQuotaSignals, QUOTA_ROUTINGS } = require('./auto-quota');

const AUTO_WINDOW_DAYS = 14;
const AUTO_TOP_N = 3;
const AUTO_MIN_MEMBERS = 2;
const AUTO_REFRESH_MS = 60 * 60 * 1000;
const AUTO_SHORTCUT_NAME = '自动组合';
const AUTO_DESCRIPTION = '根据最近 14 天使用较多的模型自动合并';
const AUTO_TRIGGER_ID_PREFIX = 'auto-vm-';
const AUTO_STRATEGIES = Object.freeze(['order', 'weighted', 'rotate', 'fastest', ...QUOTA_ROUTINGS]);
const DEFAULT_PREFERENCES = Object.freeze({ strategy: 'weighted', rules_enabled: true, stays: true });

function autoShortcutId(userId) {
  return `auto-${Number(userId)}`;
}

function isAutoShortcutId(id) {
  return /^auto-\d+$/.test(String(id || ''));
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return {}; }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizePreferences(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const strategy = AUTO_STRATEGIES.includes(String(input.strategy || '').toLowerCase())
    ? String(input.strategy).toLowerCase()
    : DEFAULT_PREFERENCES.strategy;
  return {
    strategy,
    rules_enabled: input.rules_enabled !== false,
    stays: input.stays !== false,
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

function rowShortcutId(userId) {
  return autoShortcutId(userId);
}

async function loadAutoRow(db, userId) {
  try {
    const r = await db.query(
      `SELECT id, user_id, name, description, icon, enabled, config, managed_by, auto_meta, draft
         FROM shortcuts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [rowShortcutId(userId), userId]
    );
    return r.rows[0] || null;
  } catch (_) {
    return null;
  }
}

async function saveAutoShortcut(db, userId, { enabled, actions, autoMeta, trigger, now }) {
  const id = rowShortcutId(userId);
  const config = shortcutConfig(actions);
  const meta = autoMeta && typeof autoMeta === 'object' ? autoMeta : {};
  const name = AUTO_SHORTCUT_NAME;
  const description = String(meta.reason || AUTO_DESCRIPTION).slice(0, 2000);
  const icon = 'flash-20-regular';
  try {
    await db.query(
      `INSERT INTO shortcuts (id, user_id, name, description, icon, enabled, config, draft, managed_by, auto_meta, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, FALSE, 'auto_system', $8::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description, icon = EXCLUDED.icon,
         enabled = EXCLUDED.enabled, config = EXCLUDED.config, managed_by = 'auto_system',
         auto_meta = EXCLUDED.auto_meta, updated_at = CURRENT_TIMESTAMP`,
      [id, userId, name, description, icon, enabled !== false, JSON.stringify(config), JSON.stringify(meta)]
    );
  } catch (_) {
    return { id, saved: false };
  }
  const triggerId = `${AUTO_TRIGGER_ID_PREFIX}${userId}`;
  try {
    await db.query('DELETE FROM shortcut_triggers WHERE shortcut_id = $1 AND type = $2 AND id <> $3', [id, 'virtual_model', triggerId]);
    if (trigger) {
      await db.query(
        `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config, created_at, updated_at)
         VALUES ($1, $2, 'virtual_model', TRUE, $3::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO UPDATE SET enabled = TRUE, config = EXCLUDED.config, updated_at = CURRENT_TIMESTAMP`,
        [triggerId, id, JSON.stringify({
          name: AUTO_SHORTCUT_NAME,
          description: AUTO_DESCRIPTION,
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

/** 读取最近用量：优先明细，按天用日聚合补齐明细缺失的日期。 */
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
  return mergeUsageRows(rows);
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
  const prefs = normalizePreferences(meta.preferences);
  const status = row?.enabled === false ? 'disabled' : (meta.status || (meta.members?.length ? 'ready' : 'empty'));
  const members = Array.isArray(meta.members) ? meta.members : [];
  return {
    id: autoShortcutId(extra.userId),
    ref: `virtual/${autoShortcutId(extra.userId)}`,
    name: AUTO_SHORTCUT_NAME,
    description: meta.reason || AUTO_DESCRIPTION,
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

function emptyState(userId, prefs, reason = '') {
  return stateFromMeta({
    status: 'empty', reason: reason || '最近 14 天使用较多的模型达到 2 个后自动生成',
    preferences: normalizePreferences(prefs), members: [], available_members: [],
    window_days: AUTO_WINDOW_DAYS,
  }, null, { userId });
}

function isFresh(meta, now = Date.now()) {
  const t = meta?.computed_at ? new Date(meta.computed_at).getTime() : 0;
  return Number.isFinite(t) && t > 0 && now - t < AUTO_REFRESH_MS;
}

/**
 * 刷新系统自动组并落库；返回完整状态。
 * @param {object} db
 * @param {number} userId
 * @param {{force?: boolean, now?: Date}} options
 */
async function refreshAutoGroup(db, userId, { force = false, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const existing = await loadAutoRow(db, userId);
  const existingMeta = rowMeta(existing);
  const preferences = normalizePreferences(existingMeta.preferences);
  if (!force && existing && existing.enabled !== false && isFresh(existingMeta, nowMs)) {
    return stateFromMeta(existingMeta, existing, { userId });
  }
  if (existing && existing.enabled === false) {
    const meta = {
      ...existingMeta,
      status: 'disabled',
      preferences,
      computed_at: existingMeta.computed_at || now.toISOString(),
      window_days: existingMeta.window_days || AUTO_WINDOW_DAYS,
    };
    await saveAutoShortcut(db, userId, { enabled: false, actions: [], autoMeta: meta, trigger: null, now });
    const signals = await loadQuotaSignals(db, (meta.members || []).map(m => m.model_id), nowMs).catch(() => new Map());
    const state = stateFromMeta(meta, { ...existing, enabled: false }, { userId });
    state.quota = { ...state.quota, ...quotaStateForMembers((meta.members || []).map(m => m.model_id), signals) };
    return state;
  }

  const previousMembers = Array.isArray(existingMeta.members) ? existingMeta.members : [];
  let usageRows;
  try {
    usageRows = await loadRecentModelUsage(db, userId, { days: AUTO_WINDOW_DAYS, now });
  } catch (error) {
    // 计算失败保留上一份快照，记录 stale 供界面/排障
    const previous = existing && previousMembers.length
      ? {
        ...existingMeta,
        status: existingMeta.status === 'disabled' ? 'disabled' : existingMeta.status,
        preferences,
        stale: true,
        last_error: String(error.message || error).slice(0, 500),
      }
      : {
        status: 'empty',
        reason: '用量读取失败，稍后自动重试',
        preferences,
        stale: true,
        last_error: String(error.message || error).slice(0, 500),
        window_days: AUTO_WINDOW_DAYS,
      };
    await saveAutoShortcut(db, userId, {
      enabled: existing ? existing.enabled !== false : true,
      actions: existing ? (parseJsonObject(existing.config).actions || []) : [],
      autoMeta: previous,
      trigger: existing && previousMembers.length ? { name: AUTO_SHORTCUT_NAME, description: AUTO_DESCRIPTION } : null,
      now,
    });
    return stateFromMeta(previous, existing || { enabled: true }, { userId });
  }
  const [catalogResult, hiddenIds] = await Promise.all([
    loadUserCatalog(db, userId).catch(() => ({ catalog: [], models: [], providers: [] })),
    loadHiddenModelIds(db, userId),
  ]);
  const catalog = (catalogResult.catalog || []).map(item => ({
    ...item,
    name: (catalogResult.models || []).find(m => m.id === item.id)?.name || item.name || item.model || item.id,
  }));
  const ranked = rankUsageCandidates({ usageRows, catalog, hiddenModelIds: hiddenIds, topN: AUTO_TOP_N });
  const previouslyCallable = ['ready', 'degraded', 'unavailable'].includes(existingMeta.status) && previousMembers.length > 0;
  let status;
  let members;
  let reason = '';
  let availableMembers = ranked.candidates;

  if (ranked.candidates.length >= AUTO_MIN_MEMBERS) {
    status = 'ready';
    members = attachWeights(ranked.candidates.slice(0, AUTO_TOP_N));
  } else if (ranked.candidates.length === 1 && previouslyCallable) {
    status = 'degraded';
    members = attachWeights(ranked.candidates);
    reason = '当前仅剩 1 个可用常用模型，已降级为单成员';
  } else if (ranked.candidates.length === 1) {
    status = 'empty';
    members = [];
    reason = '最近 14 天使用较多的模型中只有 1 个可用，至少需要 2 个后自动生成';
  } else if (previouslyCallable) {
    status = 'unavailable';
    members = previousMembers;
    reason = '最近的常用模型当前都不可用，保留上次快照并暂停自动路由';
  } else {
    status = 'empty';
    members = [];
    reason = '最近 14 天使用较多的模型达到 2 个后自动生成';
  }

  const usableForRules = status === 'ready' || status === 'degraded';
  const memberIds = members.map(m => m.model_id);
  const derived = usableForRules && preferences.rules_enabled
    ? deriveAutoRules(members, catalog)
    : { rules: [], classifier: '' };
  const rules = derived.rules;
  const classifier = derived.classifier;
  const routeMembersForConfig = status === 'ready' || status === 'degraded' || status === 'unavailable'
    ? members
    : [];
  const actions = routeMembersForConfig.length
    ? [buildAutoRouteConfig({
      members: routeMembersForConfig,
      preferences,
      rules: status === 'ready' || status === 'degraded' ? rules : [],
      classifier: status === 'ready' || status === 'degraded' ? classifier : '',
    })]
    : [];
  const trigger = (status === 'ready' || status === 'degraded' || status === 'unavailable')
    ? { name: AUTO_SHORTCUT_NAME, description: AUTO_DESCRIPTION }
    : null;
  const signals = await loadQuotaSignals(db, memberIds, nowMs).catch(() => new Map());
  const quota = quotaStateForMembers(memberIds, signals);
  const meta = {
    version: 1,
    status,
    reason,
    window_days: AUTO_WINDOW_DAYS,
    computed_at: now.toISOString(),
    preferences,
    members,
    available_members: availableMembers.map(m => ({
      model_id: m.model_id, name: m.name, provider_name: m.provider_name,
      requests: m.requests, tokens: m.tokens, last_used: m.last_used,
    })),
    rules,
    generated_rules: derived.rules,
    classifier,
    total_requests: ranked.total_requests,
    quota,
  };
  await saveAutoShortcut(db, userId, { enabled: true, actions, autoMeta: meta, trigger, now });
  const state = stateFromMeta(meta, { enabled: true }, { userId });
  state.quota = quota;
  return state;
}

async function getAutoGroupState(db, userId, { refresh = true, force = false, now = new Date() } = {}) {
  if (refresh) return refreshAutoGroup(db, userId, { force, now });
  const row = await loadAutoRow(db, userId);
  const meta = rowMeta(row);
  if (!row) return emptyState(userId, DEFAULT_PREFERENCES);
  const state = stateFromMeta(meta, row, { userId });
  if (state.enabled) {
    const signals = await loadQuotaSignals(db, (meta.members || []).map(m => m.model_id), now.getTime()).catch(() => new Map());
    state.quota = { ...state.quota, ...quotaStateForMembers((meta.members || []).map(m => m.model_id), signals) };
  }
  return state;
}

async function updateAutoPreferences(db, userId, patch = {}, { now = new Date() } = {}) {
  const existing = await loadAutoRow(db, userId);
  const existingMeta = rowMeta(existing);
  const preferences = normalizePreferences({
    ...normalizePreferences(existingMeta.preferences),
    ...(patch.strategy !== undefined ? { strategy: patch.strategy } : {}),
    ...(patch.rules_enabled !== undefined ? { rules_enabled: patch.rules_enabled !== false } : {}),
    ...(patch.stays !== undefined ? { stays: patch.stays !== false } : {}),
  });
  if (patch.enabled === false) {
    const meta = {
      ...existingMeta,
      status: 'disabled',
      preferences,
      computed_at: existingMeta.computed_at || now.toISOString(),
      window_days: existingMeta.window_days || AUTO_WINDOW_DAYS,
    };
    await saveAutoShortcut(db, userId, { enabled: false, actions: [], autoMeta: meta, trigger: null, now });
    return stateFromMeta(meta, { enabled: false }, { userId });
  }
  if (patch.enabled === true && existing?.enabled === false) {
    const meta = { ...existingMeta, preferences, status: existingMeta.status === 'disabled' ? 'empty' : existingMeta.status, reason: '' };
    await saveAutoShortcut(db, userId, { enabled: true, actions: [], autoMeta: meta, trigger: null, now });
    return refreshAutoGroup(db, userId, { force: true, now });
  }
  if (existing) {
    // 策略/规则/会话保持偏好写入 meta，再由 refresh 生成对应 route 配置
    const nextMeta = { ...existingMeta, preferences };
    await db.query(
      'UPDATE shortcuts SET auto_meta = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $3',
      [rowShortcutId(userId), JSON.stringify(nextMeta), userId]
    ).catch(() => {});
  }
  return refreshAutoGroup(db, userId, { force: true, now });
}

async function copyAutoGroup(db, userId, { now = new Date() } = {}) {
  const state = await getAutoGroupState(db, userId, { refresh: false, now });
  const members = (state.members && state.members.length ? state.members : (state.snapshot_members || []))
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
  const nameBase = '自动组合（副本）';
  let name = nameBase;
  let nameSuffix = 2;
  for (;;) {
    const taken = await db.query('SELECT 1 FROM shortcuts WHERE user_id = $1 AND name = $2 LIMIT 1', [userId, name]).catch(() => ({ rows: [] }));
    if (!taken.rows?.length) break;
    name = `${nameBase} ${nameSuffix++}`;
  }
  const prefs = state.preferences || DEFAULT_PREFERENCES;
  const route = buildAutoRouteConfig({
    members, preferences: prefs, rules: state.rules || [], classifier: state.classifier || '',
  });
  const config = shortcutConfig([route]);
  const triggerId = `copy-vm-${userId}-${now.getTime().toString(36)}`;
  await db.query(
    `INSERT INTO shortcuts (id, user_id, name, description, icon, enabled, config, draft, managed_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6::jsonb, FALSE, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [id, userId, name, '从自动组合复制，可自由编辑', 'flash-20-regular', JSON.stringify(config)]
  );
  await db.query(
    `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config)
     VALUES ($1, $2, 'virtual_model', TRUE, $3::jsonb)`,
    [triggerId, id, JSON.stringify({ name, description: '从自动组合复制', icon: 'flash-20-regular' })]
  );
  return { status: 200, id, ref: `virtual/${id}`, name, members };
}

module.exports = {
  AUTO_WINDOW_DAYS,
  AUTO_TOP_N,
  AUTO_MIN_MEMBERS,
  AUTO_REFRESH_MS,
  AUTO_SHORTCUT_NAME,
  AUTO_DESCRIPTION,
  AUTO_STRATEGIES,
  DEFAULT_PREFERENCES,
  autoShortcutId,
  isAutoShortcutId,
  normalizePreferences,
  mergeUsageRows,
  rankUsageCandidates,
  attachWeights,
  deriveAutoRules,
  buildAutoRouteConfig,
  loadRecentModelUsage,
  refreshAutoGroup,
  getAutoGroupState,
  updateAutoPreferences,
  copyAutoGroup,
  loadQuotaSignals,
};
