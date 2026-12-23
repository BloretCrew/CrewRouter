'use strict';

// 用户端 子路由：trace-sessions

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');

const { csvEscape } = require('../../utils/csv');
const { attachModelSeriesIconsInMemory } = require('../../utils/model-series');

const TRACE_EVENT_SELECT = `SELECT te.*,
  COALESCE(ur.requested_model, te.request_params->'model_identity'->>'requested_model') AS requested_model,
  COALESCE(ur.resolved_model, te.request_params->'model_identity'->>'resolved_model') AS resolved_model,
  COALESCE(ur.response_model, te.request_params->'model_identity'->>'response_model') AS response_model,
  COALESCE(model_direct.id, fallback_model.id, ur.model_id, te.model_id) AS resolved_model_id,
  COALESCE(model_direct.name, fallback_model.name, model_direct.upstream_model_id, fallback_model.upstream_model_id, te.model_id) AS model_name,
  COALESCE(model_direct.alias, fallback_model.alias, '') AS model_alias,
  COALESCE(NULLIF(model_direct.upstream_model_id, ''), NULLIF(fallback_model.upstream_model_id, ''), ur.model_id, te.model_id, '') AS model_upstream_id,
  COALESCE(model_direct.series, fallback_model.series, '') AS model_series,
  COALESCE(model_direct.icon_url, fallback_model.icon_url, '') AS model_icon_url,
  COALESCE(p.name, '') AS provider_name,
  COALESCE(p.base_url, '') AS provider_base_url,
  COALESCE(s.icon_url, '') AS model_series_icon_url,
  ur.plugin_meta->'request_semantics' AS semantics
  FROM trace_events te
  LEFT JOIN usage_records ur ON ur.id = te.usage_record_id AND ur.user_id = $2
  LEFT JOIN models model_direct
    ON model_direct.id = COALESCE(ur.model_id, te.model_id)
   AND (COALESCE(ur.provider_id, te.provider_id) IS NULL
        OR model_direct.provider = COALESCE(ur.provider_id, te.provider_id))
  LEFT JOIN models fallback_model
    ON fallback_model.provider = COALESCE(ur.provider_id, te.provider_id)
   AND fallback_model.upstream_model_id = COALESCE(ur.model_id, te.model_id)
   AND model_direct.id IS NULL
  LEFT JOIN providers p ON p.id = COALESCE(model_direct.provider, fallback_model.provider, ur.provider_id, te.provider_id)
  LEFT JOIN series s ON LOWER(TRIM(COALESCE(model_direct.series, fallback_model.series)))
                     = LOWER(TRIM(s.name))
  WHERE te.session_id = $1
  ORDER BY te.created_at, te.id`;

function attachTraceEventModels(rows) {
  const normalized = (rows || []).map(row => ({
    ...row,
    model: {
      id: row.resolved_model_id || row.model_id || '',
      model_id: row.resolved_model_id || row.model_id || '',
      name: row.model_name || row.model_id || '',
      alias: row.model_alias || '',
      upstream_model_id: row.model_upstream_id || row.model_id || '',
      series: row.model_series || '',
      model_series: row.model_series || '',
      icon_url: row.model_icon_url || '',
      series_icon_url: row.model_series_icon_url || '',
      provider_name: row.provider_name || '',
      provider_base_url: row.provider_base_url || ''
    }
  }));
  attachModelSeriesIconsInMemory(normalized.map(row => row.model));
  return normalized;
}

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
    const events = await pool.query(TRACE_EVENT_SELECT, [r.rows[0].id, req.authUser.id]);
    res.json({ session: r.rows[0], events: attachTraceEventModels(events.rows) });
  } catch (e) { Logger.error('[跟踪报告详情] 错误:', e); res.status(500).json({ error: '服务器错误' }); }
});

router.get('/trace-sessions/:publicId/export', requireAuth, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM trace_sessions WHERE public_id = $1 AND user_id = $2', [req.params.publicId, req.authUser.id]);
    if (!r.rows.length) return res.status(404).json({ error: '报告不存在' });
    const events = await pool.query(TRACE_EVENT_SELECT, [r.rows[0].id, req.authUser.id]);
    const normalizedEvents = attachTraceEventModels(events.rows);
    const format = String(req.query.format || 'json').toLowerCase();
    if (format !== 'csv') return res.json({ session: r.rows[0], events: normalizedEvents });
    const columns = ['id','created_at','ok','http_status','error','request_type','request_source','model_id','provider_id','tokens_used','prompt_tokens','completion_tokens','cached_tokens','weighted_tokens','cost','latency_ms','messages','response','reasoning_content','request_params','finish_reason','requested_model','resolved_model','response_model'];
    const quote = value => csvEscape(typeof value === 'object' && value !== null ? JSON.stringify(value) : value);
    const csv = [columns.join(','), ...normalizedEvents.map(row => columns.map(c => quote(row[c])).join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="trace-${req.params.publicId}.csv"`);
    res.send(`\ufeff${csv}`);
  } catch (e) { Logger.error('[跟踪报告下载] 错误:', e); res.status(500).json({ error: '服务器错误' }); }
});

module.exports = router;
