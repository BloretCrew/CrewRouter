'use strict';

// 路由组解析引擎：
// - 有效视图（模板跟随重算）与输入校验
// - 策略排序（order / fastest / rotate / weighted）
// - 请求规则上下文与匹配（第一条完整匹配）
// - 轮内锁定（同一用户轮次的工具回调请求保持同一首选成员）
// - 展开为有序模型队列（复用网关现有失败回退）

const crypto = require('crypto');
const { pool } = require('../models/database');
const {
  TEMPLATE_KINDS,
  TEMPLATE_NAMES,
  TEMPLATE_DESCS,
  makeTemplate,
  buildCatalog,
  bareModel,
} = require('./shortcut-route-templates');
const { matchRule, intentsOf, normalizeRule } = require('./shortcut-route-rules');
const Logger = require('../logger');

const VIRTUAL_PREFIX = 'virtual/';
const LEGACY_GROUP_PREFIX = 'group/';
const GROUP_PREFIX = VIRTUAL_PREFIX;
const ROUTINGS = Object.freeze(['order', 'fastest', 'rotate', 'weighted', 'smart', 'pace']);
const ROUTING_LABELS = Object.freeze({
  order: '顺序',
  fastest: '速度优先',
  rotate: '轮流使用',
  weighted: '按权重',
  smart: '套餐额度优先',
  pace: '消耗节奏优先',
});

function virtualModelRefName(id) {
  return `${VIRTUAL_PREFIX}${id}`;
}
function groupRefName(id) {
  return virtualModelRefName(id);
}

/** 从对外请求名解析组 id：'group/<id>' → '<id>'；不是组返回 ''。 */
function groupIdFromRef(ref) {
  const s = String(ref || '').trim();
  const low = s.toLowerCase();
  if (low.startsWith(VIRTUAL_PREFIX)) return s.slice(VIRTUAL_PREFIX.length).trim();
  if (low.startsWith(LEGACY_GROUP_PREFIX)) return s.slice(LEGACY_GROUP_PREFIX.length).trim();
  return '';
}

function slugify(name) {
  const s = String(name || '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s;
}

function sha1(v) {
  return crypto.createHash('sha1').update(String(v)).digest('hex').slice(0, 16);
}

/** 规范成员数组：支持 ['modelId'] 或 [{model_id, enabled, weight}]。 */
function normalizeMembersInput(input) {
  if (!Array.isArray(input)) return { error: '成员列表必须为数组' };
  const seen = new Set();
  const members = [];
  for (const item of input) {
    if (item == null) continue;
    const modelId = typeof item === 'string'
      ? item.trim()
      : String(item.model_id ?? item.modelId ?? '').trim();
    if (!modelId) continue;
    if (seen.has(modelId)) return { error: `成员重复: ${modelId}` };
    seen.add(modelId);
    const enabled = typeof item === 'object' && item.enabled === false ? false : true;
    const weightRaw = typeof item === 'object' ? Number(item.weight) : 1;
    const weight = Number.isFinite(weightRaw) && weightRaw >= 1 ? Math.floor(weightRaw) : 1;
    members.push({ model_id: modelId, enabled, weight });
  }
  if (members.length === 0) return { error: '路由组至少需要 1 个成员' };
  return { members };
}

/** 从 DB 行读路由组对象（规范形态）。 */
function groupFromRow(row) {
  if (!row) return null;
  let members = Array.isArray(row.members) ? row.members : [];
  members = members.map(m => (typeof m === 'string'
    ? { model_id: m, enabled: true, weight: 1 }
    : { model_id: String(m.model_id ?? m.modelId ?? (m || '')), enabled: m.enabled !== false, weight: Number(m.weight) >= 1 ? Math.floor(Number(m.weight)) : 1 }))
    .filter(m => m.model_id);
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name || '',
    note: row.note || '',
    enabled: row.enabled !== false,
    routing: row.routing || 'order',
    members,
    rules: Array.isArray(row.rules) ? row.rules : [],
    classifier: row.classifier_model_id || row.classifier || '',
    template: row.template || '',
    stays: row.stays === 'session' ? 'session' : 'off',
    rotateCursor: Number(row.rotate_cursor) || 0,
    updatedAt: row.updated_at ? new Date(row.updated_at) : null,
  };
}

