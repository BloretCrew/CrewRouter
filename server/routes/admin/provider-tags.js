'use strict';

// 管理端 子路由：provider-tags

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');

// 创建供应商标签
router.post('/provider-tags', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { name, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: '标签名不能为空' });
    const sortOrderResult = await pool.query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM provider_tags');
    const sortOrder = sortOrderResult.rows[0].next;
    const result = await pool.query('INSERT INTO provider_tags (name, color, sort_order) VALUES ($1, $2, $3) RETURNING id, name, color, sort_order', [name.trim(), color || '#3b82f6', sortOrder]);
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: '标签名已存在' });
    Logger.error('[创建供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新供应商标签
router.put('/provider-tags/:id', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { name, color } = req.body;
    const result = await pool.query('UPDATE provider_tags SET name = COALESCE($1, name), color = COALESCE($2, color) WHERE id = $3 RETURNING id, name, color, sort_order', [name || null, color || null, req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: '标签不存在' });
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: '标签名已存在' });
    Logger.error('[更新供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除供应商标签（级联删除关联）
router.delete('/provider-tags/:id', requireAuth, requireProviderManager, async (req, res) => {
  try {
    await pool.query('DELETE FROM provider_tags WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[删除供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 供应商标签排序
router.put('/provider-tags/reorder', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { orderedIds } = req.body;
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: '参数错误' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < orderedIds.length; i++) {
        await client.query('UPDATE provider_tags SET sort_order = $1 WHERE id = $2', [i, orderedIds[i]]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
    res.json({ success: true });
  } catch (error) {
    Logger.error('[供应商标签排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置供应商的标签（替换模式：先删后插）
router.put('/providers/:id/tags', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { tagIds } = req.body;
    if (!Array.isArray(tagIds)) return res.status(400).json({ error: '参数错误' });
    const providerCheck = await pool.query('SELECT id FROM providers WHERE id = $1', [req.params.id]);
    if (providerCheck.rows.length === 0) return res.status(404).json({ error: '供应商不存在' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM provider_tag_assignments WHERE provider_id = $1', [req.params.id]);
      for (const tagId of tagIds) {
        await client.query('INSERT INTO provider_tag_assignments (provider_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.params.id, tagId]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
    // 返回更新后的标签
    const tagsResult = await pool.query(`
      SELECT pt.id, pt.name, pt.color FROM provider_tag_assignments pta
      JOIN provider_tags pt ON pta.tag_id = pt.id WHERE pta.provider_id = $1 ORDER BY pt.sort_order
    `, [req.params.id]);
    res.json({ success: true, tags: tagsResult.rows });
  } catch (error) {
    Logger.error('[设置供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ========== 操作日志查询（管理员） ==========
router.get('/audit-logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10) || 50, 1), 200);
    const offset = (page - 1) * limit;
    const userId = (req.query.user_id || '').trim();
    const action = (req.query.action || '').trim();
    const resourceType = (req.query.resource_type || '').trim();
    const q = (req.query.q || '').trim();

    const whereParts = [];
    const params = [];
    let idx = 1;
    if (userId) { whereParts.push(`user_id = $${idx++}`); params.push(parseInt(userId, 10)); }
    if (action) { whereParts.push(`action = $${idx++}`); params.push(action); }
    if (resourceType) { whereParts.push(`resource_type = $${idx++}`); params.push(resourceType); }
    if (q) { whereParts.push(`(username ILIKE $${idx} OR description ILIKE $${idx})`); params.push(`%${q}%`); idx++; }
    const where = whereParts.length ? whereParts.join(' AND ') : 'TRUE';

    const countResult = await pool.query(`SELECT COUNT(*)::int AS count FROM operation_logs WHERE ${where}`, params);
    const total = countResult.rows[0].count;

    const listParams = [...params, limit, offset];
    const result = await pool.query(
      `SELECT id, user_id, username, is_admin, action, resource_type, resource_id,
              description, details, ip_address, user_agent, status, duration_ms, created_at
       FROM operation_logs
       WHERE ${where}
       ORDER BY created_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      listParams
    );

    res.json({ items: result.rows, total, page, limit });
  } catch (error) {
    Logger.error('[管理端操作日志查询] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
