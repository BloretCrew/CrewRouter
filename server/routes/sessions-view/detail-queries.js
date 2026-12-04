'use strict';

const { sessionKeyFilter, sessionOrderColumns } = require('../../utils/usage-session-sql');
const { expandSessionMessages } = require('../../utils/usage-compress-codec');

async function readUsagePage(db, { userId, sessionKey, cursor, pageSize, offset }) {
  const sessionWhere = `
    user_id = $1
    AND ${sessionKeyFilter()}
  `;
  const baseWhere = `${sessionWhere} AND created_at >= NOW() - INTERVAL '90 days'`;

  const DETAIL_COLUMNS = `
    id, created_at, model_id, requested_model, resolved_model, response_model, tokens_used, cached_tokens, latency_ms,
           COALESCE(request_source, 'unknown') AS request_source,
           messages, storage_mode, delta_seq, delta_base, orig_ctx_msgs, orig_ctx_bytes
  `;

  const scopedUsage = `usage.user_id = $1 AND ${sessionKeyFilter('usage')}`;
  const orderKey = alias => `(${sessionOrderColumns(alias)})`;
  const { rows } = await db.query(`
      WITH session_mode AS MATERIALIZED (
        SELECT EXISTS (SELECT 1 FROM usage_records WHERE ${baseWhere} AND storage_mode = 'delta') AS has_delta
      ), cursor_row AS (
        SELECT id, created_at FROM usage_records WHERE id = $3::bigint AND ${sessionWhere}
      ), candidates AS MATERIALIZED (
        SELECT compressed.* FROM session_mode mode
        CROSS JOIN LATERAL (
          SELECT usage.id, usage.created_at, usage.storage_mode, usage.delta_seq
          FROM usage_records usage LEFT JOIN cursor_row cursor ON true
          WHERE mode.has_delta AND ${scopedUsage}
            AND ($3::bigint IS NULL OR (cursor.id IS NOT NULL AND ${orderKey('usage')} < ${orderKey('cursor')}))
          ORDER BY ${sessionOrderColumns('usage', true)} OFFSET $5::bigint LIMIT $4::int + 1
        ) compressed
        UNION ALL
        SELECT plain.* FROM session_mode mode
        CROSS JOIN LATERAL (
          SELECT usage.id, usage.created_at, usage.storage_mode, usage.delta_seq
          FROM usage_records usage LEFT JOIN cursor_row cursor ON true
          WHERE NOT mode.has_delta AND ${scopedUsage} AND usage.created_at >= NOW() - INTERVAL '90 days'
            AND ($3::bigint IS NULL OR (usage.created_at, usage.id) < (cursor.created_at, cursor.id))
          ORDER BY usage.created_at DESC, usage.id DESC OFFSET $5::bigint LIMIT $4::int + 1
        ) plain
      ), page_rows AS MATERIALIZED (
        SELECT * FROM candidates ORDER BY created_at DESC, id DESC LIMIT $4::int
      ), first_row AS (
        SELECT * FROM page_rows ORDER BY created_at, id LIMIT 1
      ), first_delta AS (
        SELECT * FROM page_rows WHERE storage_mode = 'delta' AND delta_seq IS NOT NULL
        ORDER BY created_at, id LIMIT 1
      ), anchor AS (
        SELECT usage.id, usage.created_at FROM usage_records usage CROSS JOIN first_delta first
        WHERE ${scopedUsage}
          AND usage.delta_seq IS NOT NULL AND usage.storage_mode IS DISTINCT FROM 'delta'
          AND ${orderKey('usage')} < ${orderKey('first')}
        ORDER BY ${sessionOrderColumns('usage', true)} LIMIT 1
      ), chain_rows AS (
        SELECT id, true AS is_page_row FROM page_rows
        UNION ALL
        SELECT usage.id, false FROM usage_records usage
        CROSS JOIN first_row first CROSS JOIN first_delta LEFT JOIN anchor ON true
        WHERE ${scopedUsage}
          AND usage.delta_seq IS NOT NULL
          AND ${orderKey('usage')} < ${orderKey('first')}
          AND (anchor.id IS NULL OR ${orderKey('usage')} >= ${orderKey('anchor')})
      ), metadata AS (
        SELECT has_delta,
               CASE WHEN has_delta THEN (SELECT COUNT(*)::int FROM usage_records WHERE ${sessionWhere})
                    ELSE (SELECT COUNT(*)::int FROM usage_records WHERE ${baseWhere}) END AS total,
               (SELECT COUNT(*) > $4::int FROM candidates) AS has_more
        FROM session_mode
      )
      SELECT ${DETAIL_COLUMNS}, metadata.total, metadata.has_delta, metadata.has_more, chain_rows.is_page_row,
             CASE WHEN chain_rows.is_page_row THEN response END AS response,
             CASE WHEN chain_rows.is_page_row THEN reasoning_content END AS reasoning_content
      FROM metadata LEFT JOIN chain_rows ON true
      LEFT JOIN usage_records USING (id)
      ORDER BY created_at, id
    `, [userId, sessionKey, cursor?.id ?? null, pageSize, cursor ? 0 : offset]);
  const { total, has_delta: hasDelta, has_more: hasMore } = rows[0];
  const pageStart = rows.findIndex(row => row.is_page_row);
  if (pageStart < 0) return { total, hasMore, rows: [] };
  const pageRows = rows.slice(pageStart);
  const expanded = hasDelta ? expandSessionMessages(rows, pageStart) : null;
  return { total, hasMore, rows: expanded
    ? pageRows.map((row, index) => ({ ...row, messages: expanded[index] }))
    : pageRows };
}

async function readClientEventPage(db, { userId, sessionKey, firstTimestamp, lastTimestamp }) {
  const clientBounds = firstTimestamp && lastTimestamp
    ? 'AND ts >= $3::timestamptz AND ts <= $4::timestamptz'
    : '';
  const clientParams = firstTimestamp && lastTimestamp
    ? [userId, sessionKey, firstTimestamp, lastTimestamp]
    : [userId, sessionKey];
  const clientWhere = `user_id = $1 AND logical_session_id = $2 AND ts >= NOW() - INTERVAL '90 days'`;
  const { rows: clientRows } = await db.query(
    `SELECT page_events.*, metadata.total
     FROM (SELECT COUNT(*)::int AS total FROM client_events WHERE ${clientWhere}) metadata
     LEFT JOIN (
       SELECT id, harness, event, session_id, tool_name, cwd, ts, payload
       FROM client_events WHERE ${clientWhere} ${clientBounds}
     ) page_events ON true
     ORDER BY ts ASC, id ASC`,
    clientParams
  );
  return { total: clientRows[0].total, rows: clientRows.filter(row => row.id != null) };
}

module.exports = { readUsagePage, readClientEventPage };
