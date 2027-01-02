/**
 * 调用记录列表过滤 / JOIN（管理端与用户端共用）
 */

const { usageSourceFilterSql } = require('./usage-request-source-sql');

const ALLOWED_REQUEST_TYPES = new Set(['chat', 'anthropic', 'responses', 'fusion', 'playground', 'imagine', 'agent_manage', 'agent_group', 'gemini', 'interactions', 'model_test', 'shortcut_classifier', 'shortcut', 'shortcut_generate', 'routing_group_classifier']);
const ALLOWED_PURPOSES = new Set(['primary', 'compaction', 'review', 'subagent', 'title', 'plan', 'heartbeat', 'retry', 'other_automation']);
const INTERNAL_CALL_PURPOSES = new Set(['session_summary', 'provider_parse', 'model_trace']);
const ALLOWED_REQUEST_SOURCES = new Set([
  'grok',
  'codex',
  'claude_code',
  'opencode',
  'qwen_code',
  'hermes',
  'openclaw',
  'deepseek_harness',
  'blora_agent',
  'unknown',
]);

function normalizeRequestSource(raw) {
  if (raw == null || raw === '') return null;
  const source = String(raw).trim().toLowerCase();
  return ALLOWED_REQUEST_SOURCES.has(source) ? source : null;
}

/**
 * models 关联：优先本地 id+供应商一致 → 上游名+供应商 → 仅 id 兜底
 */
const MODELS_LATERAL_JOIN = `
      LEFT JOIN LATERAL (
        SELECT chosen.id, chosen.name, chosen.upstream_model_id, chosen.alias, chosen.series, chosen.icon_url,
               chosen.provider, chosen.provider AS provider_id, chosen_provider.name AS provider_name,
               chosen_provider.base_url AS provider_base_url
        FROM (VALUES (u.model_id, u.provider_id)) AS logged(model_id, provider_id)
        LEFT JOIN models exact ON exact.id = logged.model_id
        LEFT JOIN LATERAL (
          SELECT candidate.id
          FROM models candidate
          WHERE logged.provider_id IS NOT NULL
            AND exact.provider IS DISTINCT FROM logged.provider_id
            AND candidate.provider = logged.provider_id
            AND candidate.upstream_model_id = logged.model_id
          ORDER BY candidate.id
          LIMIT 1
        ) upstream ON TRUE
        JOIN models chosen ON chosen.id = COALESCE(upstream.id, exact.id)
        LEFT JOIN providers chosen_provider ON chosen_provider.id = chosen.provider
      ) m ON TRUE`;

const MODEL_NAME_SELECT = `
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name`;

const USAGE_FROM = 'FROM usage_records u';
const USER_JOIN = 'LEFT JOIN users us ON u.user_id = us.id';
const PROVIDER_JOIN = 'LEFT JOIN providers p ON u.provider_id = p.id';

function usageLogsSources({ admin = false, userQ, modelQ, providerQ }) {
  const filterJoins = [userQ && USER_JOIN, modelQ && MODELS_LATERAL_JOIN, providerQ && PROVIDER_JOIN].filter(Boolean);
  const displayJoins = [
    admin && USER_JOIN,
    'LEFT JOIN api_keys ak ON u.api_key_id = ak.id',
    MODELS_LATERAL_JOIN,
    'LEFT JOIN series s ON LOWER(TRIM(s.name)) = LOWER(TRIM(m.series))',
    PROVIDER_JOIN,
  ].filter(Boolean).join('\n');
  return {
    fromSql: `${USAGE_FROM}\n${displayJoins}`,
    filterFromSql: [USAGE_FROM, ...filterJoins].join('\n'),
    displayJoins,
  };
}

const USAGE_LOG_ORDER = 'ORDER BY u.created_at DESC, u.id DESC';

function usageLogsPageParams(query) {
  const page = Math.min(Math.max(parseInt(query.page, 10) || 1, 1), Number.MAX_SAFE_INTEGER);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200);
  return { page, limit, offset: Math.min((page - 1) * limit, Number.MAX_SAFE_INTEGER) };
}

function usageLogsSliceFrom({ filterFromSql, displayJoins, where, idx }, offset) {
  const deferRowFetch = offset > 0;
  // LIMIT 0 让 PostgreSQL 跳过已经超出总数的分页扫描。
  const limit = deferRowFetch ? `CASE WHEN $${idx + 1}::bigint < totals.total THEN $${idx}::bigint ELSE 0 END` : `$${idx}`;
  return `FROM (
    SELECT ${deferRowFetch ? 'u.id' : 'u.*'} ${filterFromSql} ${where}
    ${USAGE_LOG_ORDER}
    LIMIT ${limit}${offset == null ? '' : ` OFFSET $${idx + 1}`}
  ) ${deferRowFetch ? `page_ids JOIN LATERAL (
    SELECT * FROM usage_records WHERE id = page_ids.id OFFSET 0
  ) u ON TRUE` : 'u'}
  ${displayJoins}`;
}

