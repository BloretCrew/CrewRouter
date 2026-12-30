'use strict';

// 公共 Webhook / 表单触发：POST /api/shortcuts/hooks/:shortcutId/:token
// 与 /api/shortcuts/forms/:shortcutId/:token。
// 仅凭随机令牌触发绑定的快捷指令，按快捷指令所有者权限执行；支持签名、限流、
// 同步/异步响应、自定义响应模板与调用日志。

const express = require('express');
const crypto = require('crypto');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { hashToken, loadShortcutWithTriggers } = require('../utils/shortcut-triggers');
const { runShortcut } = require('../utils/shortcut-runner');
const { interpolate } = require('../utils/shortcut-expression');
const { MAX_INPUT_BYTES, MAX_DURATION_MS } = require('../utils/shortcut-validation');

const router = express.Router();
const rateState = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

function allowRequest(key, limit = RATE_MAX) {
  const now = Date.now();
  const list = (rateState.get(key) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (list.length >= limit) return false;
  list.push(now);
  rateState.set(key, list);
  if (rateState.size > 5000) rateState.delete(rateState.keys().next().value);
  return true;
}

function resetWebhookRateState() {
  rateState.clear();
}

function verifyWebhookSignature(triggerConfig, rawBody, headerValue) {
  const cfg = triggerConfig && typeof triggerConfig === 'object' ? triggerConfig : {};
  if (!cfg.signature_header || !cfg.signature_secret) return { ok: true, skipped: true };
  if (!headerValue) return { ok: false, error: '缺少签名请求头' };
  const provided = String(headerValue).trim().replace(/^sha256=/i, '');
  const expected = crypto.createHmac('sha256', String(cfg.signature_secret)).update(String(rawBody || '')).digest('hex');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return { ok: false, error: '签名不匹配' };
  return crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, error: '签名不匹配' };
}

function renderResponseTemplate(template, { input, output, result, triggerType }) {
  const ctx = {
    input,
    lastOutput: output,
    variables: { output, result, input },
    stepOutputs: new Map(),
    trigger: { type: triggerType, id: '', config: {} },
  };
  return interpolate(ctx, String(template || ''));
}

async function writeLog(db, entry) {
  try {
    await db.query(
      `INSERT INTO shortcut_webhook_logs
         (shortcut_id, trigger_id, status, status_code, input, output, error, duration_ms, ip, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, NOW())`,
      [
        entry.shortcut_id || '',
        entry.trigger_id || '',
        entry.status || 'success',
        entry.status_code || 200,
        JSON.stringify(entry.input ?? null),
        JSON.stringify(entry.output ?? null),
        entry.error || null,
        entry.duration_ms || 0,
        entry.ip || '',
      ]
    );
  } catch (error) {
    Logger.warn(`[Shortcut] 写入 Webhook 调用日志失败: ${error.message}`);
  }
}

function findTriggerRow(db, shortcutId, tokenHash, kind) {
  const types = kind === 'form' ? ['form'] : ['webhook'];
  return db.query(
    `SELECT t.id AS trigger_id, t.config AS trigger_config
       FROM shortcut_triggers t
       JOIN shortcuts s ON s.id = t.shortcut_id
      WHERE t.shortcut_id = $1 AND t.type = ANY($2::text[]) AND t.enabled = TRUE
        AND t.token_hash = $3 AND s.enabled = TRUE AND s.draft = FALSE
      LIMIT 1`,
    [shortcutId, types, tokenHash]
  );
}

