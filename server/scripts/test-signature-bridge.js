'use strict';

// 执行 api.js 实际 proxyViaBridge、真实 stream writers 与统一签名入口。
// 仅隔离网络、指标与数据库，不依赖应用启动或真实凭据。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const requestLifecycle = require('../utils/request-lifecycle');
const { createStreamWriter } = require('../protocol/stream-writers');
const { createSSEParser } = require('../protocol/sse');
const protocolBridge = require('../protocol/bridge');
const { readUpstreamEvents } = require('../gateway/bridge-proxy');
const root = path.join(__dirname, '..');
const logger = { info() {}, warn() {}, error() {} };
const moduleContext = { module: { exports: {} }, Buffer, require(id) {
  const mocks = {
    '../models/database': { pool: { query() { throw new Error('不得查询数据库'); } } },
    './quota-data': {}, '../logger': logger, '../proxy-pool': {}
  };
  assert(Object.hasOwn(mocks, id), `未预期依赖 ${id}`);
  return mocks[id];
} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'utils/api-signature.js'), 'utf8'), moduleContext);
const { finalizeStreamSignature, canAppendStreamSignature } = moduleContext.module.exports;
const { source, extract } = require('./test-support/gateway-source');
const helperStart = source.indexOf('function bridgeTokenUsage(');
const start = helperStart >= 0 ? helperStart : source.indexOf('async function relayBridgeStream(');
const end = source.indexOf('\n}', source.indexOf('async function proxyViaBridge('));
assert(start >= 0 && end > start, '提取实际 proxyViaBridge 函数');
const declaration = source.slice(start, end + 2);
const usage = { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2 };
const text = value => ({ type: 'text', text: value });
const args = { city: '上海', options: { units: 'metric', days: [1, 2] } };
const tool = () => ({ type: 'tool_call', index: 0, id: 'call_weather', name: 'weather', input: structuredClone(args), argumentsText: JSON.stringify(args) });
const irEvent = blocks => ({ delta: { role: 'assistant', blocks } });

