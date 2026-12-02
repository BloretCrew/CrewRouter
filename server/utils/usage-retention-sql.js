'use strict';

const ATTRIBUTION_SESSION_ID = "(plugin_meta->'attribution'->>'sessionId')";
const SESSION_ID = `NULLIF(${ATTRIBUTION_SESSION_ID}, '')`;
const SESSION_ARCHIVED = "plugin_meta->'attribution'->>'archived' = 'true'";
const PURGE_ELIGIBILITY = `(${SESSION_ID} IS NULL OR ${SESSION_ARCHIVED})`;

module.exports = { ATTRIBUTION_SESSION_ID, SESSION_ID, SESSION_ARCHIVED, PURGE_ELIGIBILITY };