/** 组的 picks 指纹：判定用户是否改动了模板挑选的成员/策略/规则/分类器。 */
function picksOf(group) {
  const members = (group.members || [])
    .filter(m => m.enabled !== false)
    .map(m => `${m.model_id}:${m.weight || 1}`);
  const rules = (group.rules || []).map(r => ({
    use: r.use || '',
    more: Array.isArray(r.more) ? r.more : [],
    useEffort: r.useEffort || '',
    compact: !!r.compact,
    images: !!r.images,
    effort: r.effort || '',
    tokens: Number(r.tokens) || 0,
    agents: Array.isArray(r.agents) ? r.agents : [],
    intent: r.intent || '',
    time: r.time || null,
  }));
  return JSON.stringify({
    members,
    routing: group.routing || 'order',
    rules,
    classifier: group.classifier || '',
  });
}

/** 模板跟随：按当前目录重算模板挑选；模板无法生成或为空时保留原挑选。 */
function followTemplate(group, catalog) {
  if (!group.template || !TEMPLATE_KINDS.includes(group.template)) return group;
  const t = makeTemplate(group.template, catalog || []);
  if (!t.group || !Array.isArray(t.group.members) || t.group.members.length === 0) return group;
  const members = t.group.members.map(id => ({ model_id: id, enabled: true, weight: 1 }));
  return {
    ...group,
    members,
    routing: t.group.routing || 'order',
    rules: t.group.rules || [],
    classifier: t.group.classifier || '',
  };
}

/** 解析用户可用的模型目录（models 行 + providers 行）。 */
async function loadUserCatalog(db, userId, { includeDisabled = false } = {}) {
  const rows = await db.query(
    `SELECT m.id, m.name, m.provider, m.upstream_model_id, m.enabled, m.series,
            m.input_price_per_1k_tokens, m.output_price_per_1k_tokens,
            m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
            m.release_date, m.reasoning, m.supports_images,
            p.id AS provider_row_id, p.name AS provider_name, p.enabled AS provider_enabled,
            p.billing_kind, p.models_dev_provider_id
       FROM models m
       JOIN providers p ON p.id = m.provider
       WHERE EXISTS (
         SELECT 1 FROM team_models tm
         JOIN user_teams ut ON ut.team_id = tm.team_id
         WHERE tm.model_id = m.id AND tm.enabled = TRUE AND ut.user_id = $1
       )
         AND (p.created_by IS NULL OR p.created_by = $1)
         ${includeDisabled ? '' : 'AND m.enabled = TRUE AND p.enabled = TRUE'}
       ORDER BY m.provider, m.name`,
    [userId]
  );
  const models = rows.rows.map(r => ({
    id: r.id,
    name: r.name,
    provider: r.provider,
    upstream_model_id: r.upstream_model_id || r.id,
    series: r.series || '',
    enabled: r.enabled,
    output_price_per_1k_tokens: r.output_price_per_1k_tokens,
    reference_output_price_per_1k_tokens: r.reference_output_price_per_1k_tokens,
    release_date: r.release_date,
    reasoning: r.reasoning,
    supports_images: r.supports_images,
    provider_row_id: r.provider_row_id,
    provider_name: r.provider_name,
    billing_kind: r.billing_kind,
  }));
  const providers = [];
  const seenProviders = new Set();
  for (const r of rows.rows) {
    if (seenProviders.has(r.provider_row_id)) continue;
    seenProviders.add(r.provider_row_id);
    providers.push({
      id: r.provider_row_id,
      name: r.provider_name,
      billing_kind: r.billing_kind,
      maker: !!(r.models_dev_provider_id && String(r.models_dev_provider_id).trim()),
    });
  }
  return { models, providers, catalog: buildCatalog(models, providers) };
}

/** 用户可用的模型 id → 详情（用于视图展示）。 */
function catalogMap(catalog) {
  const map = new Map();
  for (const c of catalog || []) map.set(c.id, c);
  return map;
}