async function run(clientDialect, { events = [irEvent([text('ANSWER'), tool()])], header = false, json = false,
  enabled = true, template = 'SIG {tokens}', clientAlt, onBeforeTerminal, direct = false, writeError,
  onWrite, onEnd, onDestroy, signal, interactionController, upstreamBody, upstreamFormat = 'gemini', onMetrics, onResponse,
  onHistoryClone, store, onFlushHeaders } = {}) {
  const wire = [];
  const body = json ? { response_format: { type: 'json_schema' } } : {};
  if (store !== undefined) body.store = store;
  const req = {
    body, headers: header ? { 'x-crewrouter-signature-mode': 'header' } : {},
    apiUser: { signature: { enabled, template } },
    _signaturePreloadPromise: Promise.resolve({}),
    _requestLifecycle: { signal }, _interactionController: interactionController
  };
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false, destroyed: false, headersSent: false,
    setHeader() {},
    flushHeaders() {
      onFlushHeaders?.(this);
      this.headersSent = true;
    },
    write(value) {
      if (writeError && value.includes('SIG 10 tokens')) throw writeError;
      wire.push(value);
      return onWrite?.(value, this) ?? true;
    },
    end() { onEnd?.(); this.writableEnded = true; },
    destroy() { this.destroyed = true; onDestroy?.(this); this.emit('close'); }
  });
  onResponse?.(res);
  const context = {
    protocolBridge, createStreamWriter, finalizeStreamSignature, canAppendStreamSignature, AbortSignal,
    structuredClone(value) {
      onHistoryClone?.(value);
      return structuredClone(value);
    },
    Logger: logger, UPSTREAM_STREAM_TIMEOUT: 300000, UPSTREAM_TIMEOUT: 300000,
    injectPromptIntoIr() {}, scrubPromptFromBlocks() {},
    geminiSignatures: { attachToRequest() {}, rememberBlocks() {} },
    bridgeProxy: {
      async materializeMedia() {}, buildUpstreamPayload: () => ({}),
      buildUpstreamEndpoint: () => ({ url: 'https://mock.invalid/generateContent' }), providerAuthHeaders: () => ({}),
      readUpstreamEvents: upstreamBody ? readUpstreamEvents : async function* (_response, _format, { onStart }) {
        await onStart();
        yield* structuredClone(events);
        onBeforeTerminal?.(wire.join(''));
        yield { usage: { inputTokens: 1 } };
        yield { usage, finishReason: 'stop' };
      }
    },
    proxyPool: { getProxyAgent: async () => null }, affinityKeyForRequest: () => 'test',
    buildUpstreamHeaders: () => ({}), requestLifecycle,
    getRequestMetrics: () => ({ beginAttempt: () => ({ finish: metrics => { onMetrics?.(metrics); return metrics; } }) }),
    fetchWithModelIdentity: async () => ({ ok: true, headers: {}, body: upstreamBody }),
    forwardUpstreamHeaders() {},
    module: { exports: {} }
  };
  vm.runInNewContext(`${declaration}\n${extract('streamBridgeAsClient')}\nmodule.exports = { proxyViaBridge, streamBridgeAsClient };`, context, { filename: 'routes/api.js:proxyViaBridge' });
  const provider = { id: 'mock', name: 'mock', format: upstreamFormat, api_key: 'test' };
  const result = await (direct ? context.module.exports.streamBridgeAsClient({
    response: { body: upstreamBody }, upstreamFormat, clientDialect, req, res, id: 'bridge_fixture', model: 'gemini-fixture',
    alt: clientAlt, provider,
  }) : context.module.exports.proxyViaBridge({
    provider,
    model: 'gemini-fixture', body, sourceDialect: 'openai', clientDialect,
    stream: true, req, res, options: { clientAlt, clientResponseId: 'bridge_fixture' }
  }));
  const raw = wire.join('');
  let data;
  if (clientDialect === 'gemini' && clientAlt === 'json') data = JSON.parse(raw);
  else {
    const parser = createSSEParser();
    data = parser.push(raw).concat(parser.end()).filter(frame => !frame.done).map(frame => JSON.parse(frame.data));
  }
  return { raw, data, result: JSON.parse(JSON.stringify(result)) };
}

test('Bridge rejects cancellation during the final write without ending the response', async () => {
  const controller = new AbortController();
  await assert.rejects(run('openai', {
    signal: controller.signal,
    onWrite(chunk) {
      assert.doesNotMatch(chunk, /stream_error/);
      if (chunk === 'data: [DONE]\n\n') controller.abort();
    },
    onEnd() { assert.fail('must not end a canceled response'); },
  }), error => error === controller.signal.reason);
});

test('Interactions cancellation interrupts a blocked downstream without waiting for drain', { timeout: 1500 }, async () => {
  const client = new AbortController();
  const interaction = new AbortController();
  const cancellation = Object.assign(new Error('Interaction cancelled'), { code: 'interaction_cancelled' });
  const wire = [];
  const completion = [];
  let destroyed = false;
  await assert.rejects(run('interactions', {
    signal: client.signal, interactionController: interaction,
    onMetrics: metrics => completion.push(metrics.completed),
    onWrite(chunk, res) {
      wire.push(chunk);
      if (!chunk.includes('event: step.delta')) return true;
      res.writableNeedDrain = true;
      setImmediate(() => interaction.abort(cancellation));
      return false;
    },
    onDestroy(res) {
      assert.equal(res.listenerCount('drain'), 0);
      destroyed = true;
    },
    onEnd() { assert.fail('must not end a canceled, blocked response'); },
  }), error => error === cancellation);
  assert.equal(client.signal.aborted, false);
  assert.equal(destroyed, true);
  assert.deepEqual(completion, [false]);
  assert.doesNotMatch(wire.join(''), /event: interaction\.completed|event: error|\[DONE\]/);
});

