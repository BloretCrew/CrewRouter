'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const api = require('./test-support/gateway-source').source;
const events = fs.readFileSync(path.join(__dirname, '../routes/client-events.js'), 'utf8');
const sessions = require('./test-support/router-source').read('routes/sessions-view.js');
const balance = fs.readFileSync(path.join(__dirname, '../utils/balance.js'), 'utf8');

assert.ok(api.includes('usageRecordId: req._usageRecordId || null'));
assert.ok(api.includes('session_identity: identity'));
assert.ok(api.includes('extractRequestIdentity'));
assert.ok(fs.readFileSync(path.join(__dirname, '../utils/trace-session.js'), 'utf8').includes('ts.logical_session_key ='));
assert.ok(fs.readFileSync(path.join(__dirname, '../utils/trace-session.js'), 'utf8').includes('logical_session_key,client_session_id'));
assert.ok(!fs.readFileSync(path.join(__dirname, '../utils/trace-session.js'), 'utf8').includes('getActiveSession(keyId);\n    if (!session'));

assert.ok(events.includes('logical_session_id'));
assert.ok(events.includes('session_confidence'));
assert.ok(sessions.includes("ORDER BY agg.last_seen DESC, agg.session_key ASC"));
assert.ok(sessions.includes('clientEventToTimeline'));
assert.ok(sessions.includes('FROM client_events'));
assert.ok(sessions.includes('records.sort((a, b)'));
assert.ok(require('../utils/usage-session-sql').SESSION_KEY_SQL.includes("'unknown-v2:'"));
assert.ok(balance.includes('id: inserted.rows[0]?.id || null'));
console.log('Session classification static contracts passed.');
