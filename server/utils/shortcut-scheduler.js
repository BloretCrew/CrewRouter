'use strict';

// 快捷指令定时触发器调度器：每 30 秒扫描到期的 schedule / rss 触发器，
// 用数据库原子更新认领 next_run_at，避免多实例/重复执行。

const { pool } = require('../models/database');
const Logger = require('../logger');
const { nextRunAt } = require('./shortcut-schedule');
const { loadShortcutWithTriggers } = require('./shortcut-triggers');
const { runShortcut } = require('./shortcut-runner');
const { fetchUrl, parseRssXml } = require('./shortcut-action-handlers');

const TICK_MS = 30 * 1000;
const MISFIRE_GRACE_MS = 5 * 60 * 1000;
let timer = null;
let kickoff = null;
let running = false;
const active = new Set();

function nextForTrigger(trigger, now) {
  const cfg = trigger.config && typeof trigger.config === 'object' ? trigger.config : {};
  if (trigger.type === 'rss') {
    return nextRunAt({ type: 'interval', minutes: Math.max(1, Number(cfg.interval_minutes) || 60), timezone: cfg.timezone || 'UTC' }, now);
  }
  if (cfg.type === 'once') return null;
  try { return nextRunAt(cfg, now); } catch (_) { return new Date(now.getTime() + 60 * 60 * 1000); }
}

async function claimTrigger(row, now, db = pool) {
  const cfg = row.config && typeof row.config === 'object' ? row.config : {};
  const next = nextForTrigger({ type: row.type || 'schedule', config: cfg }, now);
  const r = await db.query(
    `UPDATE shortcut_triggers
        SET next_run_at = $2, last_run_at = $3, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND next_run_at IS NOT DISTINCT FROM $4
      RETURNING id`,
    [row.id, next, now, row.next_run_at]
  );
  return r.rows.length > 0;
}

async function loadRssSeen(db, shortcutId, triggerId) {
  try {
    const r = await db.query(
      `SELECT value FROM shortcut_runtime_state
        WHERE shortcut_id = $1 AND action_id = $2 AND key = 'rss_seen' LIMIT 1`,
      [shortcutId, `trigger:${triggerId}`]
    );
    const value = r.rows?.[0]?.value;
    if (Array.isArray(value)) return new Set(value.map(String));
    if (typeof value === 'string') {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return new Set(parsed.map(String));
    }
  } catch (_) { /* 状态不存在 */ }
  return new Set();
}

async function saveRssSeen(db, shortcutId, triggerId, seen) {
  const list = [...seen].slice(-500);
  await db.query(
    `INSERT INTO shortcut_runtime_state (shortcut_id, action_id, key, value, updated_at)
     VALUES ($1, $2, 'rss_seen', $3::jsonb, NOW())
     ON CONFLICT (shortcut_id, action_id, key) DO UPDATE SET value = $3::jsonb, updated_at = NOW()`,
    [shortcutId, `trigger:${triggerId}`, JSON.stringify(list)]
  );
}

/**
 * 轮询 RSS 触发器：按 GUID 去重，仅在新条目出现时运行快捷指令。
 * 可通过 opts.deps.fetch 注入确定性抓取实现用于测试。
 */
