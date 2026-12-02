'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const protocol = require('..');
const transforms = require('../../providers/transforms');
const { parseDataUri, toDataUri } = require('../helpers');

const openaiToAnthropic = transforms.getTransform('openai', 'anthropic');
const anthropicToOpenai = transforms.getTransform('anthropic', 'openai');

test('responses lite additional_tools round-trip in the input', () => {
  const responses = protocol.codecs.responses;
  const request = {
    model: 'gpt-6-luna',
    input: [
      { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec', description: 'Run code' }] }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }
    ]
  };
  const encoded = responses.encodeRequest(responses.decodeRequest(request));
  assert.equal(encoded.input[0].type, 'additional_tools');
  assert.equal(encoded.input[0].tools[0].tools[0].name, 'exec');
  assert.equal(encoded.input[1].type, 'message');
  assert.equal(encoded.input[1].content[0].text, 'hi');
  assert.equal(encoded.tools, undefined);
});

test('simple request crosses the canonical IR', () => {
  const result = openaiToAnthropic.request({ model: 'm', messages: [{ role: 'user', content: 'hello' }], max_completion_tokens: 128, temperature: 0.2 });
  assert.equal(result.messages[0].content[0].text, 'hello');
  assert.equal(result.max_tokens, 128);
  assert.equal(result.temperature, 0.2);
});

test('system and developer messages degrade to Anthropic system', () => {
  const result = openaiToAnthropic.request({ model: 'm', messages: [{ role: 'system', content: 'one' }, { role: 'developer', content: 'two' }, { role: 'user', content: 'go' }] });
  assert.deepEqual(result.system, [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]);
  assert.equal(result.messages.length, 1);
});

test('tools and tool results preserve semantic content', () => {
  const request = openaiToAnthropic.request({
    model: 'm',
    messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"SZ"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' }
    ],
    tools: [{ type: 'function', function: { name: 'weather', description: 'weather', parameters: { type: 'object' } } }]
  });
  assert.equal(request.messages[0].content[0].type, 'tool_use');
  assert.deepEqual(request.messages[0].content[0].input, { city: 'SZ' });
  assert.equal(request.messages[1].content[0].type, 'tool_result');
  assert.equal(request.tools[0].name, 'weather');
});

test('thinking and reasoning survive response conversion', () => {
  const openai = openaiToAnthropic.response({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'answer' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3 } });
  assert.equal(openai.choices[0].message.reasoning_content, 'private');
  assert.equal(openai.choices[0].message.content, 'answer');
});

test('stream text, tool and usage events convert without null', () => {
  const text = openaiToAnthropic.stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } });
  assert.equal(text.choices[0].delta.content, 'hi');
  const tool = openaiToAnthropic.stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'c', name: 'fn', input: {} } });
  assert.equal(tool.choices[0].delta.tool_calls[0].function.name, 'fn');
  const usage = openaiToAnthropic.stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } });
  assert.equal(usage.usage.completion_tokens, 4);
});

test('images and cache control are represented in IR', () => {
  const ir = protocol.codecs.anthropic.decodeRequest({ model: 'm', system: [{ type: 'text', text: 'cached', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' }, cache_control: { type: 'ephemeral' } }] }] });
  assert.equal(ir.messages[0].blocks[0].cacheControl.type, 'ephemeral');
  assert.equal(ir.messages[1].blocks[0].type, 'image');
});

test('unknown fields pass through only when encoding the same dialect', () => {
  const source = { model: 'm', messages: [{ role: 'user', content: 'hello', vendor_message: 1 }], vendor_top: { enabled: true } };
  const ir = protocol.codecs.openai.decodeRequest(source);
  const roundTrip = protocol.codecs.openai.encodeRequest(ir);
  assert.deepEqual(roundTrip.vendor_top, { enabled: true });
  assert.equal(roundTrip.messages[0].vendor_message, 1);
  const anthropic = protocol.codecs.anthropic.encodeRequest(ir);
  assert.equal(anthropic.vendor_top, undefined);
});

test('Anthropic request round-trip preserves safeguards and future top-level fields', () => {
  const source = {
    model: 'm', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }],
    safeguards: [{ type: 'dangerous_tool_use', classifier_context: { opaque: [1, 'x'] } }],
    vendor_extension: { enabled: true },
  };
  const roundTrip = protocol.codecs.anthropic.encodeRequest(protocol.codecs.anthropic.decodeRequest(source));
  assert.deepEqual(roundTrip.safeguards, source.safeguards);
  assert.deepEqual(roundTrip.vendor_extension, { enabled: true });
});

test('Anthropic message_delta round-trip preserves safeguard_results', () => {
  const safeguardResults = [{ type: 'dangerous_tool_use', status: { type: 'available', tool_uses: { toolu_1: { type: 'evaluated', outcome: 'not_flagged' } } } }];
  const event = { type: 'message_delta', delta: { stop_reason: 'end_turn', safeguard_results: safeguardResults }, usage: { output_tokens: 3 } };
  const roundTrip = protocol.codecs.anthropic.encodeStreamEvent(protocol.codecs.anthropic.decodeStreamEvent(event));
  assert.deepEqual(roundTrip.delta.safeguard_results, safeguardResults);
  assert.equal(roundTrip.delta.stop_reason, 'stop');
  assert.equal(roundTrip.usage.output_tokens, 3);
});

test('Responses codec handles input, output and stream deltas', () => {
  assert.equal(transforms.detectResponseFormat({ output: [] }), 'responses');
  const bridge = transforms.getTransform('responses', 'anthropic');
  assert.equal(bridge.capability.status, protocol.Capability.DEGRADE);
  const request = bridge.request({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], max_output_tokens: 12, vendor_flag: true });
  assert.equal(request.messages[0].content[0].text, 'hi');
  assert.equal(request.max_tokens, 12);
  const response = protocol.codecs.responses.decodeResponse({ id: 'r1', model: 'm', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], status: 'completed', usage: { input_tokens: 2, output_tokens: 1 } });
  assert.equal(response.message.blocks[0].text, 'ok');
  assert.equal(response.usage.inputTokens, 2);
  assert.equal(protocol.codecs.responses.decodeStreamEvent({ type: 'response.output_text.delta', delta: 'x', item_id: 'i' }).delta.blocks[0].text, 'x');
  assert.equal(transforms.hasTransform('responses', 'anthropic'), true);
});

