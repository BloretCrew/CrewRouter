'use strict';

// 用户端 子路由：usage

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { shanghaiDateRange } = require('../../utils/timezone');
const { readUsageOverview } = require('../../utils/usage-overview');
const { fetchArchivedUserOverview } = require('../../utils/archived-user-usage-overview');
const { mergeUserModelUsage, mergeUserApiKeyUsage, mergeUserSourceModelUsage } = require('../../utils/user-usage-breakdown');
const { remainingUsageRanges, usageDetailDateFilter } = require('../../utils/usage-detail-ranges');
const { withReadSnapshot } = require('../../utils/postgres-read-snapshot');
const { usageSourceFilterSql } = require('../../utils/usage-request-source-sql');
const { getMessageAnalysisStatus, readMessageAnalysisStats } = require('../../utils/message-analysis-store');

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
    const readOverview = async (db, archive = { daily: [], sources: [], dailyBySource: [], byModel: [], byApiKey: [], bySourceModel: [] }) => {
      const archivedDaily = archive.daily;
      const ranges = remainingUsageRanges(start_date, end_date, archivedDaily);
      if (!ranges.length) return { archive, overview: {
        daily: [], hourly: [], sources: [], dailyBySource: [], byModel: [], byApiKey: [], bySourceModel: [], byPlugin: [],
        summary: { avg_latency: null, first_request: null, last_request: null },
      } };
      const params = [userId];
      const dateFilter = usageDetailDateFilter(params, { start: start_date, end: end_date, archivedDays: archivedDaily, ranges });
      const filters = ['u.user_id = $1', dateFilter];
      if (filterModel) filters.push(`u.model_id = $${params.push(filterModel)}`);
      if (filterProvider) filters.push(`u.provider_id = $${params.push(filterProvider)}`);
      if (filterTeam) filters.push(`u.model_id IN (SELECT model_id FROM team_models WHERE team_id = $${params.push(filterTeam)})`);
      if (filterSource) filters.push(usageSourceFilterSql('u.request_source', filterSource, params.push(filterSource)));
      const overview = await readUsageOverview(db, `WHERE ${filters.join(' AND ')}`, params, {
        user: true, limitSourceModels: !archive.bySourceModel.length,
      });
      return { archive, overview };
    };

    let result;
    if (!filterProvider) {
      try {
        const agg = require('../../utils/usage-agg');
        const plan = await agg.computeDualPlan(start_date, end_date);
        if (plan?.agg) result = await withReadSnapshot(pool, async client => {
          const archived = await fetchArchivedUserOverview({ ...plan.agg, userId, modelId: filterModel, requestSource: filterSource, teamId: filterTeam }, client);
          return readOverview(client, archived);
        });
      } catch (error) {
        Logger.warn('[stats] 双轨读取失败，回退全明细:', error.message);
      }
    }
    const { archive, overview } = result ?? await readOverview(pool);
    const archivedDaily = archive.daily;

    const { buildSourceStats } = require('../../utils/source-stats');
    const { bySource, sourceSummary, avgLatency } = buildSourceStats(overview.sources.concat(archive.sources));
    const { summary } = overview;
    summary.known_requests = sourceSummary.known_requests;
    summary.unknown_requests = sourceSummary.unknown_requests;
    summary.identified_rate = sourceSummary.identified_rate;
    summary.active_sources = sourceSummary.active_sources;

    // 数据保留双轨：合并聚合段（>90 天旧数据）到日序列/汇总
    const daily = archivedDaily.length
      ? archivedDaily.concat(overview.daily).sort((left, right) => left.date.localeCompare(right.date))
      : overview.daily;
    if (archivedDaily.length) {
      summary.avg_latency = avgLatency;
      for (const field of ['requests', 'tokens', 'cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens']) {
        const key = `total_${field}`;
        summary[key] = archivedDaily.reduce((sum, row) => sum + (Number(row[field]) || 0), Number(summary[key]) || 0);
      }
    }

    res.json({
      daily,
      byModel: mergeUserModelUsage(overview.byModel, archive.byModel),
      hourly: overview.hourly,
      byApiKey: mergeUserApiKeyUsage(overview.byApiKey, archive.byApiKey),
      bySource,
      dailyBySource: archive.dailyBySource.length
        ? archive.dailyBySource.concat(overview.dailyBySource).sort((left, right) => left.date.localeCompare(right.date))
        : overview.dailyBySource,
      bySourceModel: mergeUserSourceModelUsage(overview.bySourceModel, archive.bySourceModel),
      byPlugin: overview.byPlugin,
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
    const status = await getMessageAnalysisStatus(userId);
    res.json({ summary: { ...(summaryResult.rows[0] || {}), analysis_status: status }, projects: projectResult.rows, daily: dailyResult.rows });
  } catch (error) {
    Logger.error('[获取用户项目工作统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 消息结构聚合统计：限定当前用户，只读取后台持久化的分析标记。
router.get('/message-stats', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser?.id;
    if (userId == null) return res.status(401).json({ error: '未登录' });
    res.json(await readMessageAnalysisStats(req.query, userId));
  } catch (error) {
    Logger.error('[用户消息结构统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
