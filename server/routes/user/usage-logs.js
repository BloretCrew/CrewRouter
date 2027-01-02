'use strict';
const routeTrace = require('../../utils/gateway-route-trace');

// 用户端 子路由：usage-logs

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { buildUserUsageLogsFilter, readUsageLogsPage, usageLogsPageParams, attachModelIcons } = require('../../utils/usage-logs-filter');
const { sendUsageLogsExport } = require('../../utils/usage-logs-export');
const { readUserUsageFilterOptions } = require('../../utils/user-usage-filter-options');
const { normalizedUsageSourceSql } = require('../../utils/usage-request-source-sql');

router.get('/usage-logs', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { page, limit, offset } = usageLogsPageParams(req.query);
    const filter = buildUserUsageLogsFilter(userId, req.query);
    const { total, logs } = await readUsageLogsPage(pool, filter, `
        u.id,
        u.user_id,
        u.model_id,
        u.api_key_id,
        u.oauth_authorization_id,
        u.oauth_client_id,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.provider_id,
        u.request_type,
        ${normalizedUsageSourceSql('u.request_source')} as request_source,
        u.user_agent,
        u.latency_ms,
        u.ip_address,
        u.cost,
        u.created_at,
        ak.key_prefix,
        ak.name as key_name,
        m.series,
        m.icon_url,
        s.icon_url AS series_icon_url,
        m.alias,
        m.provider_id AS model_provider_id,
        COALESCE(m.provider_base_url, p.base_url) AS provider_base_url,
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name,
        m.upstream_model_id,
        u.requested_model,
        u.resolved_model,
        u.response_model,
        u.plugin_meta->'request_semantics' AS request_semantics,
        u.plugin_meta->>'call_purpose' AS call_purpose,
        u.plugin_meta->'routing' AS routing_meta,
        u.plugin_meta->'shortcut' AS shortcut_meta,
        p.name as provider_name
    `, limit, offset);

    res.json({ total, page, logs: await attachModelIcons(pool, logs) });
  } catch (error) {
    Logger.error('[用户调用记录] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 导出当前用户调用记录（CSV，最多 5 万条）
router.get('/usage-logs/export', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const filter = buildUserUsageLogsFilter(userId, req.query);
    const rowCount = await sendUsageLogsExport(pool, res, filter, req.query.limit);
    Logger.info(`[用量导出] user=${userId} 导出 ${rowCount} 条`);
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
        u.oauth_authorization_id,
        u.oauth_client_id,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.provider_id,
        u.request_type,
        ${normalizedUsageSourceSql('u.request_source')} as request_source,
        u.user_agent,
        u.latency_ms,
        u.is_stream,
        u.ttft_ms,
        u.upstream_first_byte_ms,
        u.cache_creation_tokens,
        u.reasoning_tokens,
        u.queued_ms,
        u.masking_ms,
        u.connect_send_ms,
        u.error_message,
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
        u.plugin_meta,
        u.plugin_meta->'request_semantics' AS request_semantics,
        u.plugin_meta->>'call_purpose' AS call_purpose,
        u.cost,
        u.created_at,
        ak.key_prefix,
        ak.name as key_name,
        m.series,
        m.icon_url,
        s.icon_url AS series_icon_url,
        m.alias,
        m.provider_id AS model_provider_id,
        COALESCE(m.provider_base_url, p.base_url) AS provider_base_url,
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
    const [log] = await attachModelIcons(pool, result.rows);
    let trace = null;
    try { trace = await routeTrace.readTraceForUsage(log.id, { userId }); } catch (_) { trace = null; }
    res.json({ log: { ...log, route_trace: trace, attempts: trace?.attempts || [] }, route_trace: trace, attempts: trace?.attempts || [] });
  } catch (error) {
    Logger.error('[用户调用详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取统计筛选选项（用户用过的模型、供应商、所属 Team）
router.get('/stats/filters', requireAuth, async (req, res) => {
  try {
    res.json(await readUserUsageFilterOptions(pool, req.authUser.id));
  } catch (error) {
    Logger.error('[获取统计筛选选项] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 排行榜
router.get('/leaderboard', requireAuth, async (req, res) => {
  try {
    const rawDays = String(req.query.days || '30').trim();
    const isAll = rawDays === 'all';
    const days = isAll ? null : Math.max(1, parseInt(rawDays, 10) || 30);
    const sort = req.query.sort || 'tokens';
    const q = String(req.query.q || '').trim();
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

    const mainParams = [];
    let qdTimeClause = '';
    if (!isAll) {
      mainParams.push(`${days} days`);
      qdTimeClause = `AND qd.created_at >= NOW() - $${mainParams.length}::INTERVAL`;
    }
    let userWhereClause = '';
    if (q) {
      mainParams.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`);
      userWhereClause = `WHERE u.username ILIKE $${mainParams.length}`;
    }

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
        ${qdTimeClause}
      ${userWhereClause}
      GROUP BY u.id, u.username, u.avatar, u.balance, u.refund_balance
      HAVING COALESCE(SUM(qd.count), 0) > 0
      ORDER BY ${sortDef.sql} ${sortDef.dir} NULLS LAST
      LIMIT 100
    `;

    const mainResult = await pool.query(mainQuery, mainParams);
    const users = mainResult.rows;

    if (users.length === 0) {
      return res.json({ leaderboard: [], totalUsers: 0, currentUserRank: 0 });
    }

    // 2. 从 usage_records 获取缓存命中率（只查排行榜中的用户）
    const userIds = users.map(u => u.user_id);
    const cacheParams = [userIds];
    let cacheTimeClause = '';
    if (!isAll) {
      cacheParams.push(`${days} days`);
      cacheTimeClause = `AND created_at >= NOW() - $${cacheParams.length}::INTERVAL`;
    }
    const cacheResult = await pool.query(`
      SELECT
        user_id,
        COALESCE(SUM(prompt_tokens), 0)::BIGINT AS total_prompt,
        COALESCE(SUM(cached_tokens), 0)::BIGINT AS total_cached
      FROM usage_records
      WHERE user_id = ANY($1::INT[])
        ${cacheTimeClause}
      GROUP BY user_id
    `, cacheParams);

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
