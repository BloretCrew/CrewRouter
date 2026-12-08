'use strict';

// 用户端 子路由：audit

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');

// ========== 操作日志查询 ==========
router.get('/audit-logs', requireAuth, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10) || 50, 1), 200);
    const offset = (page - 1) * limit;
    const action = (req.query.action || '').trim();
    const resourceType = (req.query.resource_type || '').trim();
    const q = (req.query.q || '').trim();
    const status = (req.query.status || '').trim();
    const start = (req.query.start || '').trim();
    const end = (req.query.end || '').trim();

    const whereParts = ['user_id = $1'];
    const params = [req.authUser.id];
    let idx = 2;
    if (action) { whereParts.push(`action = $${idx++}`); params.push(action); }
    if (resourceType) { whereParts.push(`resource_type = $${idx++}`); params.push(resourceType); }
    if (q) {
      whereParts.push(`(action ILIKE $${idx} OR COALESCE(resource_type, '') ILIKE $${idx} OR COALESCE(CAST(resource_id AS TEXT), '') ILIKE $${idx} OR COALESCE(description, '') ILIKE $${idx} OR COALESCE(ip_address, '') ILIKE $${idx})`);
      params.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`);
      idx++;
    }
    if (status === 'success') { whereParts.push('COALESCE(status, 200) < 400'); }
    else if (status === 'error') { whereParts.push('status >= 400'); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      whereParts.push(`created_at >= $${idx++}::date`);
      params.push(start);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      whereParts.push(`created_at < ($${idx++}::date + INTERVAL '1 day')`);
      params.push(end);
    }
    const where = whereParts.join(' AND ');

    const countResult = await pool.query(`SELECT COUNT(*)::int AS count FROM operation_logs WHERE ${where}`, params);
    const total = countResult.rows[0].count;

    const listParams = [...params, limit, offset];
    const result = await pool.query(
      `SELECT id, action, resource_type, resource_id, description, details,
              ip_address, status, duration_ms, created_at
       FROM operation_logs
       WHERE ${where}
       ORDER BY created_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      listParams
    );

    res.json({ items: result.rows, total, page, limit });
  } catch (error) {
    Logger.error('[操作日志查询] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
