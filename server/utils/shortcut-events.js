'use strict';

// 快捷指令站内事件触发：幂等写入 shortcut_events，匹配启用的事件触发器并执行。
// 事件来源可以是用量阈值、余额、模型失败/恢复、模型上下线、快捷指令失败等。

const crypto = require('crypto');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { getPath } = require('./shortcut-expression');
const { runShortcut } = require('./shortcut-runner');
const { loadShortcutWithTriggers } = require('./shortcut-triggers');

function eventMatches(triggerConfig, event, payload = {}) {
  const cfg = triggerConfig && typeof triggerConfig === 'object' ? triggerConfig : {};
  if (!cfg.event || String(cfg.event) !== String(event)) return false;
  const filters = cfg.filters && typeof cfg.filters === 'object' ? cfg.filters : {};
  for (const [key, expected] of Object.entries(filters)) {
    const actual = getPath(payload, key);
    if (Array.isArray(expected)) {
      if (!expected.map(String).includes(String(actual))) return false;
    } else if (expected !== undefined && expected !== null && String(expected) !== String(actual)) {
      return false;
    }
  }
  if (cfg.threshold !== undefined && cfg.threshold !== null && cfg.threshold !== '') {
    const value = Number(payload.value !== undefined ? payload.value : payload.amount);
    if (!Number.isFinite(value) || value < Number(cfg.threshold)) return false;
  }
  return true;
}

function eventKeyFor({ userId, event, payload, dedupeKey }) {
  if (dedupeKey) return String(dedupeKey).slice(0, 300);
  let body = '';
  try { body = JSON.stringify(payload || {}); } catch (_) { body = String(payload); }
  return crypto.createHash('sha256').update(`${userId}|${event}|${body}`).digest('hex').slice(0, 64);
}

/**
 * 分发事件。重复的 eventKey 会被 shortcut_events 唯一约束拦截，保证幂等。
 * @returns {Promise<{duplicate: boolean, event_key: string, matched: number, runs: Array}>}
 */
async function dispatchEvent(db = pool, opts = {}) {
  const {
    userId,
    event,
    payload = {},
    dedupeKey = '',
    deps = null,
    isAdmin = false,
    timeoutMs = 60000,
  } = opts;
  if (!userId) throw new Error('缺少用户');
  const eventName = String(event || '').trim();
  if (!eventName) throw new Error('缺少事件类型');
  const eventKey = eventKeyFor({ userId, event: eventName, payload, dedupeKey });
  let inserted;
  try {
    inserted = await db.query(
      `INSERT INTO shortcut_events (user_id, event, event_key, payload, created_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (event_key) DO NOTHING
       RETURNING id`,
      [userId, eventName, eventKey, JSON.stringify(payload || {})]
    );
  } catch (error) {
    Logger.warn(`[Shortcut] 记录事件失败: ${error.message}`);
    return { duplicate: false, event_key: eventKey, matched: 0, runs: [], error: error.message };
  }
  if (!inserted.rows || !inserted.rows.length) {
    return { duplicate: true, event_key: eventKey, matched: 0, runs: [] };
  }
  let rows = [];
  try {
    const r = await db.query(
      `SELECT s.*, t.id AS trigger_row_id, t.config AS trigger_row_config
         FROM shortcuts s
         JOIN shortcut_triggers t ON t.shortcut_id = s.id
        WHERE s.user_id = $1 AND s.enabled = TRUE AND s.draft = FALSE
          AND t.enabled = TRUE AND t.type = 'event'
        ORDER BY s.id ASC
        LIMIT 100`,
      [userId]
    );
    rows = r.rows || [];
  } catch (error) {
    Logger.warn(`[Shortcut] 查询事件触发器失败: ${error.message}`);
    rows = [];
  }
  const loader = deps?.loadShortcut || ((dbConn, id, options) => loadShortcutWithTriggers(dbConn, id, options));
  const runFn = deps?.runShortcut || runShortcut;
  const runs = [];
  let matched = 0;
  for (const row of rows) {
    const triggerConfig = row.trigger_row_config && typeof row.trigger_row_config === 'object' ? row.trigger_row_config : {};
    if (!eventMatches(triggerConfig, eventName, payload)) continue;
    matched += 1;
    try {
      const shortcut = await loader(db, row.id, { userId });
      if (!shortcut || shortcut.enabled === false || shortcut.draft === true) continue;
      const trigger = (shortcut.triggers || []).find(t => t.id === row.trigger_row_id && t.type === 'event' && t.enabled !== false);
      if (!trigger) continue;
      const result = await runFn({
        db,
        userId,
        shortcut,
        trigger,
        triggerType: 'event',
        input: { event: eventName, payload, ...payload },
        deps,
        isAdmin,
        timeoutMs,
      });
      runs.push({ shortcut_id: shortcut.id, run_id: result.runId, status: result.status });
    } catch (error) {
      runs.push({ shortcut_id: row.id, status: 'failed', error: error.message });
    }
  }
  return { duplicate: false, event_key: eventKey, matched, runs };
}