async function readUsageLogsExport(db, filter, columns, limit) {
  return db.query(`
    SELECT ${columns}
    ${usageLogsSliceFrom(filter)}
    ${USAGE_LOG_ORDER}
  `, [...filter.params, limit]);
}

async function readUsageLogsPage(db, filter, columns, limit, offset) {
  const { filterFromSql, where, params } = filter;
  const { rows } = await db.query(`
    SELECT totals.total, page_rows.*
    FROM (SELECT COUNT(*) AS total ${filterFromSql} ${where}) totals
    LEFT JOIN LATERAL (
      SELECT ${columns}
      ${usageLogsSliceFrom(filter, offset)}
    ) page_rows ON TRUE
    ORDER BY page_rows.created_at DESC, page_rows.id DESC
  `, [...params, limit, offset]);
  const total = Number(rows[0].total);
  const logs = rows.filter(row => row.id != null).map(({ total: ignored, ...log }) => log);
  return { total, logs };
}

async function attachModelIcons(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  await attachOAuthClientNames(db, rows);
  const { attachModelSeriesIcons } = require('./model-series');
  return attachModelSeriesIcons(db, rows);
}

// OAuth 请求的归属展示：补上 OAuth 客户端名称（oauth_clients 表按需惰性创建，缺失时静默跳过）。
async function attachOAuthClientNames(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const ids = [...new Set(rows.map(row => row?.oauth_client_id).filter(Boolean).map(String))];
  if (!ids.length) return rows;
  try {
    const { rows: clients } = await db.query(
      'SELECT client_id, name FROM oauth_clients WHERE client_id = ANY($1::text[])', [ids]
    );
    const nameById = new Map(clients.map(client => [String(client.client_id), client.name || null]));
    for (const row of rows) {
      if (row?.oauth_client_id) row.oauth_client_name = nameById.get(String(row.oauth_client_id)) || null;
    }
  } catch (error) {
    if (error.code !== '42P01') throw error;
  }
  return rows;
}

function normalizePurpose(raw) {
  if (raw == null || raw === '') return null;
  const value = String(raw).trim().toLowerCase();
  return ALLOWED_PURPOSES.has(value) ? value : null;
}

function normalizeCallPurpose(raw) {
  if (raw == null || raw === '') return null;
  const value = String(raw).trim().toLowerCase();
  return /^[a-z0-9_-]{1,64}$/.test(value) ? value : null;
}

function includeInternalCalls(query = {}) {
  return query.include_internal === '1' || query.include_internal === 'true';
}

/**
 * 规范化 request_type 查询参数
 * @param {string|undefined|null} raw
 * @returns {string|null}
 */
function normalizeRequestType(raw) {
  if (raw == null || raw === '') return null;
  const t = String(raw).trim().toLowerCase();
  if (!ALLOWED_REQUEST_TYPES.has(t)) return null;
  return t;
}

/**
 * 管理端过滤
 * @param {object} query
 */
