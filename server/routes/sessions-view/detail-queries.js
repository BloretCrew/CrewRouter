'use strict';

const { sessionKeyFilter, sessionOrderColumns, sessionVisibleFilterSql } = require('../../utils/usage-session-sql');
const { orderKey, selectCompressionAnchor } = require('./compression-sql');

const VISIBLE = sessionVisibleFilterSql();

async function readUsagePage(db, { userId, sessionKey, cursor, pageSize, offset }) {
  const sessionWhere = `
    user_id = $1
    AND ${sessionKeyFilter()}
    AND ${VISIBLE}
  `;
  const retentionStart = "NOW() - INTERVAL '90 days'";
  // 普通会话按时间限制范围，压缩会话需要沿用包含空时间戳的完整顺序。
  const retentionKey = "(created_at IS NULL, COALESCE(created_at, '-infinity'))";
  const withinRetention = `${retentionKey} >= (false, ${retentionStart}) AND created_at IS NOT NULL`;
  const baseWhere = `${sessionWhere} AND ${withinRetention}`;

  const DETAIL_COLUMNS = `
    id, created_at, model_id, requested_model, resolved_model, response_model, tokens_used, cached_tokens, latency_ms,
           COALESCE(request_source, 'unknown') AS request_source,
           (to_jsonb(usage_records)->>'prompt_tokens') AS prompt_tokens,
           (to_jsonb(usage_records)->>'completion_tokens') AS completion_tokens,
           (to_jsonb(usage_records)->>'cost') AS cost,
           (to_jsonb(usage_records)->>'provider_id') AS provider_id,
           (to_jsonb(usage_records)->>'request_type') AS request_type,
           (to_jsonb(usage_records)->>'ttft_ms') AS ttft_ms,
           (to_jsonb(usage_records)->>'e2e_ms') AS e2e_ms,
           (to_jsonb(usage_records)->>'upstream_first_byte_ms') AS upstream_first_byte_ms,
           (to_jsonb(usage_records)->>'cache_creation_tokens') AS cache_creation_tokens,
           (to_jsonb(usage_records)->>'reasoning_tokens') AS reasoning_tokens,
           (to_jsonb(usage_records)->>'error_message') AS error_message,
           (to_jsonb(usage_records)->'plugin_meta'->'request_semantics') AS request_semantics,
           (to_jsonb(usage_records)->'plugin_meta'->>'call_purpose') AS call_purpose,
           messages, storage_mode, delta_seq, delta_base, orig_ctx_msgs, orig_ctx_bytes
  `;

  const scopedUsage = `usage.user_id = $1 AND ${sessionKeyFilter('usage')} AND ${sessionVisibleFilterSql('usage')}`;
  // 游标存在时直接用排序键约束索引扫描，找不到游标时联接结果为空。
  const cursorJoin = cursor ? 'CROSS JOIN cursor_row cursor' : '';
  const beforeCursor = cursor ? `AND ${orderKey('usage')} < ${orderKey('cursor')}
    AND (mode.has_delta OR cursor.created_at IS NOT NULL)` : '';
  const { rows } = await db.query(`
      WITH session_mode AS MATERIALIZED (
        SELECT COUNT(*) AS recent_total,
               COALESCE(bool_or(storage_mode = 'delta'), false) AS has_delta
        FROM usage_records WHERE ${baseWhere}
      ), cursor_row AS (
        SELECT id, created_at FROM usage_records WHERE id = $3::bigint AND ${sessionWhere}
      ), window_rows AS MATERIALIZED (
        SELECT page_window.* FROM session_mode mode
        ${cursorJoin}
        CROSS JOIN LATERAL (
          SELECT usage.id, usage.created_at, usage.storage_mode, usage.delta_seq
          FROM usage_records usage
          WHERE ${scopedUsage}
            AND (usage.created_at IS NULL, COALESCE(usage.created_at, '-infinity')) >=
              (false, CASE WHEN mode.has_delta THEN '-infinity' ELSE ${retentionStart} END)
            AND (mode.has_delta OR usage.created_at IS NOT NULL)
            ${beforeCursor}
          ORDER BY ${sessionOrderColumns('usage', true)} OFFSET GREATEST(0, $5::bigint - 1)
          LIMIT $4::int + 1 + ($5::bigint > 0)::int
        ) page_window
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
        -- 没有全量锚点时，页前增量无法为解码器建立上下文。
        SELECT usage.id, false FROM usage_records usage
        CROSS JOIN first_row first CROSS JOIN anchor
        WHERE ${scopedUsage}
          AND usage.delta_seq IS NOT NULL
          AND ${orderKey('usage')} < ${orderKey('first')}
          AND ${orderKey('usage')} >= ${orderKey('anchor')}
      ), metadata AS (
        -- 近期记录已计入，只补算索引两端的历史记录与空时间戳记录。
        SELECT has_delta, (recent_total + CASE WHEN has_delta THEN
          (SELECT COUNT(*) FROM usage_records WHERE ${sessionWhere} AND ${retentionKey} < (false, ${retentionStart}))
          + (SELECT COUNT(*) FROM usage_records WHERE ${sessionWhere} AND (created_at IS NULL) = true)
        ELSE 0 END)::int AS total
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
  return { total, hasDelta, hasMore, pageStart, lowerTime: hasMore ? lowerTime ?? 'infinity' : null, upperTime, rows };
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

async function readSessionOverview(db, { userId, sessionKey }) {
  const sessionWhere = `u.user_id = $1 AND ${sessionKeyFilter('u')} AND ${sessionVisibleFilterSql('u')}`;
  const retention = "AND u.created_at >= NOW() - INTERVAL '90 days'";
  const result = await db.query(`
    SELECT COUNT(*)::int AS request_count,
           COALESCE(SUM(NULLIF(to_jsonb(u)->>'tokens_used','')::bigint), 0)::bigint AS total_tokens,
           COALESCE(SUM(NULLIF(to_jsonb(u)->>'cached_tokens','')::bigint), 0)::bigint AS total_cached_tokens,
           COALESCE(SUM(NULLIF(to_jsonb(u)->>'cache_creation_tokens','')::bigint), 0)::bigint AS total_cache_creation_tokens,
           COALESCE(SUM(NULLIF(to_jsonb(u)->>'cost','')::numeric), 0) AS total_cost,
           MIN(u.created_at) AS first_seen, MAX(u.created_at) AS last_seen,
           array_agg(DISTINCT u.model_id) FILTER (WHERE u.model_id IS NOT NULL AND u.model_id <> '') AS models,
           array_agg(DISTINCT NULLIF(to_jsonb(u)->>'provider_id','')) FILTER (WHERE NULLIF(to_jsonb(u)->>'provider_id','') IS NOT NULL) AS providers
    FROM usage_records u WHERE ${sessionWhere} ${retention}
  `, [userId, sessionKey]);
  const row = result.rows[0] || {};
  return {
    requestCount: Number(row.request_count || 0),
    totalTokens: Number(row.total_tokens || 0),
    totalCachedTokens: Number(row.total_cached_tokens || 0),
    totalCacheCreationTokens: Number(row.total_cache_creation_tokens || 0),
    totalCost: Number(row.total_cost || 0),
    firstSeen: row.first_seen || null,
    lastSeen: row.last_seen || null,
    models: Array.isArray(row.models) ? row.models : [],
    providers: Array.isArray(row.providers) ? row.providers : [],
  };
}

module.exports = { readUsagePage, readClientEventPage, readSessionOverview };