/** 校验并规范化保存输入；返回 { group } 或 { error }。 */
function validateGroupInput(input, { catalog, existing } = {}) {
  if (!input || typeof input !== 'object') return { error: '路由组数据格式无效' };
  const name = String(input.name ?? '').trim();
  if (!name) return { error: '分组名称不能为空' };
  if (name.length > 255) return { error: '分组名称最多 255 个字符' };
  const note = String(input.note ?? '').trim().slice(0, 2000);
  const routing = String(input.routing || 'order').trim().toLowerCase();
  if (!ROUTINGS.includes(routing)) return { error: `路由方式必须是 ${ROUTINGS.join('/')} 之一` };
  const memRes = normalizeMembersInput(input.members);
  if (memRes.error) return { error: memRes.error };
  const members = memRes.members;
  const available = new Set((catalog || []).map(c => c.id));
  if (available.size > 0) {
    for (const m of members) {
      if (!available.has(m.model_id)) return { error: `成员不可用或不存在: ${m.model_id}` };
    }
  }
  const memberIds = members.map(m => m.model_id);
  const rules = [];
  if (input.rules !== undefined && !Array.isArray(input.rules)) return { error: '规则必须为数组' };
  for (const raw of input.rules || []) {
    const r = normalizeRule(raw, memberIds);
    if (r.error) return { error: r.error };
    rules.push(r.rule);
  }
  let classifier = String(input.classifier ?? input.classifier_model_id ?? '').trim();
  if (classifier) {
    const hasIntent = rules.some(r => r.intent);
    if (!hasIntent && input.classifier === undefined) classifier = '';
    else if (available.size > 0 && !available.has(classifier)) return { error: `分类器不可用或不存在: ${classifier}` };
  }
  const stays = String(input.stays || '').toLowerCase() === 'session' ? 'session' : 'off';
  return {
    group: {
      name,
      note,
      enabled: input.enabled === false ? false : true,
      routing,
      members,
      rules,
      classifier,
      template: String(input.template || existing?.template || '').trim(),
      stays,
    },
  };
}

/** 模板跟随保存：保持跟随仅当提交的 picks 与当前模板推导结果一致；改了就变手动。 */
function followsAfter(inputGroup, storedGroup, catalog) {
  const kind = String(inputGroup.template || storedGroup?.template || '').trim();
  if (!kind || !TEMPLATE_KINDS.includes(kind)) return '';
  const t = makeTemplate(kind, catalog || []);
  if (!t.group || !Array.isArray(t.group.members) || t.group.members.length === 0) {
    // 模板当前无法生成：保持原跟随（新组则视为失败由调用方处理）
    return storedGroup?.template === kind ? kind : '';
  }
  const expected = {
    name: storedGroup?.name || t.name,
    routing: t.group.routing || 'order',
    members: t.group.members.map(id => ({ model_id: id, enabled: true, weight: 1 })),
    rules: t.group.rules || [],
    classifier: t.group.classifier || '',
  };
  if (picksOf(inputGroup) === picksOf(expected)) return kind;
  return '';
}

// ---------------- 策略 ----------------

// rotate / fastest 的运行时游标（进程内，DB 仅为 rotate 提供种子）
const rotateState = new Map(); // groupId → cursor
const probeState = new Map(); // groupId → { n, turns }

function resetStrategyState() {
  rotateState.clear();
  probeState.clear();
}

function parseStateKey(stateKey) {
  const raw = String(stateKey || '');
  const i = raw.indexOf(':');
  return i > 0 ? { shortcutId: raw.slice(0, i), actionId: raw.slice(i + 1) || 'route' } : { shortcutId: raw, actionId: 'route' };
}

