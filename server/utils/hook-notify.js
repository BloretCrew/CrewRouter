'use strict';

/**
 * Harness hook notification pipeline.
 *
 * Two delivery modes:
 *  - digest (default): matching events are counted per (user, harness, category)
 *    and flushed once the user has been quiet for a short window. One digest row
 *    produces one in-app notification and one Bark push, so a backlog replay
 *    cannot fan out into dozens of pushes.
 *  - immediate: the legacy behavior, one notification per matching event.
 *
 * Activity-only events never create notifications on their own; during digest
 * mode tool calls are counted into the digest so the summary reflects progress,
 * while other activity events are skipped to avoid dominating the inbox.
 */

const { pool } = require('../models/database');
const Logger = require('../logger');
const { createNotification, sendBark } = require('./notifications');
const { resolveSessionTitle } = require('./session-title');
const {
  CATEGORY,
  classifyHookEvent,
  formatHookEvent,
  formatDigest,
} = require('./hook-notify-format');

const DEFAULT_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX_DELAY_MS = 5 * 60 * 1000;
const SCHEDULER_TICK_MS = 10 * 1000;
const CLAIM_TIMEOUT_SQL = "interval '2 minutes'";

let schedulerTimer = null;
let schedulerRunning = false;

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function digestWindowMs() {
  return positiveInt(process.env.CR_HOOK_DIGEST_WINDOW_MS, DEFAULT_WINDOW_MS);
}

function digestMaxDelayMs() {
  return positiveInt(process.env.CR_HOOK_DIGEST_MAX_DELAY_MS, DEFAULT_MAX_DELAY_MS);
}

