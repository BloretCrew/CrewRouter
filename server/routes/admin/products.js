'use strict';

// 管理端 子路由：products

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { parseGrokAuthConfig } = require('../../utils/grok-usage');

// 创建商品
router.post('/products', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_PRODUCT, {
  resourceType: 'product',
  resourceIdFrom: (req, res) => res._logBody?.id,
  descriptionFrom: (req) => `创建商品「${req.body?.name || '-'}」`,
}), async (req, res) => {
  const { name, description, price, image_url, link, is_active, sort_order } = req.body;
  if (!name) {
    return res.status(400).json({ error: '商品名称不能为空' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO products (name, description, price, image_url, link, is_active, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [name, description || '', price || 0, image_url || '', link || '', is_active !== false, sort_order || 0]
    );
    res.json(result.rows[0]);
  } catch (error) {
    Logger.error('[创建商品] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新商品
router.put('/products/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, description, price, image_url, link, is_active, sort_order } = req.body;
  try {
    const result = await pool.query(
      `UPDATE products SET name = $1, description = $2, price = $3, image_url = $4, link = $5, is_active = $6, sort_order = $7, updated_at = CURRENT_TIMESTAMP
       WHERE id = $8 RETURNING *`,
      [name, description, price, image_url, link, is_active, sort_order, req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: '商品不存在' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    Logger.error('[更新商品] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除商品
router.delete('/products/:id', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_PRODUCT, {
  resourceType: 'product',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除商品 #${req.params.id}`,
}), async (req, res) => {
  try {
    await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[删除商品] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量删除商品
router.post('/products/batch-delete', requireAuth, requireAdmin, async (req, res) => {
  const { ids } = req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择要删除的商品' });
  }
  try {
    await pool.query('DELETE FROM products WHERE id = ANY($1)', [ids]);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[批量删除商品] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ========== 导入配置 ==========
router.post('/import-grok', requireAuth, requireAdmin, async (req, res) => {
  const { providerId, config } = req.body;
  if (!providerId) return res.status(400).json({ error: '请选择要绑定的供应商' });
  if (!config || typeof config !== 'object') return res.status(400).json({ error: '无效的配置内容' });
  try {
    const auth = parseGrokAuthConfig(config);
    if (!auth) return res.status(400).json({ error: '未找到有效的 Grok Token。auth.json 通常是包含 key、user_id 的账号映射，请确认文件来自 ~/.grok/auth.json' });
    const existing = await pool.query('SELECT id FROM providers WHERE id = $1', [providerId]);
    if (existing.rows.length === 0) return res.status(404).json({ error: '供应商不存在' });
    await pool.query(`
      UPDATE providers SET quota_enabled = TRUE, quota_mode = 'grok_billing',
        oauth_access_token = $1, oauth_refresh_token = $2, oauth_expires_at = $3,
        oauth_account_id = $4, oauth_issuer = $5, oauth_client_id = $6
      WHERE id = $7
    `, [auth.accessToken, auth.refreshToken || null, auth.expiresAt, auth.userId || null, auth.issuer || null, auth.clientId || null, providerId]);
    res.json({ success: true, providerId, updated: true });
  } catch (error) {
    Logger.error('[导入 SuperGrok 配置] 错误:', error);
    res.status(500).json({ error: '导入失败: ' + error.message });
  }
});

module.exports = router;
