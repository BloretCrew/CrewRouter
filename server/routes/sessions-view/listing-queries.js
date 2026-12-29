'use strict';

const { sessionKeySql, sessionOrderColumns, sessionVisibleFilter } = require('../../utils/usage-session-sql');
const { orderKey, selectCompressionAnchor } = require('./compression-sql');

const SESSION_KEY_SQL = sessionKeySql('u');
const VISIBLE = `${sessionVisibleFilter('u')} AND ${SESSION_KEY_SQL} NOT LIKE 'unknown-v2:%'`;
const previewSession = `usage.user_id = u.user_id AND md5(${sessionKeySql('usage')}) = md5(${SESSION_KEY_SQL})
  AND ${sessionKeySql('usage')} = ${SESSION_KEY_SQL}`;
const isDelta = "(u.storage_mode = 'delta' AND u.delta_seq IS NOT NULL) IS TRUE";

async function readSessionListing(db, { userId, days, offset, pageSize, source }) {
  const params = [userId, days, offset, pageSize];
  const sourceParam = source ? `$${params.push(source)}` : null;
  const sourceFilter = sourceParam ? `AND COALESCE(u.request_source, 'unknown') = ${sourceParam}` : '';
  const clientSourceFilter = sourceParam ? `AND COALESCE(harness, 'unknown') = ${sourceParam}` : '';

  const aggregated = await db.query(`
    WITH usage_agg AS (
      SELECT ${SESSION_KEY_SQL} AS session_key,
        MIN(u.created_at) AS first_seen, MAX(u.created_at) AS last_seen,
        COUNT(*)::int AS request_count, COALESCE(SUM(u.tokens_used), 0)::bigint AS total_tokens,
        COALESCE(SUM(u.cached_tokens), 0)::bigint AS total_cached_tokens,
        mode() WITHIN GROUP (ORDER BY COALESCE(u.request_source, 'unknown')) AS harness,
        array_agg(DISTINCT u.model_id) FILTER (WHERE u.model_id IS NOT NULL AND u.model_id <> '') AS models
      FROM usage_records u WHERE u.user_id = $1
        AND u.created_at >= NOW() - ($2::int * INTERVAL '1 day')
        AND ${VISIBLE} ${sourceFilter}
      GROUP BY 1
    ), client_agg AS (
      SELECT logical_session_id AS session_key,
        MIN(ts) AS first_seen, MAX(ts) AS last_seen, 0::int AS request_count,
        0::bigint AS total_tokens, 0::bigint AS total_cached_tokens,
        mode() WITHIN GROUP (ORDER BY harness) AS harness, NULL::text[] AS models
      FROM client_events WHERE user_id = $1 AND ts >= NOW() - ($2::int * INTERVAL '1 day')
        AND logical_session_id IS NOT NULL ${clientSourceFilter}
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
    SELECT page_rows.*, metadata.grand_total, latest.id AS last_record_id, latest.last_prompt_tokens, latest.last_model_id,
           ss.summary, ss.created_at AS summary_created_at,
           (to_jsonb(ss)->>'through_record_id') AS summary_through_record_id,
           (to_jsonb(ss)->>'record_count') AS summary_record_count,
           page_rows.request_count AS session_record_count
    FROM (SELECT COUNT(*)::int AS grand_total FROM agg) metadata
    LEFT JOIN page_rows ON true
    LEFT JOIN LATERAL (
      -- 固定会话和时间后，按会话索引逆序取首条符合来源条件的记录。
      SELECT u.id, u.prompt_tokens AS last_prompt_tokens, u.model_id AS last_model_id
      FROM usage_records u
      WHERE page_rows.request_count > 0 AND u.user_id = $1
        AND md5(${SESSION_KEY_SQL}) = md5(page_rows.session_key) AND ${SESSION_KEY_SQL} = page_rows.session_key
        AND (u.created_at IS NULL) = false AND COALESCE(u.created_at, '-infinity') = page_rows.last_seen
        AND ${VISIBLE}
        ${sourceFilter}
      ORDER BY ${sessionOrderColumns('u', true)} LIMIT 1
    ) latest ON true
    LEFT JOIN session_summaries ss ON ss.user_id = $1 AND ss.session_key = page_rows.session_key
    ORDER BY page_rows.last_seen DESC, page_rows.session_key ASC
  `, params);

  const total = Number(aggregated.rows[0].grand_total);
  const rows = aggregated.rows.filter(row => row.session_key != null);
  const ids = rows.map(row => row.last_record_id).filter(id => id != null);
  const previewRows = ids.length ? (await readSessionPreviews(db, ids)).rows : [];
  return { total, rows, previewRows };
}

function readSessionPreviews(db, ids) {
  return db.query(`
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
}

module.exports = { readSessionListing };