async function nextRotateCursor(db, stateKey, size) {
  if (size <= 0) return 0;
  const { shortcutId, actionId } = parseStateKey(stateKey);
  let cur = rotateState.get(stateKey);
  if (cur === undefined) {
    try {
      const r = await db.query(
        `SELECT (value #>> '{}')::int AS cursor FROM shortcut_runtime_state
          WHERE shortcut_id = $1 AND action_id = $2 AND key = 'rotate_cursor'`,
        [shortcutId, actionId]
      );
      cur = Number(r.rows[0]?.cursor) || 0;
      if (r.rows[0]) cur += 1;
    } catch (_) {
      cur = 0;
    }
  } else {
    cur = cur + 1;
  }
  if (cur % 100 === 0) {
    try {
      db.query(
        `INSERT INTO shortcut_runtime_state (shortcut_id, action_id, key, value, updated_at)
         VALUES ($1, $2, 'rotate_cursor', $3::jsonb, NOW())
         ON CONFLICT (shortcut_id, action_id, key) DO UPDATE SET value = $3::jsonb, updated_at = NOW()`,
        [shortcutId, actionId, JSON.stringify(cur)]
      ).catch(() => {});
    } catch (_) {}
  }
  rotateState.set(stateKey, cur);
  return cur % size;
}

/** 从 usage_records 取最近速度（1 小时窗口）：按模型 id 的平均 ttft 与输出速度。 */
async function loadRecentSpeeds(db, modelIds) {
  const map = new Map();
  if (!modelIds || modelIds.length === 0) return map;
  try {
    const { rows } = await db.query(
      `SELECT model_id,
              AVG(ttft_ms) FILTER (WHERE ttft_ms > 0) AS ttft,
              AVG(output_tps) FILTER (WHERE output_tps > 0) AS tps
         FROM usage_records
        WHERE model_id = ANY($1::text[])
          AND created_at > NOW() - INTERVAL '1 hour'
          AND request_type IN ('chat', 'anthropic')
        GROUP BY model_id`,
      [modelIds]
    );
    for (const r of rows) {
      const ttft = Number(r.ttft) || 0;
      const tps = Number(r.tps) || 0;
      if (ttft > 0 || tps > 0) map.set(r.model_id, { ttft, tps });
    }
  } catch (error) {
    Logger.warn(`[Shortcut] 读取近期速度失败: ${error.message}`);
  }
  return map;
}

/** 估算到达参考回复（200 tokens）所需毫秒；无数据返回 0。 */
function estimateSpeedMs(speed) {
  if (!speed) return 0;
  const ttft = speed.ttft > 0 ? speed.ttft : 1000;
  const tps = speed.tps > 0 ? speed.tps : 50;
  return ttft + (200 / tps) * 1000;
}

/**
 * 按策略排列可用成员（成员已过滤为启用且可用的 model id 列表）。
 * @returns {Promise<string[]>}
 */
