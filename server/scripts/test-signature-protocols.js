'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { EventEmitter, getEventListeners } = require('node:events');
const { ReadableStream } = require('node:stream/web');
const ResponsesUpstream = require('../utils/responses-upstream');

test('Responses→Chat cancels a silent upstream when the client closes', { timeout: 3000 }, async () => {
  let notifyRead;
  const reading = new Promise(resolve => { notifyRead = resolve; });
  let cancellations = 0;
  const stream = new ReadableStream({
    pull() { notifyRead(); },
    cancel() { cancellations++; },
  }, { highWaterMark: 0 });
  const res = new EventEmitter();
  res.write = () => assert.fail('must not write after cancellation');
  res.end = () => assert.fail('must not end after cancellation');
  const pending = ResponsesUpstream.streamResponsesAsChatCompletion(stream, res);
  await reading;
  res.emit('close');
  await assert.rejects(pending, { code: 'ERR_CANCELED' });
  assert.equal(cancellations, 1);
  assert.equal(stream.locked, false);
  assert.equal(res.listenerCount('close'), 0);
});

test('Responses→Chat pauses within a chunk until drain and aborts a blocked terminal write', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const writes = [];
  const res = Object.assign(new EventEmitter(), {
    writableNeedDrain: true,
    write(chunk) {
      writes.push(chunk);
      if (chunk.includes('[DONE]')) { this.writableNeedDrain = true; return false; }
      return !this.writableNeedDrain;
    },
    end() { assert.fail('must not end after cancellation'); },
  });
  const stream = new Response([
    'data: {"type":"response.output_text.delta","delta":"first"}',
    'data: {"type":"response.output_text.delta","delta":"second"}',
    'data: {"type":"response.completed","response":{"status":"completed"}}',
  ].join('\n\n')).body;
  const pending = ResponsesUpstream.streamResponsesAsChatCompletion(stream, res, { signal: controller.signal });
  const completed = assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  assert.match(writes[0], /first/);
  res.writableNeedDrain = false;
  res.emit('drain');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(writes[1], /second/);
  assert.equal(writes.at(-1), 'data: [DONE]\n\n');
  controller.abort();
  await completed;
  assert.equal(stream.locked, false);
  assert.equal(res.listenerCount('drain'), 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('Responses→Chat stops at a validated terminal without scanning the oversized tail or reading again', async () => {
  const wire = 'data: {"type":"response.output_text.delta","delta":"first"}\n\n'
    + 'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":3}}}\n\ndata: ';
  const chunk = Buffer.alloc(40 * 1024 * 1024 + Buffer.byteLength(wire) + 1, 'x');
  chunk.write(wire);
  let cancellations = 0;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(chunk); },
    pull() { assert.fail('must not read after a validated terminal'); },
    cancel() { cancellations++; },
  }, { highWaterMark: 0 });
  const writes = [];
  const res = { write(chunk) { writes.push(chunk); return true; }, end() {} };
  const result = await ResponsesUpstream.streamResponsesAsChatCompletion(stream, res);
  assert.equal(result.content, 'first');
  assert.equal(result.usage.input_tokens, 3);
  assert.match(writes.at(-2), /"finish_reason":"length"/);
  assert.equal(writes.at(-1), 'data: [DONE]\n\n');
  assert.equal(cancellations, 1);
  assert.equal(stream.locked, false);
});

test('Responses→Chat forwards earlier deltas but rejects failures that look like a completion', async () => {
  for (const failure of [
    'event: response.failed\ndata: [DONE]',
    'event: response.completed\ndata: {"type":"response.completed","response":{"error":{"message":"failed"}}}',
  ]) {
    const wire = 'data: {"type":"response.output_text.delta","delta":"first"}\n\n'
      + `${failure}\n\ndata: {"type":"response.completed"}\n\n`;
    const stream = new Response(wire).body;
    const writes = [];
    const res = { write(chunk) { writes.push(chunk); return true; }, end() {} };
    await assert.rejects(ResponsesUpstream.streamResponsesAsChatCompletion(stream, res), { code: 'upstream_stream_error' });
    assert.equal(writes.length, 1);
    assert.match(writes[0], /first/);
    assert.equal(stream.locked, false);
  }
});

test('Responses→Chat still detects a close during the signature hook after releasing the reader', { timeout: 3000 }, async () => {
  const stream = new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n').body;
  const res = new EventEmitter();
  res.write = () => assert.fail('must not write a signature or terminal frame after close');
  res.end = () => assert.fail('must not end after close');
  await assert.rejects(ResponsesUpstream.streamResponsesAsChatCompletion(stream, res, {
    async onBeforeFinish() {
      assert.equal(stream.locked, false);
      res.emit('close');
      return 'signature';
    },
  }), { code: 'ERR_CANCELED' });
  assert.equal(res.listenerCount('close'), 0);
});