async function pollRssTrigger(db, { shortcut, trigger, deps = null, timeoutMs = 60000 } = {}) {
  const cfg = trigger?.config && typeof trigger.config === 'object' ? trigger.config : {};
  const url = String(cfg.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('RSS 地址无效');
  const res = await fetchUrl({}, { dryRun: false, deps }, url, { maxBytes: 512 * 1024, timeoutMs: 15000 });
  if (!res.ok && res.status >= 400) throw new Error(`RSS 抓取失败（${res.status}）`);
  const items = parseRssXml(res.text, Math.max(1, Number(cfg.limit) || 10));
  const seen = await loadRssSeen(db, shortcut.id, trigger.id);
  const fresh = items.filter(item => item.guid && !seen.has(String(item.guid)));
  if (!fresh.length) return { new_items: 0, items: [], runId: null };
  for (const item of fresh) seen.add(String(item.guid));
  await saveRssSeen(db, shortcut.id, trigger.id, seen).catch(error => {
    Logger.warn(`[Shortcut] 保存 RSS 游标失败 ${shortcut.id}: ${error.message}`);
  });
  const result = await runShortcut({
    db,
    userId: shortcut.userId,
    shortcut,
    trigger,
    triggerType: 'rss',
    input: { items: fresh, feed_url: url, trigger: { id: trigger.id, type: 'rss' } },
    deps,
    timeoutMs,
  });
  return { new_items: fresh.length, items: fresh, runId: result.runId };
}

async function schedulerTick(nowInput = new Date(), opts = {}) {
  if (running) return;
  running = true;
  const db = opts.db || pool;
  try {
    const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
    const due = await db.query(
      `SELECT t.id, t.shortcut_id, t.type, t.config, t.next_run_at
         FROM shortcut_triggers t
         JOIN shortcuts s ON s.id = t.shortcut_id
        WHERE t.type IN ('schedule', 'rss') AND t.enabled = TRUE AND s.enabled = TRUE AND s.draft = FALSE
          AND t.next_run_at IS NOT NULL AND t.next_run_at <= NOW()
        ORDER BY t.next_run_at ASC
        LIMIT 20`
    ).catch(() => ({ rows: [] }));
    for (const row of due.rows) {
      if (active.has(row.shortcut_id)) continue;
      const claimed = await claimTrigger(row, now, db).catch(() => false);
      if (!claimed) continue;
      const cfg = row.config && typeof row.config === 'object' ? row.config : {};
      const overdueMs = now.getTime() - new Date(row.next_run_at).getTime();
      if (row.type === 'schedule' && cfg.misfire_policy === 'skip' && overdueMs > MISFIRE_GRACE_MS) {
        Logger.info(`[Shortcut] 跳过错过的定时触发 ${row.shortcut_id}/${row.id}（错过 ${Math.round(overdueMs / 1000)} 秒）`);
        continue;
      }
      active.add(row.shortcut_id);
      try {
        const loader = opts.deps?.loadShortcut || ((conn, id) => loadShortcutWithTriggers(conn, id));
        const shortcut = await loader(db, row.shortcut_id);
        if (!shortcut || shortcut.enabled === false || shortcut.draft === true) continue;
        const trigger = (shortcut.triggers || []).find(t => t.id === row.id);
        if (!trigger || trigger.enabled === false) continue;
        if (row.type === 'rss') {
          await pollRssTrigger(db, { shortcut, trigger, deps: opts.deps || null, timeoutMs: 60000 }).catch(error => {
            Logger.warn(`[Shortcut] RSS 轮询失败 ${shortcut.id}: ${error.message}`);
          });
          continue;
        }
        const runFn = opts.deps?.runShortcut || runShortcut;
        await runFn({
          db,
          userId: shortcut.userId,
          shortcut,
          trigger,
          triggerType: 'schedule',
          input: { scheduled_at: now.toISOString() },
          deps: opts.deps || null,
          timeoutMs: 120000,
        }).catch(error => {
          Logger.warn(`[Shortcut] 定时运行失败 ${shortcut.id}: ${error.message}`);
        });
      } finally {
        active.delete(row.shortcut_id);
      }
    }
  } catch (error) {
    Logger.warn(`[Shortcut] 调度器异常: ${error.message}`);
  } finally {
    running = false;
  }
}

function startShortcutScheduler() {
  if (timer) return;
  timer = setInterval(() => { void schedulerTick(); }, TICK_MS);
  timer.unref?.();
  kickoff = setTimeout(() => { void schedulerTick(); }, 8000);
  kickoff.unref?.();
  Logger.info('[Shortcut] 定时触发器调度器已启动');
}

function stopShortcutScheduler() {
  if (timer) clearInterval(timer);
  if (kickoff) clearTimeout(kickoff);
  timer = null;
  kickoff = null;
}

module.exports = {
  startShortcutScheduler,
  stopShortcutScheduler,
  schedulerTick,
  claimTrigger,
  pollRssTrigger,
  loadRssSeen,
  saveRssSeen,
  nextForTrigger,
  MISFIRE_GRACE_MS,
};