test('Responses usage decodes legacy aliases and restores standard token details', () => {
  const { decodeResponse, encodeResponse } = protocol.codecs.responses;
  const decoded = decodeResponse({ usage: {
    input_tokens: 8, output_tokens: 5, total_tokens: 0,
    cached_tokens: 4, cache_creation_input_tokens: 1,
    output_tokens_details: { reasoning_tokens: 2 }, vendor_usage: 'keep',
  } });
  assert.equal(decoded.usage.cacheCreationInputTokens, 1);
  assert.deepEqual(encodeResponse(decoded).usage, {
    input_tokens: 8, output_tokens: 5, total_tokens: 0,
    input_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 },
    output_tokens_details: { reasoning_tokens: 2 }, vendor_usage: 'keep',
  });
  const { usage } = decodeResponse({ usage: {
    cached_tokens: 0, cache_creation_input_tokens: 0, input_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 },
  } });
  assert.equal(usage.cachedInputTokens, 0);
  assert.equal(usage.cacheCreationInputTokens, 0);
});

test('Chat and Responses codecs preserve cache writes when converting either way', () => {
  const { openai, responses } = protocol.codecs;
  const response = responses.decodeResponse({ usage: {
    input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
  } });
  const chat = openai.encodeResponse(response);
  assert.deepEqual(chat.usage.prompt_tokens_details, { cached_tokens: 3, cache_creation_tokens: 2 });
  assert.deepEqual(responses.encodeResponse(openai.decodeResponse(chat)).usage.input_tokens_details, {
    cached_tokens: 3, cache_write_tokens: 2,
  });
});

test('Responses stream round trips preserve completion frames alongside tool recovery data', () => {
  const { decodeStreamEvent, encodeStreamEvent } = protocol.codecs.responses;
  const item = { type: 'function_call', id: 'item_lookup', call_id: 'call_lookup', name: 'lookup', arguments: '{"key":1}', status: 'completed' };
  const snapshots = [
    { type: 'response.function_call_arguments.done', item_id: item.id, output_index: 4, arguments: item.arguments },
    { type: 'response.output_item.done', output_index: 4, item },
    { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [item], usage: { input_tokens: 1 } } },
    { type: 'response.incomplete', response: { id: 'resp', status: 'incomplete', output: [item], incomplete_details: { reason: 'max_output_tokens' } } },
    { type: 'response.failed', response: { id: 'resp', status: 'failed', error: { message: 'fixture' } } },
  ];
  for (const [sequence, snapshot] of snapshots.entries()) {
    const event = { ...snapshot, sequence_number: sequence, provider_field: true };
    assert.deepEqual(encodeStreamEvent(decodeStreamEvent(event)), event, event.type);
  }
});

