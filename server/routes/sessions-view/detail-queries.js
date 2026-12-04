'use strict';

const { sessionKeyFilter, sessionOrderColumns } = require('../../utils/usage-session-sql');
const { expandSessionMessages } = require('../../utils/usage-compress-codec');
const { orderKey, selectCompressionAnchor } = require('./compression-sql');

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
  const { rows } = await db.query(`
      WITH session_mode AS MATERIALIZED (
        SELECT EXISTS (SELECT 1 FROM usage_records WHERE ${baseWhere} AND storage_mode = 'delta') AS has_delta
      ), cursor_row AS (
        SELECT id, created_at FROM usage_records WHERE id = $3::bigint AND ${sessionWhere}
      ), window_rows AS MATERIALIZED (
        SELECT compressed.* FROM session_mode mode
        CROSS JOIN LATERAL (
          SELECT usage.id, usage.created_at, usage.storage_mode, usage.delta_seq
          FROM usage_records usage LEFT JOIN cursor_row cursor ON true
          WHERE mode.has_delta AND ${scopedUsage}
            AND ($3::bigint IS NULL OR (cursor.id IS NOT NULL AND ${orderKey('usage')} < ${orderKey('cursor')}))
          ORDER BY ${sessionOrderColumns('usage', true)} OFFSET GREATEST(0, $5::bigint - 1)
          LIMIT $4::int + 1 + ($5::bigint > 0)::int
        ) compressed
        UNION ALL
        SELECT plain.* FROM session_mode mode
        CROSS JOIN LATERAL (
          SELECT usage.id, usage.created_at, usage.storage_mode, usage.delta_seq
          FROM usage_records usage LEFT JOIN cursor_row cursor ON true
          WHERE NOT mode.has_delta AND ${scopedUsage} AND usage.created_at >= NOW() - INTERVAL '90 days'
            AND ($3::bigint IS NULL OR (usage.created_at, usage.id) < (cursor.created_at, cursor.id))
          ORDER BY usage.created_at DESC, usage.id DESC OFFSET GREATEST(0, $5::bigint - 1)
          LIMIT $4::int + 1 + ($5::bigint > 0)::int
        ) plain
      ), candidates AS MATERIALIZED (
        SELECT * FROM window_rows ORDER BY created_at DESC, id DESC OFFSET ($5::bigint > 0)::int
      ), page_rows AS MATERIALIZED (
        SELECT * FROM candidates ORDER BY created_at DESC, id DESC LIMIT $4::int
      ), first_row AS (
        SELECT * FROM page_rows ORDER BY created_at, id LIMIT 1
      ), first_delta AS (
        SELECT * FROM page_rows WHERE storage_mode = 'delta' AND delta_seq IS NOT NULL
        ORDER BY created_at, id LIMIT 1
      ), anchor AS (
        SELECT anchor.* FROM first_delta first
        CROSS JOIN LATERAL (${selectCompressionAnchor('first', scopedUsage)}) anchor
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
                    ELSE (SELECT COUNT(*)::int FROM usage_records WHERE ${baseWhere}) END AS total
        FROM session_mode
      ), event_bounds AS (
        SELECT (SELECT COUNT(*) > $4::int FROM candidates) AS has_more,
          (SELECT first_row.created_at::timestamptz::text FROM first_row) AS lower_time,
          COALESCE((SELECT cursor_row.created_at FROM cursor_row), (
            SELECT created_at FROM window_rows WHERE $5::bigint > 0 ORDER BY created_at DESC, id DESC LIMIT 1
          ))::timestamptz::text AS upper_time
      )
      SELECT ${DETAIL_COLUMNS}, metadata.total, metadata.has_delta, event_bounds.*, chain_rows.is_page_row,
             trunc(EXTRACT(EPOCH FROM usage_records.created_at::timestamptz) * 1000000)::text AS timeline_time,
             CASE WHEN chain_rows.is_page_row THEN response END AS response,
             CASE WHEN chain_rows.is_page_row THEN reasoning_content END AS reasoning_content
      FROM metadata LEFT JOIN chain_rows ON true
      LEFT JOIN usage_records USING (id)
      CROSS JOIN event_bounds
      ORDER BY created_at, id
    `, [userId, sessionKey, cursor?.id ?? null, pageSize, cursor ? 0 : offset]);
  const { total, has_delta: hasDelta, has_more: hasMore, lower_time: lowerTime, upper_time: upperTime } = rows[0];
  const pageStart = rows.findIndex(row => row.is_page_row);
  if (pageStart < 0) return { total, hasMore, rows: [] };
  const pageRows = rows.slice(pageStart);
  const expanded = hasDelta ? expandSessionMessages(rows, pageStart) : null;
  return { total, hasMore, lowerTime: hasMore ? lowerTime ?? 'infinity' : null, upperTime, rows: expanded
    ? pageRows.map((row, index) => ({ ...row, messages: expanded[index] }))
    : pageRows };
}

async function readClientEventPage(db, { userId, sessionKey, lowerTime, upperTime, includeEvents, pagination }) {
  const clientWhere = `user_id = $1 AND logical_session_id = $2 AND ts >= NOW() - INTERVAL '90 days'`;
  const params = [userId, sessionKey];
  // 只有客户端事件的会话按事件 ID 翻页，混合会话仍由请求页决定时间范围。
  let pageCtes = '';
  let pageSource = `FROM client_events WHERE ${clientWhere} AND $5::boolean
    AND ($3::timestamptz IS NULL OR ts >= $3::timestamptz)
    AND ($4::timestamptz IS NULL OR ts < $4::timestamptz)`;
  if (pagination) {
    params.push(pagination.offset, pagination.pageSize);
    const beforeCursor = pagination.cursorId ? `AND (ts, id) < (
      SELECT ts, id FROM client_events WHERE ${clientWhere} AND id = $${params.push(pagination.cursorId)}::bigint
    )` : '';
    pageCtes = `WITH candidates AS MATERIALIZED (
      SELECT id, ts FROM client_events WHERE ${clientWhere} ${beforeCursor}
      ORDER BY ts DESC, id DESC OFFSET $3::bigint LIMIT $4::int + 1
    ), page_ids AS (
      SELECT id FROM candidates ORDER BY ts DESC, id DESC LIMIT $4::int
    )`;
    pageSource = 'FROM page_ids JOIN client_events USING (id)';
  } else {
    params.push(lowerTime, upperTime, includeEvents);
  }
  const hasMoreSql = pagination ? '(SELECT COUNT(*) > $4::int FROM candidates)' : 'false';
  const { rows: clientRows } = await db.query(
    `${pageCtes}
     SELECT page_events.*, metadata.total, ${hasMoreSql} AS has_more,
       trunc(EXTRACT(EPOCH FROM page_events.ts) * 1000000)::text AS timeline_time
     FROM (SELECT COUNT(*)::int AS total FROM client_events WHERE ${clientWhere}) metadata
     LEFT JOIN (
       SELECT id, harness, event, session_id, tool_name, cwd, ts, payload
       ${pageSource}
     ) page_events ON true
     ORDER BY ts ASC, id ASC`,
    params
  );
  const { total, has_more: hasMore } = clientRows[0];
  return { total, rows: clientRows.filter(row => row.id != null), hasMore };
}

module.exports = { readUsagePage, readClientEventPage };
