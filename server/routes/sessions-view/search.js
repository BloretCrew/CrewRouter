'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, searchDaysParam, cleanDisplayText, contentToText, buildExcerpt } = require('./shared');
const { readSessionSearch } = require('./search-queries');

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
    const maxPreviews = 3;
    const rows = await readSessionSearch(pool, { userId, days, keyword: q });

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

    const source = String(req.query.source || '').trim();
    let results = [...sessions.values()];
    if (source) {
      results = results.filter(entry => (entry.harness || 'unknown') === source);
    }

    res.json({
      q,
      days,
      totalSessions: source ? results.length : (rows[0]?.total_sessions ?? 0),
      results,
    });
  } catch (error) {
    Logger.error('[会话搜索] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
