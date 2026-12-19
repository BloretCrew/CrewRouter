'use strict';

const { makeProviderUsageSourceSql } = require('./provider-usage-history');
const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

async function readAdminMultiStats(db, query, { start, end }) {
  const association = query.data_source === 'association';
  const activity = association ? 'u.agg_date' : 'u.created_at';
  const workspace = association ? 'u.workspace_path' : 'uma.workspace_path';
  const project = `NULLIF(TRIM(${workspace}), '')`;
  const requestSource = normalizedUsageSourceSql('u.request_source');
  const params = [];
  const conditions = [];
  if ((query.start && query.end) || association) {
    if (!association) conditions.push(`${activity} >= $1::date AND ${activity} < ($2::date + INTERVAL '1 day')`);
    params.push(start, end);
  } else {
    const days = Math.min(Math.max(parseInt(query.days, 10) || 30, 1), 365);
    conditions.push(`${activity} >= NOW() - ($1::int * INTERVAL '1 day')`);
    params.push(days);
  }
  const addFilter = (value, sql) => {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      const position = params.push(String(value));
      if (sql) conditions.push(sql.replace('?', `$${position}`));
      return position;
    }
  };
  const userParam = addFilter(query.user_id, association ? null : 'u.user_id = ?::int');
  addFilter(query.team_id, 'usr.team_id = ?::int');

  const modelParam = addFilter(query.model_id, association ? null : 'u.model_id = ?');
  const providerParam = addFilter(query.provider_id, association ? null : 'u.provider_id = ?');
  const requestSourceParam = addFilter(query.request_source, association ? null : `${requestSource} = ?`);
  const workspaceParam = addFilter(query.workspace_path, association ? null : `COALESCE(${project}, '__unknown__') = ?`);

  const source = association ? makeProviderUsageSourceSql({
    bounded: true, userParam, providerParam, modelParam, requestSourceParam, workspaceParam,
  }) : 'usage_records';
  const from = `
    FROM ${source} u
    LEFT JOIN users usr ON usr.id = u.user_id
    LEFT JOIN teams t ON t.id = usr.team_id
    LEFT JOIN providers p ON p.id = u.provider_id
    ${association ? '' : 'LEFT JOIN usage_message_analysis uma ON uma.usage_id = u.id'}`;
  const pluginExpression = association ? "'__unavailable__'::text" : `COALESCE((
    SELECT key FROM jsonb_object_keys(CASE WHEN jsonb_typeof(u.plugin_meta) = 'object' THEN u.plugin_meta END) AS key LIMIT 1
  ), '__none__')`;
  const requestCount = association ? 'SUM(request_count)' : 'COUNT(*)';
  const modelJoin = `
    LEFT JOIN models exact ON exact.id = logged.model_id
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.name, candidate.alias, candidate.series, candidate.icon_url,
        candidate.upstream_model_id,
        candidate_provider.name AS provider_name, candidate_provider.base_url AS provider_base_url
      FROM models candidate
      LEFT JOIN providers candidate_provider ON candidate_provider.id = candidate.provider
      WHERE exact.id IS NULL
        AND candidate.provider = logged.provider_id
        AND candidate.upstream_model_id = logged.model_id
      ORDER BY candidate.id
      LIMIT 1
    ) upstream ON TRUE
    LEFT JOIN providers exact_provider ON exact_provider.id = exact.provider`;
  const { rows: statsRows } = await db.query(`
    WITH details AS (
      SELECT u.user_id, usr.username, usr.team_id, t.name AS team_name,
        ${project} AS project,
        ${requestSource} AS request_source,
        u.model_id,
        u.provider_id, COALESCE(NULLIF(p.name, ''), '未知供应商') AS provider_name,
        ${pluginExpression} AS plugin_dim,
        ${association ? 'u.request_count, NULL::numeric' : 'u.latency_ms'} AS latency_ms,
        u.tokens_used, u.cost, ${activity} AS activity
      ${from} ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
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
      SELECT logged.*,
        COALESCE(NULLIF(CASE WHEN exact.id IS NOT NULL THEN exact.name ELSE upstream.name END, ''), '未知模型') AS model_name,
        CASE WHEN exact.id IS NOT NULL THEN exact.alias ELSE upstream.alias END AS model_alias,
        CASE WHEN exact.id IS NOT NULL THEN exact.series ELSE upstream.series END AS model_series,
        CASE WHEN exact.id IS NOT NULL THEN exact.icon_url ELSE upstream.icon_url END AS model_icon_url,
        COALESCE(exact.upstream_model_id, upstream.upstream_model_id) AS model_upstream_model_id,
        COALESCE(exact_provider.name, upstream.provider_name, NULLIF(p.name, '')) AS model_provider_name,
        COALESCE(exact_provider.base_url, upstream.provider_base_url, p.base_url) AS model_provider_base_url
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
    SELECT to_jsonb(summary) AS summary,
      combinations.*,
      CASE WHEN exact.id IS NOT NULL THEN exact.name ELSE upstream.name END AS selected_model_name,
      CASE WHEN exact.id IS NOT NULL THEN exact.alias ELSE upstream.alias END AS selected_model_alias,
      CASE WHEN exact.id IS NOT NULL THEN exact.series ELSE upstream.series END AS selected_model_series,
      CASE WHEN exact.id IS NOT NULL THEN exact.icon_url ELSE upstream.icon_url END AS selected_model_icon_url,
      COALESCE(exact.upstream_model_id, upstream.upstream_model_id) AS selected_model_upstream_model_id,
      COALESCE(exact_provider.name, upstream.provider_name, NULLIF(p.name, '')) AS selected_model_provider_name,
      COALESCE(exact_provider.base_url, upstream.provider_base_url, p.base_url) AS selected_model_provider_base_url,
      combination_series.icon_url AS selected_model_series_icon_url,
      combinations.requests IS NOT NULL AS has_combination
    FROM summary LEFT JOIN combinations ON TRUE
    LEFT JOIN LATERAL (
      SELECT series.icon_url
      FROM series
      WHERE combinations.model_series IS NOT NULL
        AND LOWER(TRIM(series.name)) = LOWER(TRIM(combinations.model_series))
        AND NULLIF(TRIM(series.icon_url), '') IS NOT NULL
      LIMIT 1
    ) combination_series ON TRUE
    ORDER BY combinations.requests DESC
  `, params);
  const { summary } = statsRows[0];
  const rows = statsRows.filter(row => row.has_combination).map(({ summary: _summary, has_combination: _included, ...row }) => row);
  return { summary, rows };
}

module.exports = { readAdminMultiStats };
