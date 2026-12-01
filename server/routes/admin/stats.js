'use strict';

// 管理端 子路由：stats

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { markCompactionBoundaries } = require('../../utils/cache-hit-anomaly');
const { buildUsageLogsFilter, readUsageLogsPage } = require('../../utils/usage-logs-filter');
const { readUsageOverview } = require('../../utils/usage-overview');
const { readUsageCatalogRankings } = require('../../utils/usage-catalog-rankings');
const { readUsageMembershipRankings } = require('../../utils/usage-membership-rankings');
const { buildAdminMultiStatsResponse } = require('../../utils/admin-multi-stats-response');
const { readAdminMultiStats } = require('../../utils/admin-multi-stats-query');
const { aggregateMessageStats, analyzeMessages } = require('../../utils/message-analysis');
const { getMessageAnalysisStatus } = require('../../utils/message-analysis-store');

// 多维统计筛选选项
router.get('/stats/multi/filters', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [users, teams, models, providers, sources, projects] = await Promise.all([
      pool.query('SELECT id, username AS name FROM users ORDER BY username'),
      pool.query('SELECT id, name FROM teams ORDER BY name'),
      pool.query('SELECT id, name FROM models ORDER BY name'),
      pool.query('SELECT id, name FROM providers ORDER BY name'),
      pool.query("SELECT DISTINCT COALESCE(NULLIF(request_source, ''), 'unknown') AS id FROM usage_records ORDER BY id"),
      pool.query("SELECT DISTINCT workspace_path AS id, workspace_path AS name FROM usage_message_analysis WHERE NULLIF(TRIM(workspace_path), '') IS NOT NULL ORDER BY name LIMIT 500")
    ]);
    const { sourceLabel } = require('../../utils/request-source');
    res.json({
      users: users.rows,
      teams: teams.rows,
      models: models.rows,
      providers: providers.rows,
      sources: sources.rows.map(row => ({ id: row.id, name: sourceLabel(row.id) })),
      projects: projects.rows
    });
  } catch (error) {
    Logger.error('[获取多维统计筛选选项] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 多维关联统计：统一返回组织、项目、客户端、模型和供应商之间的组合数据
router.get('/stats/multi', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { queryProviderQuotaOverview, parseQuotaQuery } = require('../../utils/provider-quota-stats');
    const quotaOptions = parseQuotaQuery(req.query);
    if ((!req.query.data_source || req.query.data_source === 'usage') && ['account_id', 'kind', 'unit', 'window_key', 'status'].some(key => quotaOptions[key])) return res.status(400).json({ error: '无效的请求统计额度筛选' });
    if (req.query.data_source && !['usage', 'association', 'quota', 'provider_quota'].includes(req.query.data_source)) {
      return res.status(400).json({ error: '无效的分析数据源' });
    }
    if (['quota', 'provider_quota'].includes(req.query.data_source)) {
      const { queryQuotaDimensions } = require('../../utils/multi-dimension-stats');
      return res.json(await queryQuotaDimensions(pool, req.query, 'admin'));
    }
    const { summary, rows } = await readAdminMultiStats(pool, req.query, quotaOptions);
    const providerQuota = req.query.data_source === 'association'
      ? await queryProviderQuotaOverview(pool, req.query, 'admin') : null;
    res.json(buildAdminMultiStatsResponse(summary, rows, providerQuota));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    Logger.error('[获取多维关联统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取系统统计
router.get('/stats/latency', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { queryLatencyStats } = require('../../utils/latency-stats');
    res.json(await queryLatencyStats(pool, req.query, 'admin', null));
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    if (error.status === 503) return res.status(503).json({ error: error.message });
    Logger.error('[管理延迟统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const startDate = req.query.start;
    const endDate = req.query.end;
    const filterUserId = req.query.user_id ? parseInt(req.query.user_id, 10) : null;

    const explicitRange = startDate && endDate;
    const baseParams = explicitRange ? [startDate, endDate] : [days];
    let whereUsage = explicitRange
      ? `WHERE u.created_at >= $1::date AND u.created_at < ($2::date + INTERVAL '1 day')`
      : `WHERE u.created_at >= NOW() - ($1::int * INTERVAL '1 day')`;
    if (filterUserId && Number.isFinite(filterUserId)) {
      whereUsage += ` AND u.user_id = $${baseParams.push(filterUserId)}`;
    }

    const { rows: [catalogCounts] } = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM models WHERE enabled = TRUE) AS models,
        (SELECT COUNT(*) FROM api_keys) AS api_keys
    `);
    const overview = await readUsageOverview(pool, whereUsage, baseParams);
    const { byModel, byProvider, bySourceModel } = await readUsageCatalogRankings(pool, whereUsage, baseParams);
    const { byUser, byTeam } = await readUsageMembershipRankings(pool, whereUsage, baseParams);

    const { buildSourceStats } = require('../../utils/source-stats');
    const { bySource, sourceSummary } = buildSourceStats(overview.sources);

    const dailyWithAnomalies = markCompactionBoundaries(
      overview.daily
    ).sort((a, b) => String(b.date).localeCompare(String(a.date)));

    res.json({
      users: Number(catalogCounts.users),
      models: Number(catalogCounts.models),
      apiKeys: Number(catalogCounts.api_keys),
      days: explicitRange ? null : days,
      range: explicitRange ? { start: startDate, end: endDate } : { days },
      daily: dailyWithAnomalies,
      byModel,
      byProvider,
      bySource,
      dailyBySource: overview.dailyBySource,
      bySourceModel,
      byUser,
      byTeam,
      sourceSummary
    });
  } catch (error) {
    Logger.error('[获取系统统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 消息结构聚合统计：只读取后台持久化的分析标记，不再扫描 messages JSONB。
router.get('/message-stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const params = [];
    const where = [];
    let idx = 1;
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
    const stats = aggregateMessageStats(result.rows.map(row => ({ ...row, analysis: row })));
    const status = await getMessageAnalysisStatus();
    stats.summary.sampled = false;
    stats.summary.sample_size = result.rows.length;
    stats.summary.analysis_status = status;
    res.json(stats);
  } catch (error) {
    Logger.error('[消息结构统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/usage-logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = (page - 1) * limit;
    const filter = buildUsageLogsFilter(req.query);
    const { total, logs } = await readUsageLogsPage(pool, filter, `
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
        COALESCE(
          CASE WHEN jsonb_typeof(u.plugin_meta->'customInstructions') = 'array'
               THEN jsonb_array_length(u.plugin_meta->'customInstructions')
               ELSE 0 END, 0
        ) as custom_instruction_count,
        u.cost,
        u.created_at,
        us.username,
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
    `, limit, offset);

    res.json({ total, page, logs });
  } catch (error) {
    Logger.error('[获取用量日志] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