async function orderMembers(group, modelIds, { db = pool, speeds, dryRun = false, signals, rng } = {}) {
  const routing = group.routing || 'order';
  const ids = modelIds.slice();
  if (ids.length <= 1) return ids;
  const stateKey = group.stateKey || String(group.id || 'route');

  const weightedOrder = () => {
    // 按权重选首位（当前权重分布决定），其余保持顺序
    const weights = ids.map(id => {
      const m = (group.members || []).find(x => x.model_id === id);
      return Math.max(1, Number(m?.weight) || 1);
    });
    const total = weights.reduce((a, b) => a + b, 0);
    const random = typeof rng === 'function' ? rng() : Math.random();
    const r = random * total;
    let acc = 0;
    let pick = 0;
    for (let i = 0; i < weights.length; i++) {
      acc += weights[i];
      if (r < acc) { pick = i; break; }
    }
    if (pick === 0) return ids;
    return [ids[pick], ...ids.slice(0, pick), ...ids.slice(pick + 1)];
  };

  if (routing === 'smart' || routing === 'pace') {
    const quotaSignals = signals || await require('./auto-quota').loadQuotaSignals(db, ids);
    const ranked = require('./auto-quota').rankMembersByQuota({
      ids, members: group.members || [], signals: quotaSignals, mode: routing,
    });
    if (ranked) return ranked;
    return weightedOrder();
  }

  if (routing === 'rotate') {
    if (dryRun) return ids;
    const cursor = await nextRotateCursor(db, stateKey, ids.length);
    if (cursor === 0) return ids;
    return [...ids.slice(cursor), ...ids.slice(0, cursor)];
  }

  if (routing === 'weighted') {
    return weightedOrder();
  }

  if (routing === 'fastest') {
    const sp = speeds || await loadRecentSpeeds(db, ids);
    const measured = [];
    const unmeasured = [];
    ids.forEach((id, idx) => {
      const s = sp.get(id);
      if (s) measured.push({ id, ms: estimateSpeedMs(s), idx });
      else unmeasured.push({ id, idx });
    });
    // 先按估算耗时排序，再按“比当前档最快慢 10% 以内归同档”分档（档内保持原顺序）
    measured.sort((a, b) => (a.ms - b.ms) || (a.idx - b.idx));
    const grouped = [];
    let i = 0;
    while (i < measured.length) {
      const bandStart = measured[i].ms;
      const band = [];
      while (i < measured.length && measured[i].ms < bandStart * 1.1) {
        band.push(measured[i]);
        i += 1;
      }
      band.sort((a, b) => a.idx - b.idx);
      grouped.push(...band.map(x => x.id));
    }
    let ordered = grouped.concat(unmeasured.map(x => x.id));
    // 探针：每 5 次请求让一个未测速成员排第一（避免未被测到的永远排在后面）
    if (unmeasured.length > 0 && !dryRun) {
      const st = probeState.get(stateKey) || { n: 0, turns: 0 };
      st.n += 1;
      if (st.n % 5 === 0) {
        const probe = unmeasured[st.turns % unmeasured.length].id;
        st.turns += 1;
        ordered = [probe, ...ordered.filter(x => x !== probe)];
      }
      probeState.set(stateKey, st);
    }
    return ordered;
  }

  // order
  return ids;
}

// ---------------- 请求上下文 ----------------

function isImageBlock(part) {
  if (!part || typeof part !== 'object') return false;
  const t = String(part.type || part.content_type || part.mime_type || '').toLowerCase();
  if (t.includes('image') || t === 'input_image' || t === 'image_url') return true;
  if (part.image_url || part.source?.type === 'base64' && String(part.source?.media_type || '').startsWith('image/')) return true;
  if (part.inlineData?.mimeType && String(part.inlineData.mimeType).startsWith('image/')) return true;
  if (part.inline_data?.mime_type && String(part.inline_data.mime_type).startsWith('image/')) return true;
  return false;
}

function messagesContainImage(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const part of content) if (isImageBlock(part)) return true;
    } else if (isImageBlock(content)) {
      return true;
    }
    if (Array.isArray(msg.parts)) {
      for (const part of msg.parts) if (isImageBlock(part)) return true;
    }
  }
  if (!Array.isArray(messages)) return false;
  return false;
}

function bodyMessages(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.messages)) return body.messages;
  if (Array.isArray(body.input)) return body.input;
  if (Array.isArray(body.contents)) return body.contents;
  return [];
}

function estimateTokens(body) {
  try {
    const msgs = bodyMessages(body);
    const text = JSON.stringify(msgs || []);
    let overhead = body?.system ? String(typeof body.system === 'string' ? body.system : JSON.stringify(body.system)).length : 0;
    if (typeof body?.instructions === 'string') overhead += body.instructions.length;
    if (typeof body?.input === 'string') return Math.ceil((body.input.length + overhead) / 4);
    return Math.ceil((text.length + overhead) / 4);
  } catch (_) {
    return 0;
  }
}

function effortFromBody(body) {
  if (!body || typeof body !== 'object') return '';
  const direct = body.reasoning_effort ?? body.reasoning?.effort ?? body.reasoningEffort;
  if (typeof direct === 'string' && direct.trim()) return direct.trim().toLowerCase();
  const thinking = body.thinking;
  if (thinking && typeof thinking === 'object') {
    if (thinking.type === 'disabled') return '';
    const budget = Number(thinking.budget_tokens);
    if (Number.isFinite(budget) && budget > 0) {
      if (budget >= 30000) return 'xhigh';
      if (budget >= 12000) return 'high';
      if (budget >= 4000) return 'medium';
      return 'low';
    }
    if (thinking.type && thinking.type !== 'disabled') return 'on';
  }
  if (body.enable_thinking === true || body.thinking_config?.thinking_budget > 0) return 'on';
  return '';
}