for (const direct of [false, true]) {
  test(`Bridge releases a silent upstream when only the response finishes (direct=${direct})`, { timeout: 1500 }, async () => {
    let res;
    let notifyRead;
    let cancellations = 0;
    const reading = new Promise(resolve => { notifyRead = resolve; });
    const upstreamBody = new ReadableStream({
      pull() { notifyRead(); },
      cancel() { cancellations++; },
    }, { highWaterMark: 0 });
    const client = new AbortController();
    const rejected = assert.rejects(run('responses', {
      direct, upstreamBody, signal: client.signal,
      onResponse(response) { res = response; },
      onWrite(chunk) { assert.doesNotMatch(chunk, /response\.(completed|failed)/); },
      onEnd() { assert.fail('must not end the response again'); },
    }), { name: 'AbortError' });
    await reading;
    res.emit('finish');
    await rejected;
    assert.equal(client.signal.aborted, false);
    assert.equal(cancellations, 1);
    assert.equal(upstreamBody.locked, false);
    assert.equal(res.listenerCount('finish'), 0);
    assert.equal(res.listenerCount('close'), 0);
  });
}

test('Bridge cancels the upstream and releases its reader when flushing headers fails', async () => {
  const failure = new Error('fixture header write failed');
  let cancellations = 0;
  let res;
  const metrics = [];
  const upstreamBody = new ReadableStream({ cancel() { cancellations++; } }, { highWaterMark: 0 });
  await assert.rejects(run('responses', {
    upstreamBody,
    onResponse(response) { res = response; },
    onFlushHeaders() { throw failure; },
    onMetrics(value) { metrics.push(value.completed); },
    onWrite() { assert.fail('must not write before headers are sent'); },
    onEnd() { assert.fail('must not commit the response after a header setup failure'); },
  }), error => error === failure);
  assert.equal(cancellations, 1);
  assert.equal(upstreamBody.locked, false);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('finish'), 0);
  assert.deepEqual(metrics, [false]);
});

test('Bridge observes downstream close during header flush before reading upstream', async () => {
  let cancellations = 0;
  let res;
  const upstreamBody = new ReadableStream({
    pull() { assert.fail('must not read after the downstream closes'); },
    cancel() { cancellations++; },
  }, { highWaterMark: 0 });
  await assert.rejects(run('responses', {
    upstreamBody,
    onResponse(response) { res = response; },
    onFlushHeaders(response) { response.emit('close'); },
    onWrite() { assert.fail('must not write after the downstream closes'); },
    onEnd() { assert.fail('must not end an already closed response'); },
  }), { name: 'AbortError' });
  assert.equal(cancellations, 1);
  assert.equal(upstreamBody.locked, false);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('finish'), 0);
});

test('Interactions cancellation releases a silent upstream reader even after headers', { timeout: 1500 }, async () => {
  const interaction = new AbortController();
  const cancellation = Object.assign(new Error('Interaction cancelled'), { code: 'interaction_cancelled' });
  let notifyRead;
  const reading = new Promise(resolve => { notifyRead = resolve; });
  const reasons = [];
  const upstreamBody = new ReadableStream({
    pull() { notifyRead(); },
    cancel(reason) { reasons.push(reason); },
  }, { highWaterMark: 0 });
  const rejected = assert.rejects(run('interactions', { interactionController: interaction, upstreamBody }), error => error === cancellation);
  await reading;
  interaction.abort(cancellation);
  await rejected;
  assert.deepEqual(reasons, [cancellation]);
  assert.equal(upstreamBody.locked, false);
});

