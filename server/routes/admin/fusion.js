'use strict';

// 管理端 子路由：fusion

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');

// 获取单个 Fusion 配置
router.get('/fusion-configs/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM fusion_configs WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Fusion配置未找到' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    Logger.error('[获取Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 创建 Fusion 配置
router.post('/fusion-configs', requireAuth, requireAdmin, async (req, res) => {
  const { name, description, panel_models, judge_model_id, outer_model_id, max_panel_count, temperature, max_tokens, is_default, enabled } = req.body;

  if (!name || !panel_models || !judge_model_id || !outer_model_id) {
    return res.status(400).json({ error: '缺少必填字段: name, panel_models, judge_model_id, outer_model_id' });
  }

  try {
    // 如果设置为默认，先取消其他默认配置
    if (is_default) {
      await pool.query('UPDATE fusion_configs SET is_default = FALSE WHERE is_default = TRUE');
    }

    const result = await pool.query(
      `INSERT INTO fusion_configs (name, description, panel_models, judge_model_id, outer_model_id,
       max_panel_count, temperature, max_tokens, is_default, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [name, description || '', JSON.stringify(panel_models), judge_model_id, outer_model_id,
       max_panel_count || 8, temperature || 0.7, max_tokens || 4096, is_default || false, enabled !== false]
    );

    Logger.info(`[Fusion配置] 创建成功: id=${result.rows[0].id}, name=${name}`);
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') { // unique_violation
      return res.status(400).json({ error: '配置名称已存在' });
    }
    Logger.error('[创建Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新 Fusion 配置
router.put('/fusion-configs/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, description, panel_models, judge_model_id, outer_model_id, max_panel_count, temperature, max_tokens, is_default, enabled } = req.body;

  try {
    // 检查配置是否存在
    const existing = await pool.query('SELECT * FROM fusion_configs WHERE id = $1', [req.params.id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Fusion配置未找到' });
    }

    // 如果设置为默认，先取消其他默认配置
    if (is_default) {
      await pool.query('UPDATE fusion_configs SET is_default = FALSE WHERE is_default = TRUE AND id != $1', [req.params.id]);
    }

    const result = await pool.query(
      `UPDATE fusion_configs
       SET name = COALESCE($1, name),
           description = COALESCE($2, description),
           panel_models = COALESCE($3, panel_models),
           judge_model_id = COALESCE($4, judge_model_id),
           outer_model_id = COALESCE($5, outer_model_id),
           max_panel_count = COALESCE($6, max_panel_count),
           temperature = COALESCE($7, temperature),
           max_tokens = COALESCE($8, max_tokens),
           is_default = COALESCE($9, is_default),
           enabled = COALESCE($10, enabled),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $11
       RETURNING *`,
      [name, description, panel_models ? JSON.stringify(panel_models) : null,
       judge_model_id, outer_model_id, max_panel_count, temperature, max_tokens,
       is_default, enabled, req.params.id]
    );

    Logger.info(`[Fusion配置] 更新成功: id=${req.params.id}`);
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json({ error: '配置名称已存在' });
    }
    Logger.error('[更新Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除 Fusion 配置
router.delete('/fusion-configs/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM fusion_configs WHERE id = $1 RETURNING *', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Fusion配置未找到' });
    }

    Logger.info(`[Fusion配置] 删除成功: id=${req.params.id}, name=${result.rows[0].name}`);
    res.json({ success: true, message: '配置已删除' });
  } catch (error) {
    Logger.error('[删除Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量删除 Fusion 配置
router.post('/fusion-configs/batch-delete', requireAuth, requireAdmin, async (req, res) => {
  const { ids } = req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择要删除的配置' });
  }

  try {
    await pool.query('DELETE FROM fusion_configs WHERE id = ANY($1)', [ids]);
    Logger.info(`[Fusion配置] 批量删除: ${ids.length} 个配置`);
    res.json({ success: true, message: `已删除 ${ids.length} 个配置` });
  } catch (error) {
    Logger.error('[批量删除Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 Fusion 用量统计
router.get('/fusion-usage', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { user_id, start_date, end_date, limit = 100, offset = 0 } = req.query;

    let query = `
      SELECT fur.*, u.username, fc.name as config_name
      FROM fusion_usage_records fur
      LEFT JOIN users u ON fur.user_id = u.id
      LEFT JOIN fusion_configs fc ON fur.config_id = fc.id
      WHERE 1=1
    `;
    const params = [];
    let paramIndex = 1;

    if (user_id) {
      query += ` AND fur.user_id = $${paramIndex++}`;
      params.push(user_id);
    }

    if (start_date) {
      query += ` AND fur.created_at >= $${paramIndex++}`;
      params.push(start_date);
    }

    if (end_date) {
      query += ` AND fur.created_at <= $${paramIndex++}`;
      params.push(end_date);
    }

    query += ` ORDER BY fur.created_at DESC LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;
    params.push(parseInt(limit), parseInt(offset));

    const result = await pool.query(query, params);

    // 获取总数
    let countQuery = 'SELECT COUNT(*) FROM fusion_usage_records WHERE 1=1';
    const countParams = [];
    let countParamIndex = 1;

    if (user_id) {
      countQuery += ` AND user_id = $${countParamIndex++}`;
      countParams.push(user_id);
    }

    if (start_date) {
      countQuery += ` AND created_at >= $${countParamIndex++}`;
      countParams.push(start_date);
    }

    if (end_date) {
      countQuery += ` AND created_at <= $${countParamIndex++}`;
      countParams.push(end_date);
    }

    const countResult = await pool.query(countQuery, countParams);

    res.json({
      data: result.rows,
      total: parseInt(countResult.rows[0].count),
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (error) {
    Logger.error('[获取Fusion用量] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 Fusion 用量汇总统计
router.get('/fusion-usage/stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { start_date, end_date } = req.query;

    let query = `
      SELECT
        COUNT(*) as total_requests,
        SUM(total_tokens) as total_tokens,
        SUM(total_cost) as total_cost,
        AVG(latency_ms) as avg_latency,
        COUNT(DISTINCT user_id) as unique_users
      FROM fusion_usage_records
      WHERE 1=1
    `;
    const params = [];
    let paramIndex = 1;

    if (start_date) {
      query += ` AND created_at >= $${paramIndex++}`;
      params.push(start_date);
    }

    if (end_date) {
      query += ` AND created_at <= $${paramIndex++}`;
      params.push(end_date);
    }

    const result = await pool.query(query, params);

    res.json(result.rows[0]);
  } catch (error) {
    Logger.error('[获取Fusion统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 模型调用可用率（平台全局）
router.get('/models/uptime', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { getModelUptime, DEFAULT_DAYS } = require('../../utils/model-uptime');
    const ids = String(req.query.ids || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 200);
    const days = parseInt(req.query.days, 10) || DEFAULT_DAYS;
    const data = await getModelUptime(ids, days);
    res.json(data);
  } catch (error) {
    Logger.error('[管理员模型 uptime 批量] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
