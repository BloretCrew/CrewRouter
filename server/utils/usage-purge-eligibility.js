'use strict';

const PURGE_SESSION = "NULLIF(plugin_meta->'attribution'->>'sessionId', '')";
const PURGE_ELIGIBILITY = `(${PURGE_SESSION} IS NULL OR plugin_meta->'attribution'->>'archived' = 'true')`;

module.exports = { PURGE_SESSION, PURGE_ELIGIBILITY };