test('Responses→Chat removes its watcher when the signature hook fails', async () => {
  const stream = new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n').body;
  const controller = new AbortController();
  const res = new EventEmitter();
  const failure = new Error('signature hook failed');
  await assert.rejects(ResponsesUpstream.streamResponsesAsChatCompletion(stream, res, {
    signal: controller.signal,
    async onBeforeFinish() { throw failure; },
  }), error => error === failure);
  assert.equal(stream.locked, false);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function declarationFrom(code, name, prefix = 'async function') {
  const start = code.indexOf(`${prefix} ${name}`);
  assert(start >= 0, `${prefix} ${name}`);
  const end = code.indexOf('\n}', start);
  assert(end > start, `${prefix} ${name}`);
  return code.slice(start, end + 2);
}

test('Responses→Chat stream emits the signature before the terminal chunk and keeps stored content clean', async () => {
  const sse = [
    'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"hello"}',
    'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"id":"msg_1","type":"message","content":[{"type":"output_text","text":"hello"}]}],"output_text":"hello","usage":{"input_tokens":3,"output_tokens":2,"input_tokens_details":{"cached_tokens":1}}}}',
    'data: [DONE]',
    ''
  ].join('\n\n') + '\n';
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    }
  });
  const writes = [];
  const res = {
    writableEnded: false,
    write(chunk) { writes.push(chunk); return true; },
    end() { this.writableEnded = true; }
  };

  let hookArgs = null;
  const result = await ResponsesUpstream.streamResponsesAsChatCompletion(stream, res, {
    model: 'test-model',
    onBeforeFinish: async args => {
      hookArgs = args;
      return '\n\nsignature';
    }
  });

  assert.deepEqual({ hasTextContent: hookArgs.hasTextContent, hasToolCalls: hookArgs.hasToolCalls, finishReason: hookArgs.finishReason }, {
    hasTextContent: true,
    hasToolCalls: false,
    finishReason: 'stop'
  });
  assert.equal(result.content, 'hello', 'signature must not leak into the recorded content');
  assert.equal(hookArgs.usage.input_tokens, 3);

  const body = writes.join('');
  const sigIndex = body.indexOf('\\n\\nsignature');
  const finishIndex = body.indexOf('"finish_reason":"stop"');
  const doneIndex = body.indexOf('[DONE]');
  assert(sigIndex >= 0, 'signature chunk written');
  assert(finishIndex > sigIndex, 'signature chunk precedes the finish chunk');
  assert(doneIndex > finishIndex, 'finish chunk precedes [DONE]');
});

test('api.js routes every proxy through the shared finalize helpers', () => {
  // 网关实现已拆到 routes/gateway/*，合并视图与拆分前的 api.js 等价。
  const api = require('./test-support/gateway-source').source;
  assert.equal(api.includes('buildSignatureForRequest('), false, 'no direct signature builds in routes');
  assert.equal(api.includes('injectSignatureInto'), false, 'no protocol-specific inject calls in routes');
  assert.equal(api.includes('planStreamSignatureInjection('), false, 'no hand-rolled stream planning in routes');
  assert.equal(api.includes('resolveSignatureMode('), false, 'mode parsing belongs to the helper');

  assert.equal((api.match(/preloadSignatureData\(/g) || []).length, 1, 'preload started once per request');

  const expected = [
    ['proxyOpenAI', 'async function'],
    ['proxyChatToResponses', 'async function'],
    ['proxyViaBridge', 'async function'],
    ['proxyAnthropic', 'async function'],
    ['proxyAnthropicToAnthropic', 'async function'],
    ['proxyOpenAIStreamToAnthropic', 'async function'],
    ['proxyOpenAINonStreamToAnthropic', 'async function'],
    ['streamOpenAIAsResponses', 'async function'],
    ['streamAnthropicAsResponses', 'async function'],
    ['proxyOpenAIForResponses', 'async function'],
    ['proxyAnthropicForResponses', 'async function'],
    ['handleFusionRequest', 'async function'],
    ['streamBridgeAsClient', 'async function'],
    ['relayBridgeStream', 'async function'],
  ];
  for (const [name, prefix] of expected) {
    const body = declarationFrom(api, name, prefix);
    assert(
      body.includes('finalizeJsonSignature(') || body.includes('finalizeStreamSignature(') || body.includes('relaySignatureStream(') || body.includes('relayBridgeStream('),
      `${name} must use a finalize helper`
    );
  }

  assert(api.includes('onBeforeFinish'), 'Responses→Chat signature hook is wired');
  assert(api.includes('relaySignatureStream'), 'native stream terminal events use the shared relay');
});

test('Fusion synthesizer injects the signature in all four streaming paths', () => {
  const source = read('fusion/synthesizer.js');
  assert(source.includes("require('../utils/api-signature')"));
  assert.equal((source.match(/await injectFusionSignature\(res/g) || []).length, 4);
});

test('responses-upstream exposes onBeforeFinish after tool flushing', () => {
  const source = read('utils/responses-upstream.js');
  const hook = source.indexOf('opts.onBeforeFinish');
  const tools = source.indexOf('toolBuffer.forceRemaining()');
  const finish = source.indexOf('const finishChunk');
  assert(hook > tools && hook < finish, 'hook runs after tools, before the finish chunk');
});
