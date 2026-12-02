const { createHash } = require('node:crypto');

const MAX_CONSECUTIVE_DELTAS = 31;

function createSessionEncoder() {
  let previousHashes = [];
  let sequence = 0;
  let consecutiveDeltas = 0;

  return function encode({ id, messages }) {
    const context = Array.isArray(messages) ? messages : [];
    const canUseDelta = consecutiveDeltas < MAX_CONSECUTIVE_DELTAS;
    const hashes = [];
    let originalBytes = 2;
    let prefix = 0;
    let prefixBytes = 0;

    for (const message of context) {
      const serialized = JSON.stringify(message);
      const hash = createHash('sha256').update(serialized).digest('hex');
      originalBytes += Buffer.byteLength(serialized, 'utf8') + (hashes.length ? 1 : 0);
      if (canUseDelta && prefix === hashes.length && hash === previousHashes[prefix]) {
        prefix++;
        prefixBytes = originalBytes;
      }
      hashes.push(hash);
    }

    previousHashes = hashes;
    const isDelta = prefix >= Math.max(1, Math.ceil(context.length / 2));
    consecutiveDeltas = isDelta ? consecutiveDeltas + 1 : 0;
    const messagesToStore = isDelta ? context.slice(prefix) : context;
    const storedBytes = isDelta ? 2 + Math.max(0, originalBytes - prefixBytes - 1) : originalBytes;
    return {
      row: {
        id,
        messages: messagesToStore,
        storage_mode: isDelta ? 'delta' : 'full',
        delta_seq: ++sequence,
        delta_base: isDelta ? prefix : null,
        orig_ctx_msgs: context.length,
        orig_ctx_bytes: originalBytes,
      },
      storedBytes,
    };
  };
}

function buildCompressionPlan(records) {
  const encode = createSessionEncoder();
  return records.map(record => encode(record).row);
}

function createSessionDecoder() {
  let context;
  let mutable = false;
  return function decode(record, snapshot = true) {
    const messages = Array.isArray(record?.messages) ? record.messages : [];
    const isDelta = context && record?.storage_mode === 'delta' && record.delta_seq != null;
    const previousLength = context?.length ?? 0;
    let prefixLength = 0;
    if (isDelta) {
      const prefix = Math.trunc(Number(record.delta_base)) || 0;
      if (mutable) {
        context.length = prefix < 0 ? Math.max(0, context.length + prefix) : Math.min(prefix, context.length);
      } else {
        context = context.slice(0, prefix);
        mutable = true;
      }
      prefixLength = context.length;
      for (const message of messages) context.push(message);
    } else {
      context = messages;
      mutable = false;
    }
    if (snapshot) {
      mutable = false;
    }
    return { record, messages: context, prefixLength, previousLength };
  };
}

function* decodeSessionMessages(records, startIndex = 0) {
  const decode = createSessionDecoder();
  for (const [index, record] of (records || []).entries()) {
    const snapshot = index >= startIndex;
    const decoded = decode(record, snapshot);
    if (snapshot) yield decoded;
  }
}

function expandSessionMessages(records, startIndex = 0) {
  return Array.from(decodeSessionMessages(records, startIndex), ({ messages }) => messages);
}

module.exports = { createSessionEncoder, buildCompressionPlan, createSessionDecoder, decodeSessionMessages, expandSessionMessages };
