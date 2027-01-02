'use strict';

// 管理端 子路由：stats

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { markCompactionBoundaries } = require('../../utils/cache-hit-anomaly');
const { buildUsageLogsFilter, readUsageLogsPage, usageLogsPageParams, attachModelIcons } = require('../../utils/usage-logs-filter');
const { readUsageOverview } = require('../../utils/usage-overview');
const { normalizedUsageSourceSql } = require('../../utils/usage-request-source-sql');
const { buildAdminMultiStatsResponse } = require('../../utils/admin-multi-stats-response');
const { readAdminMultiStats } = require('../../utils/admin-multi-stats-query');
const { readMessageAnalysisStats } = require('../../utils/message-analysis-store');
const { attachModelSeriesIcons, resolveModelSeriesIcon } = require('../../utils/model-series');

// 多维统计筛选选项
router.get('/stats/multi/filters', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [users, teams, models, providers, sources, projects] = await Promise.all([
      pool.query('SELECT id, username AS name FROM users ORDER BY username'),
      pool.query('SELECT id, name FROM teams ORDER BY name'),
      pool.query(`SELECT m.id, m.name, m.series, m.icon_url, s.icon_url AS series_icon_url,
          m.upstream_model_id, m.alias, p.name AS provider_name, p.base_url AS provider_base_url
        FROM models m
        LEFT JOIN series s ON LOWER(TRIM(s.name)) = LOWER(TRIM(m.series))
        LEFT JOIN providers p ON p.id = m.provider
        ORDER BY m.name`),
      pool.query('SELECT id, name FROM providers ORDER BY name'),
      pool.query(`SELECT DISTINCT ${normalizedUsageSourceSql('request_source')} AS id FROM usage_records ORDER BY id`),
      pool.query("SELECT DISTINCT workspace_path AS id, workspace_path AS name FROM usage_message_analysis WHERE NULLIF(TRIM(workspace_path), '') IS NOT NULL ORDER BY name LIMIT 500")
    ]);
    const { sourceLabel } = require('../../utils/request-source');
    const modelOptions = await attachModelSeriesIcons(pool, models.rows);
    res.json({
      users: users.rows,
      teams: teams.rows,
      models: modelOptions,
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
    for (const row of rows) {
      const selectedIcon = row.selected_model_icon_url;
      const selectedSeries = row.selected_model_series;
      const selectedSeriesIcon = row.selected_model_series_icon_url;
      const selectedName = row.selected_model_name;
      const selectedAlias = row.selected_model_alias;
      const selectedUpstream = row.selected_model_upstream_model_id;
      const selectedProvider = row.selected_model_provider_name;
      const selectedProviderBase = row.selected_model_provider_base_url;
      const modelIdentity = {
        id: row.model_id,
        model_id: row.model_id,
        name: row.model_name || selectedName,
        alias: row.model_alias || selectedAlias,
        series: row.model_series || selectedSeries,
        icon_url: selectedIcon || row.model_icon_url,
        series_icon_url: row.series_icon_url || selectedSeriesIcon,
        upstream_model_id: row.model_upstream_model_id || selectedUpstream,
        provider_name: row.model_provider_name || selectedProvider,
        provider_base_url: row.model_provider_base_url || selectedProviderBase
      };
      row.series_icon_url = resolveModelSeriesIcon(modelIdentity);
      row.model_name = modelIdentity.name;
      row.model_alias = modelIdentity.alias;
      row.model_series = modelIdentity.series;
      row.model_icon_url = modelIdentity.icon_url;
      row.model_upstream_model_id = modelIdentity.upstream_model_id;
      row.model_provider_name = modelIdentity.provider_name;
      row.model_provider_base_url = modelIdentity.provider_base_url;
      delete row.selected_model_name;
      delete row.selected_model_alias;
      delete row.selected_model_series;
      delete row.selected_model_icon_url;
      delete row.selected_model_series_icon_url;
      delete row.selected_model_upstream_model_id;
      delete row.selected_model_provider_name;
      delete row.selected_model_provider_base_url;
    }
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
    const { cachedStatsQuery } = require('../../utils/stats-cache');
    const { queryLatencyStats } = require('../../utils/latency-stats');
    const cacheKey = `admin:latency:${req.query.days || ''}:${req.query.start || ''}:${req.query.end || ''}:${req.query.user_id || ''}:${req.query.model_id || ''}:${req.query.provider_id || ''}`;
    const payload = await cachedStatsQuery(cacheKey, () => queryLatencyStats(pool, req.query, 'admin', null));
    await attachModelSeriesIcons(pool, payload.byModel || []);
    res.json(payload);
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

    const { cachedStatsQuery } = require('../../utils/stats-cache');
    const cacheKey = `admin:stats:${days}:${startDate || ''}:${endDate || ''}:${filterUserId || ''}`;
    const payload = await cachedStatsQuery(cacheKey, async () => {
      const explicitRange = startDate && endDate;
      const baseParams = explicitRange ? [startDate, endDate] : [days];
      let whereUsage = explicitRange
        ? `WHERE u.created_at >= $1::date AND u.created_at < ($2::date + INTERVAL '1 day')`
        : `WHERE u.created_at >= NOW() - ($1::int * INTERVAL '1 day')`;
      if (filterUserId && Number.isFinite(filterUserId)) {
        whereUsage += ` AND u.user_id = $${baseParams.push(filterUserId)}`;
      }

      const overview = await readUsageOverview(pool, whereUsage, baseParams, { admin: true });
      const { catalogCounts, byModel, byProvider, bySourceModel, byUser, byTeam } = overview;
      await attachModelSeriesIcons(pool, byModel);
      await attachModelSeriesIcons(pool, bySourceModel);

      const { buildSourceStats } = require('../../utils/source-stats');
      const { bySource, sourceSummary } = buildSourceStats(overview.sources);

      const dailyWithAnomalies = markCompactionBoundaries(
        overview.daily
      ).sort((a, b) => String(b.date).localeCompare(String(a.date)));

      return {
        ...catalogCounts,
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
      };
    });

    res.json(payload);
  } catch (error) {
    Logger.error('[获取系统统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 消息结构聚合统计：只读取后台持久化的分析标记，不再扫描 messages JSONB。
router.get('/message-stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await readMessageAnalysisStats(req.query));
  } catch (error) {
    Logger.error('[消息结构统计] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/usage-logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { page, limit, offset } = usageLogsPageParams(req.query);
    const filter = buildUsageLogsFilter(req.query);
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
        m.alias,
        m.icon_url,
        s.icon_url AS series_icon_url,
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
        p.name as provider_name,
        p.base_url as provider_base_url
    `, limit, offset);

    res.json({ total, page, logs: await attachModelIcons(pool, logs) });
  } catch (error) {
    Logger.error('[获取用量日志] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