test('Gemini codec maps contents, tools, response and stream chunks', () => {
  assert.equal(transforms.detectResponseFormat({ candidates: [] }), 'gemini');
  const ir = protocol.codecs.gemini.decodeRequest({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }], generationConfig: { maxOutputTokens: 20 }, unknown: { keep: true } });
  assert.equal(ir.messages[0].blocks[0].text, 'hello');
  assert.equal(ir.parameters.maxTokens, 20);
  const roundTrip = protocol.codecs.gemini.encodeRequest(ir);
  assert.deepEqual(roundTrip.unknown, { keep: true });
  const response = protocol.codecs.gemini.decodeResponse({ responseId: 'g1', modelVersion: 'gemini', candidates: [{ content: { role: 'model', parts: [{ text: 'answer' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 } });
  assert.equal(response.message.role, 'assistant');
  assert.equal(response.message.blocks[0].text, 'answer');
  assert.equal(protocol.codecs.gemini.decodeStreamEvent({ candidates: [{ content: { role: 'model', parts: [{ text: 'd' }] } }] }).delta.blocks[0].text, 'd');
});

test('phase one feature compatibility excludes the api hot path', () => {
  assert.equal(protocol.featureCompat.scope, 'server/protocol');
  assert.equal(protocol.featureCompat.apiHotPath, false);
  assert.equal(protocol.featureCompat.dialects.gemini, 'full');
  assert.equal(protocol.featureCompat.dialects.interactions, 'full');
  assert.equal(protocol.featureCompat.compatibility.getTransform, true);
  assert.equal(protocol.featureCompat.compatibility.registerTransform, true);
});

test('provider quirks describe covered degradation decisions', () => {
  assert.equal(protocol.ProviderQuirks.anthropic.max_completion_tokens, protocol.Capability.DEGRADE);
  assert.equal(protocol.ProviderQuirks.anthropic.temperature, protocol.Capability.SUPPORTED);
  assert.equal(protocol.ProviderQuirks.anthropic.developer, protocol.Capability.DEGRADE);
  assert.equal(protocol.ProviderQuirks.anthropic.stream_usage, protocol.Capability.DEGRADE);
  assert.equal(protocol.ProviderQuirks.anthropic.reasoning_effort, protocol.Capability.DEGRADE);
});


test('signed and redacted thinking survive same-dialect Anthropic round-trips', () => {
  const blocks = [
    { type: 'redacted_thinking', data: 'opaque+/==\u0000payload', vendor: 'keep' },
    { type: 'thinking', thinking: 'private', signature: 'signed+/==' },
    { type: 'text', text: 'answer' }
  ];
  const request = { model: 'm', messages: [{ role: 'assistant', content: blocks }] };
  const anthropic = protocol.codecs.anthropic;
  assert.deepEqual(anthropic.encodeRequest(anthropic.decodeRequest(request)).messages[0].content, blocks);
  const response = { model: 'm', content: blocks, stop_reason: 'end_turn' };
  assert.deepEqual(anthropic.encodeResponse(anthropic.decodeResponse(response)).content, blocks);
  for (const block of blocks.slice(0, 2)) {
    const event = { type: 'content_block_start', index: 0, content_block: block };
    assert.deepEqual(anthropic.encodeStreamEvent(anthropic.decodeStreamEvent(event)), event);
  }
});

test('thinking text becomes reasoning_content for OpenAI upstreams regardless of signature', () => {
  // DeepSeek/Kimi 等 OpenAI 兼容上游在带工具的思考会话里要求回传 reasoning_content；
  // Claude Code 对非 Anthropic 上游拿到的签名恒为空串，仍必须回传推理文本。
  for (const signature of ['', 'signed+/==', undefined]) {
    const thinking = { type: 'thinking', thinking: 'private' };
    if (signature !== undefined) thinking.signature = signature;
    const request = {
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [thinking, { type: 'text', text: 'answer' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }
      ]
    };
    const openai = protocol.convertRequest('anthropic', 'openai', request);
    const assistant = openai.messages[1];
    assert.equal(assistant.reasoning_content, 'private', `signature=${JSON.stringify(signature)}`);
    assert.equal(assistant.content, 'answer');
    assert.equal(assistant.tool_calls[0].function.name, 'Read');
    // Anthropic 形状的 thinking 块不能出现在 OpenAI 的 content 数组里
    assert.doesNotMatch(JSON.stringify(assistant.content), /redacted_thinking|"type":"thinking"/);
  }
});

test('redacted thinking never leaks into OpenAI content', () => {
  const request = {
    model: 'm',
    messages: [{ role: 'assistant', content: [{ type: 'redacted_thinking', data: 'opaque' }, { type: 'text', text: 'answer' }] }]
  };
  const assistant = protocol.convertRequest('anthropic', 'openai', request).messages[0];
  assert.equal(assistant.content, 'answer');
  assert.equal(assistant.reasoning_content, undefined);
});

test('parallel tool results each become their own OpenAI tool message', () => {
  // Anthropic 的一个 user 轮次可并列多个 tool_result；OpenAI 要求每个
  // tool_call 对应独立的 tool 消息，只保留第一个会让上游收到残缺的工具历史。
  const request = {
    model: 'm',
    messages: [
      { role: 'user', content: 'do two things' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'plan', signature: '' },
        { type: 'text', text: 'ok' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
        { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: {} }
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'a' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'b' }
      ] }
    ]
  };
  const messages = protocol.convertRequest('anthropic', 'openai', request).messages;
  const tools = messages.filter(message => message.role === 'tool');
  assert.deepEqual(tools.map(message => message.tool_call_id), ['toolu_1', 'toolu_2']);
  assert.deepEqual(tools.map(message => message.content), ['a', 'b']);
  assert.equal(messages[1].reasoning_content, 'plan');
  assert.deepEqual(messages[1].tool_calls.map(call => call.id), ['toolu_1', 'toolu_2']);
});

