'use strict';

// 用户端 子路由：usage

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { shanghaiDateRange, formatShanghaiDateTime } = require('../../utils/timezone');

// 获取用户总使用统计
router.get('/usage', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        DATE(created_at) as date,
        SUM(tokens_used) as total_tokens,
        SUM(cost) as total_cost,
        COUNT(*) as total_requests
      FROM usage_records
      WHERE user_id = $1
      GROUP BY DATE(created_at)
      ORDER BY date DESC
      LIMIT 30
    `, [req.authUser.id]);
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取使用统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取用户详细统计数据（支持时间段筛选）
require('../../utils/quota-cycle-analysis').registerQuotaCycleRoutes(router, pool, [requireAuth, requireProviderAccessContext], 'user');

router.get('/stats/provider-quota', requireAuth, requireProviderAccessContext, async (req, res) => {
  try {
    const { queryProviderQuotaOverview } = require('../../utils/provider-quota-stats');
    res.json(await queryProviderQuotaOverview(pool, req.query, 'user', req.authUser.id));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    Logger.error('[供应商额度统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/stats/provider-quota/history', requireAuth, requireProviderAccessContext, async (req, res) => {
  try {
    const { queryProviderQuotaHistory } = require('../../utils/provider-quota-stats');
    res.json(await queryProviderQuotaHistory(pool, req.query, 'user', req.authUser.id));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    Logger.error('[供应商额度统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/stats/multi-dimension', requireAuth, (req, res, next) => {
  const source = req.query.data_source || req.query.source || 'usage';
  if (req.query.include_quota === 'true' || ['quota', 'provider_quota', 'association'].includes(source)) return requireProviderAccessContext(req, res, next);
  return next();
}, async (req, res) => {
  try {
    const { queryMultiDimensionStats } = require('../../utils/multi-dimension-stats');
    res.json(await queryMultiDimensionStats(pool, req.query, 'user', req.authUser.id));
  } catch (error) {
    if (error.status === 400 || error.message.startsWith('请选择') || error.message.startsWith('无效') || error.message.startsWith('时间范围')) {
      return res.status(400).json({ error: error.message });
    }
    Logger.error('[用户多维分析] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/stats/latency', requireAuth, async (req, res) => {
  try {
    const { queryLatencyStats } = require('../../utils/latency-stats');
    res.json(await queryLatencyStats(pool, req.query, 'user', req.authUser.id));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    if (error.status === 503) return res.status(503).json({ error: error.message });
    Logger.error('[用户延迟统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/stats', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const days = Math.min(parseInt(req.query.days) || 30, 365);
    const startDate = req.query.start;
    const endDate = req.query.end;
    const filterModel = req.query.model_id || '';
    const filterProvider = req.query.provider_id || '';
    const filterTeam = req.query.team_id || '';
    const { normalizeRequestSource } = require('../../utils/usage-logs-filter');
    const filterSource = normalizeRequestSource(req.query.request_source);

    let dateFilter = '';
    const params = [userId];
    let paramIdx = 2;

    let start_date, end_date;
    if (startDate && endDate) {
      start_date = startDate;
      end_date = endDate;
    } else {
      // 业务日历日统一为 Asia/Shanghai（会话时区已对齐，墙钟即上海时间）
      const range = shanghaiDateRange(days);
      start_date = range.start;
      end_date = range.end;
    }
    // 数据保留双轨：窗口 > 90 天时，明细查询上移到保留窗口起点，旧段走聚合表
    let aggStart = null, aggEnd = null, dualPlan = null;
    try {
      const agg = require('../../utils/usage-agg');
      const plan = await agg.computeDualPlan(start_date, end_date);
      dualPlan = plan;
      if (plan && plan.agg) {
        aggStart = plan.agg.start;
        aggEnd = plan.agg.end;
        // 明细段起点上移（避免查已被聚合覆盖的旧数据）
        start_date = plan.detail.start;
      }
    } catch (e) {
      Logger.warn('[stats] 双轨计划计算失败，回退全明细:', e.message);
    }

    dateFilter = `AND ur.created_at >= $${paramIdx}::date AND ur.created_at < ($${paramIdx + 1}::date + INTERVAL '1 day')`;
    params.push(start_date, end_date);
    paramIdx += 2;

    // 额外筛选条件
    let extraFilter = '';
    if (filterModel) {
      extraFilter += ` AND ur.model_id = $${paramIdx}`;
      params.push(filterModel);
      paramIdx++;
    }
    if (filterProvider) {
      extraFilter += ` AND ur.provider_id = $${paramIdx}`;
      params.push(filterProvider);
      paramIdx++;
    }
    if (filterTeam) {
      extraFilter += ` AND ur.model_id IN (SELECT model_id FROM team_models WHERE team_id = $${paramIdx})`;
      params.push(filterTeam);
      paramIdx++;
    }
    if (filterSource) {
      extraFilter += ` AND COALESCE(ur.request_source, 'unknown') = $${paramIdx}`;
      params.push(filterSource);
      paramIdx++;
    }

    // 简化版日期筛选（用于不 JOIN api_keys 的查询）
    const dateFilterSimple = dateFilter.replace(/ur\./g, '');

    // created_at 为上海墙钟（会话 TimeZone=Asia/Shanghai），直接按日期/小时聚合
    const dailyQuery = pool.query(`
      SELECT
        to_char(created_at, 'YYYY-MM-DD') as date,
        COUNT(*) as requests,
        SUM(tokens_used) as tokens,
        SUM(prompt_tokens) as prompt_tokens,
        SUM(completion_tokens) as completion_tokens,
        SUM(cached_tokens) as cached_tokens,
        SUM(cost) as cost,
        AVG(latency_ms) as avg_latency
      FROM usage_records ur
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY to_char(created_at, 'YYYY-MM-DD')
      ORDER BY date ASC
    `, params);

    const modelQuery = pool.query(`
      SELECT
        ur.model_id,
        m.name as model_name,
        COUNT(*) as requests,
        SUM(ur.tokens_used) as tokens,
        SUM(ur.prompt_tokens) as prompt_tokens,
        SUM(ur.completion_tokens) as completion_tokens,
        SUM(ur.cached_tokens) as cached_tokens,
        SUM(ur.cost) as cost,
        AVG(ur.latency_ms) as avg_latency
      FROM usage_records ur
      LEFT JOIN models m ON ur.model_id = m.id
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY ur.model_id, m.name
      ORDER BY requests DESC
    `, params);

    const hourlyQuery = pool.query(`
      SELECT
        EXTRACT(HOUR FROM created_at)::int as hour,
        COUNT(*) as requests,
        SUM(tokens_used) as tokens,
        SUM(cached_tokens) as cached_tokens,
        SUM(cost) as cost
      FROM usage_records ur
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY EXTRACT(HOUR FROM created_at)
      ORDER BY hour ASC
    `, params);

    const apiKeyQuery = pool.query(`
      SELECT
        ak.id as key_id,
        ak.name as key_name,
        ak.key_prefix,
        COUNT(ur.id) as requests,
        SUM(ur.tokens_used) as tokens,
        SUM(ur.cached_tokens) as cached_tokens,
        SUM(ur.cost) as cost
      FROM usage_records ur
      JOIN api_keys ak ON ur.api_key_id = ak.id
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY ak.id, ak.name, ak.key_prefix
      ORDER BY requests DESC
    `, params);

    const summaryQuery = pool.query(`
      SELECT
        COUNT(*) as total_requests,
        SUM(tokens_used) as total_tokens,
        SUM(prompt_tokens) as total_prompt_tokens,
        SUM(completion_tokens) as total_completion_tokens,
        SUM(cached_tokens) as total_cached_tokens,
        SUM(cost) as total_cost,
        AVG(latency_ms) as avg_latency,
        MIN(created_at) as first_request,
        MAX(created_at) as last_request
      FROM usage_records ur
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
    `, params);

    const sourceQuery = pool.query(`
      SELECT
        COALESCE(NULLIF(ur.request_source, ''), 'unknown') as request_source,
        COUNT(*) as requests,
        SUM(ur.tokens_used) as tokens,
        SUM(ur.prompt_tokens) as prompt_tokens,
        SUM(ur.completion_tokens) as completion_tokens,
        SUM(ur.cached_tokens) as cached_tokens,
        SUM(ur.cost) as cost,
        AVG(ur.latency_ms) as avg_latency
      FROM usage_records ur
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY COALESCE(NULLIF(ur.request_source, ''), 'unknown')
      ORDER BY requests DESC
    `, params);

    const dailyBySourceQuery = pool.query(`
      SELECT
        to_char(ur.created_at, 'YYYY-MM-DD') as date,
        COALESCE(NULLIF(ur.request_source, ''), 'unknown') as request_source,
        COUNT(*) as requests,
        SUM(ur.tokens_used) as tokens,
        SUM(ur.cost) as cost
      FROM usage_records ur
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY to_char(ur.created_at, 'YYYY-MM-DD'), COALESCE(NULLIF(ur.request_source, ''), 'unknown')
      ORDER BY date ASC, requests DESC
    `, params);

    const sourceModelQuery = pool.query(`
      SELECT
        COALESCE(NULLIF(ur.request_source, ''), 'unknown') as request_source,
        ur.model_id,
        m.name as model_name,
        COUNT(*) as requests,
        SUM(ur.tokens_used) as tokens,
        SUM(ur.cost) as cost
      FROM usage_records ur
      LEFT JOIN models m ON ur.model_id = m.id
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
      GROUP BY COALESCE(NULLIF(ur.request_source, ''), 'unknown'), ur.model_id, m.name
      ORDER BY requests DESC
      LIMIT 80
    `, params);

    // 插件维度：stats:record 写入的 plugin_meta 中，约定包含 name 的维度键按
    // `plugin:xxx` 或 `dim:xxx` 形式聚合（扩展统计维度展示）
    const pluginQuery = pool.query(`
      SELECT
        (jsonb_each_text(COALESCE(ur.plugin_meta, '{}'::jsonb))).key as plugin_dim,
        COUNT(*) as requests,
        SUM(ur.tokens_used) as tokens,
        SUM(ur.cost) as cost
      FROM usage_records ur
      WHERE ur.user_id = $1 ${dateFilter} ${extraFilter}
        AND ur.plugin_meta IS NOT NULL
      GROUP BY (jsonb_each_text(COALESCE(ur.plugin_meta, '{}'::jsonb))).key
      ORDER BY requests DESC
      LIMIT 50
    `, params);

    const [dailyResult, modelResult, hourlyResult, apiKeyResult, summaryResult, sourceResult, dailyBySourceResult, sourceModelResult, pluginResult] = await Promise.all([
      dailyQuery, modelQuery, hourlyQuery, apiKeyQuery, summaryQuery, sourceQuery, dailyBySourceQuery, sourceModelQuery, pluginQuery
    ]);

    const { buildSourceStats } = require('../../utils/source-stats');
    const { bySource, sourceSummary } = buildSourceStats(sourceResult.rows);
    const summary = summaryResult.rows[0] || {};
    summary.known_requests = sourceSummary.known_requests;
    summary.unknown_requests = sourceSummary.unknown_requests;
    summary.identified_rate = sourceSummary.identified_rate;
    summary.active_sources = sourceSummary.active_sources;

    // 数据保留双轨：合并聚合段（>90 天旧数据）到日序列/汇总
    let dailyRowsFinal;
    if (dualPlan && dualPlan.agg && aggStart && aggEnd) {
      try {
        const agg = require('../../utils/usage-agg');
        const aggRows = await agg.fetchAggRows({ start: aggStart, end: aggEnd, userId, modelId: filterModel || null, requestSource: filterSource || null });
        const combinedDaily = agg.mergeDaily(dailyResult.rows, aggRows);
        dailyRowsFinal = combinedDaily;
        if (summary) {
          const folds = agg.foldAggRows(aggRows) || [];
          const foldSum = folds.reduce((a, x) => {
            a.request_count += Number(x.request_count || 0);
            a.tokens_used += Number(x.tokens_used || 0);
            a.cost += Number(x.cost || 0);
            return a;
          }, { request_count: 0, tokens_used: 0, cost: 0 });
          summary.total_requests = (Number(summary.total_requests) || 0) + foldSum.request_count;
          summary.total_tokens = (Number(summary.total_tokens) || 0) + foldSum.tokens_used;
          summary.total_cost = (Number(summary.total_cost) || 0) + foldSum.cost;
        }
      } catch (e) {
        Logger.warn('[stats] 聚合段合并失败（不影响明细段）:', e.message);
      }
    }

    res.json({
      daily: typeof dailyRowsFinal !== 'undefined' ? dailyRowsFinal : dailyResult.rows,
      byModel: modelResult.rows,
      hourly: hourlyResult.rows,
      byApiKey: apiKeyResult.rows,
      bySource,
      dailyBySource: dailyBySourceResult.rows,
      bySourceModel: sourceModelResult.rows,
      byPlugin: pluginResult.rows,
      sourceSummary,
      summary
    });
  } catch (error) {
    Logger.error('[获取用户统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 面向普通用户的项目工作统计：只查询后台已经持久化的分析结果。
router.get('/project-stats', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const params = [userId];
    let idx = 2;
    let dateWhere = '';
    if (req.query.start && req.query.end) {
      dateWhere = `AND uma.created_at >= $${idx}::date AND uma.created_at < ($${idx + 1}::date + INTERVAL '1 day')`;
      params.push(req.query.start, req.query.end);
      idx += 2;
    } else {
      dateWhere = `AND uma.created_at >= NOW() - ($${idx++}::int * INTERVAL '1 day')`;
      params.push(days);
    }
    const source = String(req.query.request_source || '').trim().toLowerCase();
    const sourceWhere = source ? `AND uma.request_source = $${idx++}` : '';
    if (source) params.push(source);

    const base = `FROM usage_message_analysis uma
      WHERE uma.user_id = $1 ${dateWhere} ${sourceWhere}
        AND NULLIF(TRIM(uma.workspace_path), '') IS NOT NULL`;
    const filteredCte = `WITH filtered AS (SELECT uma.* ${base})`;
    const [summaryResult, projectResult, dailyResult] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS requests,
                         COALESCE(SUM(uma.tokens_used), 0)::bigint AS tokens,
                         COALESCE(SUM(uma.cost), 0)::numeric AS cost,
                         COUNT(DISTINCT uma.workspace_path)::int AS projects,
                         COUNT(DISTINCT DATE(uma.created_at))::int AS active_days,
                         MIN(uma.created_at) AS first_activity,
                         MAX(uma.created_at) AS last_activity ${base}`, params),
      pool.query(`${filteredCte}, source_counts AS (
                    SELECT workspace_path, request_source, COUNT(*)::int AS source_count
                    FROM filtered GROUP BY workspace_path, request_source
                  )
                  SELECT f.workspace_path,
                         COUNT(*)::int AS requests,
                         COALESCE(SUM(f.tokens_used), 0)::bigint AS tokens,
                         COALESCE(SUM(f.cost), 0)::numeric AS cost,
                         COUNT(DISTINCT DATE(f.created_at))::int AS active_days,
                         MIN(f.created_at) AS first_activity,
                         MAX(f.created_at) AS last_activity,
                         ROUND(AVG(f.total_characters))::int AS avg_characters,
                         COALESCE((SELECT jsonb_object_agg(sc.request_source, sc.source_count) FROM source_counts sc WHERE sc.workspace_path = f.workspace_path), '{}'::jsonb) AS sources
                  FROM filtered f
                  GROUP BY f.workspace_path
                  ORDER BY requests DESC, last_activity DESC
                  LIMIT 100`, params),
      pool.query(`SELECT DATE(uma.created_at)::text AS date,
                         COUNT(*)::int AS requests,
                         COALESCE(SUM(uma.tokens_used), 0)::bigint AS tokens,
                         COALESCE(SUM(uma.cost), 0)::numeric AS cost,
                         COUNT(DISTINCT uma.workspace_path)::int AS projects
                  ${base}
                  GROUP BY DATE(uma.created_at)
                  ORDER BY date ASC`, params)
    ]);
    const status = await require('../../utils/message-analysis-store').getMessageAnalysisStatus(userId);
    res.json({ summary: { ...(summaryResult.rows[0] || {}), analysis_status: status }, projects: projectResult.rows, daily: dailyResult.rows });
  } catch (error) {
    Logger.error('[获取用户项目工作统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 消息结构聚合统计：限定当前用户，只读取后台持久化的分析标记。
router.get('/message-stats', requireAuth, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const params = [req.authUser.id];
    const where = ['user_id = $1'];
    let idx = 2;
    if (req.query.start && req.query.end) {
      where.push(`created_at >= $${idx++}::date AND created_at < ($${idx++}::date + INTERVAL '1 day')`);
      params.push(req.query.start, req.query.end);
    } else {
      where.push(`created_at >= NOW() - ($${idx++}::int * INTERVAL '1 day')`);
      params.push(days);
    }
    const source = String(req.query.request_source || '').trim().toLowerCase();
    if (source) { where.push(`request_source = $${idx++}`); params.push(source); }
    if (req.query.workspace_path) { where.push(`md5(workspace_path) = md5($${idx++}::text) AND workspace_path = $${idx - 1}`); params.push(String(req.query.workspace_path)); }
    if (req.query.block) {
      const block = String(req.query.block).replace(/[^a-z0-9_-]/gi, '');
      if (block) { where.push(`COALESCE((block_counts ->> $${idx++})::int, 0) > 0`); params.push(block); }
    }
    const result = await pool.query(`
      SELECT created_at, request_source, workspace_path, message_count, total_characters,
             total_lines, metadata_message_count, has_workspace_path, has_git_status,
             has_project_layout, has_environment_context, block_counts, observed_fields,
             "values", tokens_used, cost
      FROM usage_message_analysis
      WHERE ${where.join(' AND ')}
      ORDER BY created_at ASC
    `, params);
    const { aggregateMessageStats } = require('../../utils/message-analysis');
    const { getMessageAnalysisStatus } = require('../../utils/message-analysis-store');
    const stats = aggregateMessageStats(result.rows.map(row => ({ ...row, analysis: row })));
    const status = await getMessageAnalysisStatus(req.authUser.id);
    stats.summary.sampled = false;
    stats.summary.sample_size = result.rows.length;
    stats.summary.analysis_status = status;
    res.json(stats);
  } catch (error) {
    Logger.error('[用户消息结构统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