/** 当前请求是否为用户新一轮输入（最后一条用户消息不是工具回传）。 */
function isNewTurn(body) {
  const msgs = bodyMessages(body);
  if (!msgs.length) return true;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role !== 'user') continue;
    const content = m.content;
    if (Array.isArray(content)) {
      const hasTool = content.some(p => p && (p.type === 'tool_result' || p.type === 'function_call_output'));
      const hasText = content.some(p => p && (p.type === 'text' ? String(p.text || '').trim() : (typeof p === 'string' && p.trim())));
      if (hasTool && !hasText) return false;
      return true;
    }
    if (Array.isArray(m.parts)) {
      const hasTool = m.parts.some(p => p && (p.functionResponse || p.function_response || p.toolResult));
      const hasText = m.parts.some(p => p && typeof p.text === 'string' && p.text.trim());
      if (hasTool && !hasText) return false;
      return true;
    }
    if (typeof content === 'string') return true;
    return true;
  }
  return true;
}

function lastUserText(body) {
  const msgs = bodyMessages(body);
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || typeof m !== 'object' || m.role !== 'user') continue;
    const content = m.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const texts = content.filter(p => p && p.type === 'text' && typeof p.text === 'string').map(p => p.text);
      if (texts.length) return texts.join('\n');
    }
    if (Array.isArray(m.parts)) {
      const texts = m.parts.filter(p => p && typeof p.text === 'string').map(p => p.text);
      if (texts.length) return texts.join('\n');
    }
  }
  if (typeof body?.input === 'string') return body.input;
  return '';
}

/** 构造规则匹配上下文；agent 由调用方传入（已规范化的 harness）。 */
function buildRuleContext(req, body, { agent = '', intent = '', at = new Date(), tokens } = {}) {
  const b = body || req?.body || {};
  const images = messagesContainImage(bodyMessages(b));
  const compact = require('./attribution').classifyCompaction(b);
  return {
    compact,
    images,
    effort: effortFromBody(b),
    tokens: tokens != null ? tokens : estimateTokens(b),
    agent,
    intent,
    at,
  };
}

// ---------------- 轮内锁定（turn lock） ----------------

const turnLocks = new Map(); // key → { picked, useEffort, rule, expires, updatedAt }
const TURN_LOCK_TTL_MS = 30 * 60 * 1000;
const TURN_LOCK_MAX = 2000;

function turnLockKey(apiKeyId, sessionKey) {
  return `${apiKeyId || 0}:${sessionKey}`;
}

function getTurnLock(apiKeyId, sessionKey, now = Date.now()) {
  if (!sessionKey) return null;
  const k = turnLockKey(apiKeyId, sessionKey);
  const hit = turnLocks.get(k);
  if (!hit) return null;
  if (hit.expires <= now) { turnLocks.delete(k); return null; }
  return hit;
}

function setTurnLock(apiKeyId, sessionKey, value, now = Date.now()) {
  if (!sessionKey) return;
  const k = turnLockKey(apiKeyId, sessionKey);
  const entry = { ...value, expires: now + TURN_LOCK_TTL_MS, updatedAt: now };
  turnLocks.delete(k);
  turnLocks.set(k, entry);
  if (turnLocks.size > TURN_LOCK_MAX) {
    const oldest = turnLocks.keys().next().value;
    if (oldest !== undefined) turnLocks.delete(oldest);
  }
}

function clearTurnLocks() {
  turnLocks.clear();
}

/** 组保存/删除后失效相关锁定（按组 id 遍历清理）。 */
function invalidateTurnLocksForGroup(groupId) {
  for (const [k, v] of turnLocks) {
    if (v.groupId === groupId) turnLocks.delete(k);
  }
}

