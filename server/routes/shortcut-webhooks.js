'use strict';

// 公共 Webhook / API 快捷指令触发：POST /api/shortcuts/hooks/:shortcutId/:token
// 仅凭随机令牌触发绑定的快捷指令，按快捷指令所有者权限执行。

const express = require('express');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { hashToken, loadShortcutWithTriggers } = require('../utils/shortcut-triggers');
const { runShortcut } = require('../utils/shortcut-runner');
const { MAX_INPUT_BYTES, MAX_DURATION_MS } = require('../utils/shortcut-validation');

const router = express.Router();
const rateState = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

function allowRequest(key) {
  const now = Date.now();
  const list = (rateState.get(key) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) return false;
  list.push(now);
  rateState.set(key, list);
  if (rateState.size > 5000) rateState.delete(rateState.keys().next().value);
  return true;
}

router.post('/hooks/:shortcutId/:token', async (req, res) => {
  const shortcutId = String(req.params.shortcutId || '').trim();
  const token = String(req.params.token || '').trim();
  if (!shortcutId || !token || token.length > 200) return res.status(404).json({ error: 'Webhook 不存在' });
  try {
    const tokenHash = hashToken(token);
    const r = await pool.query(
      `SELECT t.id AS trigger_id
         FROM shortcut_triggers t
         JOIN shortcuts s ON s.id = t.shortcut_id
        WHERE t.shortcut_id = $1 AND t.type = 'webhook' AND t.enabled = TRUE
          AND t.token_hash = $2 AND s.enabled = TRUE AND s.draft = FALSE
        LIMIT 1`,
      [shortcutId, tokenHash]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Webhook 不存在或已停用' });
    if (!allowRequest(`${shortcutId}:${req.ip || ''}`)) return res.status(429).json({ error: '触发过于频繁，请稍后再试' });
    const shortcut = await loadShortcutWithTriggers(pool, shortcutId);
    if (!shortcut || shortcut.enabled === false || shortcut.draft === true) return res.status(404).json({ error: '快捷指令不存在或已停用' });
    const trigger = (shortcut.triggers || []).find(t => t.id === r.rows[0].trigger_id && t.type === 'webhook');
    if (!trigger) return res.status(404).json({ error: 'Webhook 不存在或已停用' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = body.input !== undefined ? body.input : (body.payload !== undefined ? body.payload : body);
    let inputBytes = 0;
    try { inputBytes = Buffer.byteLength(JSON.stringify(input ?? null)); } catch (_) { inputBytes = MAX_INPUT_BYTES + 1; }
    if (inputBytes > MAX_INPUT_BYTES) return res.status(413).json({ error: '输入过大' });

    const opts = {
      db: pool,
      userId: shortcut.userId,
      shortcut,
      trigger,
      triggerType: 'webhook',
      input,
      request: body.request && typeof body.request === 'object' ? body.request : null,
      timeoutMs: Math.min(MAX_DURATION_MS, 60000),
    };
    if (String(req.query.async || '') === '1') {
      runShortcut(opts).catch(error => Logger.warn(`[Shortcut] Webhook 异步运行失败 ${shortcutId}: ${error.message}`));
      return res.json({ ok: true, queued: true });
    }
    try {
      const result = await runShortcut(opts);
      res.json({
        ok: true,
        run_id: result.runId,
        status: result.status,
        output: result.output,
        variables: result.variables,
        duration_ms: result.durationMs,
      });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message || '快捷指令运行失败', run_id: error.runId || null });
    }
  } catch (error) {
    Logger.error('[Shortcut] Webhook 处理错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
