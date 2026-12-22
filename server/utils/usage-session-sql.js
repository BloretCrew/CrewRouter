'use strict';

const SESSION_KEY_SQL = `COALESCE(
  NULLIF(u.plugin_meta->'session_identity'->>'logicalSessionKey', ''),
  NULLIF(u.plugin_meta->'attribution'->>'sessionId', ''),
  'unknown-v2:' || md5(COALESCE(u.id::text, 'unknown'))
)`;

const INTERNAL_CALL_PURPOSES = Object.freeze(['session_summary', 'provider_parse', 'model_trace']);

// 会话视图排除内部辅助调用与明确隐藏的记录，避免它们各自形成会话。
function sessionVisibleFilter(alias = '') {
  const p = alias ? `${alias}.` : '';
  return `COALESCE(${p}plugin_meta->>'call_purpose', '') NOT IN (${INTERNAL_CALL_PURPOSES.map(purpose => `'${purpose}'`).join(', ')})
    AND COALESCE(${p}request_type, '') <> 'model_trace'
    AND COALESCE(${p}history_hidden, FALSE) = FALSE`;
}

// 会话视图排除没有明确会话身份的 unknown-v2 兜底键，避免每条无会话记录变成独立会话。
function sessionVisibleFilterSql(alias = '') {
  return `${sessionVisibleFilter(alias)} AND ${sessionKeySql(alias)} NOT LIKE 'unknown-v2:%'`;
}

function sessionOrderColumns(alias = '', descending = false) {
  const prefix = alias ? `${alias}.` : '';
  const columns = [`(${prefix}created_at IS NULL)`, `COALESCE(${prefix}created_at, '-infinity')`, `${prefix}id`];
  return descending ? columns.map(column => `${column} DESC`).join(', ') : columns.join(', ');
}

function sessionKeySql(alias = '') {
  return SESSION_KEY_SQL.replace(/\bu\./g, alias ? `${alias}.` : '');
}

function sessionKeyFilter(alias) {
  const expression = sessionKeySql(alias);
  return `md5(${expression}) = md5($2::text) AND ${expression} = $2`;
}

module.exports = { SESSION_KEY_SQL, INTERNAL_CALL_PURPOSES, sessionVisibleFilter, sessionVisibleFilterSql, sessionOrderColumns, sessionKeySql, sessionKeyFilter };