/** 记录成员失败：会话保持时把失败成员沉底，下一次展开换到下一成员。 */
function markSessionMemberFailed(apiKeyId, sessionKey, modelId, now = Date.now()) {
  if (!sessionKey) return false;
  const hit = getTurnLock(apiKeyId, sessionKey, now);
  if (!hit) return false;
  const id = String(modelId || '').trim();
  if (!id) {
    hit.expires = now + TURN_LOCK_TTL_MS;
    return true;
  }
  if (hit.selected === id) hit.selected = '';
  if (Array.isArray(hit.picked)) hit.picked = hit.picked.filter(x => x !== id);
  hit.failed = [...new Set([...(Array.isArray(hit.failed) ? hit.failed : []), id])].slice(-5);
  hit.expires = now + TURN_LOCK_TTL_MS;
  return true;
}

// ---------------- 展开 ----------------

async function loadShortcutById(db, shortcutId) {
  const r = await db.query('SELECT * FROM shortcuts WHERE id = $1', [shortcutId]);
  return r.rows[0] || null;
}

/**
 * 把组展开为有序模型 id 队列。
 * @param {object} opts {
 *   db, group, userId, requestBody, agent, apiKeyId, sessionKey,
 *   classify: async (group, intents, userText) => intent|null,
 *   dryRun: boolean (preview: 不移动游标、不写锁定)
 * }
 * @returns {Promise<{members: string[], meta: {groupId, strategy, rule, useEffort, intent, classifierUsed}>}>}
 */
