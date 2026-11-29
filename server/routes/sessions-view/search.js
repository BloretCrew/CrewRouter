'use strict';
const express = require('express');
const router = express.Router();
const { crypto, pool, requireAuth, Logger, config, expandSessionMessages, getInternalAccessToken, resolveSummaryApiKeyId, formatSummaryError, ensureClientEventsTable, clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, escapeLike, buildExcerpt, buildDetailRecords, resolveSummaryTarget, resolveSummaryModelId, callInternalLLM, readWebStream, streamInternalLLM, buildSessionDigest, SESSION_KEY_SQL, DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE, PRESSURE_WINDOW_TOKENS, PRESSURE_WARNING_PCT, PRESSURE_CRITICAL_PCT, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD } = require('./shared');

router.get('/sessions/search', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const q = String(req.query.q || '').trim().slice(0, 100);
  const days = searchDaysParam(req.query.days);
  if (!q) return res.status(400).json({ error: '缺少关键词' });

  try {
    const like = `%${escapeLike(q)}%`;
    const rowsResult = await pool.query(`
      SELECT id,
             ${SESSION_KEY_SQL} AS session_key,
             COALESCE(request_source, 'unknown') AS request_source,
             created_at,
             messages::text AS messages_text,
             response
      FROM usage_records u
      WHERE u.user_id = $1
        AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day')
        AND (u.messages::text ILIKE $3 OR u.response ILIKE $3)
      ORDER BY u.created_at DESC
    `, [userId, days, like]);

    // Node 内聚合：每会话记 matchCount / 时间范围 / 前 N 条摘录
    const sessions = new Map();
    for (const row of rowsResult.rows) {
      const key = row.session_key;
      let entry = sessions.get(key);
      if (!entry) {
        entry = { sessionKey: key, harness: row.request_source, matchCount: 0, firstSeen: row.created_at, lastSeen: row.created_at, previews: [] };
        sessions.set(key, entry);
      }
      entry.matchCount++;
      if (row.created_at < entry.firstSeen) entry.firstSeen = row.created_at;
      if (row.created_at > entry.lastSeen) entry.lastSeen = row.created_at;
      if (entry.previews.length < SEARCH_MAX_PREVIEWS) {
        const lowerQ = q.toLowerCase();
        let excerpt = buildExcerpt(String(row.response || ''), lowerQ)
          || buildExcerpt(cleanDisplayText(contentToText(row.messages)), lowerQ);
        if (!excerpt && row.messages_text && String(row.messages_text).toLowerCase().includes(lowerQ)) {
          // 展示文本未命中但原始 messages::text 命中（如 tool_call 参数里的关键词）：
          // 回退到原始文本截取，保证有预览
          excerpt = buildExcerpt(truncStr(String(row.messages_text), LIMIT_TEXT), lowerQ);
        }
        if (excerpt) entry.previews.push({ ts: row.created_at, excerpt });
      }
    }

    // 最近活跃的会话优先，最多返回 20 个会话
    const all = [...sessions.values()].sort((a, b) => {
      const timeDiff = new Date(b.lastSeen) - new Date(a.lastSeen);
      return timeDiff || a.sessionKey.localeCompare(b.sessionKey);
    });
    res.json({
      q,
      days,
      totalSessions: all.length,
      results: all.slice(0, SEARCH_MAX_SESSIONS),
    });
  } catch (error) {
    Logger.error('[会话搜索] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
