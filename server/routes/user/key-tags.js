'use strict';

// 用户端 子路由：key-tags

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');

const { withApiKeyWrite } = require('./shared');

// ========== API Key 标签系统 ==========
// 获取所有标签
router.get('/key-tags', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, color, sort_order, created_at
      FROM key_tags
      WHERE user_id = $1
      ORDER BY sort_order ASC, id ASC
    `, [req.authUser.id]);
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 创建标签
router.post('/key-tags', requireAuth, async (req, res) => {
  const { name, color } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: '标签名不能为空' });
  try {
    // 自动分配 sort_order
    const maxResult = await pool.query(
      `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM key_tags WHERE user_id = $1`,
      [req.authUser.id]
    );
    const sortOrder = maxResult.rows[0].next_order;
    const result = await pool.query(`
      INSERT INTO key_tags (user_id, name, color, sort_order)
      VALUES ($1, $2, $3, $4)
      RETURNING id, name, color, sort_order, created_at
    `, [req.authUser.id, name.trim(), color || '#3b82f6', sortOrder]);
    res.status(201).json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') { // unique violation
      return res.status(409).json({ error: '标签名已存在' });
    }
    Logger.error('[创建标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新标签
router.put('/key-tags/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { name, color } = req.body;
  try {
    const result = await pool.query(`
      UPDATE key_tags SET name = COALESCE($1, name), color = COALESCE($2, color)
      WHERE id = $3 AND user_id = $4
      RETURNING id, name, color, sort_order, created_at
    `, [name ? name.trim() : null, color, id, req.authUser.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: '标签不存在' });
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: '标签名已存在' });
    Logger.error('[更新标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除标签
router.delete('/key-tags/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      `DELETE FROM key_tags WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, req.authUser.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: '标签不存在' });
    res.json({ success: true });
  } catch (error) {
    Logger.error('[删除标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 标签排序
router.put('/key-tags/reorder', requireAuth, async (req, res) => {
  const { orderedIds } = req.body;
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return res.status(400).json({ error: 'orderedIds 数组不能为空' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < orderedIds.length; i++) {
      const r = await client.query(
        `UPDATE key_tags SET sort_order = $1 WHERE id = $2 AND user_id = $3`,
        [i, orderedIds[i], req.authUser.id]
      );
      if (r.rowCount === 0) {
        throw { status: 404, message: `标签 ${orderedIds[i]} 不存在` };
      }
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.status) return res.status(error.status).json({ error: error.message });
    Logger.error('[标签排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    client.release();
  }
});

// 设置指定 API Key 的标签
// 为 API Key 指定独立的用户自定义分组
router.put('/api-keys/:id/tags', requireAuth, auditMiddleware(ACTIONS.API_KEY_TAGS, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} 标签`,
  detailsFrom: (req) => ({ tag_ids: req.body?.tagIds }),
}), async (req, res) => {
  const { id } = req.params;
  const tagIds = req.body?.tagIds;
  if (!Array.isArray(tagIds)) return res.status(400).json({ error: 'tagIds 必须为数组' });

  try {
    return await withApiKeyWrite(req, res, { ownerOnly: true, deniedMessage: '仅发起者可管理密钥标签' }, async (db, res, invalidateAfterCommit) => {
      const client = db;
      // 标签属于发起者的个人分类体系，仅发起者可修改，成员只读。

      // 校验所有标签归属发起者
      if (tagIds.length > 0) {
        const tagCheck = await client.query(
          `SELECT id FROM key_tags WHERE id = ANY($1) AND user_id = $2`,
          [tagIds, req.authUser.id]
        );
        if (tagCheck.rows.length !== tagIds.length) {
          return res.status(400).json({ error: '部分标签不存在或无权访问' });
        }
      }

      await client.query(`DELETE FROM api_key_tags WHERE api_key_id = $1`, [id]);
      for (const tagId of tagIds) {
        await client.query(
          `INSERT INTO api_key_tags (api_key_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, tagId]
        );
      }

      // 返回更新后的标签
      const tagsResult = await client.query(`
        SELECT kt.id, kt.name, kt.color
        FROM api_key_tags akt
        JOIN key_tags kt ON akt.tag_id = kt.id
        WHERE akt.api_key_id = $1
        ORDER BY kt.sort_order
      `, [id]);
      res.json({ tags: tagsResult.rows });
    });
  } catch (error) {
    Logger.error('[设置标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
