const { createHash } = require('node:crypto');

const MAX_CONSECUTIVE_DELTAS = 31;
const MAX_CACHED_CONTEXT_BYTES = 256 * 1024;

function createSessionEncoder({ serializeForWrite = false, standalone = false } = {}) {
  let previousMessages = [];
  let previousUserId;
  let previousSessionKey;
  let sequence = 0;
  let consecutiveDeltas = 0;

  return function encode({ id, messages, userId, sessionKey }) {
    const context = Array.isArray(messages) ? messages : [];
    // 详情按用户和逻辑会话读取，只有同一范围内的前一条记录可作为基底。
    const canUseDelta = !standalone && userId === previousUserId && sessionKey === previousSessionKey &&
      consecutiveDeltas < MAX_CONSECUTIVE_DELTAS;
    const fingerprints = [];
    const serializedMessages = serializeForWrite ? [] : null;
    let cacheRemaining = MAX_CACHED_CONTEXT_BYTES;
    let originalBytes = 2;
    let prefix = 0;
    let prefixBytes = 0;

    for (const [index, message] of context.entries()) {
      const serialized = JSON.stringify(message);
      serializedMessages?.push(serialized);
      const bytes = Buffer.byteLength(serialized, 'utf8');
      const cacheText = bytes <= cacheRemaining;
      if (cacheText) cacheRemaining -= bytes;
      const previous = canUseDelta && prefix === index ? previousMessages[index] : undefined;
      const hash = (!standalone && !cacheText) || previous?.hash !== undefined
        ? createHash('sha256').update(serialized).digest('hex') : undefined;
      originalBytes += bytes + (index ? 1 : 0);
      if (previous && (previous.hash === undefined ? previous.text === serialized : previous.hash === hash)) {
        prefix++;
        prefixBytes = originalBytes;
      }
      if (!standalone) fingerprints.push(cacheText ? { text: serialized } : { hash });
    }

    previousMessages = fingerprints;
    previousUserId = userId;
    previousSessionKey = sessionKey;
    const isDelta = prefix >= Math.max(1, Math.ceil(context.length / 2));
    consecutiveDeltas = isDelta ? consecutiveDeltas + 1 : 0;
    const storedBytes = isDelta ? 2 + Math.max(0, originalBytes - prefixBytes - 1) : originalBytes;
    const metadata = {
      id,
      storage_mode: isDelta ? 'delta' : 'full',
      delta_seq: standalone ? null : ++sequence,
      delta_base: isDelta ? prefix : null,
      orig_ctx_msgs: context.length,
      orig_ctx_bytes: originalBytes,
    };
    if (!serializedMessages) return { row: { ...metadata, messages: isDelta ? context.slice(prefix) : context }, storedBytes };
    const body = (isDelta ? serializedMessages.slice(prefix) : serializedMessages).join(',');
    const header = `${JSON.stringify(metadata).slice(0, -1)},"messages":`;
    const writeJson = `${header}[${body}]}`;
    const writeBytes = Buffer.byteLength(header) + storedBytes + 1;
    return { row: metadata, storedBytes, writeJson, writeBytes };
  };
}

function buildCompressionPlan(records, options) {
  const encode = createSessionEncoder(options);
  return records.map(record => encode(record).row);
}

function createSessionDecoder() {
  let context;
  let mutable = false;
  let sequence;
  return function decode(record, snapshot = true) {
    const messages = Array.isArray(record?.messages) ? record.messages : [];
    // 迟到的未压缩记录有独立上下文，不能成为增量的基底。
    if (record?.delta_seq == null) {
      return { record, messages, prefixLength: 0, previousLength: 0 };
    }

    const previousLength = context?.length ?? 0;
    const isDelta = record.storage_mode === 'delta';
    if (isDelta && (!context || record.delta_seq !== sequence + 1)) {
      context = undefined;
      mutable = false;
      return { record, messages, prefixLength: 0, previousLength };
    }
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
    sequence = record.delta_seq;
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
