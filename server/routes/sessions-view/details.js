'use strict';
const express = require('express');
const router = express.Router();
const { crypto, pool, requireAuth, Logger, config, expandSessionMessages, getInternalAccessToken, resolveSummaryApiKeyId, formatSummaryError, ensureClientEventsTable, clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, escapeLike, buildExcerpt, buildDetailRecords, resolveSummaryTarget, resolveSummaryModelId, callInternalLLM, readWebStream, streamInternalLLM, buildSessionDigest, SESSION_KEY_SQL, DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE, PRESSURE_WINDOW_TOKENS, PRESSURE_WARNING_PCT, PRESSURE_CRITICAL_PCT, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD } = require('./shared');

router.get('/sessions/:sessionKey/messages', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const sessionKey = String(req.params.sessionKey || '').slice(0, 200).trim();
  if (!sessionKey) return res.status(400).json({ error: '缺少 sessionKey' });
  const { page, pageSize, offset } = pageParams(req.query, DETAIL_PAGE_SIZE);
  const cursorCreatedAt = String(req.query.beforeCreatedAt || '').trim();
  const cursorId = Number.parseInt(req.query.beforeId, 10);
  const hasCursor = cursorCreatedAt && Number.isInteger(cursorId) && cursorId > 0;

  try {
    const baseWhere = `
      user_id = $1
      AND created_at >= NOW() - INTERVAL '90 days'
      AND ${SESSION_KEY_SQL.replace(/u\./g, '')} = $2
    `;

    // 压缩会话探测：有 delta 记录则整段拉取展开，再按页切片
    const deltaCheck = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM usage_records WHERE ${baseWhere} AND storage_mode = 'delta') AS has_delta`,
      [userId, sessionKey]
    );
    const hasDelta = deltaCheck.rows[0] && deltaCheck.rows[0].has_delta === true;

    const DETAIL_COLUMNS = `
      SELECT id, created_at, model_id, requested_model, resolved_model, response_model, tokens_used, cached_tokens, latency_ms,
             COALESCE(request_source, 'unknown') AS request_source,
             messages, response, reasoning_content,
             storage_mode, delta_seq, orig_ctx_msgs, orig_ctx_bytes
      FROM usage_records
    `;

    let total;
    let rawDetailRows;
    let hasMore;
    if (hasDelta) {
      const fullRes = await pool.query(`
        ${DETAIL_COLUMNS}
        WHERE user_id = $1 AND ${SESSION_KEY_SQL.replace(/u\./g, '')} = $2
        ORDER BY created_at ASC, id ASC
      `, [userId, sessionKey]);
      total = fullRes.rows.length;
      const expanded = expandSessionMessages(fullRes.rows);
      let sliceStart = Math.max(0, total - pageSize);
      let sliceEnd = total;
      if (hasCursor) {
        const cursorIndex = fullRes.rows.findIndex(row => row.id === cursorId);
        sliceEnd = cursorIndex >= 0 ? cursorIndex : 0;
        sliceStart = Math.max(0, sliceEnd - pageSize);
      }
      rawDetailRows = fullRes.rows.slice(sliceStart, sliceEnd).map((row, k) => ({
        ...row,
        messages: expanded[sliceStart + k] || [],
      }));
      hasMore = hasMoreCompressedSlice(sliceStart);
    } else {
      const countResult = await pool.query(
        `SELECT COUNT(*)::int AS total FROM usage_records WHERE ${baseWhere}`,
        [userId, sessionKey]
      );
      total = Number(countResult.rows[0]?.total || 0);
      if (!total) return res.json({ sessionKey, page, pageSize, total: 0, records: [] });
      const cursorWhere = hasCursor ? 'AND (created_at, id) < ($3::timestamptz, $4::int)' : '';
      const queryParams = hasCursor ? [userId, sessionKey, cursorCreatedAt, cursorId] : [userId, sessionKey];
      const recordsResult = await pool.query(`
        SELECT * FROM (
          ${DETAIL_COLUMNS}
          WHERE ${baseWhere}
            ${cursorWhere}
          ORDER BY created_at DESC, id DESC
          ${hasCursor ? '' : `OFFSET ${offset}`} LIMIT ${pageSize + 1}
        ) page_rows
        ORDER BY created_at ASC, id ASC
      `, queryParams);
      hasMore = hasMoreCursorPage(recordsResult.rows.length, pageSize);
      rawDetailRows = recordsResult.rows.slice(-pageSize);
    }

    const records = buildDetailRecords(rawDetailRows);
    // 客户端 hook 事件与 usage 记录使用同一 logical_session_id 汇合，不能只在独立看板展示。
    await ensureClientEventsTable();
    const rawFirst = rawDetailRows[0]?.created_at || null;
    const rawLast = rawDetailRows[rawDetailRows.length - 1]?.created_at || null;
    const clientBounds = rawFirst && rawLast
      ? 'AND ts >= $3::timestamptz AND ts <= $4::timestamptz'
      : '';
    const clientParams = rawFirst && rawLast
      ? [userId, sessionKey, rawFirst, rawLast]
      : [userId, sessionKey];
    const clientResult = await pool.query(
      `SELECT id, harness, event, session_id, tool_name, cwd, ts, payload
         FROM client_events
        WHERE user_id = $1 AND logical_session_id = $2
          AND ts >= NOW() - INTERVAL '90 days' ${clientBounds}
        ORDER BY ts ASC, id ASC`,
      clientParams
    );
    const clientCountResult = await pool.query(
      `SELECT COUNT(*)::int AS count FROM client_events
        WHERE user_id = $1 AND logical_session_id = $2 AND ts >= NOW() - INTERVAL '90 days'`,
      [userId, sessionKey]
    );
    for (const row of clientResult.rows) {
      records.push({
        id: `client-${row.id}`,
        ts: row.ts,
        model: null,
        tokens: 0,
        cachedTokens: 0,
        latencyMs: null,
        harness: row.harness || 'unknown',
        eventsCount: 1,
        userFingerprint: null,
        events: [clientEventToTimeline(row)],
        eventsTruncated: false,
      });
    }
    records.sort((a, b) => new Date(a.ts) - new Date(b.ts) || String(a.id).localeCompare(String(b.id)));
    const lastRecord = rawDetailRows[0];
    const nextCursor = buildDetailNextCursor(hasMore, lastRecord);

    res.json({ sessionKey, page, pageSize, total: total + Number(clientCountResult.rows[0]?.count || 0), records, nextCursor });
  } catch (error) {
    Logger.error('[会话详情] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
