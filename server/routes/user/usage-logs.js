'use strict';

// 用户端 子路由：usage-logs

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { shanghaiDateRange, formatShanghaiDateTime } = require('../../utils/timezone');
const { buildUserUsageLogsFilter, MODEL_NAME_SELECT } = require('../../utils/usage-logs-filter');

const { csvEscapeUser } = require('./shared');

router.get('/usage-logs', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = (page - 1) * limit;
    const { where, params, idx: startIdx, fromSql } = buildUserUsageLogsFilter(userId, req.query);
    let idx = startIdx;

    const countResult = await pool.query(
      `SELECT COUNT(*) ${fromSql} ${where}`, params
    );
    const total = parseInt(countResult.rows[0].count);

    const dataParams = [...params, limit, offset];
    const result = await pool.query(`
      SELECT
        u.id,
        u.user_id,
        u.model_id,
        u.api_key_id,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.provider_id,
        u.request_type,
        COALESCE(u.request_source, 'unknown') as request_source,
        u.user_agent,
        u.latency_ms,
        u.ip_address,
        u.cost,
        u.created_at,
        ak.key_prefix,
        ak.name as key_name,
        m.series,
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name,
        m.upstream_model_id,
        u.requested_model,
        u.resolved_model,
        u.response_model,
        p.name as provider_name
      ${fromSql}
      ${where}
      ORDER BY u.created_at DESC
      LIMIT $${idx++} OFFSET $${idx++}
    `, dataParams);

    res.json({ total, page, logs: result.rows });
  } catch (error) {
    Logger.error('[用户调用记录] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 导出当前用户调用记录（CSV，最多 5 万条）
router.get('/usage-logs/export', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const maxRows = Math.min(parseInt(req.query.limit) || 50000, 50000);
    const { where, params, idx: startIdx, fromSql } = buildUserUsageLogsFilter(userId, req.query);
    let idx = startIdx;

    const result = await pool.query(`
      SELECT
        u.created_at,
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name,
        m.upstream_model_id,
        u.requested_model,
        u.resolved_model,
        u.response_model,
        m.series,
        p.name as provider_name,
        ak.key_prefix,
        ak.name as key_name,
        u.request_type,
        COALESCE(u.request_source, 'unknown') as request_source,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.cost,
        u.latency_ms,
        u.is_stream,
        u.ttft_ms,
        u.tpot_ms,
        u.output_tps,
        u.e2e_ms,
        u.upstream_processing_ms,
        u.service_tier,
        u.ip_address
      ${fromSql}
      ${where}
      ORDER BY u.created_at DESC
      LIMIT $${idx++}
    `, [...params, maxRows]);

    const { sourceLabel } = require('../../utils/request-source');
    const header = [
      '时间', '模型', '上游模型ID', '系列', '供应商',
      'Key前缀', 'Key名称', '请求类型', '客户端', '总Token', '输入Token', '输出Token',
      '缓存Token', '积分', '延迟ms', '流式', 'TTFTms', 'TPOTms', '输出TPS', 'E2Ems', '上游处理ms', '服务层级',
      'IP', '客户端请求模型', '路由模型', '上游响应模型'
    ];

    const lines = [header.map(csvEscapeUser).join(',')];
    for (const row of result.rows) {
      const created = formatShanghaiDateTime(row.created_at);
      lines.push([
        created,
        row.model_name || '',
        row.upstream_model_id || '',
        row.series || '',
        row.provider_name || '',
        row.key_prefix || '',
        row.key_name || '',
        row.request_type || '',
        sourceLabel(row.request_source),
        row.tokens_used || 0,
        row.prompt_tokens || 0,
        row.completion_tokens || 0,
        row.cached_tokens || 0,
        row.cost != null ? row.cost : '',
        row.latency_ms != null ? row.latency_ms : '',
        row.is_stream == null ? '' : (row.is_stream ? '是' : '否'),
        row.ttft_ms != null ? row.ttft_ms : '',
        row.tpot_ms != null ? row.tpot_ms : '',
        row.output_tps != null ? row.output_tps : '',
        row.e2e_ms != null ? row.e2e_ms : '',
        row.upstream_processing_ms != null ? row.upstream_processing_ms : '',
        row.service_tier || '',
        row.ip_address || '',
        row.requested_model || '',
        row.resolved_model || '',
        row.response_model || ''
      ].map(csvEscapeUser).join(','));
    }

    const stamp = formatShanghaiDateTime(new Date()).replace(/[: ]/g, '-');
    const bom = '\uFEFF';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="my-usage-logs-${stamp}.csv"`);
    res.send(bom + lines.join('\n'));
    Logger.info(`[用量导出] user=${userId} 导出 ${result.rows.length} 条`);
  } catch (error) {
    Logger.error('[用户导出调用记录] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取当前用户单条调用记录详情（含 messages / response 大字段，仅限本人，须在 /export 之后注册）
router.get('/usage-logs/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: '无效的 ID' });

    const { fromSql } = buildUserUsageLogsFilter(userId, req.query);
    const result = await pool.query(`
      SELECT
        u.id,
        u.user_id,
        u.model_id,
        u.api_key_id,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.provider_id,
        u.request_type,
        COALESCE(u.request_source, 'unknown') as request_source,
        u.user_agent,
        u.latency_ms,
        u.is_stream,
        u.ttft_ms,
        u.upstream_first_byte_ms,
        u.generation_ms,
        u.tpot_ms,
        u.output_tps,
        u.e2e_ms,
        u.upstream_processing_ms,
        u.service_tier,
        u.rate_limit,
        u.ip_address,
        u.messages,
        u.response,
        u.cost,
        u.created_at,
        ak.key_prefix,
        ak.name as key_name,
        m.series,
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name,
        m.upstream_model_id,
        u.requested_model,
        u.resolved_model,
        u.response_model,
        p.name as provider_name
      ${fromSql}
      WHERE u.id = $1 AND u.user_id = $2
    `, [id, userId]);

    if (!result.rows.length) return res.status(404).json({ error: '记录不存在' });
    res.json({ log: result.rows[0] });
  } catch (error) {
    Logger.error('[用户调用详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取统计筛选选项（用户用过的模型、供应商、所属 Team）
router.get('/stats/filters', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;

    const [modelsRes, providersRes, teamsRes, sourcesRes] = await Promise.all([
      // 用户用过的模型（去重，取最新名称）
      pool.query(`
        SELECT DISTINCT ur.model_id, COALESCE(m.name, ur.model_id) AS name
        FROM usage_records ur
        LEFT JOIN models m ON ur.model_id = m.id
        WHERE ur.user_id = $1 AND ur.model_id IS NOT NULL
        ORDER BY name
      `, [userId]),
      // 用户用过的供应商
      pool.query(`
        SELECT DISTINCT ur.provider_id, COALESCE(p.name, ur.provider_id) AS name
        FROM usage_records ur
        LEFT JOIN providers p ON ur.provider_id = p.id
        WHERE ur.user_id = $1 AND ur.provider_id IS NOT NULL
        ORDER BY name
      `, [userId]),
      // 用户所属的 Team
      pool.query(`
        SELECT t.id, t.name
        FROM teams t
        JOIN user_teams ut ON t.id = ut.team_id
        WHERE ut.user_id = $1
        ORDER BY t.name
      `, [userId]),
      pool.query(`
        SELECT DISTINCT COALESCE(NULLIF(ur.request_source, ''), 'unknown') AS id
        FROM usage_records ur
        WHERE ur.user_id = $1
        ORDER BY id
      `, [userId])
    ]);

    const { sourceLabel, REQUEST_SOURCES } = require('../../utils/request-source');
    const sources = (sourcesRes.rows || []).map((r) => ({
      id: r.id,
      name: sourceLabel(r.id)
    }));
    // 始终提供四工具 + 未知选项，便于筛选未出现过的客户端
    const known = new Set(sources.map((s) => s.id));
    for (const id of Object.values(REQUEST_SOURCES)) {
      if (!known.has(id)) sources.push({ id, name: sourceLabel(id) });
    }

    res.json({
      sources,
      models: modelsRes.rows,
      providers: providersRes.rows,
      teams: teamsRes.rows
    });
  } catch (error) {
    Logger.error('[获取统计筛选选项] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 排行榜
router.get('/leaderboard', requireAuth, async (req, res) => {
  try {
    const days = Math.max(1, parseInt(req.query.days) || 30);
    const sort = req.query.sort || 'tokens';
    const currentUserId = req.authUser.id;

    // 白名单验证排序字段，防 SQL 注入
    const sortMap = {
      'tokens': { sql: 'total_tokens', dir: 'DESC' },
      'requests': { sql: 'total_requests', dir: 'DESC' },
      'points': { sql: 'total_points', dir: 'DESC' },
      'balance': { sql: 'balance', dir: 'DESC' },
      'cache': { sql: 'total_tokens', dir: 'DESC' }
    };
    const sortDef = sortMap[sort] || sortMap['tokens'];

    // 1. 从 quota_data 获取主排行数据（已按小时聚合，性能好）
    const mainQuery = `
      SELECT
        u.id AS user_id,
        u.username,
        u.avatar,
        COALESCE(SUM(qd.count), 0)::BIGINT AS total_requests,
        COALESCE(SUM(qd.weighted_tokens), 0)::BIGINT AS total_tokens,
        COALESCE(SUM(qd.quota), 0)::DECIMAL(10,4) AS total_points,
        COALESCE(u.balance, 0) + COALESCE(u.refund_balance, 0) AS balance
      FROM users u
      LEFT JOIN quota_data qd ON qd.user_id = u.id
        AND qd.created_at >= NOW() - $1::INTERVAL
      GROUP BY u.id, u.username, u.avatar, u.balance, u.refund_balance
      HAVING COALESCE(SUM(qd.count), 0) > 0
      ORDER BY ${sortDef.sql} ${sortDef.dir} NULLS LAST
      LIMIT 100
    `;

    const mainResult = await pool.query(mainQuery, [`${days} days`]);
    const users = mainResult.rows;

    if (users.length === 0) {
      return res.json({ leaderboard: [], totalUsers: 0, currentUserRank: 0 });
    }

    // 2. 从 usage_records 获取缓存命中率（只查排行榜中的用户）
    const userIds = users.map(u => u.user_id);
    const cacheResult = await pool.query(`
      SELECT
        user_id,
        COALESCE(SUM(prompt_tokens), 0)::BIGINT AS total_prompt,
        COALESCE(SUM(cached_tokens), 0)::BIGINT AS total_cached
      FROM usage_records
      WHERE created_at >= NOW() - $1::INTERVAL
        AND user_id = ANY($2::INT[])
      GROUP BY user_id
    `, [`${days} days`, userIds]);

    const cacheMap = Object.fromEntries(
      cacheResult.rows.map(r => [r.user_id, {
        total_prompt: parseInt(r.total_prompt) || 0,
        total_cached: parseInt(r.total_cached) || 0
      }])
    );

    // 3. 合并数据并计算缓存命中率
    let leaderboard = users.map(u => {
      const cache = cacheMap[u.user_id] || { total_prompt: 0, total_cached: 0 };
      const cacheHitRate = cache.total_prompt > 0
        ? parseFloat(((cache.total_cached / cache.total_prompt) * 100).toFixed(2))
        : 0;
      return {
        userId: u.user_id,
        username: u.username,
        avatar: u.avatar,
        totalRequests: parseInt(u.total_requests) || 0,
        totalTokens: parseInt(u.total_tokens) || 0,
        totalPoints: parseFloat(u.total_points) || 0,
        totalPrompt: cache.total_prompt,
        totalCached: cache.total_cached,
        cacheHitRate,
        balance: parseFloat(u.balance) || 0
      };
    });

    // 缓存命中率排序需要在 JS 回排（SQL 中未直接计算）
    if (sort === 'cache') {
      leaderboard.sort((a, b) => b.cacheHitRate - a.cacheHitRate);
    }

    // 4. 计算排名并标记当前用户
    let currentUserRank = 0;
    leaderboard.forEach((u, idx) => {
      u.rank = idx + 1;
      u.isCurrentUser = u.userId === currentUserId;
      if (u.userId === currentUserId) {
        currentUserRank = u.rank;
      }
    });

    res.json({
      leaderboard,
      totalUsers: leaderboard.length,
      currentUserRank
    });
  } catch (error) {
    Logger.error('[获取排行榜] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
