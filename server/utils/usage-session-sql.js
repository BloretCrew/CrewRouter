'use strict';

const SESSION_KEY_SQL = `COALESCE(
  NULLIF(u.plugin_meta->'session_identity'->>'logicalSessionKey', ''),
  NULLIF(u.plugin_meta->'attribution'->>'sessionId', ''),
  'unknown-v2:' || md5(COALESCE(u.id::text, 'unknown'))
)`;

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

module.exports = { SESSION_KEY_SQL, sessionOrderColumns, sessionKeySql, sessionKeyFilter };
