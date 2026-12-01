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
    const params = [];
    const conditions = [];
    let idx = 1;
    if (req.query.start && req.query.end || req.query.data_source === 'association') {
      conditions.push(`u.created_at >= $${idx++}::date AND u.created_at < ($${idx++}::date + INTERVAL '1 day')`);
      params.push(quotaOptions.start, quotaOptions.end);
    } else {
      const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
      conditions.push(`u.created_at >= NOW() - ($${idx++}::int * INTERVAL '1 day')`);
      params.push(days);
    }
    const addFilter = (value, sql) => {
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        conditions.push(sql.replace('?', `$${idx++}`));
        params.push(String(value));
      }
    };
    addFilter(req.query.user_id, 'u.user_id = ?::int');
    addFilter(req.query.team_id, 'usr.team_id = ?::int');

    addFilter(req.query.model_id, 'u.model_id = ?');
    addFilter(req.query.provider_id, 'u.provider_id = ?');
    addFilter(req.query.request_source, "COALESCE(NULLIF(u.request_source, ''), 'unknown') = ?");
    addFilter(req.query.workspace_path, "COALESCE(NULLIF(TRIM(uma.workspace_path), ''), '__unknown__') = ?");

    let where = `WHERE ${conditions.join(' AND ')}`;
    let from = `
      FROM usage_records u
      LEFT JOIN users usr ON usr.id = u.user_id
      LEFT JOIN teams t ON t.id = usr.team_id
      LEFT JOIN providers p ON p.id = u.provider_id
      LEFT JOIN usage_message_analysis uma ON uma.usage_id = u.id`;
    const association = req.query.data_source === 'association';
    const pluginExpression = association ? "'__unavailable__'::text" : `COALESCE((
      SELECT key FROM jsonb_object_keys(CASE WHEN jsonb_typeof(u.plugin_meta) = 'object' THEN u.plugin_meta END) AS key LIMIT 1
    ), '__none__')`;
    if (association) {
      const { makeProviderUsageSourceSql } = require('../../utils/provider-usage-history');
      from = from.replace('FROM usage_records u', `FROM ${makeProviderUsageSourceSql()} u`)
        .replace('LEFT JOIN usage_message_analysis uma ON uma.usage_id = u.id', 'LEFT JOIN LATERAL (SELECT u.workspace_path) uma ON TRUE');
      where = where.replace(/u\.created_at/g, 'u.agg_date');
    }
    const requestCount = association ? 'SUM(request_count)' : 'COUNT(*)';
    const modelJoin = `
      LEFT JOIN models exact ON exact.id = logged.model_id
      LEFT JOIN LATERAL (
        SELECT candidate.id, candidate.name
        FROM models candidate
        WHERE exact.id IS NULL
          AND candidate.provider = logged.provider_id
          AND candidate.upstream_model_id = logged.model_id
        ORDER BY candidate.id
        LIMIT 1
      ) upstream ON TRUE`;
    const { rows: statsRows } = await pool.query(`
      WITH details AS (
        SELECT u.user_id, usr.username, usr.team_id, t.name AS team_name,
          NULLIF(TRIM(uma.workspace_path), '') AS project,
          COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
          u.model_id,
          u.provider_id, COALESCE(NULLIF(p.name, ''), '未知供应商') AS provider_name,
          ${pluginExpression} AS plugin_dim,
          ${association ? 'u.request_count, NULL::numeric' : 'u.latency_ms'} AS latency_ms,
          u.tokens_used, u.cost, ${association ? 'u.agg_date' : 'u.created_at'} AS activity
        ${from} ${where}
      ), grouped AS MATERIALIZED (
        SELECT user_id, COALESCE(username, '未知成员') AS user_name, team_id,
          COALESCE(team_name, '未分配 Team') AS team_name,
          COALESCE(project, '__unknown__') AS workspace_path, request_source, model_id,
          provider_id, provider_name, plugin_dim, ${requestCount} AS requests,
          SUM(tokens_used) AS tokens, SUM(cost) AS cost,
          SUM(latency_ms) AS latency_total, COUNT(latency_ms) AS latency_samples,
          BOOL_OR(project IS NOT NULL) AS has_project, MAX(activity) AS last_activity
        FROM details
        GROUP BY user_id, username, team_id, details.team_name, COALESCE(project, '__unknown__'),
          request_source, model_id, provider_id, provider_name, plugin_dim
      ), top_combinations AS (
        SELECT user_id, user_name, team_id, team_name, workspace_path, request_source, model_id,
          provider_id, provider_name, plugin_dim, requests::bigint,
          COALESCE(tokens, 0)::bigint AS tokens, COALESCE(cost, 0)::numeric AS cost,
          latency_total::numeric / NULLIF(latency_samples, 0) AS avg_latency, last_activity
        FROM grouped
        ORDER BY requests DESC
        LIMIT 500
      ), combinations AS (
        SELECT logged.*, COALESCE(NULLIF(CASE WHEN exact.id IS NOT NULL THEN exact.name ELSE upstream.name END, ''), '未知模型') AS model_name
        FROM top_combinations logged
        ${modelJoin}
      ), active_models AS (
        SELECT COUNT(DISTINCT COALESCE(exact.id, upstream.id, logged.model_id))::int AS total
        FROM (SELECT DISTINCT model_id, provider_id FROM grouped WHERE model_id IS NOT NULL) logged
        ${modelJoin}
      ), summary AS (
        SELECT ${association ? 'SUM(requests)' : 'COALESCE(SUM(requests), 0)'}::bigint::text AS requests,
          COALESCE(SUM(tokens), 0)::bigint::text AS tokens, COALESCE(SUM(cost), 0)::numeric::text AS cost,
          (SUM(latency_total)::numeric / NULLIF(SUM(latency_samples), 0))::text AS avg_latency,
          COUNT(DISTINCT user_id)::int AS active_users, COUNT(DISTINCT team_id)::int AS active_teams,
          COUNT(DISTINCT workspace_path) FILTER (WHERE has_project)::int AS active_projects,
          (SELECT total FROM active_models) AS active_models,
          COUNT(DISTINCT provider_id)::int AS active_providers, COUNT(DISTINCT request_source)::int AS active_sources
        FROM grouped
      )
      SELECT to_jsonb(summary) AS summary, combinations.*, combinations.requests IS NOT NULL AS has_combination
      FROM summary LEFT JOIN combinations ON TRUE
      ORDER BY combinations.requests DESC
    `, params);
    const { summary } = statsRows[0];
    const rows = statsRows.filter(row => row.has_combination).map(({ summary: _summary, has_combination: _included, ...row }) => row);
    const aggregate = (key) => {
      const map = new Map();
      rows.forEach(row => {
        const id = row[key] ?? `unknown:${row[key.replace('_id', '_name')]}`;
        const current = map.get(String(id)) || { id, name: row[key.replace('_id', '_name')], requests: 0, tokens: 0, cost: 0 };
        current.requests += Number(row.requests || 0);
        current.tokens += Number(row.tokens || 0);
        current.cost += Number(row.cost || 0);
        map.set(String(id), current);
      });
      return [...map.values()].sort((a, b) => b.requests - a.requests).slice(0, 20);
    };
    const { sourceLabel } = require('../../utils/request-source');
    const relationLabelKey = (key) => ({
      user_id: 'user_name', team_id: 'team_name',
      model_id: 'model_name', provider_id: 'provider_name',
      workspace_path: 'workspace_path', request_source: 'request_source'
    }[key] || key);
    const relation = (leftKey, rightKey) => {
      const map = new Map();
      rows.forEach(row => {
        const left = leftKey === 'request_source'
          ? (sourceLabel(row[relationLabelKey(leftKey)]) || '未知客户端')
          : (row[relationLabelKey(leftKey)] || (leftKey === 'workspace_path' ? '未识别项目' : '未知'));
        const right = rightKey === 'request_source'
          ? (sourceLabel(row[relationLabelKey(rightKey)]) || '未知客户端')
          : (row[relationLabelKey(rightKey)] || (rightKey === 'workspace_path' ? '未识别项目' : '未知'));
        const key = `${left}::${right}`;
        const current = map.get(key) || { left, right, requests: 0, tokens: 0, cost: 0 };
        current.requests += Number(row.requests || 0);
        current.tokens += Number(row.tokens || 0);
        current.cost += Number(row.cost || 0);
        map.set(key, current);
      });
      return [...map.values()].sort((a, b) => b.requests - a.requests).slice(0, 50);
    };
    const providerQuota = req.query.data_source === 'association'
      ? await queryProviderQuotaOverview(pool, req.query, 'admin') : null;
    res.json({
      ...(providerQuota ? { unavailable_dimensions: ['plugin', 'latency'], provider_quota: providerQuota, quota_context: 'independent_provider_accounts_not_additive' } : {}),
      summary,
      combinations: rows.map(row => providerQuota ? { ...row, quota_account_ids: [...new Set(providerQuota.accounts.filter(account => account.provider_id === row.provider_id).map(account => account.account_id))] } : row),
      dimensions: {
        users: aggregate('user_id'), teams: aggregate('team_id'),
        projects: aggregate('workspace_path'),
        models: aggregate('model_id').map(row => ({ ...row, name: row.name || '未知模型' })),
        providers: aggregate('provider_id').map(row => ({ ...row, name: row.name || '未知供应商' })),
        sources: aggregate('request_source').map(row => ({ ...row, name: sourceLabel(row.name) || '未知客户端' })),
        plugins: aggregate('plugin_dim').filter(row => !['__none__', '__unavailable__'].includes(row.id)).map(row => ({ ...row, name: row.name || row.id }))
      },
      relationships: {
        user_model: relation('user_id', 'model_id'),
        team_model: relation('team_id', 'model_id'),

        project_source: relation('workspace_path', 'request_source'),
        model_provider: relation('model_id', 'provider_id'),
        user_project: relation('user_id', 'workspace_path')
      },
      caveats: ['Team 按成员当前归属统计；项目未完成消息分析的记录归入未识别项目。']
    });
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