test('text alongside parallel tool results stays on a following user message', () => {
  const request = {
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'a' },
        { type: 'text', text: 'also consider this' }
      ]
    }]
  };
  const messages = protocol.convertRequest('anthropic', 'openai', request).messages;
  assert.deepEqual(messages.map(message => message.role), ['tool', 'user']);
  assert.equal(messages[0].content, 'a');
  assert.equal(messages[1].content, 'also consider this');
});

test('OpenAI reasoning_content becomes an Anthropic thinking block', () => {
  const request = {
    model: 'm',
    messages: [
      { role: 'assistant', content: 'answer', reasoning_content: 'private', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' }
    ]
  };
  const [thinking, text, toolUse] = protocol.convertRequest('openai', 'anthropic', request).messages[0].content;
  assert.equal(thinking.type, 'thinking');
  assert.equal(thinking.thinking, 'private');
  assert.equal(text.text, 'answer');
  assert.equal(toolUse.type, 'tool_use');
});

test('cache TTL survives OpenAI and Anthropic content, nested results, system and tools', () => {
  const cache = { type: 'ephemeral', ttl: '1h' };
  const source = {
    model: 'm', prompt_cache_key: 'sticky-key',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'cached', cache_control: cache }] },
      { role: 'user', content: [{ type: 'text', text: 'question', cache_control: cache }] },
      { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'result', cache_control: cache }] }
    ],
    tools: [{ type: 'function', cache_control: cache, function: { name: 'fn', parameters: { type: 'object' } } }]
  };
  assert.deepEqual(plain(protocol.codecs.openai.encodeRequest(protocol.codecs.openai.decodeRequest(source))), source);
  const converted = protocol.convertRequest('openai', 'anthropic', source);
  assert.deepEqual(converted.system[0].cache_control, cache);
  assert.deepEqual(converted.messages[0].content[0].cache_control, cache);
  assert.deepEqual(converted.messages[1].content[0].content[0].cache_control, cache);
  assert.deepEqual(converted.tools[0].cache_control, cache);
  const roundTrip = protocol.convertRequest('anthropic', 'openai', converted);
  assert.deepEqual(roundTrip.messages[0].content[0].cache_control, cache);
  assert.deepEqual(roundTrip.tools[0].cache_control, cache);
  const imageRequest = { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/image' }, cache_control: cache }] }] };
  assert.deepEqual(protocol.convertRequest('openai', 'anthropic', imageRequest).messages[0].content[0].cache_control, cache);
  const nestedToolCache = { model: 'm', messages: [], tools: [{ type: 'function', function: { name: 'fn', parameters: {}, cache_control: cache } }] };
  assert.deepEqual(protocol.convertRequest('openai', 'anthropic', nestedToolCache).tools[0].cache_control, cache);
});

const fs = require('node:fs');
const vm = require('node:vm');
const { source: routeSource, extract } = require('../../scripts/test-support/gateway-source');
const streamRouteSource = require('node:fs').readFileSync(
  require('node:path').resolve(__dirname, '../../routes/gateway/responses-stream-upstream.js'),
  'utf8'
);

function cacheRouteContext() {
  const context = vm.createContext({
    ...require('../../routes/gateway/route-parameters'),
    config: { gateway: {} }, Logger: { debug() {}, info() {}, warn() {} },
    cleanBaseUrl: value => value, upstreamUrl: (base, endpoint) => base + endpoint,
    buildUpstreamHeaders: () => ({}), affinityKeyForRequest: () => "test", isOpenCodeUpstream: () => false, sanitizeOpenAIMessages: (m) => m,
    proxyPool: { getProxyRoute: async () => ({ proxyInfo: null, maxAttempts: 1 }) },
    MAX_UPSTREAM_ATTEMPTS: 1, UPSTREAM_TIMEOUT: 1000, UPSTREAM_STREAM_TIMEOUT: 1000,
    AbortSignal,
    // api.js 的埋点函数来自 utils/request-metrics，vm 切片不会带进导入语句。
    getRequestMetrics: () => ({ beginAttempt: () => ({ markFirstByte() {}, markToken() {}, finish() { return {}; } }) }),
    markActiveFirstByte: () => {}, markActiveToken: () => {},
  });
  for (const name of ['addFourthCacheBreakpoint', 'convertOpenAIContentToAnthropic', 'normalizeMessageRole']) {
    const start = routeSource.indexOf(`function ${name}(`);
    const rest = routeSource.slice(start + 1);
    const next = /^(?:(?:async )?function |router\.)/m.exec(rest);
    vm.runInContext(routeSource.slice(start, start + 1 + next.index), context);
  }
  return context;
}

function plain(value) { return JSON.parse(JSON.stringify(value)); }

