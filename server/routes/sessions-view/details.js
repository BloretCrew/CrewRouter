'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, expandSessionMessages, ensureClientEventsTable, clientEventToTimeline, pageParams, hasMoreCursorPage, buildDetailNextCursor, buildDetailRecords, SESSION_KEY_SQL, DETAIL_PAGE_SIZE } = require('./shared');

router.get('/sessions/:sessionKey/messages', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const sessionKey = String(req.params.sessionKey || '').slice(0, 200).trim();
  if (!sessionKey) return res.status(400).json({ error: '缺少 sessionKey' });
  const { page, pageSize, offset } = pageParams(req.query, DETAIL_PAGE_SIZE);
  const cursorCreatedAt = String(req.query.beforeCreatedAt || '').trim();
  const cursorId = Number.parseInt(req.query.beforeId, 10);
  const hasCursor = cursorCreatedAt && Number.isInteger(cursorId) && cursorId > 0;

  try {
    const sessionWhere = `
      user_id = $1
      AND ${SESSION_KEY_SQL.replace(/u\./g, '')} = $2
    `;
    const baseWhere = `${sessionWhere} AND created_at >= NOW() - INTERVAL '90 days'`;

    const deltaCheck = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM usage_records WHERE ${baseWhere} AND storage_mode = 'delta') AS has_delta`,
      [userId, sessionKey]
    );
    const hasDelta = deltaCheck.rows[0] && deltaCheck.rows[0].has_delta === true;

    const DETAIL_COLUMNS = `
      id, created_at, model_id, requested_model, resolved_model, response_model, tokens_used, cached_tokens, latency_ms,
             COALESCE(request_source, 'unknown') AS request_source,
             messages, storage_mode, delta_seq, delta_base, orig_ctx_msgs, orig_ctx_bytes
    `;

    let total;
    let rawDetailRows;
    let hasMore;
    if (hasDelta) {
      const { rows } = await pool.query(`
        WITH ordered AS MATERIALIZED (
          SELECT id, row_number() OVER (ORDER BY created_at, id) AS position,
                 (storage_mode IS DISTINCT FROM 'delta' OR delta_seq IS NULL) AS is_anchor
          FROM usage_records WHERE ${sessionWhere}
        ), page_end AS (
          SELECT COUNT(*)::int AS total,
                 CASE WHEN $3::int IS NULL THEN COUNT(*)
                      ELSE COALESCE(MAX(position) FILTER (WHERE id = $3) - 1, 0) END AS last_position
          FROM ordered
        ), page_bounds AS (
          SELECT *, GREATEST(1, last_position - $4::int + 1) AS first_position
          FROM page_end
        ), chain_bounds AS (
          SELECT *, COALESCE((SELECT MAX(position) FROM ordered
                              WHERE is_anchor AND position <= first_position), 1) AS anchor_position
          FROM page_bounds
        )
        SELECT ${DETAIL_COLUMNS}, bounds.total,
               bounds.first_position > 1 AS has_more,
               ordered.position >= bounds.first_position AS is_page_row,
               CASE WHEN ordered.position >= bounds.first_position THEN response END AS response,
               CASE WHEN ordered.position >= bounds.first_position THEN reasoning_content END AS reasoning_content
        FROM chain_bounds bounds
        LEFT JOIN ordered ON ordered.position BETWEEN bounds.anchor_position AND bounds.last_position
        LEFT JOIN usage_records USING (id)
        ORDER BY ordered.position
      `, [userId, sessionKey, hasCursor ? cursorId : null, pageSize]);
      total = rows[0].total;
      hasMore = rows[0].has_more;
      const pageStart = rows.findIndex(row => row.is_page_row);
      const expanded = pageStart < 0 ? [] : expandSessionMessages(rows, pageStart);
      rawDetailRows = pageStart < 0 ? [] : rows.slice(pageStart).map((row, index) => ({
        ...row,
        messages: expanded[index],
      }));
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
          SELECT ${DETAIL_COLUMNS}, response, reasoning_content FROM usage_records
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
