'use strict';

// 用户端 子路由：trace-sessions

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');

const { csvEscapeUser } = require('./shared');

// 跟踪报告：按用户隔离，报告永久保留；详情首次打开时标记已查看。
router.get('/trace-sessions', requireAuth, async (req, res) => {
  try {
    const unviewed = String(req.query.unviewed || '') === '1';
    const r = await pool.query(`SELECT ts.*, ak.name AS api_key_name FROM trace_sessions ts LEFT JOIN api_keys ak ON ak.id = ts.api_key_id WHERE ts.user_id = $1 AND ts.status = 'completed' ${unviewed ? 'AND ts.viewed_at IS NULL' : ''} ORDER BY ts.started_at DESC LIMIT 100`, [req.authUser.id]);
    res.json(r.rows);
  } catch (e) { Logger.error('[跟踪报告列表] 错误:', e); res.status(500).json({ error: '服务器错误' }); }
});

router.get('/trace-sessions/:publicId', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(`UPDATE trace_sessions SET viewed_at = COALESCE(viewed_at, CURRENT_TIMESTAMP) WHERE public_id = $1 AND user_id = $2 RETURNING *`, [req.params.publicId, req.authUser.id]);
    if (!r.rows.length) return res.status(404).json({ error: '报告不存在' });
    const events = await pool.query(`SELECT te.*, COALESCE(ur.requested_model, te.request_params->'model_identity'->>'requested_model') AS requested_model,
      COALESCE(ur.resolved_model, te.request_params->'model_identity'->>'resolved_model') AS resolved_model,
      COALESCE(ur.response_model, te.request_params->'model_identity'->>'response_model') AS response_model, ur.plugin_meta->'request_semantics' AS semantics
      FROM trace_events te
      LEFT JOIN usage_records ur ON ur.id = te.usage_record_id AND ur.user_id = $2
      WHERE te.session_id = $1 ORDER BY te.created_at, te.id`, [r.rows[0].id, req.authUser.id]);
    res.json({ session: r.rows[0], events: events.rows });
  } catch (e) { Logger.error('[跟踪报告详情] 错误:', e); res.status(500).json({ error: '服务器错误' }); }
});

router.get('/trace-sessions/:publicId/export', requireAuth, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM trace_sessions WHERE public_id = $1 AND user_id = $2', [req.params.publicId, req.authUser.id]);
    if (!r.rows.length) return res.status(404).json({ error: '报告不存在' });
    const events = await pool.query(`SELECT te.*, COALESCE(ur.requested_model, te.request_params->'model_identity'->>'requested_model') AS requested_model,
      COALESCE(ur.resolved_model, te.request_params->'model_identity'->>'resolved_model') AS resolved_model,
      COALESCE(ur.response_model, te.request_params->'model_identity'->>'response_model') AS response_model
      FROM trace_events te
      LEFT JOIN usage_records ur ON ur.id = te.usage_record_id AND ur.user_id = $2
      WHERE te.session_id = $1 ORDER BY te.created_at, te.id`, [r.rows[0].id, req.authUser.id]);
    const format = String(req.query.format || 'json').toLowerCase();
    if (format !== 'csv') return res.json({ session: r.rows[0], events: events.rows });
    const columns = ['id','created_at','ok','http_status','error','request_type','request_source','model_id','provider_id','tokens_used','prompt_tokens','completion_tokens','cached_tokens','weighted_tokens','cost','latency_ms','messages','response','reasoning_content','request_params','finish_reason','requested_model','resolved_model','response_model'];
    const quote = value => csvEscapeUser(typeof value === 'object' && value !== null ? JSON.stringify(value) : value);
    const csv = [columns.join(','), ...events.rows.map(row => columns.map(c => quote(row[c])).join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="trace-${req.params.publicId}.csv"`);
    res.send(`\ufeff${csv}`);
  } catch (e) { Logger.error('[跟踪报告下载] 错误:', e); res.status(500).json({ error: '服务器错误' }); }
});

module.exports = router;