for (const blockErrorFrame of [false, true]) {
  test(`Interactions cancellation reports an error without hanging (error frame blocked=${blockErrorFrame})`, { timeout: 1500 }, async () => {
    const interaction = new AbortController();
    const cancellation = Object.assign(new Error('Interaction cancelled'), { code: 'interaction_cancelled' });
    const wire = [];
    let ended = false;
    let destroyed = false;
    await assert.rejects(run('interactions', {
      interactionController: interaction,
      onWrite(chunk, res) {
        wire.push(chunk);
        if (chunk.includes('event: interaction.created')) interaction.abort(cancellation);
        if (!blockErrorFrame || !chunk.includes('event: error')) return true;
        res.writableNeedDrain = true;
        return false;
      },
      onEnd() { ended = true; },
      onDestroy() { destroyed = true; },
    }), error => error === cancellation);
    assert.match(wire.join(''), /event: error[\s\S]+Interaction cancelled/);
    assert.doesNotMatch(wire.join(''), /event: interaction\.completed/);
    assert.equal(ended, !blockErrorFrame);
    assert.equal(destroyed, blockErrorFrame);
  });
}

for (const [dialect, completionEvent] of [
  ['anthropic', 'event: content_block_stop'],
  ['responses', 'event: response.function_call_arguments.done'],
  ['gemini', '"functionCall"'],
  ['openai', '上海'],
]) {
  test(`${dialect} bridge forwards tool completion early only when signature ordering permits it`, async () => {
    const events = [irEvent([text('ANSWER'), { ...tool(), streamDelta: true, argumentsText: '' }]),
      { completedTools: [{ index: 0, argumentsText: JSON.stringify(args) }] }];
    for (const enabled of [false, true]) {
      let toolCompletedBeforeTerminal;
      const { data } = await run(dialect, {
        events, enabled,
        onBeforeTerminal(raw) { toolCompletedBeforeTerminal = raw.includes('call_weather') && raw.includes(completionEvent); },
      });
      assert.equal(toolCompletedBeforeTerminal, !enabled);
      assert.deepEqual(wireOrder(dialect, data), enabled ? ['ANSWER', '\n\nSIG 10 tokens', 'TOOL'] : ['ANSWER', 'TOOL']);
      assert.deepEqual(toolArguments(dialect, data), args);
    }
  });
}

