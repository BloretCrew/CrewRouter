'use strict';

// 管理端 子路由：stats

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { markCompactionBoundaries } = require('../../utils/cache-hit-anomaly');
const { buildUsageLogsFilter, MODEL_NAME_SELECT } = require('../../utils/usage-logs-filter');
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
      LEFT JOIN usage_message_analysis uma ON uma.usage_id = u.id
      LEFT JOIN LATERAL (
        SELECT m0.id, m0.name, m0.provider
        FROM models m0
        WHERE m0.id = u.model_id
           OR (u.provider_id IS NOT NULL AND m0.upstream_model_id = u.model_id AND m0.provider = u.provider_id)
        ORDER BY CASE WHEN m0.id = u.model_id THEN 0 ELSE 1 END
        LIMIT 1
      ) mdl ON TRUE`;
    const association = req.query.data_source === 'association';
    const pluginExpression = association ? "'__unavailable__'" : `COALESCE((
      SELECT key FROM jsonb_object_keys(COALESCE(u.plugin_meta, '{}'::jsonb)) AS key LIMIT 1
    ), '__none__')`;
    if (association) {
      const { makeProviderUsageSourceSql } = require('../../utils/provider-usage-history');
      from = from.replace('FROM usage_records u', `FROM ${makeProviderUsageSourceSql()} u`)
        .replace('LEFT JOIN usage_message_analysis uma ON uma.usage_id = u.id', 'LEFT JOIN LATERAL (SELECT u.workspace_path) uma ON TRUE');
      where = where.replace(/u\.created_at/g, 'u.agg_date');
    }
    const requestCount = association ? 'SUM(u.request_count)' : 'COUNT(*)';
    const latency = association ? 'NULL::numeric' : 'AVG(u.latency_ms)::numeric';
    const baseSelect = `
      u.user_id,
      COALESCE(usr.username, '未知成员') AS user_name,
      usr.team_id,
      COALESCE(t.name, '未分配 Team') AS team_name,
      COALESCE(NULLIF(TRIM(uma.workspace_path), ''), '__unknown__') AS workspace_path,
      COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
      u.model_id,
      COALESCE(NULLIF(mdl.name, ''), '未知模型') AS model_name,
      u.provider_id,
      COALESCE(NULLIF(p.name, ''), '未知供应商') AS provider_name,
      ${pluginExpression} AS plugin_dim,
      ${requestCount}::bigint AS requests,
      COALESCE(SUM(u.tokens_used), 0)::bigint AS tokens,
      COALESCE(SUM(u.cost), 0)::numeric AS cost,
      ${latency} AS avg_latency,
      MAX(${association ? 'u.agg_date' : 'u.created_at'}) AS last_activity`;
    const combinations = await pool.query(`SELECT ${baseSelect} ${from} ${where}
      GROUP BY u.user_id, usr.username, usr.team_id, t.name,
        COALESCE(NULLIF(TRIM(uma.workspace_path), ''), '__unknown__'),
        COALESCE(NULLIF(u.request_source, ''), 'unknown'), u.model_id,
        COALESCE(NULLIF(mdl.name, ''), '未知模型'), u.provider_id, COALESCE(NULLIF(p.name, ''), '未知供应商')
        ${association ? '' : `, ${pluginExpression}`}
      ORDER BY requests DESC LIMIT 500`, params);
    const summary = await pool.query(`SELECT ${requestCount}::bigint AS requests, COALESCE(SUM(u.tokens_used), 0)::bigint AS tokens,
      COALESCE(SUM(u.cost), 0)::numeric AS cost, ${latency} AS avg_latency,
      COUNT(DISTINCT u.user_id)::int AS active_users, COUNT(DISTINCT usr.team_id)::int AS active_teams,
      COUNT(DISTINCT NULLIF(TRIM(uma.workspace_path), ''))::int AS active_projects,
      COUNT(DISTINCT COALESCE(mdl.id, u.model_id))::int AS active_models,
      COUNT(DISTINCT u.provider_id)::int AS active_providers,
      COUNT(DISTINCT COALESCE(NULLIF(u.request_source, ''), 'unknown'))::int AS active_sources
      ${from} ${where}`, params);
    const rows = combinations.rows;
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
      summary: summary.rows[0] || {},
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

    let dateSql = `u.created_at >= NOW() - ($1::int * INTERVAL '1 day')`;
    const baseParams = [days];
    let pIdx = 2;
    if (startDate && endDate) {
      dateSql = `u.created_at >= $${pIdx}::date AND u.created_at < ($${pIdx + 1}::date + INTERVAL '1 day')`;
      baseParams.length = 0;
      baseParams.push(startDate, endDate);
      pIdx = 3;
    }
    let userSql = '';
    if (filterUserId && Number.isFinite(filterUserId)) {
      userSql = ` AND u.user_id = $${baseParams.length + 1}`;
      baseParams.push(filterUserId);
    }
    const whereUsage = `WHERE ${dateSql}${userSql}`;
    // daily 表无别名
    const dateSqlBare = dateSql.replace(/u\./g, '');
    const userSqlBare = userSql.replace(/u\./g, '');
    const whereBare = `WHERE ${dateSqlBare}${userSqlBare}`;

    const usersResult = await pool.query('SELECT COUNT(*) as total FROM users');
    const modelsResult = await pool.query('SELECT COUNT(*) as total FROM models WHERE enabled = TRUE');
    const apiKeysResult = await pool.query('SELECT COUNT(*) as total FROM api_keys');
    // created_at 为上海墙钟（会话 TimeZone=Asia/Shanghai）
    const dailyResult = await pool.query(`
      SELECT
        to_char(created_at, 'YYYY-MM-DD') as date,
        COUNT(*) as requests,
        SUM(tokens_used) as tokens,
        SUM(prompt_tokens) as prompt_tokens,
        SUM(completion_tokens) as completion_tokens,
        SUM(cached_tokens) as cached_tokens,
        SUM(cost) as cost
      FROM usage_records u
      ${whereBare}
      GROUP BY to_char(created_at, 'YYYY-MM-DD')
      ORDER BY date DESC
    `, baseParams);
    const byModelResult = await pool.query(`
      SELECT
        COALESCE(m.id, u.model_id) as model_id,
        COALESCE(m.name, u.model_id) as model_name,
        COUNT(*) as requests,
        SUM(u.tokens_used) as tokens,
        SUM(u.cached_tokens) as cached_tokens,
        SUM(u.cost) as cost
      FROM usage_records u
      LEFT JOIN LATERAL (
        SELECT m0.*
        FROM models m0
        WHERE m0.id = u.model_id
           OR (u.provider_id IS NOT NULL AND m0.upstream_model_id = u.model_id AND m0.provider = u.provider_id)
        ORDER BY CASE
          WHEN m0.id = u.model_id AND (u.provider_id IS NULL OR m0.provider = u.provider_id) THEN 0
          WHEN u.provider_id IS NOT NULL AND m0.upstream_model_id = u.model_id AND m0.provider = u.provider_id THEN 1
          WHEN m0.id = u.model_id THEN 2
          ELSE 3
        END
        LIMIT 1
      ) m ON TRUE
      ${whereUsage}
      GROUP BY COALESCE(m.id, u.model_id), COALESCE(m.name, u.model_id)
      ORDER BY requests DESC
      LIMIT 20
    `, baseParams);
    const byProviderResult = await pool.query(`
      SELECT
        COALESCE(p.name, u.provider_id, '未知') as provider,
        COUNT(*) as requests,
        SUM(u.tokens_used) as tokens,
        SUM(u.cached_tokens) as cached_tokens,
        SUM(u.cost) as cost
      FROM usage_records u
      LEFT JOIN providers p ON u.provider_id = p.id
      ${whereUsage}
      GROUP BY COALESCE(p.name, u.provider_id, '未知')
      ORDER BY requests DESC
      LIMIT 20
    `, baseParams);
    const bySourceResult = await pool.query(`
      SELECT
        COALESCE(NULLIF(u.request_source, ''), 'unknown') as request_source,
        COUNT(*) as requests,
        SUM(u.tokens_used) as tokens,
        SUM(u.prompt_tokens) as prompt_tokens,
        SUM(u.completion_tokens) as completion_tokens,
        SUM(u.cached_tokens) as cached_tokens,
        SUM(u.cost) as cost,
        AVG(u.latency_ms) as avg_latency
      FROM usage_records u
      ${whereUsage}
      GROUP BY COALESCE(NULLIF(u.request_source, ''), 'unknown')
      ORDER BY requests DESC
    `, baseParams);
    const byUserResult = await pool.query(`
      SELECT
        u.user_id,
        COALESCE(usr.username, '未知成员') AS user_name,
        COUNT(*) AS requests,
        SUM(u.tokens_used) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens,
        SUM(u.cost) AS cost,
        AVG(u.latency_ms) AS avg_latency
      FROM usage_records u
      LEFT JOIN users usr ON usr.id = u.user_id
      ${whereUsage}
      GROUP BY u.user_id, COALESCE(usr.username, '未知成员')
      ORDER BY requests DESC
      LIMIT 100
    `, baseParams);
    const byTeamResult = await pool.query(`
      SELECT
        t.id AS team_id,
        COALESCE(t.name, '未分配 Team') AS team_name,
        COUNT(*) AS requests,
        SUM(u.tokens_used) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens,
        SUM(u.cost) AS cost,
        AVG(u.latency_ms) AS avg_latency
      FROM usage_records u
      LEFT JOIN users usr ON usr.id = u.user_id
      LEFT JOIN teams t ON t.id = usr.team_id
      ${whereUsage}
      GROUP BY t.id, COALESCE(t.name, '未分配 Team')
      ORDER BY requests DESC
      LIMIT 100
    `, baseParams);

    const dailyBySourceResult = await pool.query(`
      SELECT
        to_char(u.created_at, 'YYYY-MM-DD') as date,
        COALESCE(NULLIF(u.request_source, ''), 'unknown') as request_source,
        COUNT(*) as requests,
        SUM(u.tokens_used) as tokens,
        SUM(u.cost) as cost
      FROM usage_records u
      ${whereUsage}
      GROUP BY to_char(u.created_at, 'YYYY-MM-DD'), COALESCE(NULLIF(u.request_source, ''), 'unknown')
      ORDER BY date ASC, requests DESC
    `, baseParams);
    const bySourceModelResult = await pool.query(`
      SELECT
        COALESCE(NULLIF(u.request_source, ''), 'unknown') as request_source,
        u.model_id,
        m.name as model_name,
        COUNT(*) as requests,
        SUM(u.tokens_used) as tokens,
        SUM(u.cost) as cost
      FROM usage_records u
      LEFT JOIN models m ON u.model_id = m.id
      ${whereUsage}
      GROUP BY COALESCE(NULLIF(u.request_source, ''), 'unknown'), u.model_id, m.name
      ORDER BY requests DESC
      LIMIT 80
    `, baseParams);

    const { buildSourceStats } = require('../../utils/source-stats');
    const { bySource, sourceSummary } = buildSourceStats(bySourceResult.rows);

    const dailyWithAnomalies = markCompactionBoundaries(
      [...dailyResult.rows].sort((a, b) => String(a.date).localeCompare(String(b.date)))
    ).sort((a, b) => String(b.date).localeCompare(String(a.date)));

    res.json({
      users: parseInt(usersResult.rows[0].total),
      models: parseInt(modelsResult.rows[0].total),
      apiKeys: parseInt(apiKeysResult.rows[0].total),
      days: startDate && endDate ? null : days,
      range: startDate && endDate ? { start: startDate, end: endDate } : { days },
      daily: dailyWithAnomalies,
      byModel: byModelResult.rows,
      byProvider: byProviderResult.rows,
      bySource,
      dailyBySource: dailyBySourceResult.rows,
      bySourceModel: bySourceModelResult.rows,
      byUser: byUserResult.rows,
      byTeam: byTeamResult.rows,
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
    const { where, params, idx: startIdx, fromSql } = buildUsageLogsFilter(req.query);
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
      ${fromSql}
      ${where}
      ORDER BY u.created_at DESC
      LIMIT $${idx++} OFFSET $${idx++}
    `, dataParams);

    res.json({ total, page, logs: result.rows });
  } catch (error) {
    Logger.error('[获取用量日志] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
