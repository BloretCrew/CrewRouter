'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { formatSummaryError } = require('../utils/summary-error');
const sharedPath = require.resolve('../routes/sessions-view/shared');
const requireShared = require('node:module').createRequire(sharedPath);

const upstreamError = { error: { message: 'Provider returned error', code: 429, metadata: {
  raw: 'stealth/union-alpha is temporarily rate-limited upstream. Please retry shortly.',
  provider_name: 'Stealth', limit_source: 'upstream_provider_shared_pool',
} } };
const expected = formatSummaryError(upstreamError, 429);
assert.match(expected, /HTTP 429/);
assert.match(expected, /stealth\/union-alpha/);
assert.match(expected, /共享额度池/);
assert.match(expected, /CrewRouter Key/);
assert.match(formatSummaryError({ error: 'invalid key' }, 401), /invalid key/);
assert.match(formatSummaryError({}, 502), /未提供具体错误说明/);
assert.match(formatSummaryError({ error: { metadata: { raw: JSON.stringify({ error: { message: 'context too long' } }) } } }, 400), /context too long/);
const sanitized = formatSummaryError({ error: { message: 'Bearer secret-value sk-example api_key=private-value https://example.com/?token=private <script>alert(1)</script>', metadata: { headers: { authorization: 'private-header' } } } }, 403);
for (const secret of ['secret-value', 'sk-example', 'private-value', 'private-header', 'https://', '<script>']) assert(!sanitized.includes(secret));
assert(formatSummaryError({ error: { message: 'x'.repeat(10000) } }, 500).length < 1000);

