'use strict';

// 用户端 子路由：usage

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { shanghaiDateRange } = require('../../utils/timezone');
const { readProjectUsageOverview } = require('../../utils/project-usage-overview');
const { readUsageOverview } = require('../../utils/usage-overview');
const { fetchArchivedUserOverview } = require('../../utils/archived-user-usage-overview');
const { mergeUsageDailyRows } = require('../../utils/usage-overview-rows');
const { mergeUserModelUsage, mergeUserApiKeyUsage, mergeUserSourceModelUsage } = require('../../utils/user-usage-breakdown');
const { usageDetailDateFilter } = require('../../utils/usage-detail-ranges');
const { withReadSnapshot } = require('../../utils/postgres-read-snapshot');
const { usageSourceFilterSql } = require('../../utils/usage-request-source-sql');
const { getMessageAnalysisStatus, readMessageAnalysisStats } = require('../../utils/message-analysis-store');
const { attachModelSeriesIcons, attachModelSeriesIconsInMemory } = require('../../utils/model-series');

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
    const { cachedStatsQuery } = require('../../utils/stats-cache');
    const { queryLatencyStats } = require('../../utils/latency-stats');
    const cacheKey = `user:${req.authUser.id}:latency:${req.query.days || ''}:${req.query.start || ''}:${req.query.end || ''}:${req.query.model_id || ''}:${req.query.provider_id || ''}:${req.query.request_source || ''}`;
    const payload = await cachedStatsQuery(cacheKey, async () => {
      const data = await queryLatencyStats(pool, req.query, 'user', req.authUser.id);
      await attachModelSeriesIcons(pool, data.byModel || []);
      return data;
    });
    res.json(payload);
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

    const { cachedStatsQuery } = require('../../utils/stats-cache');
    const cacheKey = `user:${userId}:stats:${days}:${startDate || ''}:${endDate || ''}:${filterModel}:${filterProvider}:${filterTeam}:${filterSource || ''}`;
    const payload = await cachedStatsQuery(cacheKey, async () => {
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
        const params = [userId];
        const dateFilter = usageDetailDateFilter(params, { start: start_date, end: end_date, legacy: archive.legacy });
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
          result = await withReadSnapshot(pool, async client => {
            const archived = await fetchArchivedUserOverview({ start: start_date, end: end_date, legacy: plan?.agg,
              userId, modelId: filterModel, requestSource: filterSource, teamId: filterTeam }, client);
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

      const daily = mergeUsageDailyRows(overview.daily, archivedDaily);
      if (archivedDaily.length) {
        summary.avg_latency = avgLatency;
        for (const field of ['requests', 'tokens', 'cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens']) {
          const key = `total_${field}`;
          summary[key] = archivedDaily.reduce((sum, row) => sum + (Number(row[field]) || 0), Number(summary[key]) || 0);
        }
      }

      const byModel = mergeUserModelUsage(overview.byModel, archive.byModel);
      const bySourceModel = mergeUserSourceModelUsage(overview.bySourceModel, archive.bySourceModel);
      // 系列图标目录一次读取后在内存中复用（替代两次串行查询）
      const seriesRows = await pool.query('SELECT name, icon_url FROM series').then(r => r.rows || []).catch(() => null);
      const seriesOpts = seriesRows ? { seriesRows } : {};
      attachModelSeriesIconsInMemory(byModel, seriesOpts);
      attachModelSeriesIconsInMemory(bySourceModel, seriesOpts);
      return {
        daily,
        byModel,
        hourly: overview.hourly,
        byApiKey: mergeUserApiKeyUsage(overview.byApiKey, archive.byApiKey),
        bySource,
        dailyBySource: mergeUsageDailyRows(overview.dailyBySource, archive.dailyBySource, { bySource: true }),
        bySourceModel,
        byPlugin: overview.byPlugin,
        sourceSummary,
        summary
      };
    });

    res.json(payload);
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
    const source = String(req.query.request_source || '').trim().toLowerCase();
    const { summary, projects, daily } = await readProjectUsageOverview(pool, {
      userId, start: req.query.start, end: req.query.end, days, source,
    });
    const status = await getMessageAnalysisStatus(userId);
    res.json({ summary: { ...summary, analysis_status: status }, projects, daily });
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
