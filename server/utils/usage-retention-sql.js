'use strict';

function attributionSessionId(alias = '') {
  const column = alias ? `${alias}.plugin_meta` : 'plugin_meta';
  return `(${column}->'attribution'->>'sessionId')`;
}

function logicalSessionKeySql(alias = '') {
  const column = alias ? `${alias}.plugin_meta` : 'plugin_meta';
  return `(${column}->'session_identity'->>'logicalSessionKey')`;
}

// 统一会话键：与会话列表一致，优先 session_identity.logicalSessionKey，
// 缺失时回退到 attribution.sessionId，避免 header-only 会话被当成无主记录。
const ATTRIBUTION_SESSION_ID = attributionSessionId();
const SESSION_ID = `COALESCE(NULLIF(${logicalSessionKeySql()}, ''), NULLIF(${ATTRIBUTION_SESSION_ID}, ''))`;
const SESSION_ARCHIVED = "plugin_meta->'attribution'->>'archived' = 'true'";
const PURGE_ELIGIBILITY = `(${SESSION_ID} IS NULL OR ${SESSION_ARCHIVED})`;

module.exports = {
  attributionSessionId,
  logicalSessionKeySql,
  ATTRIBUTION_SESSION_ID,
  SESSION_ID,
  SESSION_ARCHIVED,
  PURGE_ELIGIBILITY,
};
