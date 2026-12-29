'use strict';

const { isDeepStrictEqual } = require('node:util');
const { sessionKeyFilter, sessionOrderColumns, sessionVisibleFilterSql } = require('../../utils/usage-session-sql');
const { createSessionDecoder } = require('../../utils/usage-compress-codec');
const { withReadSnapshot, readCursorBatches } = require('../../utils/postgres-read-snapshot');
const { parseMessagesToEvents, createSessionDigest, LIMIT_TEXT } = require('../sessions-view-data');
const SUMMARY_PROMPT_VERSION = 'session-summary-v2';

const BATCH_SIZE = 32;

function sharedPrefixLength(previous, current) {
  const limit = Math.min(previous.length, current.length);
  let length = 0;
  while (length < limit && isDeepStrictEqual(previous[length], current[length])) length++;
  return length;
}

async function readSummaryRecords(pool, userId, sessionKey) {
  const decode = createSessionDecoder();
  const digest = createSessionDigest();
  let pendingToolNames = Object.create(null);
  let previousMessages = [];
  let previousSequence = null;
  let recordCount = 0;
  let latestKey;
  let latestRecordId = null;
  let latestCreatedAt = null;
  await withReadSnapshot(pool, async client => {
    const sql = `SELECT id, created_at, api_key_id, messages, storage_mode, delta_seq, delta_base,
             LEFT(BTRIM(response, E' \\t\\r\\n'), $3::int) AS response
      FROM usage_records u WHERE u.user_id = $1 AND ${sessionKeyFilter('u')}
      AND ${sessionVisibleFilterSql('u')}
      ORDER BY ${sessionOrderColumns('u')} LIMIT 1000`;
    await readCursorBatches(client, sql, [userId, sessionKey, LIMIT_TEXT], BATCH_SIZE, rows => {
      recordCount += rows.length;
      for (const row of rows) {
        latestRecordId = row.id;
        latestCreatedAt = row.created_at;
        const key = Number(row.api_key_id);
        if (Number.isInteger(key) && key > 0) latestKey = { api_key_id: key };
        const { messages, prefixLength: storedPrefix, previousLength } = decode(row, false);
        let events;
        if (row.delta_seq == null) {
          events = parseMessagesToEvents(messages, { summaryOnly: true });
        } else {
          const prefixLength = row.storage_mode === 'full' && previousSequence != null && row.delta_seq === previousSequence + 1
            ? sharedPrefixLength(previousMessages, messages)
            : storedPrefix;
          if (!prefixLength || prefixLength < previousLength) {
            pendingToolNames = Object.create(null);
            if (prefixLength) {
              parseMessagesToEvents(messages, { endIndex: prefixLength, pendingToolNames, indexOnly: true });
            }
          }
          events = parseMessagesToEvents(messages, { startIndex: prefixLength, pendingToolNames, summaryOnly: true });
          previousMessages = messages;
          previousSequence = row.delta_seq;
        }
        const response = String(row.response || '').trim().slice(0, LIMIT_TEXT);
        if (response) events.push({ type: 'text', role: 'assistant', text: response });
        digest.add(events);
      }
    });
  });
  return {
    recordCount, digest: digest.finish(), keyRecords: latestKey ? [latestKey] : [],
    latestRecordId, latestCreatedAt, promptVersion: SUMMARY_PROMPT_VERSION,
  };
}

module.exports = { readSummaryRecords, SUMMARY_PROMPT_VERSION };
