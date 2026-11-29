'use strict';
const express = require('express');
const router = express.Router();
const { crypto, pool, requireAuth, Logger, config, expandSessionMessages, getInternalAccessToken, resolveSummaryApiKeyId, formatSummaryError, ensureClientEventsTable, clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, escapeLike, buildExcerpt, buildDetailRecords, resolveSummaryTarget, resolveSummaryModelId, callInternalLLM, readWebStream, streamInternalLLM, buildSessionDigest, SESSION_KEY_SQL, DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE, PRESSURE_WINDOW_TOKENS, PRESSURE_WARNING_PCT, PRESSURE_CRITICAL_PCT, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD } = require('./shared');

router.get('/sessions', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const days = daysParam(req.query.days);
  const source = String(req.query.source || '').trim();
  const { page, pageSize, offset } = pageParams(req.query, DEFAULT_PAGE_SIZE);

  try {
    await ensureClientEventsTable();
    const params = [userId, days];
    let sourceFilter = '';
    if (source) {
      params.push(source);
      sourceFilter = `AND COALESCE(u.request_source, 'unknown') = $${params.length}`;
    }

    const aggregated = await pool.query(`
      WITH usage_agg AS (
        SELECT ${SESSION_KEY_SQL} AS session_key,
          (array_agg(u.id ORDER BY u.created_at DESC))[1] AS last_record_id,
          MIN(u.created_at) AS first_seen, MAX(u.created_at) AS last_seen,
          COUNT(*)::int AS request_count, COALESCE(SUM(u.tokens_used), 0)::bigint AS total_tokens,
          COALESCE(SUM(u.cached_tokens), 0)::bigint AS total_cached_tokens,
          mode() WITHIN GROUP (ORDER BY COALESCE(u.request_source, 'unknown')) AS harness,
          array_agg(DISTINCT u.model_id) FILTER (WHERE u.model_id IS NOT NULL AND u.model_id <> '') AS models
        FROM usage_records u WHERE u.user_id = $1
          AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day') ${sourceFilter}
        GROUP BY 1
      ), client_agg AS (
        SELECT logical_session_id AS session_key, NULL::int AS last_record_id,
          MIN(ts) AS first_seen, MAX(ts) AS last_seen, 0::int AS request_count,
          0::bigint AS total_tokens, 0::bigint AS total_cached_tokens,
          mode() WITHIN GROUP (ORDER BY harness) AS harness, NULL::text[] AS models
        FROM client_events WHERE user_id = $1 AND ts >= NOW() - ($2::int * INTERVAL '1 day')
          AND logical_session_id IS NOT NULL
        GROUP BY logical_session_id
      ), agg AS (
        SELECT * FROM usage_agg UNION ALL
        SELECT c.* FROM client_agg c WHERE NOT EXISTS (SELECT 1 FROM usage_agg u WHERE u.session_key = c.session_key)
      )
      SELECT agg.session_key, agg.last_record_id, agg.first_seen, agg.last_seen, agg.request_count,
        agg.total_tokens, agg.total_cached_tokens, agg.harness, agg.models,
        ss.created_at AS summary_created_at, COUNT(*) OVER ()::int AS grand_total
      FROM agg LEFT JOIN session_summaries ss ON ss.user_id = $1 AND ss.session_key = agg.session_key
      ORDER BY agg.last_seen DESC, agg.session_key ASC
      OFFSET ${offset} LIMIT ${pageSize}
    `, params);

    const rows = aggregated.rows;
    const total = rows.length ? Number(rows[0].grand_total || 0) : 0;
    const summaryRows = rows.length ? await pool.query(
      `SELECT session_key, summary, created_at FROM session_summaries WHERE user_id = $1 AND session_key = ANY($2::text[])`,
      [userId, rows.map(row => row.session_key)]
    ) : { rows: [] };
    const summaries = new Map(summaryRows.rows.map(row => [row.session_key, row]));

    // 本页会话的最后一条记录 → 工具调用统计 / 最近工具名 / cwd 痕迹。
    // 转发请求带全量历史消息，最后一条记录即覆盖整个会话的累计工具调用。
    const details = new Map();
    if (rows.length) {
      const ids = rows.map(r => r.last_record_id);
      const detailRows = await pool.query(`
        SELECT id, storage_mode,
          (
            SELECT COUNT(*)::int FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(u.messages) = 'array' THEN u.messages ELSE '[]'::jsonb END
            ) e
            WHERE (e->>'role') = 'tool'
          ) AS tool_call_count,
          COALESCE(
            (SELECT e->>'name'
             FROM jsonb_array_elements(CASE WHEN jsonb_typeof(u.messages) = 'array' THEN u.messages ELSE '[]'::jsonb END) WITH ORDINALITY t(e, ord)
             WHERE (e->>'role') = 'tool' AND NULLIF(e->>'name', '') IS NOT NULL
             ORDER BY t.ord DESC LIMIT 1),
            (SELECT tc->'function'->>'name'
             FROM jsonb_array_elements(CASE WHEN jsonb_typeof(u.messages) = 'array' THEN u.messages ELSE '[]'::jsonb END) WITH ORDINALITY tm(m, mo),
                  jsonb_array_elements(COALESCE(m->'tool_calls', '[]'::jsonb)) WITH ORDINALITY tt(tc, tn)
             WHERE (m->>'role') = 'assistant' AND NULLIF(tc->'function'->>'name', '') IS NOT NULL
             ORDER BY tm.mo DESC, tt.tn DESC LIMIT 1)
          ) AS last_tool_name,
          (SELECT LEFT(e->>'content', 4000)
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(u.messages) = 'array' THEN u.messages ELSE '[]'::jsonb END) e
           WHERE (e->>'role') IN ('system', 'developer')
           LIMIT 1) AS system_head,
          LEFT(COALESCE(u.response, ''), 500) AS response_preview
        FROM usage_records u
        WHERE u.id = ANY($1::int[])
      `, [ids]);

      // 压缩会话：最后一条记录是 delta 尾部，SQL 统计只覆盖增量。
      // 按会话整段拉取并展开到该条，强制走 Node 解析路径拿到全量统计。
      const parsedById = new Map();
      const deltaRows = detailRows.rows.filter(r => String(r.storage_mode || '') === 'delta');
      if (deltaRows.length) {
        const sessIds = [...new Set(deltaRows
          .map(r => r.session_id)
          .filter(Boolean))];
        void sessIds;
      }
      const needNodeParse = detailRows.rows.filter(r => !r.last_tool_name || r.tool_call_count === null || r.system_head);
      if (needNodeParse.length) {
        const missing = needNodeParse.map(r => r.id).filter(id => !parsedById.has(id));
        if (missing.length) {
          const rawRows = await pool.query(
            'SELECT id, messages FROM usage_records WHERE id = ANY($1::int[])',
            [missing]
          );
          for (const row of rawRows.rows) parsedById.set(row.id, row.messages);
        }
      }
      for (const row of detailRows.rows) {
        let toolCallCount = Number(row.tool_call_count || 0);
        let lastToolName = row.last_tool_name || null;
        let cwd = null;
        let lastMessagePreview = cleanDisplayText(row.response_preview || '');
        const rawMessages = parsedById.get(row.id);
        if (rawMessages) {
          const events = parseMessagesToEvents(rawMessages);
          if (!row.tool_call_count) {
            toolCallCount = events.filter(e => e.type === 'tool_call').length;
          }
          if (!lastToolName) {
            const calls = events.filter(e => e.type === 'tool_call');
            lastToolName = calls.length ? calls[calls.length - 1].name : null;
          }
          cwd = extractCwd(rawMessages);
          const textEvents = events.filter(e => e.type === 'text' && (e.role === 'user' || e.role === 'assistant'));
          if (textEvents.length) lastMessagePreview = cleanDisplayText(textEvents[textEvents.length - 1].text || '');
        } else if (row.system_head) {
          cwd = extractCwd([{ role: 'system', content: row.system_head }]);
        }
        details.set(row.id, { toolCallCount, lastToolName, cwd, lastMessagePreview: truncStr(lastMessagePreview, 500) });
      }
    }

    const items = rows.map(row => {
      const meta = details.get(row.last_record_id) || {};
      const models = Array.isArray(row.models) ? row.models.slice(0, 10) : [];
      return {
        sessionKey: row.session_key,
        harness: row.harness || 'unknown',
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        requestCount: Number(row.request_count || 0),
        totalTokens: Number(row.total_tokens || 0),
        totalCachedTokens: Number(row.total_cached_tokens || 0),
        models,
        toolCallCount: Number(meta.toolCallCount || 0),
        lastToolName: meta.lastToolName || null,
        cwd: meta.cwd || null,
        summary: summaries.get(row.session_key)?.summary || null,
        lastMessagePreview: meta.lastMessagePreview || null,
        pressureLevel: pressureLevel(Number(row.total_tokens || 0)),
        summaryCreatedAt: row.summary_created_at || summaries.get(row.session_key)?.created_at || null,
      };
    });

    res.json({ days, page, pageSize, total, items });
  } catch (error) {
    Logger.error('[会话列表] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