function globToRegExp(pattern) {
  const escaped = String(pattern || '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function incomingTriggerMatches(type, triggerConfig, payload = {}) {
  const cfg = triggerConfig && typeof triggerConfig === 'object' ? triggerConfig : {};
  if (type === 'email') {
    const from = String(payload.from || payload.sender || '');
    const subject = String(payload.subject || '');
    const to = String(payload.to || payload.recipient || '');
    if (cfg.from_contains && !from.toLowerCase().includes(String(cfg.from_contains).toLowerCase())) return false;
    if (cfg.subject_contains && !subject.toLowerCase().includes(String(cfg.subject_contains).toLowerCase())) return false;
    if (cfg.to && !to.toLowerCase().includes(String(cfg.to).toLowerCase())) return false;
    return true;
  }
  if (type === 'file_watch') {
    const filePath = String(payload.path || payload.name || '');
    const event = String(payload.event || 'create').toLowerCase();
    const events = Array.isArray(cfg.events) && cfg.events.length ? cfg.events.map(e => String(e).toLowerCase()) : ['create'];
    if (!events.includes(event)) return false;
    const pattern = cfg.pattern || '*';
    const name = filePath.split(/[\\/]/).pop();
    const re = globToRegExp(pattern);
    if (!re.test(name) && !re.test(filePath)) return false;
    if (cfg.path && !filePath.includes(String(cfg.path))) return false;
    return true;
  }
  return false;
}

/**
 * 分发邮件 / 文件监听等推送式触发器。
 * @returns {Promise<{matched: number, runs: Array}>}
 */
async function dispatchIncomingTrigger(db = pool, opts = {}) {
  const { userId, type, payload = {}, deps = null, isAdmin = false, timeoutMs = 60000 } = opts;
  if (!userId) throw new Error('缺少用户');
  const triggerType = String(type || '').trim();
  if (!['email', 'file_watch'].includes(triggerType)) throw new Error('不支持的推送触发器类型');
  let rows = [];
  try {
    const r = await db.query(
      `SELECT s.*, t.id AS trigger_row_id, t.config AS trigger_row_config
         FROM shortcuts s
         JOIN shortcut_triggers t ON t.shortcut_id = s.id
        WHERE s.user_id = $1 AND s.enabled = TRUE AND s.draft = FALSE
          AND t.enabled = TRUE AND t.type = $2
        ORDER BY s.id ASC
        LIMIT 100`,
      [userId, triggerType]
    );
    rows = r.rows || [];
  } catch (error) {
    Logger.warn(`[Shortcut] 查询推送触发器失败: ${error.message}`);
    rows = [];
  }
  const loader = deps?.loadShortcut || ((dbConn, id, options) => loadShortcutWithTriggers(dbConn, id, options));
  const runFn = deps?.runShortcut || runShortcut;
  const runs = [];
  let matched = 0;
  for (const row of rows) {
    const triggerConfig = row.trigger_row_config && typeof row.trigger_row_config === 'object' ? row.trigger_row_config : {};
    if (!incomingTriggerMatches(triggerType, triggerConfig, payload)) continue;
    matched += 1;
    try {
      const shortcut = await loader(db, row.id, { userId });
      if (!shortcut || shortcut.enabled === false || shortcut.draft === true) continue;
      const trigger = (shortcut.triggers || []).find(t => t.id === row.trigger_row_id && t.type === triggerType && t.enabled !== false);
      if (!trigger) continue;
      const result = await runFn({
        db,
        userId,
        shortcut,
        trigger,
        triggerType,
        input: payload,
        deps,
        isAdmin,
        timeoutMs,
      });
      runs.push({ shortcut_id: shortcut.id, run_id: result.runId, status: result.status });
    } catch (error) {
      runs.push({ shortcut_id: row.id, status: 'failed', error: error.message });
    }
  }
  return { matched, runs };
}

async function emitShortcutEvent(db, opts) {
  try {
    return await dispatchEvent(db, opts);
  } catch (error) {
    Logger.warn(`[Shortcut] 事件分发失败: ${error.message}`);
    return null;
  }
}

module.exports = {
  eventMatches,
  incomingTriggerMatches,
  dispatchIncomingTrigger,
  eventKeyFor,
  dispatchEvent,
  emitShortcutEvent,
};
