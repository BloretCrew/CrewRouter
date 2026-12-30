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
    folderId: row.folder_id || null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    favorite: row.favorite === true,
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

function extractSystemText(body) {
  if (!body || typeof body !== 'object') return '';
  if (typeof body.system === 'string') return body.system;
  if (Array.isArray(body.system)) {
    return body.system.map(part => (typeof part === 'string' ? part : (part?.text || ''))).join('\n');
  }
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  return msgs.filter(m => m && m.role === 'system')
    .map(m => (typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map(p => p?.text || '').join('') : '')))
    .join('\n');
}

function extractToolNames(body) {
  if (!body || typeof body !== 'object') return [];
  const list = Array.isArray(body.tools) ? body.tools : [];
  return list.map(t => {
    if (typeof t === 'string') return t;
    return String(t?.function?.name || t?.name || '').trim();
  }).filter(Boolean);
}

/** 构造网关条件上下文（复用路由规则上下文 + 用户消息文本）。 */
function buildGatewayContext(body, {
  agent = '', intent = '', at = new Date(), tokens, headers = {}, protocol = '', stream,
  apiKeyId = '', responseFormat = '', newTurn = false,
} = {}) {
  const ctx = buildRuleContext({ body }, body, { agent, intent, at, tokens });
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) lowerHeaders[String(k).toLowerCase()] = String(v);
  const toolNames = extractToolNames(body);
  const rf = body?.response_format && typeof body.response_format === 'object'
    ? (body.response_format.type || body.response_format.format || '')
    : (body?.response_format || '');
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
    headers: lowerHeaders,
    protocol: String(protocol || '').trim().toLowerCase(),
    stream: stream !== undefined ? stream === true : body?.stream === true,
    apiKeyId: String(apiKeyId || ''),
    tools: toolNames,
    responseFormat: String(responseFormat || rf || '').trim().toLowerCase(),
    newTurn: newTurn === true,
    systemText: extractSystemText(body),
    model: String(body?.model || '').trim(),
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
  if (cond.headers && typeof cond.headers === 'object') {
    const headers = ctx?.headers || {};
    for (const [k, expected] of Object.entries(cond.headers)) {
      const actual = headers[String(k).toLowerCase()];
      if (actual === undefined) return false;
      const wanted = Array.isArray(expected) ? expected.map(String) : [String(expected)];
      if (!wanted.includes(String(actual))) return false;
    }
  }
  if (Array.isArray(cond.api_keys) && cond.api_keys.length) {
    if (!cond.api_keys.map(String).includes(String(ctx?.apiKeyId || ''))) return false;
  }
  if (Array.isArray(cond.protocols) && cond.protocols.length) {
    if (!cond.protocols.map(p => String(p).toLowerCase()).includes(String(ctx?.protocol || '').toLowerCase())) return false;
  }
  if (typeof cond.stream === 'boolean') {
    if (!!ctx?.stream !== cond.stream) return false;
  }
  if (typeof cond.new_turn === 'boolean') {
    if (!!ctx?.newTurn !== cond.new_turn) return false;
  }
  if (cond.tools === true) {
    if (!Array.isArray(ctx?.tools) || !ctx.tools.length) return false;
  } else if (Array.isArray(cond.tools) && cond.tools.length) {
    const have = new Set((ctx?.tools || []).map(String));
    if (!cond.tools.some(t => have.has(String(t)))) return false;
  }
  if (cond.response_format) {
    if (String(ctx?.responseFormat || '').toLowerCase() !== String(cond.response_format).toLowerCase()) return false;
  }
  if (cond.model_prefix) {
    if (!requested.startsWith(String(cond.model_prefix).toLowerCase())) return false;
  }
  if (cond.model_regex) {
    try { if (!new RegExp(cond.model_regex, 'i').test(requested)) return false; } catch (_) { return false; }
  }
  if (Array.isArray(cond.system_keywords) && cond.system_keywords.length) {
    const sys = String(ctx?.systemText || '').toLowerCase();
    if (!cond.system_keywords.some(k => sys.includes(String(k || '').toLowerCase()))) return false;
  }
  // 其余条件（compact/images/effort/tokens/intent/time）交给路由规则匹配器。
  const hasRuleCond = cond.compact || cond.images || cond.effort || cond.tokens || cond.intent || cond.time;
  if (!hasRuleCond) return true;
  const pseudo = { ...cond, use: '__cond__' };
  delete pseudo.models;
  delete pseudo.keywords;
  delete pseudo.agents;
  delete pseudo.headers;
  delete pseudo.api_keys;
  delete pseudo.protocols;
  delete pseudo.stream;
  delete pseudo.new_turn;
  delete pseudo.tools;
  delete pseudo.response_format;
  delete pseudo.model_prefix;
  delete pseudo.model_regex;
  delete pseudo.system_keywords;
  if (!ruleMatches(pseudo, ctx || {})) return false;
  return true;
}

/** 对话指令触发器匹配：返回 { matched, args }。 */
function matchChatCommandTrigger(triggerConfig, ctx) {
  const command = String(triggerConfig?.command || '').trim();
  if (!command) return { matched: false, args: '' };
  const text = String(ctx?.userText || '').trim();
  if (!text.startsWith(command)) return { matched: false, args: '' };
  const next = text.slice(command.length, command.length + 1);
  if (next && !/\s/.test(next)) return { matched: false, args: '' };
  return { matched: true, args: text.slice(command.length).trim() };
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
  matchChatCommandTrigger,
  parseCronLike,
};
