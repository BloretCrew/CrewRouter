'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, searchDaysParam, cleanDisplayText, contentToText, escapeLike, buildExcerpt, SESSION_KEY_SQL, LIMIT_TEXT } = require('./shared');
const { SEARCH_EXCERPT_RADIUS } = require('./search-limits');

router.get('/sessions/search', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const q = String(req.query.q || '').trim().slice(0, 100);
  const days = searchDaysParam(req.query.days);
  if (!q) return res.status(400).json({ error: '缺少关键词' });

  try {
    const maxSessions = 20;
    const maxPreviews = 3;
    const maxPreviewCandidates = 12;
    const like = `%${escapeLike(q)}%`;
    const { rows } = await pool.query(`
      WITH matches AS MATERIALIZED (
        SELECT id, ${SESSION_KEY_SQL} AS session_key, created_at, COALESCE(request_source, 'unknown') AS harness
        FROM usage_records u
        WHERE u.user_id = $1
          AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day')
          AND (u.messages::text ILIKE $3 OR u.response ILIKE $3)
      ), top_sessions AS (
        SELECT session_key, MIN(created_at) AS first_seen, MAX(created_at) AS last_seen,
               COUNT(*)::int AS match_count, COUNT(*) OVER ()::int AS total_sessions
        FROM matches GROUP BY session_key
        ORDER BY last_seen DESC, session_key LIMIT $4::int
      ), ranked AS (
        SELECT matches.*, row_number() OVER (PARTITION BY matches.session_key ORDER BY created_at DESC, id DESC) AS rank
        FROM matches JOIN top_sessions USING (session_key)
      )
      SELECT top_sessions.*, ranked.harness, ranked.created_at,
             CASE WHEN hit.position > 0 THEN substring(usage.response FROM bounds.start_at FOR bounds.span) END AS response_window,
             CASE WHEN hit.position = 0 THEN usage.messages END AS messages,
             CASE WHEN hit.position = 0 THEN LEFT(usage.messages::text, $6::int) END AS messages_head
      FROM top_sessions JOIN ranked USING (session_key)
      JOIN usage_records usage ON usage.id = ranked.id
      CROSS JOIN LATERAL (
        SELECT COALESCE(strpos(lower(usage.response), lower($7::text)), 0) AS position OFFSET 0
      ) hit
      CROSS JOIN LATERAL (SELECT GREATEST(1, hit.position - $8::int) AS start_at,
        LEAST(hit.position - 1, $8::int) + char_length($7::text) + $8::int AS span) bounds
      WHERE ranked.rank <= $5::int
      ORDER BY last_seen DESC, session_key, ranked.rank
    `, [userId, days, like, maxSessions, maxPreviewCandidates, LIMIT_TEXT, q, SEARCH_EXCERPT_RADIUS + 1]);

    const sessions = new Map();
    const lowerQ = q.toLowerCase();
    for (const row of rows) {
      let entry = sessions.get(row.session_key);
      if (!entry) {
        entry = { sessionKey: row.session_key, harness: row.harness, matchCount: row.match_count,
          firstSeen: row.first_seen, lastSeen: row.last_seen, previews: [] };
        sessions.set(row.session_key, entry);
      }
      if (entry.previews.length < maxPreviews) {
        const excerpt = buildExcerpt(row.response_window, lowerQ)
          || buildExcerpt(cleanDisplayText(contentToText(row.messages)), lowerQ)
          || buildExcerpt(row.messages_head, lowerQ);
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