function textSegments(dialect, data) {
  if (dialect === 'openai') return data.flatMap(e => typeof e.choices?.[0]?.delta?.content === 'string' ? [e.choices[0].delta.content] : []);
  if (dialect === 'anthropic') return data.filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta').map(e => e.delta.text);
  if (dialect === 'responses') return data.filter(e => e.type === 'response.output_text.delta').map(e => e.delta);
  if (dialect === 'interactions') return data.filter(e => e.event_type === 'step.delta' && e.delta?.type === 'text').map(e => e.delta.text);
  return data.flatMap(e => e.candidates?.[0]?.content?.parts || []).filter(p => typeof p.text === 'string').map(p => p.text);
}
function wireOrder(dialect, data) {
  if (dialect === 'openai') return data.flatMap(e => {
    const delta = e.choices?.[0]?.delta;
    return typeof delta?.content === 'string' ? [delta.content] : delta?.tool_calls?.some(t => t.function?.name) ? ['TOOL'] : [];
  });
  if (dialect === 'anthropic') return data.flatMap(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta' ? [e.delta.text]
    : e.type === 'content_block_start' && e.content_block?.type === 'tool_use' ? ['TOOL'] : []);
  if (dialect === 'responses') return data.flatMap(e => e.type === 'response.output_text.delta' ? [e.delta]
    : e.type === 'response.output_item.added' && e.item?.type === 'function_call' ? ['TOOL'] : []);
  if (dialect === 'interactions') return data.flatMap(e => e.event_type === 'step.delta' && e.delta?.type === 'text' ? [e.delta.text]
    : e.event_type === 'step.start' && e.step?.type === 'function_call' ? ['TOOL'] : []);
  return data.flatMap(e => e.candidates?.[0]?.content?.parts || []).flatMap(p => typeof p.text === 'string' ? [p.text] : p.functionCall ? ['TOOL'] : []);
}
function toolArguments(dialect, data) {
  if (dialect === 'openai') return JSON.parse(data.flatMap(e => e.choices?.[0]?.delta?.tool_calls || []).map(t => t.function?.arguments || '').join(''));
  if (dialect === 'anthropic') return JSON.parse(data.filter(e => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join(''));
  if (dialect === 'responses') return JSON.parse(data.find(e => e.type === 'response.function_call_arguments.done').arguments);
  if (dialect === 'interactions') return JSON.parse(data.filter(e => e.event_type === 'step.delta' && e.delta?.type === 'arguments_delta').map(e => e.delta.arguments).join(''));
  return data.flatMap(e => e.candidates?.[0]?.content?.parts || []).find(p => p.functionCall).functionCall.args;
}

for (const dialect of ['gemini', 'openai', 'anthropic', 'responses', 'interactions']) {
  test(`Bridge ${dialect}: 同IR[text ANSWER,tool]签名紧随已有正文、tool arguments完整`, async () => {
    const { data, result } = await run(dialect);
    assert.deepEqual(wireOrder(dialect, data), ['ANSWER', '\n\nSIG 10 tokens', 'TOOL']);
    assert.deepEqual(toolArguments(dialect, data), args);
    assert.equal(result.content, 'ANSWER');
    assert.deepEqual([result.promptTokens, result.completionTokens, result.cachedTokens], [7, 3, 2]);
    if (dialect === 'anthropic') assert.equal(data.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'text').length, 1, '不能新建纯签名block');
    if (dialect === 'responses') assert.equal(data.filter(e => e.type === 'response.output_item.added' && e.item?.type === 'message').length, 1);
  });
  for (const [label, events] of [
    ['分IR text→tool→text', [irEvent([text('FIRST')]), irEvent([tool()]), irEvent([text('SECOND')])]],
    ['同IR text→tool→text', [irEvent([text('FIRST'), tool(), text('SECOND')])]]
  ]) {
    test(`Bridge ${dialect}: ${label}保序且签名仅随最后正文`, async () => {
      const { data, result } = await run(dialect, { events });
      assert.deepEqual(wireOrder(dialect, data), ['FIRST', 'TOOL', 'SECOND', '\n\nSIG 10 tokens']);
      assert.deepEqual(toolArguments(dialect, data), args);
      assert.equal(result.content, 'FIRSTSECOND');
    });
  }
  for (const settings of [{ header: true }, { json: true }, { enabled: false }, { template: '' }]) {
    test(`Bridge ${dialect}: ${JSON.stringify(settings)}不签名但保留tool`, async () => {
      const { data, result, raw } = await run(dialect, settings);
      assert(!raw.includes('SIG '));
      assert.equal(textSegments(dialect, data).join(''), 'ANSWER');
      assert.deepEqual(toolArguments(dialect, data), args);
      assert.equal(result.content, 'ANSWER');
    });
  }
}

for (const settings of [{ header: true }, { json: true }]) {
  test(`Bridge Gemini 同IR text→tool→text 即使${JSON.stringify(settings)}也必须保序`, async () => {
    const { data, raw } = await run('gemini', { ...settings, events: [irEvent([text('FIRST'), tool(), text('SECOND')])] });
    assert(!raw.includes('SIG '));
    assert.deepEqual(wireOrder('gemini', data), ['FIRST', 'TOOL', 'SECOND']);
    assert.deepEqual(toolArguments('gemini', data), args);
  });
}

test('Bridge Gemini batches unsigned upstream parts in one downstream chunk', async () => {
  const { data } = await run('gemini', {
    enabled: false,
    events: [irEvent([text('FIRST'), tool(), text('SECOND')])],
  });
  const contentChunks = data.filter(event => event.candidates?.[0]?.content?.parts?.length);
  assert.equal(contentChunks.length, 1);
  assert.deepEqual(wireOrder('gemini', contentChunks), ['FIRST', 'TOOL', 'SECOND']);
});