async function handlePublicTrigger({ req, res, db = pool, kind = 'webhook', runShortcutFn = runShortcut, deps = null }) {
  const shortcutId = String(req.params.shortcutId || '').trim();
  const token = String(req.params.token || '').trim();
  if (!shortcutId || !token || token.length > 200) return res.status(404).json({ error: 'Webhook 不存在' });
  const startedAt = Date.now();
  const ip = req.ip || req.socket?.remoteAddress || '';
  try {
    const tokenHash = hashToken(token);
    const r = await findTriggerRow(db, shortcutId, tokenHash, kind);
    if (!r.rows?.[0]) return res.status(404).json({ error: kind === 'form' ? '表单不存在或已停用' : 'Webhook 不存在或已停用' });
    const triggerConfig = r.rows[0].trigger_config && typeof r.rows[0].trigger_config === 'object' ? r.rows[0].trigger_config : {};
    const triggerId = r.rows[0].trigger_id;
    const limit = Math.max(1, Number(triggerConfig.rate_limit_per_minute) || RATE_MAX);
    if (!allowRequest(`${shortcutId}:${ip}`, limit)) {
      await writeLog(db, { shortcut_id: shortcutId, trigger_id: triggerId, status: 'rejected', status_code: 429, input: req.body, error: '触发过于频繁', duration_ms: Date.now() - startedAt, ip });
      return res.status(429).json({ error: '触发过于频繁，请稍后再试' });
    }
    if (kind === 'webhook' && triggerConfig.signature_header) {
      const headerValue = req.headers?.[String(triggerConfig.signature_header).toLowerCase()];
      const rawBody = req.rawBody !== undefined ? req.rawBody : JSON.stringify(req.body || {});
      const sig = verifyWebhookSignature(triggerConfig, rawBody, headerValue);
      if (!sig.ok) {
        await writeLog(db, { shortcut_id: shortcutId, trigger_id: triggerId, status: 'rejected', status_code: 401, input: req.body, error: sig.error, duration_ms: Date.now() - startedAt, ip });
        return res.status(401).json({ error: sig.error || '签名校验失败' });
      }
    }
    const shortcut = await loadShortcutWithTriggers(db, shortcutId);
    if (!shortcut || shortcut.enabled === false || shortcut.draft === true) {
      return res.status(404).json({ error: '快捷指令不存在或已停用' });
    }
    const trigger = (shortcut.triggers || []).find(t => t.id === triggerId && t.type === (kind === 'form' ? 'form' : 'webhook'));
    if (!trigger) return res.status(404).json({ error: '触发器不存在或已停用' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = body.input !== undefined ? body.input : (body.payload !== undefined ? body.payload : body);
    let inputBytes = 0;
    try { inputBytes = Buffer.byteLength(JSON.stringify(input ?? null)); } catch (_) { inputBytes = MAX_INPUT_BYTES + 1; }
    if (inputBytes > MAX_INPUT_BYTES) return res.status(413).json({ error: '输入过大' });

    const opts = {
      db,
      userId: shortcut.userId,
      shortcut,
      trigger,
      triggerType: kind === 'form' ? 'form' : 'webhook',
      input,
      request: body.request && typeof body.request === 'object' ? body.request : null,
      deps,
      timeoutMs: Math.min(MAX_DURATION_MS, 60000),
    };
    const asyncMode = String(req.query?.async || '') === '1' || triggerConfig.response_mode === 'async';
    if (asyncMode) {
      Promise.resolve(runShortcutFn(opts)).catch(error => Logger.warn(`[Shortcut] Webhook 异步运行失败 ${shortcutId}: ${error.message}`));
      return res.json({ ok: true, queued: true });
    }
    try {
      const result = await runShortcutFn(opts);
      const statusCode = Math.max(100, Math.min(599, Number(triggerConfig.response_status) || 200));
      await writeLog(db, {
        shortcut_id: shortcutId,
        trigger_id: triggerId,
        status: 'success',
        status_code: statusCode,
        input,
        output: result.output,
        duration_ms: Date.now() - startedAt,
        ip,
      });
      if (triggerConfig.response_template) {
        const rendered = renderResponseTemplate(triggerConfig.response_template, { input, output: result.output, result, triggerType: kind });
        res.status(statusCode).send(typeof rendered === 'string' ? rendered : JSON.stringify(rendered));
        return;
      }
      if (kind === 'form') {
        return res.status(statusCode).json({ ok: true, message: triggerConfig.success_message || '已提交', run_id: result.runId, status: result.status, output: result.output });
      }
      res.status(statusCode).json({
        ok: true,
        run_id: result.runId,
        status: result.status,
        output: result.output,
        variables: result.variables,
        duration_ms: result.durationMs,
      });
    } catch (error) {
      await writeLog(db, {
        shortcut_id: shortcutId,
        trigger_id: triggerId,
        status: 'failed',
        status_code: 400,
        input,
        error: error.message || '快捷指令运行失败',
        duration_ms: Date.now() - startedAt,
        ip,
      });
      res.status(400).json({ ok: false, error: error.message || '快捷指令运行失败', run_id: error.runId || null });
    }
  } catch (error) {
    Logger.error('[Shortcut] Webhook 处理错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
}

router.post('/hooks/:shortcutId/:token', (req, res) => handlePublicTrigger({ req, res, kind: 'webhook' }));
router.post('/forms/:shortcutId/:token', (req, res) => handlePublicTrigger({ req, res, kind: 'form' }));
router.get('/forms/:shortcutId/:token', async (req, res) => {
  const shortcutId = String(req.params.shortcutId || '').trim();
  const token = String(req.params.token || '').trim();
  if (!shortcutId || !token || token.length > 200) return res.status(404).json({ error: '表单不存在' });
  try {
    const r = await findTriggerRow(pool, shortcutId, hashToken(token), 'form');
    if (!r.rows?.[0]) return res.status(404).json({ error: '表单不存在或已停用' });
    const cfg = r.rows[0].trigger_config || {};
    res.json({
      ok: true,
      form: {
        title: cfg.title || '',
        description: cfg.description || '',
        fields: Array.isArray(cfg.fields) ? cfg.fields : [],
        success_message: cfg.success_message || '已提交',
      },
    });
  } catch (error) {
    Logger.error('[Shortcut] 获取表单错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
module.exports.handlePublicTrigger = handlePublicTrigger;
module.exports.verifyWebhookSignature = verifyWebhookSignature;
module.exports.resetWebhookRateState = resetWebhookRateState;
module.exports.renderResponseTemplate = renderResponseTemplate;
module.exports.allowRequest = allowRequest;
