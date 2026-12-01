'use strict';

async function readUsageMembershipRankings(db, where, params) {
  const { rows } = await db.query(`
    WITH member_usage AS MATERIALIZED (
      SELECT u.user_id, COUNT(*) AS requests, SUM(u.tokens_used) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost,
        SUM(u.latency_ms) AS latency_total, COUNT(u.latency_ms) AS latency_samples
      FROM usage_records u
      ${where}
      GROUP BY u.user_id
    ), top_users AS (
      SELECT * FROM member_usage
      ORDER BY requests DESC, user_id ASC
      LIMIT 100
    ), top_teams AS (
      SELECT teams.id AS team_id, COALESCE(teams.name, '未分配 Team') AS team_name,
        SUM(member_usage.requests)::bigint AS requests,
        SUM(member_usage.tokens) AS tokens, SUM(member_usage.cached_tokens) AS cached_tokens,
        SUM(member_usage.cost) AS cost,
        SUM(member_usage.latency_total)::numeric / NULLIF(SUM(member_usage.latency_samples), 0) AS avg_latency
      FROM member_usage
      LEFT JOIN users ON users.id = member_usage.user_id
      LEFT JOIN teams ON teams.id = users.team_id
      GROUP BY teams.id, COALESCE(teams.name, '未分配 Team')
      ORDER BY requests DESC, team_id ASC
      LIMIT 100
    )
    SELECT 'user' AS dimension, top_users.user_id AS id, COALESCE(users.username, '未知成员') AS name,
      requests, tokens, cached_tokens, cost, latency_total::numeric / NULLIF(latency_samples, 0) AS avg_latency
    FROM top_users
    LEFT JOIN users ON users.id = top_users.user_id
    UNION ALL
    SELECT 'team', team_id, team_name, requests, tokens, cached_tokens, cost, avg_latency
    FROM top_teams
    ORDER BY dimension, requests DESC, id ASC
  `, params);

  const byUser = [];
  const byTeam = [];
  for (const { dimension, id, name, ...metrics } of rows) {
    if (dimension === 'user') byUser.push({ user_id: id, user_name: name, ...metrics });
    else byTeam.push({ team_id: id, team_name: name, ...metrics });
  }
  return { byUser, byTeam };
}

module.exports = { readUsageMembershipRankings };