test('Bridge Gemini batches through the last text before deferring tools for signatures', async () => {
  const trailing = { ...tool(), index: 1, id: 'call_trailing' };
  const { data } = await run('gemini', { events: [irEvent([text('FIRST'), tool(), text('SECOND'), trailing])] });
  const contentChunks = data.filter(event => event.candidates?.[0]?.content?.parts?.length);
  assert.deepEqual(contentChunks.map(event => wireOrder('gemini', [event])), [
    ['FIRST', 'TOOL', 'SECOND'], ['\n\nSIG 10 tokens'], ['TOOL'],
  ]);
});

test('Bridge Gemini JSON alt数组流有效，签名在tool之前', async () => {
  const { data, result } = await run('gemini', { clientAlt: 'json' });
  assert.deepEqual(wireOrder('gemini', data), ['ANSWER', '\n\nSIG 10 tokens', 'TOOL']);
  assert.deepEqual(toolArguments('gemini', data), args);
  assert.equal(result.content, 'ANSWER');
});

test('Bridge Gemini JSON keeps errors parseable before and after the first content frame', async () => {
  for (const partial of [false, true]) {
    const events = [
      ...(partial ? [{ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] }] : []),
      { error: { message: 'fixture upstream failure' } },
    ];
    const upstreamBody = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')).body;
    const chunks = [];
    await assert.rejects(run('gemini', {
      clientAlt: 'json', upstreamBody,
      onWrite(chunk) { chunks.push(chunk); },
    }), /fixture upstream failure/);
    const decoded = JSON.parse(chunks.join(''));
    const error = { error: { code: 502, message: 'fixture upstream failure', status: 'UNAVAILABLE' } };
    if (partial) {
      assert.equal(decoded.length, 2);
      assert.deepEqual(wireOrder('gemini', [decoded[0]]), ['partial']);
      assert.deepEqual(decoded[1], error);
    } else assert.deepEqual(decoded, error);
  }
});

for (const settings of [{}, { header: true }, { json: true }, { enabled: false }, { template: '' }]) {
  test(`Bridge Responses: ${JSON.stringify(settings)} only holds tool frames when signing is possible`, async () => {
    const signing = Object.keys(settings).length === 0;
    let toolSeenBeforeTerminal;
    const { data } = await run('responses', {
      ...settings,
      onBeforeTerminal(raw) { toolSeenBeforeTerminal = raw.includes('call_weather'); },
    });
    assert.equal(toolSeenBeforeTerminal, !signing);
    assert.deepEqual(wireOrder('responses', data), signing ? ['ANSWER', '\n\nSIG 10 tokens', 'TOOL'] : ['ANSWER', 'TOOL']);
  });
}

test('direct Responses bridge signs the existing text before trailing tools and keeps final usage', async () => {
  const { data, result } = await run('responses', { direct: true });
  assert.deepEqual(wireOrder('responses', data), ['ANSWER', '\n\nSIG 10 tokens', 'TOOL']);
  assert.equal(data.filter(event => event.type === 'response.output_item.added' && event.item?.type === 'message').length, 1);
  assert.equal(data.at(-1).response.usage.input_tokens, 7);
  assert.equal(result.content, 'ANSWER');
});

test('bridge does not treat a signature write failure as a recoverable generation error', async () => {
  const writeError = new Error('fixture downstream write failed');
  for (const direct of [false, true]) {
    await assert.rejects(run('responses', { direct, writeError }), error => error === writeError);
  }
});

