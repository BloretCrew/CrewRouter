'use strict';

const { usageGroupingSql } = require('./usage-grouping');

const PROJECT_GROUPS = {
  summary: [],
  project: ['workspace_path'],
  daily: ['day'],
  project_source: ['workspace_path', 'request_source'],
};
const { dimensions, groupBy } = usageGroupingSql(PROJECT_GROUPS);

const PROJECT_COLUMNS = `
  workspace_path, request_source, day,
  COUNT(*)::int AS requests,
  COALESCE(SUM(tokens_used), 0)::bigint AS tokens,
  COALESCE(SUM(cost), 0)::numeric AS cost,
  COUNT(DISTINCT workspace_path)::int AS projects,
  COUNT(DISTINCT day)::int AS active_days,
  MIN(created_at) AS first_activity,
  MAX(created_at) AS last_activity,
  ROUND(AVG(total_characters))::int AS avg_characters`;
const ACTIVITY_COLUMNS = 'requests, tokens, cost, active_days, first_activity, last_activity';

function projectUsageSql(dateFilter, sourceFilter) {
  return `
    WITH grouped AS MATERIALIZED (
      SELECT ${dimensions}, ${PROJECT_COLUMNS}
      FROM (
        SELECT workspace_path, request_source, created_at, created_at::date AS day,
          tokens_used, cost, total_characters
        FROM usage_message_analysis
        WHERE user_id = $1 AND ${dateFilter} ${sourceFilter}
          AND NULLIF(TRIM(workspace_path), '') IS NOT NULL
      ) activity
      ${groupBy}
    ), top_projects AS MATERIALIZED (
      SELECT *
      FROM grouped
      WHERE dimensions = 'project'
      ORDER BY requests DESC, last_activity DESC, workspace_path ASC
      LIMIT 100
    ), project_sources AS (
      SELECT grouped.workspace_path,
        jsonb_object_agg(grouped.request_source, grouped.requests) AS sources
      FROM grouped
      JOIN top_projects USING (workspace_path)
      WHERE grouped.dimensions = 'project_source'
      GROUP BY grouped.workspace_path
    )
    SELECT grouped.*, day::text AS date, NULL::jsonb AS sources
    FROM grouped
    WHERE dimensions IN ('summary', 'daily')
    UNION ALL
    SELECT project.*, NULL, COALESCE(project_sources.sources, '{}'::jsonb)
    FROM top_projects project
    LEFT JOIN project_sources USING (workspace_path)
    ORDER BY dimensions, date ASC, requests DESC, last_activity DESC, workspace_path ASC`;
}

function splitProjectUsageOverview(rows) {
  let summary = {};
  const projects = [];
  const daily = [];
  for (const row of rows) {
    const activity = Object.fromEntries(ACTIVITY_COLUMNS.split(', ').map(column => [column, row[column]]));
    const totals = { requests: row.requests, tokens: row.tokens, cost: row.cost };
    if (row.dimensions === 'summary') {
      summary = { ...activity, projects: row.projects };
    } else if (row.dimensions === 'project') {
      projects.push({
        workspace_path: row.workspace_path,
        ...activity,
        avg_characters: row.avg_characters,
        sources: row.sources,
      });
    } else if (row.dimensions === 'daily') {
      daily.push({ date: row.date, ...totals, projects: row.projects });
    }
  }
  return { summary, projects, daily };
}

function projectDateFilter(params, { start, end, days }) {
  if (start && end) {
    params.push(start, end);
    return `created_at >= $${params.length - 1}::date
      AND created_at < ($${params.length}::date + INTERVAL '1 day')`;
  }
  params.push(days);
  return `created_at >= NOW() - ($${params.length}::int * INTERVAL '1 day')`;
}

function projectSourceFilter(params, source) {
  if (!source) return '';
  params.push(source);
  return `AND request_source = $${params.length}`;
}

async function readProjectUsageOverview(db, { userId, start, end, days, source }) {
  const params = [userId];
  const dateFilter = projectDateFilter(params, { start, end, days });
  const sourceFilter = projectSourceFilter(params, source);
  const { rows } = await db.query(projectUsageSql(dateFilter, sourceFilter), params);
  return splitProjectUsageOverview(rows);
}

module.exports = {
  PROJECT_GROUPS,
  projectUsageSql,
  splitProjectUsageOverview,
  readProjectUsageOverview,
};
