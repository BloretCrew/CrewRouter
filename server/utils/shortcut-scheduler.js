'use strict';

// 快捷指令定时触发器调度器：每 30 秒扫描到期的 schedule 触发器，
// 用数据库原子更新认领 next_run_at，避免多实例/重复执行。

const { pool } = require('../models/database');
const Logger = require('../logger');
const { nextRunAt } = require('./shortcut-schedule');
const { loadShortcutWithTriggers } = require('./shortcut-triggers');
const { runShortcut } = require('./shortcut-runner');

const TICK_MS = 30 * 1000;
let timer = null;
let kickoff = null;
let running = false;
const active = new Set();

async function claimTrigger(row, now) {
  const cfg = row.config && typeof row.config === 'object' ? row.config : {};
  let next;
  try { next = nextRunAt(cfg, now); } catch (_) { next = new Date(now.getTime() + 60 * 60 * 1000); }
  const r = await pool.query(
    `UPDATE shortcut_triggers
        SET next_run_at = $2, last_run_at = $3, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND next_run_at IS NOT DISTINCT FROM $4
      RETURNING id`,
    [row.id, next, now, row.next_run_at]
  );
  return r.rows.length > 0;
}

async function schedulerTick() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const due = await pool.query(
      `SELECT t.id, t.shortcut_id, t.config, t.next_run_at
         FROM shortcut_triggers t
         JOIN shortcuts s ON s.id = t.shortcut_id
        WHERE t.type = 'schedule' AND t.enabled = TRUE AND s.enabled = TRUE AND s.draft = FALSE
          AND t.next_run_at IS NOT NULL AND t.next_run_at <= NOW()
        ORDER BY t.next_run_at ASC
        LIMIT 20`
    ).catch(() => ({ rows: [] }));
    for (const row of due.rows) {
      if (active.has(row.shortcut_id)) continue;
      const claimed = await claimTrigger(row, now).catch(() => false);
      if (!claimed) continue;
      active.add(row.shortcut_id);
      try {
        const shortcut = await loadShortcutWithTriggers(pool, row.shortcut_id);
        if (!shortcut || shortcut.enabled === false || shortcut.draft === true) continue;
        const trigger = (shortcut.triggers || []).find(t => t.id === row.id);
        if (!trigger || trigger.enabled === false) continue;
        await runShortcut({
          db: pool,
          userId: shortcut.userId,
          shortcut,
          trigger,
          triggerType: 'schedule',
          input: { scheduled_at: now.toISOString() },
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

module.exports = { startShortcutScheduler, stopShortcutScheduler, schedulerTick };
