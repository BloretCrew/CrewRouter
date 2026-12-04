'use strict';

function attributionSessionId(alias = '') {
  const column = alias ? `${alias}.plugin_meta` : 'plugin_meta';
  return `(${column}->'attribution'->>'sessionId')`;
}

const ATTRIBUTION_SESSION_ID = attributionSessionId();
const SESSION_ID = `NULLIF(${ATTRIBUTION_SESSION_ID}, '')`;
const SESSION_ARCHIVED = "plugin_meta->'attribution'->>'archived' = 'true'";
const PURGE_ELIGIBILITY = `(${SESSION_ID} IS NULL OR ${SESSION_ARCHIVED})`;

module.exports = { attributionSessionId, ATTRIBUTION_SESSION_ID, SESSION_ID, SESSION_ARCHIVED, PURGE_ELIGIBILITY };
