'use strict';

// 快捷指令触发器辅助：读取触发器、网关条件匹配、Webhook 令牌。
// 网关条件复用了路由动作规则的 compact/images/effort/tokens/agents/intent/time。

const crypto = require('crypto');
const { pool } = require('../models/database');
const { encryptSecret, decryptSecret } = require('./secret-crypto');
const { ruleMatches } = require('./shortcut-route-rules');
const {
  buildRuleContext,
  lastUserText,
  messagesContainImage,
  estimateTokens,
} = require('./shortcut-route-engine');

const VIRTUAL_PREFIX = 'virtual/';

function newWebhookToken() {
  return `crhk_${crypto.randomBytes(24).toString('base64url')}`;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function encryptToken(token) {
  try { return encryptSecret(String(token)); } catch (_) { return ''; }
}

function decryptToken(encrypted) {
  if (!encrypted) return '';
  try { return decryptSecret(String(encrypted)); } catch (_) { return ''; }
}

function triggerFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    shortcutId: row.shortcut_id,
    type: row.type,
    enabled: row.enabled !== false,
    config: row.config && typeof row.config === 'object' ? row.config : {},
    tokenHash: row.token_hash || '',
    tokenEncrypted: row.token_encrypted || '',
    nextRunAt: row.next_run_at || null,
    lastRunAt: row.last_run_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function shortcutFromRow(row, triggers = []) {
  if (!row) return null;
  const config = row.config && typeof row.config === 'object' ? row.config : {};
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name || (row.draft === true ? '' : row.id),
    description: row.description || '',
    icon: row.icon || 'flash-20-regular',
    enabled: row.enabled !== false,
    config: {
      version: config.version || 1,
      variables: config.variables && typeof config.variables === 'object' ? config.variables : {},
      actions: Array.isArray(config.actions) ? config.actions : [],
      output: config.output && typeof config.output === 'object' ? config.output : {},
    },
    draft: row.draft === true,
    draftPayload: row.draft_payload && typeof row.draft_payload === 'object' ? row.draft_payload : null,
    managedBy: row.managed_by || 'user',
    autoMeta: row.auto_meta && typeof row.auto_meta === 'object' ? row.auto_meta : null,
    triggers,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

async function loadShortcutWithTriggers(db, shortcutId, { userId = null } = {}) {
  const runner = db || pool;
  const params = [shortcutId];
  let where = 'id = $1';
  if (userId != null) {
    params.push(userId);
    where += ' AND user_id = $2';
  }
  const r = await runner.query(`SELECT * FROM shortcuts WHERE ${where} LIMIT 1`, params);
  const row = r.rows[0];
  if (!row) return null;
  const tr = await runner.query(
    'SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 ORDER BY created_at ASC, id ASC',
    [shortcutId]
  );
  return shortcutFromRow(row, tr.rows.map(triggerFromRow));
}

async function listUserShortcuts(db, userId, { includeDisabled = false } = {}) {
  const runner = db || pool;
  const s = await runner.query(
    `SELECT * FROM shortcuts WHERE user_id = $1 ${includeDisabled ? '' : 'AND enabled = TRUE AND draft = FALSE'} ORDER BY updated_at DESC, id ASC`,
    [userId]
  );
  if (!s.rows.length) return [];
  const ids = s.rows.map(r => r.id);
  const t = await runner.query(
    'SELECT * FROM shortcut_triggers WHERE shortcut_id = ANY($1::text[]) ORDER BY created_at ASC, id ASC',
    [ids]
  );
  const map = new Map();
  for (const row of t.rows) {
    if (!map.has(row.shortcut_id)) map.set(row.shortcut_id, []);
    map.get(row.shortcut_id).push(triggerFromRow(row));
  }
  return s.rows.map(row => shortcutFromRow(row, map.get(row.id) || []));
}

/** 构造网关条件上下文（复用路由规则上下文 + 用户消息文本）。 */
function buildGatewayContext(body, { agent = '', intent = '', at = new Date(), tokens } = {}) {
  const ctx = buildRuleContext({ body }, body, { agent, intent, at, tokens });
  return {
    ...ctx,
    agent: String(agent || '').trim().toLowerCase(),
    userText: lastUserText(body || {}),
    bodyText: (() => {
      try { return JSON.stringify(body || {}).slice(0, 32000); } catch (_) { return ''; }
    })(),
    images: messagesContainImage(
      Array.isArray(body?.messages) ? body.messages
        : (Array.isArray(body?.input) ? body.input : (Array.isArray(body?.contents) ? body.contents : []))
    ),
    tokens: tokens != null ? tokens : estimateTokens(body),
  };
}

/** 网关触发器条件是否命中。 */
function matchGatewayTrigger(triggerConfig, ctx, requestedModel = '') {
  const cond = triggerConfig?.conditions;
  if (!cond || typeof cond !== 'object') return false;
  const requested = String(requestedModel || '').trim().toLowerCase();
  if (Array.isArray(cond.models) && cond.models.length) {
    const list = cond.models.map(v => String(v || '').trim().toLowerCase()).filter(Boolean);
    const bare = requested.replace(/^virtual\//, '').replace(/^group\//, '');
    const hit = list.some(item => item === requested
      || (item.startsWith(VIRTUAL_PREFIX) && item.slice(VIRTUAL_PREFIX.length) === bare)
      || (item.startsWith('group/') && item.slice(6) === bare));
    if (!hit) return false;
  }
  if (Array.isArray(cond.agents) && cond.agents.length) {
    const agent = String(ctx?.agent || '').trim().toLowerCase();
    if (!agent || !cond.agents.map(a => String(a).trim().toLowerCase()).includes(agent)) return false;
  }
  if (Array.isArray(cond.keywords) && cond.keywords.length) {
    const hay = `${ctx?.userText || ''}\n${ctx?.bodyText || ''}`.toLowerCase();
    if (!cond.keywords.some(k => hay.includes(String(k || '').toLowerCase()))) return false;
  }
  // 其余条件（compact/images/effort/tokens/intent/time）交给路由规则匹配器。
  const hasRuleCond = cond.compact || cond.images || cond.effort || cond.tokens || cond.intent || cond.time;
  if (!hasRuleCond) return true;
  const pseudo = { ...cond, use: '__cond__' };
  delete pseudo.models;
  delete pseudo.keywords;
  delete pseudo.agents;
  if (!ruleMatches(pseudo, ctx || {})) return false;
  return true;
}

function parseCronLike() { return null; }

module.exports = {
  newWebhookToken,
  hashToken,
  encryptToken,
  decryptToken,
  triggerFromRow,
  shortcutFromRow,
  loadShortcutWithTriggers,
  listUserShortcuts,
  buildGatewayContext,
  matchGatewayTrigger,
  parseCronLike,
};