test('fourth breakpoint counts tools and never overwrites TTL or annotates thinking', () => {
  const context = cacheRouteContext();
  const makeBody = () => ({
    tools: [{ name: 'fn', cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: Array.from({ length: 6 }, (_, i) => ({ role: i === 5 ? 'user' : 'assistant', content: [{ type: 'text', text: 'hi' }] }))
  });
  const body = makeBody();
  assert.equal(context.addFourthCacheBreakpoint(body, undefined, true), true);
  assert.deepEqual(body.messages[5].content[0].cache_control.type, 'ephemeral');
  assert.equal(context.addFourthCacheBreakpoint(makeBody(), undefined, false), false);
  for (const tail of [
    { type: 'text', text: 'cached', cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'thinking', thinking: 'private' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'unknown', text: 'unsupported' },
  ]) {
    const protectedBody = makeBody();
    protectedBody.messages[5].content = [tail];
    const before = plain(protectedBody);
    assert.equal(context.addFourthCacheBreakpoint(protectedBody, undefined, true), false);
    assert.deepEqual(plain(protectedBody), before);
  }
  const full = makeBody();
  full.tools = Array.from({ length: 4 }, () => full.tools[0]);
  assert.equal(context.addFourthCacheBreakpoint(full, undefined, true), false);
  const mixed = makeBody();
  mixed.system = [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }];
  mixed.messages[0].content[0].cache_control = { type: 'ephemeral' };
  mixed.messages[1].content[0].cache_control = { type: 'ephemeral' };
  assert.equal(context.addFourthCacheBreakpoint(mixed, undefined, true), false);
});

test('route conversion keeps cached single text and image metadata', () => {
  const context = cacheRouteContext();
  const cache = { type: 'ephemeral', ttl: '1h' };
  const text = [{ type: 'text', text: 'cached', cache_control: cache }];
  assert.deepEqual(plain(context.convertOpenAIContentToAnthropic(text)), text);
  assert.equal(context.convertOpenAIContentToAnthropic([{ type: 'text', text: 'plain' }]), 'plain');
  for (const url of ['data:image/png;base64,AA==', 'https://example.invalid/image']) {
    const image = context.convertOpenAIContentToAnthropic([{ type: 'image_url', image_url: { url }, cache_control: cache }]);
    assert.deepEqual(plain(image[0].cache_control), cache);
  }
});

test('actual proxy request builders preserve system/tools caches and opaque assistant blocks', async () => {
  for (const name of ['proxyAnthropic', 'proxyAnthropicForResponses', 'proxyOpenAI']) {
    const context = cacheRouteContext();
    if (name === 'proxyAnthropicForResponses') {
      context.proxyJsonForResponses = ({ upstreamRequest }) => upstreamRequest.body;
      vm.runInContext(extract(name), context);
    } else {
      const start = routeSource.indexOf(`async function ${name}(`);
      const end = routeSource.indexOf('  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(', start);
      assert.ok(end > start);
      vm.runInContext(routeSource.slice(start, end) + '\nreturn upstreamBody;\n}\n}', context);
    }
    const cache = { type: 'ephemeral', ttl: '1h' };
    const thinking = { type: 'redacted_thinking', data: 'opaque+/==' };
    const body = {
      prompt_cache_key: 'sticky-key',
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'system', cache_control: cache }] },
        { role: 'assistant', content: [thinking], tool_calls: [] },
        { role: 'user', content: [{ type: 'text', text: 'question', cache_control: cache }] }
      ],
      tools: [{ type: 'function', cache_control: cache, function: { name: 'fn', parameters: {} } }]
    };
    const before = plain(body);
    const req = { apiUser: {}, body, headers: {} };
    const result = name === 'proxyAnthropicForResponses'
      ? await context[name]({ base_url: 'https://example.invalid' }, 'm', body, {}, req, 'r', {})
      : await context[name]({ base_url: 'https://example.invalid' }, 'm', body, true, {}, req);
    if (name === 'proxyOpenAI') assert.equal(result.prompt_cache_key, 'sticky-key');
    else {
      assert.deepEqual(plain(result.system[0].cache_control), cache);
      assert.deepEqual(plain(result.tools[0].cache_control), cache);
      assert.deepEqual(plain(result.messages[0].content), [thinking]);
      assert.deepEqual(plain(result.messages[1].content[0].cache_control), cache);
    }
    assert.deepEqual(plain(body), before);
  }
});

test('gpt-6-luna forces reasoning_effort none when tools are present', async () => {
  assert.match(routeSource, /model === 'gpt-6-luna' && body\.tools\?\.length\)[\s\S]{0,80}reasoning_effort = 'none'/);
  assert.match(routeSource, /upstreamModel === 'gpt-6-luna' && chatBody\.tools\?\.length\)[\s\S]{0,80}reasoning_effort = 'none'/);
  assert.match(streamRouteSource, /upstreamModel === 'gpt-6-luna' && payload\.tools\?\.length\)[\s\S]{0,80}reasoning_effort: 'none'/);
  const context = cacheRouteContext();
  context.proxyJsonForResponses = ({ upstreamRequest }) => upstreamRequest.body;
  vm.runInContext(extract('proxyOpenAIForResponses'), context);
  for (const [model, tools, expected] of [
    ['gpt-6-luna', [{ type: 'function' }], 'none'],
    ['gpt-6-luna', [], 'high'],
    ['other-model', [{ type: 'function' }], 'high'],
  ]) {
    const body = Object.freeze({ model, tools, reasoning_effort: 'high' });
    const result = await context.proxyOpenAIForResponses({ base_url: 'https://example.invalid' }, model, body, {}, { body }, 'resp', {});
    assert.equal(result.reasoning_effort, expected);
    assert.equal(body.reasoning_effort, 'high');
  }
});