function buildUsageLogsFilter(query) {
  const userId = query.user_id;
  const userQ = (query.user_q || '').trim();
  const modelId = query.model_id;
  const modelQ = (query.model_q || '').trim();
  const providerQ = (query.provider_q || '').trim();
  const startDate = query.start_date;
  const endDate = query.end_date;
  const requestType = normalizeRequestType(query.request_type);

  let where = 'WHERE 1=1';
  const params = [];
  let idx = 1;

  if (userId) { where += ` AND u.user_id = $${idx++}`; params.push(userId); }
  if (userQ) {
    where += ` AND (us.username ILIKE $${idx} OR CAST(u.user_id AS TEXT) ILIKE $${idx})`;
    params.push(`%${userQ}%`);
    idx++;
  }
  if (modelId) { where += ` AND u.model_id = $${idx++}`; params.push(modelId); }
  if (modelQ) {
    where += ` AND (m.name ILIKE $${idx} OR COALESCE(m.upstream_model_id,'') ILIKE $${idx} OR CAST(u.model_id AS TEXT) ILIKE $${idx} OR COALESCE(m.alias,'') ILIKE $${idx})`;
    params.push(`%${modelQ}%`);
    idx++;
  }
  if (providerQ) {
    where += ` AND (p.name ILIKE $${idx} OR CAST(u.provider_id AS TEXT) ILIKE $${idx})`;
    params.push(`%${providerQ}%`);
    idx++;
  }
  if (startDate) { where += ` AND u.created_at >= $${idx++}::date`; params.push(startDate); }
  if (endDate) { where += ` AND u.created_at < ($${idx++}::date + INTERVAL '1 day')`; params.push(endDate); }
  if (requestType) { where += ` AND u.request_type = $${idx++}`; params.push(requestType); }
  const requestSource = normalizeRequestSource(query.request_source);
  if (requestSource) {
    where += ` AND ${usageSourceFilterSql('u.request_source', requestSource, idx++)}`;
    params.push(requestSource);
  }
  const purpose = normalizePurpose(query.purpose);
  if (purpose) {
    where += ` AND COALESCE(u.plugin_meta->'request_semantics'->>'type','') = $${idx++}`;
    params.push(purpose);
  }
  const callPurpose = normalizeCallPurpose(query.call_purpose);
  if (callPurpose) {
    where += ` AND COALESCE(u.plugin_meta->>'call_purpose','') = $${idx++}`;
    params.push(callPurpose);
  }
  if (!includeInternalCalls(query)) {
    where += ` AND COALESCE(u.plugin_meta->>'call_purpose','') NOT IN ('session_summary','provider_parse','model_trace')`;
  }

  return { where, params, idx, requestType, requestSource, purpose, callPurpose, includeInternal: includeInternalCalls(query), ...usageLogsSources({ admin: true, userQ, modelQ, providerQ }) };
}

/**
 * 用户端过滤（强制 user_id）
 * @param {number} userId
 * @param {object} query
 */
function buildUserUsageLogsFilter(userId, query) {
  const modelQ = (query.model_q || '').trim();
  const modelId = query.model_id;
  const startDate = query.start_date;
  const endDate = query.end_date;
  const apiKeyId = query.api_key_id;
  const requestType = normalizeRequestType(query.request_type);

  let where = 'WHERE u.user_id = $1';
  const params = [userId];
  let idx = 2;

  if (modelId) {
    where += ` AND u.model_id = $${idx++}`;
    params.push(modelId);
  }
  if (modelQ) {
    where += ` AND (m.name ILIKE $${idx} OR COALESCE(m.upstream_model_id,'') ILIKE $${idx} OR CAST(u.model_id AS TEXT) ILIKE $${idx} OR COALESCE(m.alias,'') ILIKE $${idx})`;
    params.push(`%${modelQ}%`);
    idx++;
  }
  if (apiKeyId) {
    where += ` AND u.api_key_id = $${idx++}`;
    params.push(apiKeyId);
  }
  if (startDate) {
    where += ` AND u.created_at >= $${idx++}::date`;
    params.push(startDate);
  }
  if (endDate) {
    where += ` AND u.created_at < ($${idx++}::date + INTERVAL '1 day')`;
    params.push(endDate);
  }
  if (requestType) {
    where += ` AND u.request_type = $${idx++}`;
    params.push(requestType);
  }
  const requestSource = normalizeRequestSource(query.request_source);
  if (requestSource) {
    where += ` AND ${usageSourceFilterSql('u.request_source', requestSource, idx++)}`;
    params.push(requestSource);
  }
  const purpose = normalizePurpose(query.purpose);
  if (purpose) {
    where += ` AND COALESCE(u.plugin_meta->'request_semantics'->>'type','') = $${idx++}`;
    params.push(purpose);
  }
  const callPurpose = normalizeCallPurpose(query.call_purpose);
  if (callPurpose) {
    where += ` AND COALESCE(u.plugin_meta->>'call_purpose','') = $${idx++}`;
    params.push(callPurpose);
  }
  if (!includeInternalCalls(query)) {
    where += ` AND COALESCE(u.plugin_meta->>'call_purpose','') NOT IN ('session_summary','provider_parse','model_trace')`;
  }

  return { where, params, idx, requestType, requestSource, purpose, callPurpose, includeInternal: includeInternalCalls(query), ...usageLogsSources({ modelQ }) };
}

module.exports = {
  ALLOWED_REQUEST_TYPES,
  ALLOWED_REQUEST_SOURCES,
  MODELS_LATERAL_JOIN,
  MODEL_NAME_SELECT,
  readUsageLogsExport,
  readUsageLogsPage,
  attachModelIcons,
  attachOAuthClientNames,
  usageLogsPageParams,
  normalizeRequestType,
  normalizeRequestSource,
  normalizePurpose,
  normalizeCallPurpose,
  ALLOWED_PURPOSES,
  buildUsageLogsFilter,
  buildUserUsageLogsFilter
};
