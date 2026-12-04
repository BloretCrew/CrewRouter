'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, searchDaysParam, cleanDisplayText, contentToText, escapeLike, buildExcerpt, SESSION_KEY_SQL } = require('./shared');
const { SEARCH_EXCERPT_RADIUS, SEARCH_INLINE_MESSAGE_BYTES } = require('./search-limits');
const { sessionOrderColumns } = require('../../utils/usage-session-sql');

function buildMessageExcerpt(messages, keyword) {
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!Array.isArray(message?.content)) continue;
      const excerpt = buildExcerpt(cleanDisplayText(contentToText(message.content)), keyword);
      if (excerpt) return excerpt;
    }
  }
  return buildExcerpt(cleanDisplayText(contentToText(messages)), keyword);
}

router.get('/sessions/search', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const queryText = String(req.query.q || '').trim();
  const q = queryText.slice(0, /[\uD800-\uDBFF]/.test(queryText[99]) ? 99 : 100);
  const days = searchDaysParam(req.query.days);
  if (!q) return res.status(400).json({ error: '缺少关键词' });

  try {
    const maxSessions = 20;
    const maxPreviews = 3;
    const maxPreviewCandidates = 12;
    const like = `%${escapeLike(q)}%`;
    const matchFilter = `u.user_id = $1 AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day')
      AND (u.messages::text ILIKE $3 OR u.response ILIKE $3)`;
    const { rows } = await pool.query(`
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
             CASE WHEN message_data.inline THEN usage.messages END AS messages,
             CASE WHEN message_hit.position > 0 THEN
                    substring(message_data.body FROM GREATEST(1, message_hit.position - $7::int)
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
        SELECT message_text.body, octet_length(message_text.body) <= $8::int AS inline OFFSET 0
      ) message_data
      CROSS JOIN LATERAL (
        SELECT strpos(lower(message_data.body), lower($6::text)) AS position OFFSET 0
      ) message_hit
      ORDER BY last_seen DESC, session_key, preview.created_at DESC, preview.id DESC
    `, [userId, days, like, maxSessions, maxPreviewCandidates, q, SEARCH_EXCERPT_RADIUS + 1, SEARCH_INLINE_MESSAGE_BYTES]);

    const sessions = new Map();
    for (const row of rows) {
      let entry = sessions.get(row.session_key);
      if (!entry) {
        entry = { sessionKey: row.session_key, harness: row.harness, matchCount: row.match_count,
          firstSeen: row.first_seen, lastSeen: row.last_seen, previews: [] };
        sessions.set(row.session_key, entry);
      }
      if (entry.previews.length < maxPreviews) {
        const excerpt = buildExcerpt(row.response_window, q)
          || buildMessageExcerpt(row.messages, q)
          || buildExcerpt(row.message_excerpt_source, q);
        if (excerpt) entry.previews.push({ ts: row.created_at, excerpt });
      }
    }

    res.json({
      q,
      days,
      totalSessions: rows[0]?.total_sessions ?? 0,
      results: [...sessions.values()],
    });
  } catch (error) {
    Logger.error('[会话搜索] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