test('Interactions relays multiple Responses terminal snapshots after the signature and retains unsigned history', async () => {
  const tools = [
    { type: 'function_call', id: 'item_weather', call_id: 'call_weather', name: 'weather', arguments: JSON.stringify(args) },
    { type: 'function_call', id: 'item_lookup', call_id: 'call_lookup', name: 'lookup', arguments: '{"key":1}' },
  ];
  const events = [
    { type: 'response.output_text.delta', output_index: 0, delta: 'ANSWER' },
    { type: 'response.output_item.added', output_index: 1, item: { ...tools[0], arguments: '' } },
    { type: 'response.completed', response: { output: [{ type: 'message' }, ...tools], usage: { input_tokens: 7, output_tokens: 3 } } },
  ];
  const upstreamBody = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')).body;
  const historyInputs = [];
  const { data, result } = await run('interactions', {
    upstreamBody, upstreamFormat: 'responses', onHistoryClone: event => historyInputs.push(event),
  });
  assert.equal(historyInputs.length, 3);
  assert.ok(historyInputs.every(event => Object.keys(event).every(key => key === 'delta' || key === 'completedTools')));
  assert.equal(historyInputs.at(-1).completedTools.length, 2);
  assert.deepEqual(wireOrder('interactions', data), ['ANSWER', '\n\nSIG 10 tokens', 'TOOL', 'TOOL']);
  assert.deepEqual(data.filter(event => event.delta?.type === 'arguments_delta').map(event => JSON.parse(event.delta.arguments)), [args, { key: 1 }]);
  assert.deepEqual(result.interactionSteps.map(step => step.arguments ?? step.content.map(part => part.text).join('')), ['ANSWER', args, { key: 1 }]);
});

test('Interactions store=false skips history collection without changing the stream', async () => {
  const { data, result } = await run('interactions', {
    store: false,
    onHistoryClone() { assert.fail('transient interactions must not clone history'); },
  });
  assert.equal(result.interactionSteps, undefined);
  assert.deepEqual(wireOrder('interactions', data), ['ANSWER', '\n\nSIG 10 tokens', 'TOOL']);
  assert.deepEqual(toolArguments('interactions', data), args);
  assert.equal(data.find(event => event.event_type === 'interaction.completed').interaction.status, 'requires_action');
});

test('Interactions writes the completed tool arguments to both the client stream and unsigned history', async () => {
  const events = [
    irEvent([text('ANSWER'), { ...tool(), streamDelta: true, argumentsText: '{"city":' }]),
    { completedTools: [{ index: 0, argumentsText: JSON.stringify(args) }] },
  ];
  for (const enabled of [false, true]) {
    let argumentFramesBeforeTerminal;
    const { data, result } = await run('interactions', {
      events, enabled,
      onBeforeTerminal(raw) { argumentFramesBeforeTerminal = raw.includes('arguments_delta'); },
    });
    assert.equal(argumentFramesBeforeTerminal, !enabled);
    assert.deepEqual(wireOrder('interactions', data), enabled ? ['ANSWER', '\n\nSIG 10 tokens', 'TOOL'] : ['ANSWER', 'TOOL']);
    assert.deepEqual(toolArguments('interactions', data), args);
    assert.deepEqual(result.interactionSteps.map(step => step.arguments ?? step.content.map(part => part.text).join('')), ['ANSWER', args]);
  }
});

for (const events of [
  [irEvent([text('ANSWER'), tool()])],
  [irEvent([text('FIRST')]), irEvent([tool()]), irEvent([text('SECOND')])],
  [irEvent([text('FIRST'), tool(), text('SECOND')])],
  [irEvent([text('ANSWER')]), irEvent([{ type: 'tool_call', index: 0, id: 'call_weather', name: 'weather', streamDelta: true, argumentsText: '{"city":"上海",' }]),
    irEvent([{ type: 'tool_call_delta', index: 0, id: 'call_weather', argumentsText: '"options":{"units":"metric","days":[1,2]}}' }])]
]) {
  test(`Bridge Interactions history无签名且tool arguments完整: ${events.map(e => e.delta.blocks.map(b => b.type).join('+')).join('→')}`, async () => {
    const { result, raw } = await run('interactions', { events });
    assert(raw.includes('SIG 10 tokens'), '线上输出应包含签名');
    assert(!JSON.stringify(result.interactionSteps).includes('SIG'), '历史不得混入签名');
    assert.deepEqual(result.interactionSteps.find(s => s.type === 'function_call').arguments, args);
    assert.equal(result.interactionSteps.filter(s => s.type === 'model_output').flatMap(s => s.content).map(p => p.text || '').join(''), result.content);
  });
}
