'use strict';

const { isDeepStrictEqual } = require('node:util');
const { sessionKeyFilter, sessionOrderColumns } = require('../../utils/usage-session-sql');
const { createSessionDecoder } = require('../../utils/usage-compress-codec');
const { parseMessagesToEvents, createSessionDigest, LIMIT_TEXT } = require('./shared');

const BATCH_SIZE = 32;

function sharedPrefixLength(previous, current) {
  const limit = Math.min(previous.length, current.length);
  let length = 0;
  while (length < limit && isDeepStrictEqual(previous[length], current[length])) length++;
  return length;
}

async function readSummaryRecords(pool, userId, sessionKey) {
  const client = await pool.connect();
  const decode = createSessionDecoder();
  const digest = createSessionDigest();
  let pendingToolNames = Object.create(null);
  let previousMessages = [];
  let previousSequence = null;
  let recordCount = 0;
  let latestKey;
  let releaseError;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`DECLARE summary_records NO SCROLL CURSOR FOR
      SELECT api_key_id, messages, storage_mode, delta_seq, delta_base,
             LEFT(BTRIM(response, E' \\t\\r\\n'), $3::int) AS response
      FROM usage_records u WHERE u.user_id = $1 AND ${sessionKeyFilter('u')}
      ORDER BY ${sessionOrderColumns('u')} LIMIT 1000`, [userId, sessionKey, LIMIT_TEXT]);
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${BATCH_SIZE} FROM summary_records`);
      recordCount += rows.length;
      for (const row of rows) {
        const key = Number(row.api_key_id);
        if (Number.isInteger(key) && key > 0) latestKey = { api_key_id: key };
        const { messages, prefixLength: storedPrefix, previousLength } = decode(row, false);
        const prefixLength = row.storage_mode === 'full' && previousSequence != null && row.delta_seq === previousSequence + 1
          ? sharedPrefixLength(previousMessages, messages)
          : storedPrefix;
        if (!prefixLength || prefixLength < previousLength) {
          pendingToolNames = Object.create(null);
          if (prefixLength) {
            parseMessagesToEvents(messages.slice(0, prefixLength), { pendingToolNames, includeAttachments: false });
          }
        }
        const events = parseMessagesToEvents(messages, { startIndex: prefixLength, pendingToolNames, includeAttachments: false });
        const response = String(row.response || '').trim().slice(0, LIMIT_TEXT);
        if (response) events.push({ type: 'text', role: 'assistant', text: response });
        digest.add(events);
        previousMessages = messages;
        previousSequence = row.delta_seq;
      }
      if (rows.length < BATCH_SIZE) break;
    }
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
  return { recordCount, digest: digest.finish(), keyRecords: latestKey ? [latestKey] : [] };
}

module.exports = { readSummaryRecords };