const routes = new Map();
let writes = 0;
let missing = false;
let reads = 0;
let prompt;
let released = true;
const router = { get() {}, post(url, ...handlers) { routes.set(url, handlers.at(-1)); } };
const pool = { async connect() {
  released = false;
  return { release() { released = true; }, async query(sql) {
    if (sql.startsWith('DECLARE')) {
      assert.match(sql, /u\.user_id = \$1 AND md5/);
      assert.match(sql, /storage_mode, delta_seq, delta_base/);
      return;
    }
    if (!sql.startsWith('FETCH')) return;
    reads++;
    const messages = [
      { role: 'user', content: '请总结本次修改' },
      { role: 'assistant', tool_calls: [{ id: 'keep', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'assistant', tool_calls: [{ id: 'removed', function: { name: 'obsolete', arguments: '{}' } }] },
    ];
    return { rows: missing ? [] : [
      { api_key_id: 5, storage_mode: 'full', delta_seq: 1, messages },
      { api_key_id: 5, storage_mode: 'full', messages: [
        { role: 'assistant', tool_calls: [{ id: 'keep', function: { name: 'late_lookup', arguments: '{}' } }] },
      ] },
      { api_key_id: 5, storage_mode: 'delta', delta_seq: 2, delta_base: 2, messages: [
        { role: 'tool', tool_call_id: 'keep', content: 'retained result' },
        { role: 'tool', tool_call_id: 'removed', content: 'replacement result' },
      ] },
    ] };
  } };
}, async query(sql) {
  if (sql.includes('INSERT INTO session_summaries')) {
    assert.match(sql, /RETURNING created_at/);
    writes++;
    return { rows: [{ created_at: '2026-09-17' }] };
  }
  throw Error(`Unexpected query: ${sql}`);
} };
let upstream;
const requests = [];
const sharedContext = {
  require(name) {
    if (name === '../../models/database') return { pool };
    if (name === '../../middleware/auth') return { requireAuth() {} };
    if (name === '../../logger') return { error() {} };
    if (name === '../../config-loader') return { app: { port: 20003 } };
    if (name === '../../utils/usage-compress') return requireShared('../../utils/usage-compress-codec');
    if (name === '../../utils/internal-oauth') return { getInternalAccessToken: async () => 'fixture-token' };
    return requireShared(name);
  },
  module: { exports: {} }, TextDecoder, AbortSignal,
  fetch: async (_url, options) => {
    const body = JSON.parse(options.body);
    prompt = body.messages[0].content;
    requests.push(body);
    return upstream;
  },
};
vm.runInNewContext(fs.readFileSync(sharedPath, 'utf8'), sharedContext, { filename: sharedPath });
const sessionShared = sharedContext.module.exports;
const context = {
  require(name) {
    if (name === 'express') return { Router: () => router };
    if (name === './summary-records') return require('../routes/sessions-view/summary-records');
    if (name === './shared') return {
      ...sessionShared,
      resolveSummaryTarget: async (_userId, keys) => {
        assert.ok(released);
        assert.deepEqual(keys, [{ api_key_id: 5 }]);
        return { apiKeyId: 5, modelId: 'model' };
      },
    };
    return require(name);
  },
  module: { exports: {} },
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/sessions-view/summary.js'), 'utf8'), context);
async function invoke(stream) {
  let text = ''; let json; let status = 200;
  const res = {
    status(value) { status = value; return this; }, json(value) { json = value; return this; },
    setHeader() {}, flushHeaders() {}, write(value) { text += value; }, end() { this.writableEnded = true; },
  };
  await routes.get('/sessions/:sessionKey/summary')({ authUser: { id: 1 }, session: { user: { id: 1 } }, params: { sessionKey: 'fixture' }, query: stream ? { stream: '1' } : {}, headers: {} }, res);
  return { text, json, status };
}
async function main() {
  missing = true;
  assert.equal((await invoke(false)).status, 404);
  assert.equal(reads, 1);
  missing = false;
  for (const [input, expectedText] of [
    ['  普通文本\n\n\n下一段  ', '普通文本\n\n下一段'],
    ['可见<SYSTEM-REMINDER scope="test">隐藏</system-reminder>后续', '可见后续'],
    ['可见<task-notification>未闭合', '可见'],
    ['<note>文本</note><empty /> &lt;片段&gt; &amp; &quot;引号&quot;', '文本 <片段> & "引号"'],
  ]) {
    assert.equal(sessionShared.cleanDisplayText(input), expectedText);
    assert.equal(sessionShared.cleanDisplayText(input), expectedText);
  }
  const args = '{"value":"example"}';
  const fixtureMessages = [
    { role: 'system', content: 'system context' },
    { role: 'assistant', reasoning_content: 'private reasoning', tool_calls: [
      { id: 'example', function: { name: 'lookup', arguments: args } },
    ] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'outside', name: 'outside' }] },
  ];
  const names = Object.create(null);
  const indexed = sessionShared.parseMessagesToEvents(fixtureMessages, { endIndex: 2, pendingToolNames: names, indexOnly: true });
  assert.deepEqual(indexed, []);
  assert.equal(names.example, 'lookup');
  assert.equal(names.outside, undefined);
  const summaryEvents = sessionShared.parseMessagesToEvents(fixtureMessages, { endIndex: 2, summaryOnly: true });
  assert.deepEqual(summaryEvents, [{ type: 'tool_call', name: 'lookup', argsPreview: args }]);
  const detailEvents = sessionShared.parseMessagesToEvents(fixtureMessages);
  assert.equal(detailEvents[0].role, 'system');
  assert.equal(detailEvents[1].type, 'thinking');
  assert.deepEqual(detailEvents[2].argsObj, { value: 'example' });
  const history = Array.from({ length: 125 }, (_, index) => ({ role: 'user', content: `history-${index}` }));
  const records = sessionShared.buildDetailRecords([
    { id: 1, tokens_used: 2, messages: history },
    { id: 2, tokens_used: 3, messages: history, response: 'different response', response_model: 'other' },
    { id: 3, messages: [...history, { role: 'user', content: 'new turn' }] },
    { id: 4, messages: [{ role: 'user', content: 'unrelated request' }] },
  ]);
  assert.deepEqual(records.map(record => record.id), [1, 3, 4]);
  assert.equal(records[0].repeatCount, 2);
  assert.equal(records[0].tokens, 5);
  assert.equal(records[0].modelIdentities[1].response_model, 'other');
  assert.equal(records[0].eventsCount, 125);
  assert.equal(records[0].eventsTruncated, true);
  assert.equal(records[0].events[0].text, 'history-5');
  assert.deepEqual(records.slice(1).map(record => record.events.map(event => event.text)), [['new turn'], ['unrelated request']]);

  let sharedContentReads = 0;
  const original = { role: 'user', get content() { sharedContentReads++; return 'shared user text'; } };
  const toolCall = { role: 'assistant', tool_calls: [{ id: 'shared', function: { name: 'lookup', arguments: '{}' } }] };
  const resultMessage = { role: 'tool', tool_call_id: 'shared', content: 'result' };
  const prefix = [original, toolCall];
  const detailRows = [
    { id: 10, messages: prefix, reasoning_content: 'first reasoning', response: 'first response' },
    { id: 11, messages: [...prefix, resultMessage, { role: 'user', content: 'next user text' }], response: 'second response' },
    { id: 12, messages: [{ role: 'user', content: 'new context' }, resultMessage], response: 'third response' },
  ];
  sessionShared.parseMessagesToEvents(prefix);
  const readsPerParse = sharedContentReads;
  sharedContentReads = 0;
  const reused = sessionShared.buildDetailRecords(detailRows);
  assert.equal(sharedContentReads, readsPerParse);
  const reopened = detailRows.map(row => ({ ...row, messages: JSON.parse(JSON.stringify(row.messages)) }));
  assert.deepEqual(reused, sessionShared.buildDetailRecords(reopened));
  assert.equal(reused[1].events.find(event => event.type === 'tool_result').name, 'lookup');
  assert.equal(reused[2].events.find(event => event.type === 'tool_result').name, null);

  const userMessages = [
    { role: 'user', content: '引号 " 符号 \\ 以及 😀' },
    { role: 'user', content: [{ type: 'text', text: '下一行\n内容' }] },
  ];
  const fingerprintRows = [[], userMessages.slice(0, 1), userMessages, userMessages.slice(0, 1), []];
  const fingerprintRecords = sessionShared.buildDetailRecords(fingerprintRows.map((messages, id) => ({ id, messages })));
  const legacyFingerprints = fingerprintRows.map(messages => {
    const texts = sessionShared.parseMessagesToEvents(messages)
      .filter(event => event.type === 'text' && event.role === 'user').map(event => event.text);
    return createHash('sha256').update(JSON.stringify(texts)).digest('hex');
  });
  assert.deepEqual(fingerprintRecords.map(record => record.userFingerprint), legacyFingerprints);
  for (const [count, width] of [[1, 1494], [10, 1494], [13, 1494], [20, 1494], [30, 1494], [3000, 20]]) {
    const events = Array.from({ length: count }, (_, index) => ({ type: 'text', role: 'user', text: String(index).padEnd(width, '文') }));
    const text = events.map(event => `[用户] ${event.text}`).join('\n');
    const expectedDigest = text.length > 30000 ? `${text.slice(0, 15000)}\n[……中间内容省略……]\n${text.slice(-15000)}` : text;
    assert.equal(sessionShared.buildSessionDigest((function* () {
      for (const event of events) yield { events: [event] };
    })()), expectedDigest);
  }
  upstream = new Response(JSON.stringify(upstreamError), { status: 429 });
  const plain = await invoke(false);
  assert.equal(plain.status, 502);
  assert.equal(plain.json.error, expected);
  assert.equal(requests.at(-1).max_tokens, 8000);
  assert.equal(requests.at(-1).stream, undefined);
  assert.match(prompt, /\[工具调用\] late_lookup: {}/);
  assert.match(prompt, /\[工具结果\] lookup: retained result/);
  assert.match(prompt, /\[工具结果\] unknown: replacement result/);
  assert.equal(prompt.split('请总结本次修改').length, 2);
  upstream = new Response(JSON.stringify(upstreamError), { status: 429 });
  const streamed = await invoke(true);
  assert.equal(JSON.parse(streamed.text.slice(6)).error, expected);
  assert.equal(requests.at(-1).max_tokens, 8000);
  assert.equal(requests.at(-1).stream, true);
  upstream = new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '部分正文' } }] })}\n\ndata: ${JSON.stringify(upstreamError)}\n\n`);
  const partial = await invoke(true);
  assert.match(partial.text, /部分正文/);
  assert.match(partial.text, /HTTP 429/);
  assert(!partial.text.includes('"type":"done"'));
  assert.equal(writes, 0, '失败时不得缓存总结');
  upstream = new Response('data: {"choices":[{"delta":{"content":"总结正文"}}]}\n\ndata: [DONE]\n\n');
  assert.match((await invoke(true)).text, /"type":"done".*"createdAt":"2026-09-17"/);
  assert.equal(writes, 1);
  upstream = new Response(JSON.stringify({ choices: [{ message: { content: '总结正文' } }] }));
  const completed = await invoke(false);
  assert.equal(completed.status, 200);
  assert.equal(completed.json.summary, '总结正文');
  assert.equal(writes, 2);
  console.log('PASS summary error formatting, HTTP/SSE propagation, no error persistence and successful retry');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
