'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, ensureClientEventsTable, daysParam, pageParams, truncStr, pressureLevel, cleanDisplayText, parseMessagesToEvents, extractCwd, SESSION_KEY_SQL, DEFAULT_PAGE_SIZE } = require('./shared');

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
          MIN(u.created_at) AS first_seen, MAX(u.created_at) AS last_seen,
          COUNT(*)::int AS request_count, COALESCE(SUM(u.tokens_used), 0)::bigint AS total_tokens,
          COALESCE(SUM(u.cached_tokens), 0)::bigint AS total_cached_tokens,
          mode() WITHIN GROUP (ORDER BY COALESCE(u.request_source, 'unknown')) AS harness,
          array_agg(DISTINCT u.model_id) FILTER (WHERE u.model_id IS NOT NULL AND u.model_id <> '') AS models
        FROM usage_records u WHERE u.user_id = $1
          AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day') ${sourceFilter}
        GROUP BY 1
      ), client_agg AS (
        SELECT logical_session_id AS session_key,
          MIN(ts) AS first_seen, MAX(ts) AS last_seen, 0::int AS request_count,
          0::bigint AS total_tokens, 0::bigint AS total_cached_tokens,
          mode() WITHIN GROUP (ORDER BY harness) AS harness, NULL::text[] AS models
        FROM client_events WHERE user_id = $1 AND ts >= NOW() - ($2::int * INTERVAL '1 day')
          AND logical_session_id IS NOT NULL
        GROUP BY logical_session_id
      ), agg AS (
        SELECT * FROM usage_agg UNION ALL
        SELECT c.* FROM client_agg c WHERE NOT EXISTS (SELECT 1 FROM usage_agg u WHERE u.session_key = c.session_key)
      ), page_rows AS MATERIALIZED (
        SELECT agg.*, COUNT(*) OVER ()::int AS grand_total
        FROM agg
        ORDER BY agg.last_seen DESC, agg.session_key ASC
        OFFSET ${offset} LIMIT ${pageSize}
      )
      SELECT page_rows.*, latest.id AS last_record_id, ss.summary, ss.created_at AS summary_created_at
      FROM page_rows
      LEFT JOIN LATERAL (
        SELECT MAX(u.id) AS id FROM usage_records u
        WHERE page_rows.request_count > 0 AND u.user_id = $1 AND u.created_at = page_rows.last_seen
          AND md5(${SESSION_KEY_SQL}) = md5(page_rows.session_key) AND ${SESSION_KEY_SQL} = page_rows.session_key
          ${sourceFilter}
      ) latest ON true
      LEFT JOIN session_summaries ss ON ss.user_id = $1 AND ss.session_key = page_rows.session_key
      ORDER BY page_rows.last_seen DESC, page_rows.session_key ASC
    `, params);

    const rows = aggregated.rows;
    const total = rows.length ? Number(rows[0].grand_total || 0) : 0;

    // 本页会话的最后一条记录 → 工具调用统计 / 最近工具名 / cwd 痕迹。
    // 转发请求带全量历史消息，最后一条记录即覆盖整个会话的累计工具调用。
    const details = new Map();
    const ids = rows.map(row => row.last_record_id).filter(id => id != null);
    if (ids.length) {
      const detailRows = await pool.query(`
        SELECT id,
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

      const parsedById = new Map();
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
        summary: row.summary || null,
        lastMessagePreview: meta.lastMessagePreview || null,
        pressureLevel: pressureLevel(Number(row.total_tokens || 0)),
        summaryCreatedAt: row.summary_created_at || null,
      };
    });

    res.json({ days, page, pageSize, total, items });
  } catch (error) {
    Logger.error('[会话列表] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