// ---- 图片 source 跨方言归一化 ----

function anthropicImage(source, extra = {}) {
  return {
    model: 'm', max_tokens: 8,
    messages: [{ role: 'user', content: [{ type: 'image', source, ...extra }] }]
  };
}

test('data URI helpers parse base64 payloads and ignore charset parameters', () => {
  assert.deepEqual(parseDataUri('data:image/png;base64,AA=='), { mimeType: 'image/png', data: 'AA==' });
  assert.deepEqual(parseDataUri('data:image/png;charset=utf-8;base64,AA=='), { mimeType: 'image/png', data: 'AA==' });
  assert.equal(parseDataUri('data:image/svg+xml,<svg/>'), null);
  assert.equal(parseDataUri('https://example.test/a.png'), null);
  assert.equal(parseDataUri(undefined), null);
  assert.equal(toDataUri('image/png', 'AA=='), 'data:image/png;base64,AA==');
});

test('Anthropic images become legal OpenAI image URLs', () => {
  const base64 = protocol.convertRequest('anthropic', 'openai',
    anthropicImage({ type: 'base64', media_type: 'image/png', data: 'AA==' }, { cache_control: { type: 'ephemeral' } }));
  assert.deepEqual(base64.messages[0].content[0], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,AA==' },
    cache_control: { type: 'ephemeral' }
  });
  const remote = protocol.convertRequest('anthropic', 'openai',
    anthropicImage({ type: 'url', url: 'https://example.test/a.png' }));
  assert.deepEqual(remote.messages[0].content[0], {
    type: 'image_url',
    image_url: { url: 'https://example.test/a.png' }
  });
});

test('Anthropic images without media_type default to image/png', () => {
  const result = protocol.convertRequest('anthropic', 'openai',
    anthropicImage({ type: 'base64', data: 'AA==' }));
  assert.equal(result.messages[0].content[0].image_url.url, 'data:image/png;base64,AA==');
});

test('OpenAI image URLs become legal Anthropic sources', () => {
  const result = protocol.convertRequest('openai', 'anthropic', {
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: 'data:image/png;base64,AA==' },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png', detail: 'high' } }
      ]
    }]
  });
  assert.deepEqual(result.messages[0].content[0].source, { type: 'base64', media_type: 'image/png', data: 'AA==' });
  assert.deepEqual(result.messages[0].content[1].source, { type: 'url', url: 'https://example.test/a.png' });
});

test('Responses input images convert to Anthropic, OpenAI and Gemini', () => {
  const body = {
    model: 'm',
    input: [{
      role: 'user',
      content: [
        { type: 'input_image', image_url: 'data:image/jpeg;base64,BB==' },
        { type: 'input_image', file_id: 'file_1' }
      ]
    }]
  };
  const anthropic = protocol.convertRequest('responses', 'anthropic', { ...body, max_tokens: 8 });
  assert.deepEqual(anthropic.messages[0].content[0].source, { type: 'base64', media_type: 'image/jpeg', data: 'BB==' });
  assert.deepEqual(anthropic.messages[0].content[1].source, { type: 'file', file_id: 'file_1' });
  const openai = protocol.convertRequest('responses', 'openai', body);
  assert.equal(openai.messages[0].content[0].image_url.url, 'data:image/jpeg;base64,BB==');
  const gemini = protocol.convertRequest('responses', 'gemini', body);
  assert.deepEqual(gemini.contents[0].parts[0].inlineData, { mimeType: 'image/jpeg', data: 'BB==' });
});

test('Anthropic images convert to Responses and Gemini shapes', () => {
  const body = anthropicImage({ type: 'base64', media_type: 'image/png', data: 'AA==' });
  const responses = protocol.convertRequest('anthropic', 'responses', body);
  assert.deepEqual(responses.input[0].content[0], {
    type: 'input_image',
    image_url: 'data:image/png;base64,AA=='
  });
  const remote = protocol.convertRequest('anthropic', 'gemini',
    anthropicImage({ type: 'url', url: 'https://example.test/a.png' }));
  assert.deepEqual(remote.contents[0].parts[0].fileData, {
    mimeType: 'image/png',
    fileUri: 'https://example.test/a.png'
  });
});

test('OpenAI string image URLs convert to Gemini inline data or file data', () => {
  const dataUri = protocol.convertRequest('openai', 'gemini', {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'data:image/png;base64,AA==' }] }]
  });
  assert.deepEqual(dataUri.contents[0].parts[0].inlineData, { mimeType: 'image/png', data: 'AA==' });
  const remote = protocol.convertRequest('openai', 'gemini', {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'https://example.test/a.png' }] }]
  });
  assert.deepEqual(remote.contents[0].parts[0].fileData, {
    mimeType: 'image/png',
    fileUri: 'https://example.test/a.png'
  });
});