function globMatch(pattern, value) {
  const p = String(pattern || '').trim();
  if (!p || p === '*') return true;
  if (!value) return false;
  const regex = new RegExp('^' + p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return regex.test(String(value));
}

async function loadUserSettings(db, userId) {
  const result = await db.query(
    'SELECT hook_notify_push_enabled, hook_notify_digest_enabled FROM users WHERE id = $1',
    [userId]
  );
  const row = result.rows[0] || {};
  return {
    pushEnabled: row.hook_notify_push_enabled === true,
    digestEnabled: row.hook_notify_digest_enabled !== false,
  };
}

async function matchesSubscription(db, { userId, harness, event, toolName }) {
  const rules = await db.query(
    `SELECT id, harness, event_type, tool_name_pattern FROM hook_notify_rules
      WHERE user_id = $1 AND enabled = TRUE`,
    [userId]
  );
  const rows = rules.rows || [];
  // 用户从未保存选择时等同于“全部”：与设置页“不勾选任何项表示推送全部”一致。
  if (!rows.length) return true;
  return rows.some(rule =>
    (rule.harness === '*' || rule.harness === harness) &&
    (rule.event_type === '*' || rule.event_type === event) &&
    globMatch(rule.tool_name_pattern, toolName)
  );
}

function decideCodexStopNotification(state = {}) {
  if (state.has_prompt_since_stop === true) return { notify: true };
  if (state.has_previous_stop !== true) return { notify: true };
  return { notify: false, reason: 'codex_continuation' };
}

async function shouldNotifyCodexStop(db, event) {
  if (event.harness !== 'codex' || event.event !== 'response_stop') return { notify: true };
  if (event.detail?.stop_hook_active === true) return { notify: false, reason: 'stop_hook_active' };

  const stopTurnId = typeof event.detail?.turn_id === 'string' ? event.detail.turn_id.trim() : '';
  if (event.harness === 'codex' && stopTurnId && event.detail?.turn_id && event.eventId) {
    try {
      const result = await db.query(
        `SELECT EXISTS (
           SELECT 1 FROM client_events
            WHERE user_id = $1 AND harness = $2 AND session_id = $3
              AND event = 'response_stop'
              AND COALESCE(payload->>'turn_id', '') = $4
              AND COALESCE(payload->>'event_id', '') <> $5
         ) AS duplicate_turn`,
        [event.userId, event.harness, event.sessionId, stopTurnId, event.eventId]
      );
      if (result.rows?.[0]?.duplicate_turn === true) return { notify: false, reason: 'duplicate_turn' };
    } catch (error) {
      Logger.warn(`[Hook通知] Codex turn 去重检查失败 userId=${event.userId}: ${error.message}`);
    }
  }

  const sessionId = typeof event.sessionId === 'string' ? event.sessionId.trim() : '';
  const eventId = typeof event.eventId === 'string' ? event.eventId.trim() : '';
  // Without an event id we cannot exclude the just-inserted Stop row from the
  // history query, so keep the legacy behavior instead of risking suppression.
  if (!sessionId || !eventId) return { notify: true };

  const result = await db.query(
    `SELECT
       EXISTS (
         SELECT 1 FROM client_events p
           WHERE p.user_id = $1 AND p.harness = $2 AND p.logical_session_id IS NOT NULL
             AND p.session_id = $3
            AND p.event = 'prompt_submit'
            AND NOT EXISTS (
              SELECT 1 FROM client_events s
               WHERE s.user_id = p.user_id AND s.harness = p.harness
                 AND s.session_id = p.session_id AND s.logical_session_id = p.logical_session_id
                 AND s.event = 'response_stop'
                 AND (s.ts > p.ts OR (s.ts = p.ts AND s.id > p.id))
                 AND ($4 = '' OR COALESCE(s.payload->>'event_id', '') <> $4)
            )
       ) AS has_prompt_since_stop,
       EXISTS (
         SELECT 1 FROM client_events
           WHERE user_id = $1 AND harness = $2 AND logical_session_id IS NOT NULL
             AND session_id = $3
            AND event = 'response_stop'
            AND ($4 = '' OR COALESCE(payload->>'event_id', '') <> $4)
       ) AS has_previous_stop`,
    [event.userId, event.harness, sessionId, eventId]
  );
  return decideCodexStopNotification(result.rows?.[0]);
}

function eventSnapshot(event) {
  return {
    harness: event.harness,
    event: event.event,
    sessionId: event.sessionId || null,
    sessionTitle: event.sessionTitle || null,
    toolName: event.toolName || null,
    cwd: event.cwd || null,
    detail: event.detail || {},
  };
}

async function queueDigest(db, { userId, harness, category, snapshot }) {
  const sample = snapshot ? JSON.stringify(snapshot) : '';
  await db.query(
    `INSERT INTO hook_notify_digest (user_id, harness, category, count, last_event, samples)
     VALUES ($1, $2, $3, 1, NULLIF($4, '')::jsonb,
       CASE WHEN NULLIF($4, '') IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(NULLIF($4, '')::jsonb) END)
     ON CONFLICT (user_id, harness, category)
     DO UPDATE SET count = hook_notify_digest.count + 1,
                   last_event_at = now(),
                   last_event = COALESCE(NULLIF($4, '')::jsonb, hook_notify_digest.last_event),
                   samples = CASE
                     WHEN NULLIF($4, '') IS NULL THEN COALESCE(hook_notify_digest.samples, '[]'::jsonb)
                     ELSE (
                       SELECT COALESCE(jsonb_agg(elem.item ORDER BY elem.ord), '[]'::jsonb)
                       FROM (
                         SELECT sample.value AS item, sample.ordinality AS ord
                         FROM jsonb_array_elements(
                           COALESCE(hook_notify_digest.samples, '[]'::jsonb) || jsonb_build_array(NULLIF($4, '')::jsonb)
                         ) WITH ORDINALITY AS sample(value, ordinality)
                         ORDER BY sample.ordinality DESC
                         LIMIT 12
                       ) elem
                     )
                   END`,
    [userId, harness, category, sample]
  );
}

/**
 * Entry point used by the client-events route. Resolves after the event is
 * queued; failures are logged by the caller and never block hook reporting.
 */
async function notifyHookEvent(event, {
  db = pool,
  create = createNotification,
  bark = sendBark,
} = {}) {
  const { userId } = event;
  if (!userId) return { skipped: true, reason: 'no user' };

  const settings = await loadUserSettings(db, userId);
  if (!settings.pushEnabled) return { skipped: true, reason: 'disabled' };

  if (!await matchesSubscription(db, event)) return { skipped: true, reason: 'not subscribed' };

  const category = classifyHookEvent(event);
  const isToolUse = event.event === 'tool_use';
  if (category === CATEGORY.ACTIVITY && !(settings.digestEnabled && isToolUse)) {
    return { skipped: true, reason: 'activity' };
  }

  if (event.harness === 'codex' && event.event === 'response_stop') {
    let decision = { notify: true };
    try {
      decision = await shouldNotifyCodexStop(db, event);
    } catch (error) {
      Logger.warn(`[Hook通知] Codex Stop 去重检查失败 userId=${userId}: ${error.message}`);
    }
    if (!decision.notify) return { skipped: true, reason: decision.reason };
  }

  // Connector-side events already know the thread title; keep it when the
  // usage/summary lookup has nothing better. Tool-use activity is only counted,
  // so skip the title lookup for it.
  const resolvedTitle = category === CATEGORY.ACTIVITY ? '' : await resolveSessionTitle(db, event);
  const titled = { ...event, sessionTitle: resolvedTitle || event.sessionTitle || null };

  if (settings.digestEnabled) {
    await queueDigest(db, {
      userId,
      harness: event.harness,
      category,
      snapshot: category === CATEGORY.ACTIVITY ? null : eventSnapshot(titled),
    });
    return { queued: true, category };
  }

  const copy = formatHookEvent(titled);
  const metadata = {
    harness: event.harness,
    event: event.event,
    sessionId: event.sessionId || null,
    toolName: event.toolName || null,
    category,
    digest: false,
  };
  await create(userId, 'hook_event', copy.title, copy.body, metadata);
  await bark(userId, copy.title, copy.body);
  return { sent: true, category };
}

function groupRows(rows) {
  const byUser = new Map();
  for (const row of rows) {
    if (!byUser.has(row.user_id)) byUser.set(row.user_id, []);
    byUser.get(row.user_id).push(row);
  }
  return byUser;
}

async function claimDigestRows(db, { windowMs = digestWindowMs(), maxDelayMs = digestMaxDelayMs() } = {}) {
  const result = await db.query(
    `UPDATE hook_notify_digest SET claimed_at = now()
      WHERE id IN (
        SELECT id FROM hook_notify_digest
        WHERE (claimed_at IS NULL OR claimed_at < now() - ${CLAIM_TIMEOUT_SQL})
          AND (last_event_at < now() - ($1::int * interval '1 millisecond')
            OR first_event_at < now() - ($2::int * interval '1 millisecond'))
        ORDER BY last_event_at
        LIMIT 500
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, user_id, harness, category, count, last_event, samples, first_event_at, last_event_at`,
    [windowMs, maxDelayMs]
  );
  return result.rows || [];
}

async function releaseDigestRows(db, ids) {
  if (!ids.length) return;
  await db.query('UPDATE hook_notify_digest SET claimed_at = NULL WHERE id = ANY($1::bigint[])', [ids]);
}

async function deleteDigestRows(db, ids) {
  if (!ids.length) return;
  await db.query('DELETE FROM hook_notify_digest WHERE id = ANY($1::bigint[])', [ids]);
}

function categoryForDigest(rows = []) {
  const counts = { completed: 0, attention: 0, error: 0 };
  for (const row of rows) {
    if (row.category === 'completed') counts.completed += Number(row.count) || 0;
    else if (row.category === 'attention') counts.attention += Number(row.count) || 0;
    else if (row.category === 'error') counts.error += Number(row.count) || 0;
  }
  if (counts.attention > 0) return 'attention';
  if (counts.error > 0) return 'error';
  return 'completed';
}

/**
 * Flush every digest group that has been quiet long enough. Returns counters for
 * logging and tests. Re-entrant calls are ignored by the scheduler, and rows are
 * claimed with SKIP LOCKED so multiple instances never send the same digest.
 */
async function flushHookNotifyDigest({
  db = pool,
  create = createNotification,
  bark = sendBark,
  windowMs = digestWindowMs(),
  maxDelayMs = digestMaxDelayMs(),
} = {}) {
  const rows = await claimDigestRows(db, { windowMs, maxDelayMs });
  if (!rows.length) return { sent: 0, failed: 0, rows: 0 };

  let sent = 0;
  let failed = 0;
  for (const [userId, userRows] of groupRows(rows)) {
    const actionableRows = userRows.filter(row => row.category !== CATEGORY.ACTIVITY);
    const actionableTotal = actionableRows.reduce((sum, row) => sum + (Number(row.count) || 0), 0);
    const toolCalls = userRows
      .filter(row => row.category === CATEGORY.ACTIVITY)
      .reduce((sum, row) => sum + (Number(row.count) || 0), 0);
    // A single actionable event in the window keeps its full copy; folding it
    // into a summary would drop the session/reason detail that makes it
    // actionable. Tool calls are appended as an aggregate line.
    const single = actionableTotal === 1 ? actionableRows.find(row => row.last_event) : null;
    const copy = single ? formatHookEvent(single.last_event) : formatDigest(userRows);
    const ids = userRows.map(row => row.id);
    if (!copy) {
      await deleteDigestRows(db, ids);
      continue;
    }
    if (single && toolCalls > 0) {
      copy.body = `${copy.body}\n期间 ${toolCalls} 次工具调用`;
    }
    const metadata = single ? {
      harness: single.last_event.harness,
      event: single.last_event.event,
      sessionId: single.last_event.sessionId || null,
      toolName: single.last_event.toolName || null,
      category: single.category,
      digest: false,
      toolCalls,
    } : { ...copy.metadata, category: categoryForDigest(actionableRows) };
    try {
      await create(userId, 'hook_event', copy.title, copy.body, metadata);
      await bark(userId, copy.title, copy.body);
      await deleteDigestRows(db, ids);
      sent += 1;
    } catch (error) {
      failed += 1;
      Logger.warn(`[Hook通知] 摘要发送失败 userId=${userId}: ${error.message}`);
      await releaseDigestRows(db, ids).catch(releaseError => {
        Logger.warn(`[Hook通知] 摘要释放失败 userId=${userId}: ${releaseError.message}`);
      });
    }
  }
  return { sent, failed, rows: rows.length };
}

async function digestTick(options) {
  if (schedulerRunning) return null;
  schedulerRunning = true;
  try {
    return await flushHookNotifyDigest(options);
  } finally {
    schedulerRunning = false;
  }
}

function startHookNotifyDigestScheduler(options = {}) {
  if (schedulerTimer) return schedulerTimer;
  schedulerTimer = setInterval(() => {
    digestTick(options).catch(error => Logger.warn(`[Hook通知] 摘要调度失败: ${error.message}`));
  }, SCHEDULER_TICK_MS);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
  return schedulerTimer;
}

function stopHookNotifyDigestScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
}

module.exports = {
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_DELAY_MS,
  digestWindowMs,
  digestMaxDelayMs,
  decideCodexStopNotification,
  notifyHookEvent,
  flushHookNotifyDigest,
  startHookNotifyDigestScheduler,
  stopHookNotifyDigestScheduler,
};
