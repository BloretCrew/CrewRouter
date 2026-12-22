'use strict';

const { sessionKeySql, sessionOrderColumns, sessionVisibleFilter } = require('../../utils/usage-session-sql');
const { SEARCH_EXCERPT_RADIUS, SEARCH_INLINE_MESSAGE_BYTES } = require('./search-limits');
const { escapeLike } = require('../sessions-view-data');

const SESSION_KEY_SQL = sessionKeySql('u');
const VISIBLE = `${sessionVisibleFilter('u')} AND ${SESSION_KEY_SQL} NOT LIKE 'unknown-v2:%'`;

async function readSessionSearch(db, { userId, days, keyword, source }) {
  const maxSessions = 20;
  const maxPreviewCandidates = 12;
  const like = `%${escapeLike(keyword)}%`;
  // 响应命中后跳过消息 JSON 转文本，避免读取和展开可能很大的消息字段。
  const params = [userId, days, like, maxSessions, maxPreviewCandidates, keyword, SEARCH_EXCERPT_RADIUS + 1, SEARCH_INLINE_MESSAGE_BYTES];
  const sourceFilter = source ? `AND COALESCE(u.request_source, 'unknown') = $${params.push(source)}` : '';
  const matchFilter = `u.user_id = $1 AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day')
    AND (${VISIBLE}) ${sourceFilter}
    AND CASE WHEN u.response ILIKE $3 THEN true ELSE u.messages::text ILIKE $3 END`;
  const { rows } = await db.query(`
    WITH top_sessions AS MATERIALIZED (
      SELECT ${SESSION_KEY_SQL} AS session_key, MIN(u.created_at) AS first_seen, MAX(u.created_at) AS last_seen,
             COUNT(*)::int AS match_count, COUNT(*) OVER ()::int AS total_sessions
      FROM usage_records u WHERE ${matchFilter} GROUP BY 1
      ORDER BY last_seen DESC, session_key LIMIT $4::int
    )
    SELECT top_sessions.*, preview.harness, preview.created_at,
           CASE WHEN response_hit.position > 0 THEN
             substring(usage.response FROM GREATEST(1, response_hit.position - $7::int)
               FOR LEAST(response_hit.position - 1, $7::int) + char_length($6::text) + $7::int)
           END AS response_window,
           CASE WHEN octet_length(message_text.body) <= $8::int THEN usage.messages END AS messages,
           CASE WHEN message_hit.position > 0 THEN
                  substring(message_text.body FROM GREATEST(1, message_hit.position - $7::int)
                    FOR LEAST(message_hit.position - 1, $7::int) + char_length($6::text) + $7::int)
           END AS message_excerpt_source
    FROM top_sessions
    CROSS JOIN LATERAL (
      SELECT u.id, u.created_at, COALESCE(u.request_source, 'unknown') AS harness
      FROM usage_records u WHERE ${matchFilter}
        AND md5(${SESSION_KEY_SQL}) = md5(top_sessions.session_key) AND ${SESSION_KEY_SQL} = top_sessions.session_key
        AND (u.created_at IS NULL, COALESCE(u.created_at, '-infinity'))
          BETWEEN (false, top_sessions.first_seen) AND (false, top_sessions.last_seen)
      ORDER BY ${sessionOrderColumns('u', true)} LIMIT $5::int
    ) preview
    JOIN usage_records usage ON usage.id = preview.id
    CROSS JOIN LATERAL (
      SELECT COALESCE(strpos(lower(usage.response), lower($6::text)), 0) AS position OFFSET 0
    ) response_hit
    CROSS JOIN LATERAL (
      SELECT CASE WHEN response_hit.position = 0 THEN usage.messages::text END AS body OFFSET 0
    ) message_text
    CROSS JOIN LATERAL (
      SELECT strpos(lower(message_text.body), lower($6::text)) AS position OFFSET 0
    ) message_hit
    ORDER BY last_seen DESC, session_key, preview.created_at DESC, preview.id DESC
  `, params);
  return rows;
}

module.exports = { readSessionSearch };