test('Gemini inline images convert to OpenAI and Anthropic without loss', () => {
  const body = {
    model: 'm',
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] }]
  };
  const openai = protocol.convertRequest('gemini', 'openai', body);
  assert.deepEqual(openai.messages[0].content[0], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,AA==' }
  });
  const anthropic = protocol.convertRequest('gemini', 'anthropic', { ...body, max_tokens: 8 });
  assert.deepEqual(anthropic.messages[0].content[0].source, {
    type: 'base64', media_type: 'image/png', data: 'AA=='
  });
});

test('unrecognized or empty image sources are skipped instead of emitted empty', () => {
  const empty = protocol.convertRequest('anthropic', 'openai',
    anthropicImage({ type: 'base64', data: '' }));
  assert.equal(empty.messages[0].content, null);
  const invalidDataUri = protocol.convertRequest('openai', 'anthropic', {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'data:image/svg+xml,<svg/>' }] }]
  });
  assert.deepEqual(invalidDataUri.messages[0].content, []);
  const emptyGemini = protocol.convertRequest('anthropic', 'gemini',
    anthropicImage({ type: 'base64', data: '' }));
  assert.deepEqual(emptyGemini.contents[0].parts, []);
});

test('same-dialect image round-trips keep their shape and metadata', () => {
  const openaiBody = {
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: 'data:image/png;base64,AA==' },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png', detail: 'high' } }
      ]
    }]
  };
  const openai = protocol.codecs.openai;
  const openaiRoundTrip = openai.encodeRequest(openai.decodeRequest(openaiBody)).messages[0].content;
  assert.deepEqual(openaiRoundTrip[0], { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } });
  assert.deepEqual(openaiRoundTrip[1], openaiBody.messages[0].content[1]);

  const anthropicBody = anthropicImage(
    { type: 'base64', media_type: 'image/png', data: 'AA==' },
    { cache_control: { type: 'ephemeral' } }
  );
  const anthropic = protocol.codecs.anthropic;
  assert.deepEqual(
    anthropic.encodeRequest(anthropic.decodeRequest(anthropicBody)).messages[0].content,
    anthropicBody.messages[0].content
  );

  const responsesBody = {
    model: 'm',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.test/a.png', detail: 'high' }] }]
  };
  const responses = protocol.codecs.responses;
  assert.deepEqual(
    responses.encodeRequest(responses.decodeRequest(responsesBody)).input[0].content,
    responsesBody.input[0].content
  );

  const geminiBody = {
    model: 'm',
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] }]
  };
  const gemini = protocol.codecs.gemini;
  assert.deepEqual(
    gemini.encodeRequest(gemini.decodeRequest(geminiBody)).contents[0].parts,
    geminiBody.contents[0].parts
  );
});

// ---- 非图片媒体与 tool_result 内嵌媒体 ----

test('tool_result images are split out of OpenAI tool messages', () => {
  const body = {
    model: 'm', max_tokens: 8,
    messages: [{
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 't1',
        content: [
          { type: 'text', text: 'done' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
        ]
      }]
    }]
  };
  const result = protocol.convertRequest('anthropic', 'openai', body);
  assert.deepEqual(result.messages[0], { role: 'tool', tool_call_id: 't1', content: 'done' });
  assert.deepEqual(result.messages[1], {
    role: 'user',
    content: [
      { type: 'text', text: '[tool result media]' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }
    ]
  });
});

test('tool_result images become a following user turn for Gemini', () => {
  const body = {
    model: 'm', max_tokens: 8,
    messages: [{
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 't1',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }]
      }]
    }]
  };
  const result = protocol.convertRequest('anthropic', 'gemini', body);
  assert.equal(result.contents[0].role, 'user');
  assert.ok(result.contents[0].parts[0].functionResponse);
  assert.deepEqual(result.contents[1], {
    role: 'user',
    parts: [
      { text: '[tool result media]' },
      { inlineData: { mimeType: 'image/png', data: 'AA==' } }
    ]
  });
});

test('Responses function_call_output keeps images natively', () => {
  const body = {
    model: 'm', max_tokens: 8,
    messages: [{
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'c1',
        content: [
          { type: 'text', text: 'done' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
        ]
      }]
    }]
  };
  const result = protocol.convertRequest('anthropic', 'responses', body);
  assert.deepEqual(result.input[0], {
    type: 'function_call_output',
    call_id: 'c1',
    output: [
      { type: 'input_text', text: 'done' },
      { type: 'input_image', image_url: 'data:image/png;base64,AA==' }
    ]
  });
});

