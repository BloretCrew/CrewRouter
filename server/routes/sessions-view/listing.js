'use strict';
const express = require('express');
const { sessionKeySql, sessionOrderColumns } = require('../../utils/usage-session-sql');
const { createSessionDecoder } = require('../../utils/usage-compress-codec');
const { orderKey, selectCompressionAnchor } = require('./compression-sql');
const router = express.Router();
const { pool, requireAuth, Logger, ensureClientEventsTable, daysParam, pageParams, truncStr, pressureLevel, cleanDisplayText, parseMessagesToEvents, extractCwd, DEFAULT_PAGE_SIZE } = require('./shared');

const SESSION_KEY_SQL = sessionKeySql('u');
const previewSession = `usage.user_id = u.user_id AND md5(${sessionKeySql('usage')}) = md5(${SESSION_KEY_SQL})
  AND ${sessionKeySql('usage')} = ${SESSION_KEY_SQL}`;
const isDelta = "(u.storage_mode = 'delta' AND u.delta_seq IS NOT NULL) IS TRUE";

router.get('/sessions', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const days = daysParam(req.query.days);
  const source = String(req.query.source || '').trim();
  const { page, pageSize, offset } = pageParams(req.query, DEFAULT_PAGE_SIZE);

  try {
    await ensureClientEventsTable();
    const params = [userId, days, offset, pageSize];
    const sourceFilter = source ? `AND COALESCE(u.request_source, 'unknown') = $${params.push(source)}` : '';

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
      ), agg AS MATERIALIZED (
        SELECT * FROM usage_agg UNION ALL
        SELECT c.* FROM client_agg c WHERE NOT EXISTS (SELECT 1 FROM usage_agg u WHERE u.session_key = c.session_key)
      ), page_rows AS MATERIALIZED (
        SELECT agg.*
        FROM agg
        ORDER BY agg.last_seen DESC, agg.session_key ASC
        OFFSET $3::bigint LIMIT $4::int
      )
      SELECT page_rows.*, metadata.grand_total, latest.id AS last_record_id, ss.summary, ss.created_at AS summary_created_at
      FROM (SELECT COUNT(*)::int AS grand_total FROM agg) metadata
      LEFT JOIN page_rows ON true
      LEFT JOIN LATERAL (
        SELECT MAX(u.id) AS id FROM usage_records u
        WHERE page_rows.request_count > 0 AND u.user_id = $1 AND u.created_at = page_rows.last_seen
          AND md5(${SESSION_KEY_SQL}) = md5(page_rows.session_key) AND ${SESSION_KEY_SQL} = page_rows.session_key
          ${sourceFilter}
      ) latest ON true
      LEFT JOIN session_summaries ss ON ss.user_id = $1 AND ss.session_key = page_rows.session_key
      ORDER BY page_rows.last_seen DESC, page_rows.session_key ASC
    `, params);

    const total = Number(aggregated.rows[0].grand_total);
    const rows = aggregated.rows.filter(row => row.session_key != null);

    const details = new Map();
    const ids = rows.map(row => row.last_record_id).filter(id => id != null);
    if (ids.length) {
      const detailRows = await pool.query(`
        SELECT u.id, stats.tool_call_count, tool.last_tool_name, chain.records AS compression_chain,
          u.storage_mode, u.delta_seq, u.delta_base,
          CASE WHEN ${isDelta} OR tool.last_tool_name IS NULL OR NULLIF(LEFT(u.messages->stats.system_index->>'content', 4000), '') IS NOT NULL
               THEN u.messages END AS raw_messages,
          LEFT(COALESCE(u.response, ''), 500) AS response_preview
        FROM usage_records u
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('messages', usage.messages, 'storage_mode', usage.storage_mode,
            'delta_seq', usage.delta_seq, 'delta_base', usage.delta_base) ORDER BY ${sessionOrderColumns('usage')}) AS records
          FROM (${selectCompressionAnchor('u', previewSession)}) anchor
          JOIN usage_records usage ON ${previewSession} AND usage.delta_seq IS NOT NULL
            AND ${orderKey('usage')} >= ${orderKey('anchor')} AND ${orderKey('usage')} < ${orderKey('u')}
          WHERE ${isDelta}
        ) chain ON true
        CROSS JOIN LATERAL (
          SELECT COUNT(*) FILTER (WHERE message->>'role' = 'tool')::int AS tool_call_count,
            (MAX(position) FILTER (WHERE message->>'role' = 'tool' AND NULLIF(message->>'name', '') IS NOT NULL) - 1)::int AS tool_index,
            (MIN(position) FILTER (WHERE message->>'role' IN ('system', 'developer')) - 1)::int AS system_index
          FROM jsonb_array_elements(CASE WHEN NOT (${isDelta}) AND jsonb_typeof(u.messages) = 'array' THEN u.messages ELSE '[]'::jsonb END)
            WITH ORDINALITY AS entry(message, position)
        ) stats
        CROSS JOIN LATERAL (
          SELECT COALESCE(u.messages->stats.tool_index->>'name', (
            SELECT call->'function'->>'name'
            FROM jsonb_array_elements(CASE WHEN NOT (${isDelta}) AND jsonb_typeof(u.messages) = 'array' THEN u.messages ELSE '[]'::jsonb END)
              WITH ORDINALITY AS entry(message, position)
            CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(message->'tool_calls') = 'array'
              THEN message->'tool_calls' ELSE '[]'::jsonb END) WITH ORDINALITY AS calls(call, call_position)
            WHERE message->>'role' = 'assistant' AND NULLIF(call->'function'->>'name', '') IS NOT NULL
            ORDER BY position DESC, call_position DESC LIMIT 1
          )) AS last_tool_name
          OFFSET 0
        ) tool
        WHERE u.id = ANY($1::bigint[])
      `, [ids]);

      for (const row of detailRows.rows) {
        let toolCallCount = Number(row.tool_call_count || 0);
        let lastToolName = row.last_tool_name || null;
        let cwd = null;
        let lastMessagePreview = cleanDisplayText(row.response_preview || '');
        let rawMessages = row.raw_messages;
        if (row.compression_chain) {
          const decode = createSessionDecoder();
          for (const entry of row.compression_chain) decode(entry, false);
          rawMessages = decode({ ...row, messages: rawMessages }, false).messages;
        }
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