async function expandRoute(params) {
  const {
    db = pool, group, userId, requestBody, agent = '', apiKeyId = 0, sessionKey = '',
    classify = null, dryRun = false,
  } = params;
  if (!group) return { members: [], meta: { groupId: '', issue: 'missing' } };
  if (group.enabled === false) return { members: [], meta: { groupId: group.id, issue: 'disabled' } };

  // 可用成员：组内启用 + 用户当前有权限可用
  const { catalog } = await loadUserCatalog(db, userId);
  const usable = catalogMap(catalog);
  let ids = (group.members || [])
    .filter(m => m.enabled !== false)
    .map(m => m.model_id)
    .filter(id => usable.has(id));
  // 去重保持顺序
  ids = [...new Set(ids)];
  if (ids.length === 0) return { members: [], meta: { groupId: group.id, issue: 'no_members' } };

  const ctx = buildRuleContext({ body: requestBody }, requestBody, { agent });
  let matched = matchRule(group.rules, ctx);
  let intent = '';
  let classifierUsed = '';
  const newTurn = !sessionKey || isNewTurn(requestBody);
  const staysSession = group.stays === 'session';
  const sessionLock = sessionKey ? getTurnLock(apiKeyId, sessionKey) : null;
  let lockEntry = sessionKey && !newTurn ? sessionLock : null;

  if (lockEntry) {
    // 同一轮工具回调：沿用本轮先前决定的规则结果（规则已改时按规则内容比对失效）
    matched = lockEntry.rule ? matchRule([lockEntry.rule], { ...ctx, intent: lockEntry.intent || ctx.intent }) : null;
    intent = lockEntry.intent || '';
    classifierUsed = lockEntry.classifierUsed || '';
    if (!matched) {
      const failed = new Set(staysSession && Array.isArray(lockEntry.failed) ? lockEntry.failed : []);
      const order = ids.filter(id => !failed.has(id)).concat(ids.filter(id => failed.has(id)));
      let pinned = '';
      if (staysSession && lockEntry.selected && ids.includes(lockEntry.selected) && !failed.has(lockEntry.selected)) {
        pinned = lockEntry.selected;
      } else if (Array.isArray(lockEntry.order)) {
        pinned = lockEntry.order.find(id => ids.includes(id) && !failed.has(id)) || '';
      }
      const picked = Array.isArray(lockEntry.picked) ? order.filter(id => lockEntry.picked.includes(id) && !failed.has(id)) : [];
      const front = [...new Set([...(pinned ? [pinned] : []), ...picked])];
      if (front.length) {
        const rest = order.filter(id => !front.includes(id));
        const ordered = await orderMembers(group, [...front, ...rest], { db, dryRun });
        if (!dryRun) {
          lockEntry.selected = ordered[0] || lockEntry.selected || '';
          lockEntry.order = ordered;
          setTurnLock(apiKeyId, sessionKey, { ...lockEntry, expires: undefined, updatedAt: undefined });
        }
        return {
          members: ordered,
          meta: { groupId: group.id, strategy: group.routing || 'order', rule: 0, intent, classifierUsed },
        };
      }
    }
  }

  // 需要意图分类的规则：请求里有 intent 条件时调用分类器（仅新一轮或首次需要）
  const intents = intentsOf(group.rules);
  const hasIntentRules = intents.length > 0;
  if (hasIntentRules && !intent && classify && newTurn) {
    const userText = lastUserText(requestBody);
    if (userText) {
      try {
        const res = await classify(group, intents, userText);
        if (res && typeof res === 'object') {
          intent = res.intent || '';
          classifierUsed = res.classifier || '';
        } else if (typeof res === 'string') {
          intent = res;
        }
      } catch (error) {
        Logger.warn(`[Shortcut] 意图分类失败（按默认路由）: ${error.message}`);
      }
    }
  }
  const ctxWithIntent = intent ? { ...ctx, intent } : ctx;
  matched = matchRule(group.rules, ctxWithIntent);

  // 按策略排出基础顺序
  const baseOrdered = await orderMembers(group, ids, { db, dryRun });
  const failed = new Set(staysSession && Array.isArray(sessionLock?.failed) ? sessionLock.failed : []);
  const orderedWithFailedSunk = failed.size
    ? baseOrdered.filter(id => !failed.has(id)).concat(baseOrdered.filter(id => failed.has(id)))
    : baseOrdered;

  let finalOrder = orderedWithFailedSunk;
  if (matched && matched.uses && matched.uses.length > 0) {
    const firsts = matched.uses.filter(id => ids.includes(id));
    const rest = orderedWithFailedSunk.filter(id => !firsts.includes(id));
    finalOrder = [...firsts, ...rest];
  } else if (staysSession && sessionLock) {
    if (sessionLock.selected && ids.includes(sessionLock.selected) && !failed.has(sessionLock.selected)) {
      finalOrder = [sessionLock.selected, ...orderedWithFailedSunk.filter(id => id !== sessionLock.selected)];
    } else if (Array.isArray(sessionLock.order)) {
      const pinned = sessionLock.order.find(id => ids.includes(id) && !failed.has(id));
      if (pinned) finalOrder = [pinned, ...orderedWithFailedSunk.filter(id => id !== pinned)];
    }
  }

  const meta = {
    groupId: group.id,
    strategy: group.routing || 'order',
    rule: matched ? matched.n : 0,
    useEffort: matched ? matched.useEffort : '',
    intent,
    classifierUsed,
  };

  if (sessionKey && newTurn && !dryRun) {
    setTurnLock(apiKeyId, sessionKey, {
      groupId: group.id,
      rule: matched ? matched.rule : null,
      picked: matched ? matched.uses : [],
      selected: finalOrder[0] || '',
      order: finalOrder,
      failed: staysSession ? [...failed] : [],
      intent,
      classifierUsed,
      useEffort: meta.useEffort,
    });
  }

  return { members: finalOrder, meta };
}

module.exports = {
  VIRTUAL_PREFIX,
  LEGACY_GROUP_PREFIX,
  GROUP_PREFIX,
  virtualModelRefName,
  ROUTINGS,
  ROUTING_LABELS,
  TEMPLATE_NAMES,
  TEMPLATE_DESCS,
  groupRefName,
  groupIdFromRef,
  slugify,
  normalizeMembersInput,
  groupFromRow,
  picksOf,
  followTemplate,
  loadUserCatalog,
  catalogMap,
  validateGroupInput,
  followsAfter,
  orderMembers,
  loadRecentSpeeds,
  estimateSpeedMs,
  buildRuleContext,
  isNewTurn,
  lastUserText,
  effortFromBody,
  messagesContainImage,
  estimateTokens,
  getTurnLock,
  setTurnLock,
  clearTurnLocks,
  invalidateTurnLocksForGroup,
  markSessionMemberFailed,
  loadShortcutById,
  expandRoute,
  expandGroup: expandRoute,
  resetStrategyState,
  sha1,
};