test('Anthropic base64 documents convert to OpenAI, Responses and Gemini', () => {
  const body = {
    model: 'm', max_tokens: 8,
    messages: [{
      role: 'user',
      content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }]
    }]
  };
  const openai = protocol.convertRequest('anthropic', 'openai', body);
  assert.deepEqual(openai.messages[0].content[0], {
    type: 'file',
    file: { file_data: 'data:application/pdf;base64,JVBERi0=', mime_type: 'application/pdf' }
  });
  const responses = protocol.convertRequest('anthropic', 'responses', body);
  assert.deepEqual(responses.input[0].content[0], { type: 'input_file', file_data: 'JVBERi0=' });
  const gemini = protocol.convertRequest('anthropic', 'gemini', body);
  assert.deepEqual(gemini.contents[0].parts[0], {
    inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' }
  });
});

test('OpenAI and Responses file_data documents convert without losing bytes', () => {
  const openaiBody = {
    model: 'm',
    messages: [{
      role: 'user',
      content: [{ type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=', filename: 'a.pdf' } }]
    }]
  };
  const anthropic = protocol.convertRequest('openai', 'anthropic', openaiBody);
  assert.deepEqual(anthropic.messages[0].content[0], {
    type: 'document',
    source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }
  });
  const responses = protocol.convertRequest('openai', 'responses', openaiBody);
  assert.deepEqual(responses.input[0].content[0], {
    type: 'input_file', file_data: 'JVBERi0=', filename: 'a.pdf'
  });
  const responsesBody = {
    model: 'm',
    input: [{
      role: 'user',
      content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=', filename: 'r.pdf' }]
    }]
  };
  const openai = protocol.convertRequest('responses', 'openai', responsesBody);
  assert.deepEqual(openai.messages[0].content[0], {
    type: 'file',
    file: {
      file_data: 'data:application/pdf;base64,JVBERi0=',
      filename: 'r.pdf',
      mime_type: 'application/pdf'
    }
  });
});

test('media without a target representation becomes a text placeholder', () => {
  const audio = {
    model: 'm', max_tokens: 8,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] }]
  };
  const anthropic = protocol.convertRequest('openai', 'anthropic', audio);
  assert.deepEqual(anthropic.messages[0].content[0], {
    type: 'text',
    text: '[media omitted: audio/wav, 3 bytes]'
  });
  const video = {
    model: 'm',
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'video/mp4', data: 'AAAA' } }] }]
  };
  const openai = protocol.convertRequest('gemini', 'openai', video);
  assert.equal(openai.messages[0].content, '[media omitted: video/mp4, 3 bytes]');
});

// ---- 响应方向：目标协议无法表达媒体时降级为文本 ----

test('assistant media becomes a text placeholder in OpenAI responses', () => {
  const result = protocol.codecs.openai.encodeResponse({
    model: 'm',
    message: { role: 'assistant', blocks: [{ type: 'media', mediaType: 'image', mimeType: 'image/png', data: 'AAAA' }] },
    finishReason: 'stop'
  });
  assert.equal(result.choices[0].message.content, '[media omitted: image/png, 3 bytes]');
  assert.equal(JSON.stringify(result).includes('image_url'), false);
});

test('assistant media becomes a text placeholder in Anthropic responses', () => {
  const result = protocol.codecs.anthropic.encodeResponse({
    model: 'm',
    message: { role: 'assistant', blocks: [{ type: 'media', mediaType: 'image', mimeType: 'image/png', data: 'AAAA' }] },
    finishReason: 'stop'
  });
  assert.deepEqual(result.content[0], { type: 'text', text: '[media omitted: image/png, 3 bytes]' });
});

test('assistant media becomes output_text in Responses output', () => {
  const result = protocol.codecs.responses.encodeResponse({
    model: 'm',
    message: { role: 'assistant', blocks: [{ type: 'media', mediaType: 'image', mimeType: 'image/png', data: 'AAAA' }] },
    finishReason: 'stop'
  });
  assert.equal(result.output[0].content[0].type, 'output_text');
  assert.equal(result.output[0].content[0].text, '[media omitted: image/png, 3 bytes]');
  assert.equal(JSON.stringify(result).includes('input_image'), false);
});

test('media capability matrix documents per-dialect normalization', () => {
  assert.equal(protocol.MediaQuirks.openai.input.image, 'supported');
  assert.equal(protocol.MediaQuirks.openai.input.document, 'degrade');
  assert.equal(protocol.MediaQuirks.openai.output.image, 'degrade');
  assert.equal(protocol.MediaQuirks.anthropic.input.document, 'supported');
  assert.equal(protocol.MediaQuirks.anthropic.output.image, 'degrade');
  assert.equal(protocol.MediaQuirks.responses.input.image, 'supported');
  assert.equal(protocol.MediaQuirks.gemini.input.audio, 'supported');
  assert.equal(protocol.MediaQuirks.gemini.output.image, 'supported');
  assert.equal(protocol.getDialectCapability('openai').media.input.image, 'supported');
  assert.equal(protocol.getDialectCapability('unknown').media, null);
  assert.equal(protocol.featureCompat.media, 'normalized-with-text-placeholders');
});
