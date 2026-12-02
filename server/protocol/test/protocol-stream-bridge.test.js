'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { createStreamWriter } = require('../stream-writers');
const { createSSEParser } = require('../sse');
const { readUpstreamEvents } = require('../../gateway/bridge-proxy');

async function readBridgeFrames(format, ...payloads) {
  const wire = payloads.map(payload => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}`).join('\n\n');
  const events = [];
  for await (const event of readUpstreamEvents(new Response(wire), format)) events.push(event);
  return events;
}

test('bridge requires each upstream dialect’s terminal event even at clean EOF', async () => {
  for (const [format, partial, terminal] of [
    ['openai', { choices: [{ finish_reason: 'stop' }] }, '[DONE]'],
    ['anthropic', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }],
    ['responses', { type: 'response.in_progress' }, { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }],
    ['gemini', { candidates: [{ finishReason: 'FINISH_REASON_UNSPECIFIED' }] }, { candidates: [{ finishReason: 'STOP' }] }],
    ['interactions', { event_type: 'interaction.created' }, { event_type: 'interaction.completed', interaction: { status: 'completed' } }],
  ]) {
    await assert.rejects(readBridgeFrames(format, partial), { code: 'upstream_stream_incomplete' });
    assert.equal((await readBridgeFrames(format, partial, terminal)).length, format === 'openai' ? 1 : 2);
  }
  await assert.rejects(readBridgeFrames('anthropic', '[DONE]'), { code: 'upstream_stream_incomplete' });
});

test('bridge recognizes Gemini prompt blocks and preserves usage after the finish frame', async () => {
  const [blocked] = await readBridgeFrames('gemini', { promptFeedback: { blockReason: 'SAFETY' } });
  assert.equal(blocked.finishReason, 'content_filter');
  const events = await readBridgeFrames('gemini', { candidates: [{ finishReason: 'STOP' }] }, { usageMetadata: { promptTokenCount: 3 } });
  assert.equal(events.at(-1).usage.inputTokens, 3);
});

test('Anthropic bridge keeps input and cache usage when message_delta only updates output', async () => {
  const [start, delta, stop] = await readBridgeFrames('anthropic',
    { type: 'message_start', message: { usage: { input_tokens: '3', cache_read_input_tokens: '4', cache_creation_input_tokens: '1', output_tokens: '1' } } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: '5', cache_read_input_tokens: -1 } },
    { type: 'message_stop' },
  );
  assert.equal(start.usage.outputTokens, 1);
  assert.equal(start.usage.inputTokens, 8);
  assert.deepEqual({ ...delta.usage, passthrough: undefined }, {
    inputTokens: 8, outputTokens: 5, cachedInputTokens: 4, cacheCreationInputTokens: 1, imageTokens: null, passthrough: undefined,
  });
  assert.equal(stop.usage, undefined);
});

test('OpenAI bridge keeps cumulative usage through a cache-only tail before DONE', async () => {
  const [initial, tail] = await readBridgeFrames('openai',
    { choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 3, image_tokens: 2 } } },
    { choices: [], usage: { completion_tokens: -1, total_tokens: -1, input_tokens_details: { cached_tokens: 4 } } },
    '[DONE]',
  );
  assert.equal(initial.usage.cachedInputTokens, 3);
  assert.deepEqual({ ...tail.usage, passthrough: undefined }, {
    inputTokens: 8, outputTokens: 5, totalTokens: 15, cachedInputTokens: 4,
    cacheCreationInputTokens: 0, reasoningTokens: 0, imageTokens: 2, passthrough: undefined,
  });
});

test('Responses bridge merges both usage locations before decoding the terminal event', async () => {
  const [progress, terminal] = await readBridgeFrames('responses',
    { type: 'response.in_progress', usage: { input_tokens: 8, input_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 }, output_tokens_details: { reasoning_tokens: 1 } } },
    { type: 'response.completed', usage: { output_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } }, response: { usage: { total_tokens: 15 } } },
  );
  assert.equal(progress.usage.outputTokens, 0);
  assert.equal(progress.usage.reasoningTokens, 1);
  assert.deepEqual({ ...terminal.usage, passthrough: undefined }, {
    inputTokens: 8, outputTokens: 5, candidatesTokens: 3, totalTokens: 15, cachedInputTokens: 4,
    cacheCreationInputTokens: 1, reasoningTokens: 2, imageTokens: null, passthrough: undefined,
  });
});

test('Gemini bridge recomputes changed totals and retains usage details across frames', async () => {
  const details = [{ modality: 'TEXT', tokenCount: 8 }];
  const [initial, changed, ignored, extrasOnly] = await readBridgeFrames('gemini',
    { usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, thoughtsTokenCount: 2, toolUsePromptTokenCount: 1, totalTokenCount: 15, promptTokensDetails: details } },
    { candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 0, promptTokenCount: -1 } },
    { usageMetadata: { totalTokenCount: 'invalid' } },
    { usageMetadata: { trafficType: 'ON_DEMAND' } },
  );
  assert.equal(initial.usage.totalTokens, 15);
  assert.equal(changed.usage.inputTokens, 8);
  assert.equal(changed.usage.outputTokens, 2);
  assert.equal(changed.usage.totalTokens, 11);
  assert.equal(ignored.usage, undefined);
  assert.equal(extrasOnly.usage.totalTokens, 11);
  assert.deepEqual(extrasOnly.usage.passthrough.gemini, { promptTokensDetails: details, trafficType: 'ON_DEMAND' });
});

test('bridge releases definitive terminal streams without waiting for another upstream read', async () => {
  const oversizedFrame = Buffer.alloc(40 * 1024 * 1024 + 1, 'x');
  oversizedFrame.write('data: ');
  for (const [format, terminal] of [
    ['anthropic', { type: 'message_stop' }],
    ['responses', { type: 'response.completed', response: { usage: { input_tokens: 3 } } }],
    ['responses', { type: 'response.incomplete', response: { usage: { input_tokens: 3 } } }],
    ['interactions', { event_type: 'interaction.completed', interaction: { status: 'completed' } }],
  ]) {
    const eventType = terminal.type || terminal.event_type;
    const terminalFrame = Buffer.from(`event: ${eventType}\ndata: ${JSON.stringify(terminal)}\n\n`);
    let cancellations = 0;
    const body = new ReadableStream({
      start(stream) { stream.enqueue(Buffer.concat([terminalFrame, oversizedFrame])); },
      pull() { assert.fail(`must not read past ${format} completion`); },
      cancel() { cancellations++; },
    }, { highWaterMark: 0 });
    const events = [];
    for await (const event of readUpstreamEvents({ body }, format)) events.push(event);
    assert.equal(events.length, 1, format);
    assert.equal(events[0].eventType, eventType);
    if (format === 'responses') assert.equal(events[0].usage.inputTokens, 3);
    assert.equal(cancellations, 1, format);
    assert.equal(body.locked, false, format);
  }

  const trailingTerminal = Buffer.from('\n\ndata: {"type":"message_stop"}\n\n');
  const response = new Response(Buffer.concat([oversizedFrame, trailingTerminal]));
  await assert.rejects(readUpstreamEvents(response, 'anthropic').next(), { code: 'upstream_sse_frame_too_large' });
  assert.equal(response.body.locked, false);
});

test('bridge propagates upstream failure events instead of accepting a later terminal marker', async () => {
  await assert.rejects(readBridgeFrames('responses', { type: 'response.failed', response: { error: { message: 'fixture failed' } } }, '[DONE]'), /fixture failed/);
  await assert.rejects(readBridgeFrames('anthropic', { type: 'error', message: 'fixture failed' }, { type: 'message_stop' }), /fixture failed/);
  await assert.rejects(readBridgeFrames('interactions', { event_type: 'interaction.completed', interaction: { status: 'failed' } }), { code: 'upstream_stream_error' });
});

test('bridge delivers preceding frames before a failure carried by a completion event', async () => {
  const wire = 'data: {"type":"response.in_progress"}\n\n'
    + 'event: response.completed\ndata: {"type":"response.completed","response":{"error":{"message":"fixture failed"}}}\n\n';
  const events = readUpstreamEvents(new Response(wire), 'responses');
  assert.equal((await events.next()).value.eventType, 'response.in_progress');
  await assert.rejects(events.next(), /fixture failed/);
});

test('bridge rejects a named failure even when its payload is a terminal marker', async () => {
  for (const event of ['error', 'response.failed']) {
    const wire = `event: ${event}\ndata: [DONE]\n\n`;
    await assert.rejects(readUpstreamEvents(new Response(wire), 'openai').next(), { code: 'upstream_stream_error' });
  }
});

test('upstream bridge aborts between frames in one chunk and releases the reader', async () => {
  const controller = new AbortController();
  const cancellation = new Error('fixture cancelled');
  const cleanup = [];
  const reader = {
    async read() {
      const value = Buffer.from('data: {"choices":[{"delta":{"content":"first"}}]}\n\ndata: [DONE]\n\n');
      return { value, done: false };
    },
    async cancel() {
      cleanup.push('cancel');
      throw new Error('fixture upstream already closed');
    },
    releaseLock() { cleanup.push('release'); },
  };
  const events = readUpstreamEvents({ body: { getReader: () => reader } }, 'openai', { signal: controller.signal });
  assert.equal((await events.next()).value.delta.blocks[0].text, 'first');
  controller.abort(cancellation);
  await assert.rejects(events.next(), error => error === cancellation);
  assert.deepEqual(cleanup, ['cancel', 'release']);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('upstream bridge wakes a pending read without waiting for upstream cancellation cleanup', { timeout: 1500 }, async () => {
  const controller = new AbortController();
  const cancellation = new Error('fixture cancelled mid-read');
  let startPull;
  const pulling = new Promise(resolve => { startPull = resolve; });
  let finishCancellation;
  const cleanup = new Promise(resolve => { finishCancellation = resolve; });
  const reasons = [];
  const body = new ReadableStream({
    pull() { startPull(); return cleanup; },
    cancel(reason) { reasons.push(reason); return cleanup; },
  }, { highWaterMark: 0 });
  try {
    const events = readUpstreamEvents({ body }, 'openai', { signal: controller.signal });
    const pending = events.next();
    await pulling;
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
    controller.abort(cancellation);
    await assert.rejects(pending, error => error === cancellation);
    assert.deepEqual(reasons, [cancellation]);
    assert.equal(body.locked, false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    finishCancellation();
  }
});

test('upstream bridge rejects a pre-aborted signal before acquiring a reader', async () => {
  const signal = AbortSignal.abort(new Error('fixture pre-aborted'));
  const reasons = [];
  const body = {
    getReader() { assert.fail('must not acquire an upstream reader'); },
    async cancel(reason) { reasons.push(reason); },
  };
  await assert.rejects(readUpstreamEvents({ body }, 'openai', { signal }).next(), error => error === signal.reason);
  assert.deepEqual(reasons, [signal.reason]);
});

test('upstream bridge releases the reader when its downstream startup fails', async () => {
  const failure = new Error('downstream startup failed');
  let cancellations = 0;
  const body = new ReadableStream({
    pull() { assert.fail('must not read before downstream startup'); },
    cancel() { cancellations++; },
  }, { highWaterMark: 0 });
  const events = readUpstreamEvents({ body }, 'gemini', {
    async onStart() { throw failure; },
  });
  await assert.rejects(events.next(), error => error === failure);
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);
});

test('upstream bridge cancellation during startup does not wait for upstream cleanup', { timeout: 1500 }, async () => {
  const controller = new AbortController();
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const reasons = [];
  const body = new ReadableStream({
    pull() { assert.fail('must not read after downstream cancellation'); },
    cancel(reason) { reasons.push(reason); return cleanup; },
  }, { highWaterMark: 0 });
  try {
    const events = readUpstreamEvents({ body }, 'gemini', {
      signal: controller.signal,
      async onStart() { controller.abort(); },
    });
    await assert.rejects(events.next(), error => error === controller.signal.reason);
    assert.deepEqual(reasons, [controller.signal.reason]);
    assert.equal(body.locked, false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    finishCleanup();
  }
});

test('upstream bridge aborts while waiting for cleanup after a terminal marker', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  let startCleanup;
  const cleaning = new Promise(resolve => { startCleanup = resolve; });
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const body = new ReadableStream({
    start(stream) { stream.enqueue(Buffer.from('data: [DONE]\n\n')); },
    cancel() { startCleanup(); return cleanup; },
  });
  try {
    const pending = readUpstreamEvents({ body }, 'openai', { signal: controller.signal }).next();
    await cleaning;
    controller.abort();
    await assert.rejects(pending, error => error === controller.signal.reason);
    assert.equal(body.locked, false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    finishCleanup();
  }
});

async function collect(dialect, events, options = {}) {
  let output = '';
  const writer = createStreamWriter(dialect, {
    model: 'test-model',
    id: 'id-1',
    alt: options.alt || 'sse',
    write: async (data) => { output += data; }
  });
  if (writer.start) await writer.start();
  for (const event of events) await writer.push(event);
  await writer.end({ finishReason: 'tool_calls', usage: { inputTokens: 3, outputTokens: 4, reasoningTokens: 1 } });
  return { output, writer };
}

function frames(output) {
  const parser = createSSEParser();
  return parser.push(output).concat(parser.end());
}

const events = [
  { delta: { blocks: [{ type: 'thinking', thinking: 'plan' }] } },
  { delta: { blocks: [{ type: 'text', text: 'hello' }] } },
  { delta: { blocks: [{ type: 'tool_call', id: 'c1', name: 'f', input: { x: 1 }, argumentsText: '{"x":1}' }] } }
];

test('OpenAI writer emits content, reasoning, tool calls, usage and [DONE]', async () => {
  const { output } = await collect('openai', events);
  assert.match(output, /"reasoning_content":"plan"/);
  assert.match(output, /"content":"hello"/);
  assert.match(output, /"tool_calls":\[\{"index":0,"id":"c1"/);
  assert.match(output, /"finish_reason":"tool_calls"/);
  assert.match(output, /"prompt_tokens":3/);
  assert.match(output, /data: \[DONE\]/);
});

test('bridge writers map canonical usage to each client dialect without changing explicit totals', async () => {
  const usage = { inputTokens: 8, outputTokens: 5, cachedInputTokens: 4, cacheCreationInputTokens: 1, reasoningTokens: 2 };
  async function terminalUsage(dialect, totalTokens) {
    let output = '';
    const writer = createStreamWriter(dialect, { write: async chunk => { output += chunk; } });
    await writer.end({ usage: { ...usage, totalTokens } });
    const payloads = frames(output).filter(frame => !frame.done).map(frame => JSON.parse(frame.data));
    return payloads.findLast(payload => payload.usage || payload.response?.usage);
  }

  assert.deepEqual((await terminalUsage('anthropic', 15)).usage, {
    input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 1,
  });
  for (const totalTokens of [undefined, 0, 15]) {
    const total = totalTokens ?? 13;
    assert.deepEqual((await terminalUsage('openai', totalTokens)).usage, {
      prompt_tokens: 8, completion_tokens: 5, total_tokens: total,
      prompt_tokens_details: { cached_tokens: 4, cache_creation_tokens: 1 }, completion_tokens_details: { reasoning_tokens: 2 },
    });
    assert.deepEqual((await terminalUsage('responses', totalTokens)).response.usage, {
      input_tokens: 8, output_tokens: 5, total_tokens: total,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 }, output_tokens_details: { reasoning_tokens: 2 },
    });
  }
});

test('OpenAI writer uses dense tool indices and appends only missing snapshot suffixes', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_text.delta', output_index: 0, delta: 'answer' },
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', id: 'item_first', call_id: 'first', name: 'one' } },
    { type: 'response.function_call_arguments.delta', output_index: 4, item_id: 'item_first', delta: '{"first":' },
    { type: 'response.output_item.added', output_index: 8, item: { type: 'function_call', id: 'item_second', call_id: 'second', name: 'two' } },
    { type: 'response.function_call_arguments.delta', output_index: 8, item_id: 'item_second', delta: '{"second":2}' },
    { type: 'response.output_item.done', output_index: 8, item: { type: 'function_call', arguments: '{"second":99}' } },
    { type: 'response.function_call_arguments.done', output_index: 4, item_id: 'item_first' },
    { type: 'response.function_call_arguments.done', output_index: 4, item_id: 'item_first', arguments: '{"first":1}' },
    { type: 'response.completed' });
  const { output } = await collect('openai', upstream);
  const calls = frames(output).filter(frame => !frame.done)
    .flatMap(frame => JSON.parse(frame.data).choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.filter(call => call.id).map(call => [call.index, call.id]), [[0, 'first'], [1, 'second']]);
  assert.deepEqual(calls.filter(call => call.function.arguments).map(call => [call.index, call.function.arguments]), [
    [0, '{"first":'], [1, '{"second":2}'], [0, '1}'],
  ]);
});

test('OpenAI writer preserves tool input carried only in an Interactions step start', async () => {
  const upstream = await readBridgeFrames('interactions',
    { event_type: 'step.start', index: 2, step: { type: 'function_call', id: 'call', name: 'lookup', arguments: { city: '上海' } } },
    { event_type: 'step.stop', index: 2 },
    { event_type: 'interaction.completed', interaction: { status: 'requires_action' } });
  const { output } = await collect('openai', upstream);
  assert.match(output, /"arguments":"\{\\"city\\":\\"上海\\"\}"/);
});

test('Responses argument frames without output indices resolve by item ID, not call ID or slot zero', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'item_first', call_id: 'item_second', name: 'one' } },
    { type: 'response.function_call_arguments.delta', item_id: 'item_second', delta: '{"second":' },
    { type: 'response.output_item.added', item: { type: 'function_call', id: 'item_second', call_id: 'second', name: 'two' } },
    { type: 'response.function_call_arguments.delta', item_id: 'item_first', delta: '{"first":1}' },
    { type: 'response.function_call_arguments.done', item_id: 'item_second', arguments: '{"second":2}' },
    { type: 'response.completed' });
  const { output } = await collect('openai', upstream);
  const calls = frames(output).filter(frame => !frame.done)
    .flatMap(frame => JSON.parse(frame.data).choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.filter(call => call.id).map(call => call.id), ['item_second', 'second']);
  assert.deepEqual(calls.filter(call => call.function.arguments).map(call => [call.index, call.function.arguments]), [
    [1, '{"second":'], [0, '{"first":1}'], [1, '2}'],
  ]);
});

test('an early Responses completion waits for its tool metadata before emitting arguments', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.function_call_arguments.done', item_id: 'item_first', arguments: '{"first":1}' },
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', id: 'item_first', call_id: 'first', name: 'one' } },
    { type: 'response.function_call_arguments.delta', item_id: 'item_second', delta: '{"second":' },
    { type: 'response.function_call_arguments.done', item_id: 'item_second', arguments: '{"second":2}' },
    { type: 'response.output_item.added', output_index: 8, item: { type: 'function_call', id: 'item_second', call_id: 'second', name: 'two' } },
    { type: 'response.output_item.done', output_index: 8, item: { type: 'function_call', id: 'item_second', arguments: '{"second":2}' } },
    { type: 'response.completed' });
  for (const dialect of ['openai', 'responses', 'anthropic', 'interactions', 'gemini']) {
    let output = '';
    const writer = createStreamWriter(dialect, { alt: 'sse', write: async chunk => { output += chunk; } });
    await writer.push(upstream[0]);
    assert.doesNotMatch(output, /"one"|"two"|\\"first\\"|\\"second\\"/, dialect);
    await writer.push(upstream[1]);
    assert.match(output, /"one"[\s\S]+(?:\\"first\\"|"first"):1/, dialect);
    for (const event of upstream.slice(2, 4)) await writer.push(event);
    assert.doesNotMatch(output, /"two"|\\"second\\"/, dialect);
    await writer.push(upstream[4]);
    const completed = output;
    await writer.push(upstream[5]);
    assert.equal(output, completed, dialect);
    assert.match(output, /"two"[\s\S]+(?:\\"second\\"|"second"):2|"two"[\s\S]+"arguments":"2}"/, dialect);
  }
});

test('OpenAI writer allocates an index only when the tool first appears on the wire', async () => {
  const blocks = [
    { type: 'tool_call_delta', index: 4, argumentsText: '{"key":' },
    { type: 'tool_call', index: 8, id: 'visible', name: 'lookup', input: {} },
    { type: 'tool_call', index: 4, id: 'late', name: 'lookup', streamDelta: true, argumentsText: '1}' },
  ];
  const { output } = await collect('openai', [{ delta: { blocks } }]);
  const calls = frames(output).filter(frame => !frame.done)
    .flatMap(frame => JSON.parse(frame.data).choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.filter(call => call.id).map(call => [call.index, call.id]), [[0, 'visible'], [1, 'late']]);
  assert.deepEqual(calls.filter(call => call.function.arguments).map(call => [call.index, call.function.arguments]), [
    [0, '{}'], [1, '{"key":1}'],
  ]);
});

test('Responses terminal snapshot restores tools with missing starts without replaying completed calls', async () => {
  const first = { type: 'function_call', id: 'item_first', call_id: 'first', name: 'one', arguments: '{"first":1}' };
  const second = { type: 'function_call', id: 'item_second', call_id: 'second', name: 'two', arguments: '{"second":2}' };
  const third = { type: 'function_call', id: 'item_third', call_id: 'third', name: 'three', arguments: '{"third":3}' };
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_text.delta', output_index: 0, delta: 'answer' },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: first.id, delta: '{"first":' },
    { type: 'response.output_item.added', output_index: 2, item: { ...second, arguments: '' } },
    { type: 'response.output_item.done', output_index: 2, item: second },
    { type: 'response.completed', response: { output: [{ type: 'message' }, first, second, third] } });
  const { output } = await collect('gemini', upstream);
  const parts = frames(output).flatMap(frame => JSON.parse(frame.data).candidates[0].content.parts);
  assert.deepEqual(parts.map(part => part.text ?? part.functionCall), [
    'answer',
    { id: 'first', name: 'one', args: { first: 1 } },
    { id: 'second', name: 'two', args: { second: 2 } },
    { id: 'third', name: 'three', args: { third: 3 } },
  ]);
});

test('Responses incomplete snapshots only finalize tool items marked completed', async () => {
  const [terminal] = await readBridgeFrames('responses', {
    type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, output: [
      { type: 'function_call', status: 'incomplete', arguments: '{"partial":' },
      { type: 'function_call', arguments: '{}' },
      { type: 'function_call', status: 'completed', arguments: '{"valid":1}' },
    ] },
  });
  assert.equal(terminal.finishReason, 'length');
  assert.deepEqual(terminal.completedTools, [{ index: 2, argumentsText: '{"valid":1}' }]);
});

test('Responses output item completion can supply the first tool metadata', async () => {
  const item = { type: 'function_call', id: 'item_lookup', call_id: 'call_lookup', name: 'lookup', arguments: '{"key":1}' };
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { output: [item] } });
  const { output } = await collect('openai', upstream);
  const calls = frames(output).filter(frame => !frame.done)
    .flatMap(frame => JSON.parse(frame.data).choices[0].delta.tool_calls || []);
  assert.deepEqual(calls.map(call => [call.id, call.function.arguments]), [['call_lookup', ''], [undefined, '{"key":1}']]);
});

test('writer push applies blocks before completing tools in the same event', async () => {
  let output = '';
  const writer = createStreamWriter('gemini', { alt: 'sse', write: async chunk => { output += chunk; } });
  await writer.push({
    delta: { blocks: [{ type: 'tool_call', index: 3, id: 'call', name: 'lookup', streamDelta: true }] },
    completedTools: [{ index: 3, argumentsText: '{"key":1}' }],
  });
  const [frame] = frames(output);
  assert.deepEqual(JSON.parse(frame.data).candidates[0].content.parts, [
    { functionCall: { id: 'call', name: 'lookup', args: { key: 1 } } },
  ]);
});

test('Anthropic writer emits a complete message lifecycle', async () => {
  const { output } = await collect('anthropic', events);
  const names = frames(output).map(frame => frame.event);
  assert.equal(names[0], 'message_start');
  assert.ok(names.includes('content_block_start'));
  assert.ok(names.includes('content_block_delta'));
  assert.ok(names.includes('content_block_stop'));
  assert.equal(names.at(-2), 'message_delta');
  assert.equal(names.at(-1), 'message_stop');
  assert.match(output, /"type":"tool_use"/);
  assert.match(output, /"stop_reason":"tool_use"/);
});

test('Responses writer emits lifecycle, sequence numbers and tool items', async () => {
  const { output } = await collect('responses', events);
  const names = frames(output).map(frame => frame.event);
  assert.equal(names[0], 'response.created');
  assert.ok(names.includes('response.output_item.added'));
  assert.ok(names.includes('response.output_text.delta'));
  assert.ok(names.includes('response.function_call_arguments.delta'));
  assert.equal(names.at(-1), 'response.completed');
  const sequences = frames(output).map(frame => JSON.parse(frame.data).sequence_number);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
});

test('Responses writer preserves tool identities and output order across interleaved frames', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', id: 'item_first', call_id: 'call_first', name: 'one' } },
    { type: 'response.function_call_arguments.delta', output_index: 4, item_id: 'item_first', delta: '{"first":' },
    { type: 'response.output_text.delta', delta: 'mid' },
    { type: 'response.output_item.added', output_index: 8, item: { type: 'function_call', id: 'item_second', call_id: 'call_second', name: 'two' } },
    { type: 'response.function_call_arguments.delta', output_index: 8, item_id: 'item_second', delta: '{"second":' },
    { type: 'response.output_text.delta', delta: 'ta' },
    { type: 'response.function_call_arguments.delta', output_index: 4, item_id: 'item_first', delta: '1}' },
    { type: 'response.function_call_arguments.done', output_index: 8, item_id: 'item_second', arguments: '{"second":2}' },
    { type: 'response.output_item.done', output_index: 8, item: { type: 'function_call', arguments: '{"second":2}' } },
    { type: 'response.output_text.delta', delta: 'il' },
    { type: 'response.completed' });
  const { output } = await collect('responses', upstream);
  const events = frames(output).map(frame => JSON.parse(frame.data));
  const added = events.filter(event => event.type === 'response.output_item.added');
  assert.deepEqual(added.map(event => [event.output_index, event.item.type, event.item.call_id]), [
    [0, 'function_call', 'call_first'], [1, 'message', undefined], [2, 'function_call', 'call_second'], [3, 'message', undefined],
  ]);
  const deltas = events.filter(event => event.type === 'response.function_call_arguments.delta');
  assert.deepEqual(deltas.map(event => [event.output_index, event.item_id, event.delta]), [
    [0, 'item_first', '{"first":'], [2, 'item_second', '{"second":'], [0, 'item_first', '1}'], [2, 'item_second', '2}'],
  ]);
  const done = events.filter(event => event.type === 'response.output_item.done');
  const final = events.at(-1).response;
  assert.deepEqual(done.map(event => event.output_index), [1, 2, 3, 0]);
  assert.deepEqual(final.output, added.map(event => done.find(item => item.output_index === event.output_index).item));
  assert.deepEqual(final.output.map(item => item.arguments), ['{"first":1}', undefined, '{"second":2}', undefined]);
  assert.equal(final.output_text, 'midtail');
});

test('Responses writer emits empty tool arguments consistently when upstream has no fragments', async () => {
  const upstream = await readBridgeFrames('anthropic',
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'call_empty', name: 'lookup', input: {} } },
    { type: 'content_block_stop', index: 3 }, { type: 'message_stop' });
  const { output } = await collect('responses', upstream);
  const events = frames(output).map(frame => JSON.parse(frame.data));
  assert.deepEqual(events.filter(event => event.type === 'response.function_call_arguments.delta').map(event => event.delta), ['{}']);
  assert.equal(events.find(event => event.type === 'response.function_call_arguments.done').arguments, '{}');
  assert.equal(events.at(-1).response.output[0].arguments, '{}');
});

test('Responses writer falls back to Interactions start input only when no argument fragments arrive', async () => {
  const upstream = await readBridgeFrames('interactions',
    { event_type: 'step.start', index: 3, step: { type: 'function_call', id: 'first', name: 'lookup', arguments: { city: '上海' } } },
    { event_type: 'step.start', index: 4, step: { type: 'function_call', id: 'second', name: 'lookup', arguments: '{"city":"北京"}' } },
    { event_type: 'step.start', index: 5, step: { type: 'function_call', id: 'third', name: 'lookup', arguments: { city: 'unused' } } },
    { event_type: 'step.delta', index: 5, delta: { type: 'arguments_delta', arguments: '{"city":"广州"}' } },
    { event_type: 'step.stop', index: 3 },
    { event_type: 'step.stop', index: 4 },
    { event_type: 'interaction.completed', interaction: { status: 'requires_action' } });
  const { output } = await collect('responses', upstream);
  const events = frames(output).map(frame => JSON.parse(frame.data));
  const expected = ['{"city":"上海"}', '{"city":"北京"}', '{"city":"广州"}'];
  const deltas = events.filter(event => event.type === 'response.function_call_arguments.delta');
  assert.deepEqual(expected.map((_, index) => deltas.filter(delta => delta.output_index === index).map(delta => delta.delta).join('')), expected);
  assert.deepEqual(events.filter(event => event.type === 'response.function_call_arguments.done').map(event => event.arguments), expected);
  assert.deepEqual(events.at(-1).response.output.map(item => item.arguments), expected);
});

test('Gemini writer emits data-only chunks without [DONE]', async () => {
  const { output } = await collect('gemini', events);
  const parsed = frames(output);
  assert.ok(parsed.length >= 3);
  assert.equal(parsed[0].event, 'message');
  assert.equal(parsed[0].data.startsWith('{'), true);
  const last = JSON.parse(parsed.at(-1).data);
  assert.equal(last.candidates[0].finishReason, 'STOP');
  assert.equal(last.usageMetadata.promptTokenCount, 3);
  assert.doesNotMatch(output, /\[DONE\]/);
});

test('Gemini writer supports the JSON array streaming alt', async () => {
  const { output } = await collect('gemini', events, { alt: 'json' });
  assert.match(output, /^\[/);
  assert.match(output, /\]$/);
  const array = JSON.parse(output);
  assert.ok(array.length >= 3);
  assert.equal(array.at(-1).candidates[0].finishReason, 'STOP');
});

test('Gemini writer releases complete calls in order before Responses output item completion', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_text.delta', delta: 'before' },
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', id: 'item_first', call_id: 'first', name: 'one' } },
    { type: 'response.function_call_arguments.delta', output_index: 4, item_id: 'item_first', delta: '{"first":' },
    { type: 'response.output_text.delta', delta: 'between' },
    { type: 'response.output_item.added', output_index: 8, item: { type: 'function_call', id: 'item_second', call_id: 'second', name: 'two' } },
    { type: 'response.function_call_arguments.delta', output_index: 8, item_id: 'item_second', delta: '{"second":2}' },
    { type: 'response.output_item.done', output_index: 8, item: { type: 'function_call', arguments: '{"second":2}' } },
    { type: 'response.function_call_arguments.done', output_index: 4, item_id: 'item_first', arguments: '{"first":1}' },
    { type: 'response.output_item.done', output_index: 4, item: { type: 'function_call', arguments: '{"first":1}' } },
    { type: 'response.completed' });
  for (const alt of ['sse', 'json']) {
    let output = '';
    const writer = createStreamWriter('gemini', { alt, write: async chunk => { output += chunk; } });
    for (const [index, event] of upstream.slice(0, -1).entries()) {
      await writer.push(event);
      if (index === 6) assert.doesNotMatch(output, /"functionCall"|"text":"between"/);
      if (index === 7) assert.match(output, /"text":"before"[\s\S]+"id":"first"[\s\S]+"text":"between"[\s\S]+"id":"second"/);
    }
    await writer.end(upstream.at(-1));
    const chunks = alt === 'json' ? JSON.parse(output) : frames(output).map(frame => JSON.parse(frame.data));
    const parts = chunks.flatMap(chunk => chunk.candidates[0].content.parts);
    assert.deepEqual(parts.map(part => part.text ?? part.functionCall), [
      'before', { id: 'first', name: 'one', args: { first: 1 } }, 'between', { id: 'second', name: 'two', args: { second: 2 } },
    ]);
  }
});

test('Gemini writer resolves distinct unindexed tools by ID and falls back at stream end', async () => {
  const blocks = [
    { type: 'tool_call', id: 'first', name: 'one', signature: 'thought-proof', streamDelta: true, argumentsText: '{"first":' },
    { type: 'tool_call', id: 'second', name: 'two', streamDelta: true, argumentsText: '{"second":' },
    { type: 'tool_call_delta', id: 'first', argumentsText: '1}' },
    { type: 'tool_call_delta', id: 'second', argumentsText: '2}' },
  ];
  const { output } = await collect('gemini', [{ delta: { blocks } }]);
  const parts = frames(output).flatMap(frame => JSON.parse(frame.data).candidates[0].content.parts);
  assert.deepEqual(parts.map(part => part.functionCall), [{ id: 'first', name: 'one', args: { first: 1 } }, { id: 'second', name: 'two', args: { second: 2 } }]);
  assert.equal(parts[0].thoughtSignature, 'thought-proof');
});

test('Interactions writer emits the documented step event sequence', async () => {
  const { output, writer } = await collect('interactions', events);
  const names = frames(output).map(frame => frame.event);
  assert.equal(names[0], 'interaction.created');
  assert.equal(names[1], 'interaction.status_update');
  assert.ok(names.includes('step.start'));
  assert.ok(names.includes('step.delta'));
  assert.ok(names.includes('step.stop'));
  assert.equal(names.at(-2), 'interaction.completed');
  assert.equal(names.at(-1), 'done');
  const completed = frames(output).find(frame => frame.event === 'interaction.completed');
  assert.equal(JSON.parse(completed.data).interaction.status, 'requires_action');
  const steps = writer.getSteps();
  assert.equal(steps.some(step => step.type === 'thought'), true);
  assert.equal(steps.some(step => step.type === 'model_output'), true);
  assert.equal(steps.some(step => step.type === 'function_call'), true);
});

test('Interactions writer can record history without serializing SSE payloads', async () => {
  const metadata = { toJSON() { assert.fail('history recording must not serialize content'); } };
  const writer = createStreamWriter('interactions');
  await writer.start();
  await writer.push({ delta: { blocks: [{ type: 'text', text: 'answer', passthrough: { interactions: { metadata } } }] } });
  await writer.end();
  assert.deepEqual(writer.getSteps(), [{ type: 'model_output', content: [{ type: 'text', text: 'answer', metadata }] }]);
});

test('Interactions bridge keeps interleaved function steps separate in SSE and history', async () => {
  const upstream = await readBridgeFrames('interactions',
    { event_type: 'step.start', index: 4, step: { type: 'function_call', id: 'first', name: 'one' } },
    { event_type: 'step.delta', index: 4, delta: { type: 'arguments_delta', arguments: '{"first":' } },
    { event_type: 'step.start', index: 8, step: { type: 'function_call', id: 'second', name: 'two' } },
    { event_type: 'step.delta', index: 8, delta: { type: 'arguments_delta', arguments: '{"second":2}' } },
    { event_type: 'step.stop', index: 8 },
    { event_type: 'step.delta', index: 9, delta: { type: 'text', text: 'tail' } },
    { event_type: 'step.delta', index: 4, delta: { type: 'arguments_delta', arguments: '1}' } },
    { event_type: 'step.stop', index: 4 },
    { event_type: 'interaction.completed', interaction: { status: 'requires_action' } });
  const { output, writer } = await collect('interactions', upstream);
  const events = frames(output).filter(frame => !frame.done).map(frame => JSON.parse(frame.data));
  assert.deepEqual(events.filter(event => event.event_type === 'step.start').map(event => [event.index, event.step.type, event.step.id]), [
    [0, 'function_call', 'first'], [1, 'function_call', 'second'], [2, 'model_output', undefined],
  ]);
  assert.deepEqual(events.filter(event => event.delta?.type === 'arguments_delta').map(event => [event.index, event.delta.arguments]), [
    [1, '{"second":2}'], [0, '{"first":1}'],
  ]);
  assert.deepEqual(events.filter(event => event.event_type === 'step.stop').map(event => event.index), [1, 0, 2]);
  assert.deepEqual(writer.getSteps().map(step => step.arguments ?? step.content[0].text), [{ first: 1 }, { second: 2 }, 'tail']);
});

test('stream writers flush partial tool argument deltas', async () => {
  const deltas = [
    { delta: { blocks: [{ type: 'tool_call', id: 'c9', name: 'fn', argumentsText: '{"a":', streamDelta: true }] } },
    { delta: { blocks: [{ type: 'tool_call', index: 0, argumentsText: '1}', streamDelta: true }] } }
  ];
  const { output } = await collect('openai', deltas);
  const args = frames(output)
    .filter(frame => frame.data.startsWith('{'))
    .map(frame => JSON.parse(frame.data))
    .flatMap(chunk => chunk.choices?.[0]?.delta?.tool_calls || [])
    .filter(call => call.function?.arguments)
    .map(call => call.function.arguments)
    .join('');
  assert.equal(args, '{"a":1}');
});

test('OpenAI and Anthropic writers keep an unindexed tool distinct from an explicit index and resolve later fragments by ID', async () => {
  const deltas = [
    { type: 'tool_call', index: 0, id: 'first', name: 'one', argumentsText: '{"first":true}' },
    { type: 'tool_call', id: 'second', name: 'two', argumentsText: '{"second":', streamDelta: true },
    { type: 'tool_call_delta', id: 'second', argumentsText: 'true}' },
  ].map(block => ({ delta: { blocks: [block] } }));
  const openai = await collect('openai', deltas);
  const calls = frames(openai.output).filter(frame => !frame.done)
    .flatMap(frame => JSON.parse(frame.data).choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.filter(call => call.id).map(call => [call.index, call.id]), [[0, 'first'], [1, 'second']]);
  assert.deepEqual([0, 1].map(index => calls.filter(call => call.index === index).map(call => call.function.arguments).join('')),
    ['{"first":true}', '{"second":true}']);

  const anthropic = await collect('anthropic', deltas);
  const events = frames(anthropic.output).map(frame => JSON.parse(frame.data));
  const starts = events.filter(event => event.content_block?.type === 'tool_use');
  assert.deepEqual(starts.map(event => event.content_block.id), ['first', 'second']);
  assert.deepEqual(starts.map(start => events.filter(event => event.index === start.index && event.delta?.type === 'input_json_delta')
    .map(event => event.delta.partial_json).join('')), ['{"first":true}', '{"second":true}']);
});

test('OpenAI writer separates earlier unindexed tools from later explicit indices', async () => {
  const blocks = [
    { type: 'tool_call', id: 'first', name: 'one', argumentsText: '{"first":', streamDelta: true },
    { type: 'tool_call', index: 0, id: 'second', name: 'two', argumentsText: '{"second":', streamDelta: true },
    { type: 'tool_call_delta', id: 'first', index: 4, argumentsText: '1' },
    { type: 'tool_call_delta', index: 0, argumentsText: '2}' },
  ];
  const { output } = await collect('openai', [{ delta: { blocks }, completedTools: [{ index: 4, argumentsText: '{"first":1}' }] }]);
  const calls = frames(output).filter(frame => !frame.done)
    .flatMap(frame => JSON.parse(frame.data).choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.filter(call => call.id).map(call => call.id), ['first', 'second']);
  assert.deepEqual([0, 1].map(index => calls.filter(call => call.index === index).map(call => call.function.arguments).join('')),
    ['{"first":1}', '{"second":2}']);
});

test('Anthropic writer serializes interleaved tool fragments into the original tool blocks', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', id: 'item_first', call_id: 'first', name: 'one' } },
    { type: 'response.function_call_arguments.delta', output_index: 4, item_id: 'item_first', delta: '{"first":' },
    { type: 'response.output_item.added', output_index: 8, item: { type: 'function_call', id: 'item_second', call_id: 'second', name: 'two' } },
    { type: 'response.function_call_arguments.delta', output_index: 8, item_id: 'item_second', delta: '{"second":' },
    { type: 'response.output_text.delta', delta: 'tail' },
    { type: 'response.function_call_arguments.delta', output_index: 4, item_id: 'item_first', delta: '1}' },
    { type: 'response.function_call_arguments.delta', output_index: 8, item_id: 'item_second', delta: '2}' },
    { type: 'response.completed' });
  const { output } = await collect('anthropic', upstream);
  const blocks = frames(output).map(frame => JSON.parse(frame.data)).filter(event => event.type.startsWith('content_block_'));
  assert.deepEqual(blocks.map(event => [event.type, event.index, event.content_block?.id ?? event.delta?.partial_json ?? event.delta?.text]), [
    ['content_block_start', 0, 'first'], ['content_block_delta', 0, '{"first":1}'], ['content_block_stop', 0, undefined],
    ['content_block_start', 1, 'second'], ['content_block_delta', 1, '{"second":2}'], ['content_block_stop', 1, undefined],
    ['content_block_start', 2, undefined], ['content_block_delta', 2, 'tail'], ['content_block_stop', 2, undefined],
  ]);
});

test('Anthropic stream codec keeps tool start indexes and does not prefix partial JSON with an empty object', async () => {
  const upstream = await readBridgeFrames('anthropic',
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'call', name: 'lookup', input: {} } },
    { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"key":1}' } },
    { type: 'content_block_stop', index: 3 }, { type: 'message_stop' });
  const { output } = await collect('anthropic', upstream);
  const blocks = frames(output).map(frame => JSON.parse(frame.data)).filter(event => event.type.startsWith('content_block_'));
  assert.deepEqual(blocks.map(event => [event.type, event.index, event.content_block?.id ?? event.delta?.partial_json]), [
    ['content_block_start', 0, 'call'], ['content_block_delta', 0, '{"key":1}'], ['content_block_stop', 0, undefined],
  ]);
});

test('Anthropic writer drains completed tools in queue order before message completion', async () => {
  const upstream = await readBridgeFrames('responses',
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', call_id: 'first', name: 'one' } },
    { type: 'response.output_item.added', output_index: 8, item: { type: 'function_call', call_id: 'second', name: 'two' } },
    { type: 'response.output_text.delta', delta: 'tail' },
    { type: 'response.output_item.done', output_index: 8, item: { type: 'function_call', arguments: '{"second":2}' } },
    { type: 'response.output_item.done', output_index: 4, item: { type: 'function_call', arguments: '{"first":1}' } },
    { type: 'response.completed' });
  let wire = '';
  const writer = createStreamWriter('anthropic', { write: async chunk => { wire += chunk; } });
  for (const event of upstream.slice(0, 4)) await writer.push(event);
  assert.equal(wire, '');
  await writer.push(upstream[4]);
  assert.match(wire, /"id":"first"[\s\S]+"id":"second"[\s\S]+"text":"tail"/);
  assert.doesNotMatch(wire, /message_stop/);
  const args = frames(wire).map(frame => JSON.parse(frame.data).delta?.partial_json).filter(Boolean);
  assert.deepEqual(args, ['{"first":1}', '{"second":2}']);
  await writer.end();
  assert.equal(frames(wire).filter(frame => frame.event === 'content_block_start').length, 3);
});

test('OpenAI writer renders model media as a text placeholder', async () => {
  const { output } = await collect('openai', [
    { delta: { blocks: [{ type: 'media', mediaType: 'image', mimeType: 'image/png', data: 'AAAA' }] } }
  ]);
  assert.match(output, /media omitted: image\/png, 3 bytes/);
  assert.doesNotMatch(output, /image_url/);
});

test('Responses writer renders model media as output_text', async () => {
  const { output } = await collect('responses', [
    { delta: { blocks: [{ type: 'media', mediaType: 'image', mimeType: 'image/png', data: 'AAAA' }] } }
  ]);
  const events = frames(output).map(frame => JSON.parse(frame.data));
  const delta = events.find(event => event.type === 'response.output_text.delta');
  assert.match(delta.delta, /media omitted: image\/png, 3 bytes/);
  assert.equal(events.at(-1).response.output_text, delta.delta);
  assert.doesNotMatch(output, /input_image/);
});
