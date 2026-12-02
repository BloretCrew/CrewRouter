'use strict';

const SESSION_ID = "NULLIF(plugin_meta->'attribution'->>'sessionId', '')";
const SESSION_ARCHIVED = "plugin_meta->'attribution'->>'archived' = 'true'";
const PURGE_ELIGIBILITY = `(${SESSION_ID} IS NULL OR ${SESSION_ARCHIVED})`;

module.exports = { SESSION_ID, SESSION_ARCHIVED, PURGE_ELIGIBILITY };
