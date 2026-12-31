'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { readUpstreamBodyMetadata } = require('../utils/upstream-body-metadata');

function harness({ realIdentity = false } = {}) {
  const begins = [];
  const ends = [];
  const module = { exports: {} };
  const capture = {
    async beginAttempt(context, provider, key) {
      const id = String(begins.length + 1);
      begins.push({ id, context, provider: provider.id, key });
      return id;
    },
    async endAttempt(id, metadata) { ends.push({ id, ...metadata }); }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/quota-request-context'), 'utf8'), {
    module, exports: module.exports, setTimeout, clearTimeout, globalThis, TextDecoder, TextEncoder, Date, AbortController, ReadableStream,
    require(name) {
      if (name === './request-quota-capture') return capture;
      if (name === '../models/database') return { pool: { async query() {} } };
      if (name === './request-lifecycle') return require('../utils/request-lifecycle');
      if (name === './response-observation') return require('../utils/response-observation');
      if (name === './quota-response-usage') return require('../utils/quota-response-usage');
      if (name === './quota-usage-allocation') return require('../utils/quota-usage-allocation');
      if (name === './upstream-body-metadata') return require('../utils/upstream-body-metadata');
      if (name === './url-validator') {
        const validate = async value => {
          try { return { ok: true, url: new URL(value), addresses: [] }; }
          catch { return { ok: true, url: { toString: () => String(value) }, addresses: [] }; }
        };
        return { validateUrl: validate, validateProviderUrl: validate };
      }
      if (name === '../logger') return { info() {}, warn() {} };
      if (name === './request-source') return { clientMetaFromReq: () => ({ requestSource: 'test' }) };
      if (name === './model-series') return require('../utils/model-series');
      if (name === './provider-multiplier-rules') return require('../utils/provider-multiplier-rules');
      if (name === './session-identity' && realIdentity) return require('../utils/session-identity');
      if (name === './session-identity') return { extractRequestIdentity: () => ({ project: 'project', sessionId: 'session' }) };
      return require(name);
    }
  });
  return { ...module.exports, begins, ends, capture };
}

const provider = { id: 'provider', quota_enabled: true, api_key: 'default' };
function options(key, extra = {}) {
  return { quotaProvider: provider, quotaKey: key, body: JSON.stringify({ model: 'actual-model', stream: true }), ...extra };
}

test('quota capture reuses attempt body metadata or parses standalone bodies once', async () => {
  const h = harness();
  for (const { text, shared, expected } of [
    { text: '{"model":"gateway-model","stream":true}', shared: true, expected: ['gateway-model', true] },
    { text: 'not JSON', shared: true, expected: [null, false] },
    { text: '{"model":"direct-model","stream":"true"}', shared: false, expected: ['direct-model', false] },
    { text: '{"model":42,"stream":true}', shared: false, expected: [null, true] },
    { text: 'not JSON', shared: false, expected: [null, false] },
  ]) {
    let reads = 0;
    const body = { toString() { reads++; return text; } };
    const metadata = shared ? readUpstreamBodyMetadata(body) : undefined;
    const transport = async (url, requestOptions) => {
      assert.equal(requestOptions.body, body);
      return new Response(null);
    };
    await h.quotaFetch('https://upstream.example/', options('key', { body }), transport, metadata);
    const { model, streaming } = h.begins.at(-1).context;
    assert.deepEqual([model, streaming], expected);
    assert.equal(reads, 1);
  }
});

test('invalid buffered JSON records a protocol failure and preserves the parse error', async () => {
  const h = harness();
  const response = await h.quotaFetch('mock', options('key'), async () => new Response('{invalid'));
  await assert.rejects(response.json(), SyntaxError);
  assert.equal(h.ends.length, 1);
  assert.equal(h.ends[0].status, 'failed');
  assert.equal(h.ends[0].error_class, 'protocol_error');
});

async function mockServer(t) {
  const server = http.createServer((req, res) => {
    if (req.url === '/retry') { res.writeHead(429); res.end('limited'); return; }
    if (req.url === '/json') { res.end(JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 4 } })); return; }
    if (req.url === '/truncated') {
      res.writeHead(200, { 'Content-Length': 1000 }); res.write('partial');
      setTimeout(() => res.destroy(), 20); return;
    }
    if (req.url === '/unknown') { res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n');
    const timer = setTimeout(() => res.end('data: [DONE]\n\n'), 100);
    res.on('close', () => clearTimeout(timer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('HTTP body EOF, cancel, actual key fallback and billing isolation', async t => {
  const h = harness();
  const base = await mockServer(t);
  const state = { id: 'logical', req: { apiUser: { userId: 9, keyId: 11 }, body: { model: 'requested' } }, attempts: [], skips: [] };
  await h.storage.run(state, async () => {
    const rejected = await h.quotaFetch(`${base}/retry`, options('key-A', { body: undefined }));
    await rejected.text();
    const success = await h.quotaFetch(`${base}/json`, options('key-B', { body: undefined }));
    assert.equal(h.ends.filter(e => e.id === '2').length, 0, 'headers are not terminal');
    await success.json();
    await h.linkUsage({ id: 42, points: 5, weightedTokens: 7 });
    assert.equal(h.begins[0].key, 'key-A');
    assert.equal(h.begins[1].key, 'key-B');
    assert.equal(h.begins[1].context.user_id, 9);
    assert.equal(h.ends.find(e => e.id === '1').status, 'rejected');
    assert.equal(h.ends.some(e => e.id === '1' && e.usage_record_id), false);
    assert.equal(h.ends.at(-1).usage_record_id, 42);
    assert.equal(h.ends.at(-1).input_tokens, 3);
    const stream = await h.quotaFetch(`${base}/stream`, options('key-C', { body: undefined }));
    const reader = stream.body.getReader();
    await reader.read();
    assert.equal(h.ends.some(e => e.id === '3'), false);
    await reader.cancel();
    assert.equal(h.ends.at(-1).status, 'cancelled');
    assert.equal(h.ends.at(-1).usage_quality, 'actual');
    const unknown = await h.quotaFetch(`${base}/unknown`, options('key-D', { body: undefined }));
    await unknown.json();
    assert.equal(h.ends.at(-1).usage_quality, 'unknown');
    assert.equal(h.ends.at(-1).total_tokens, undefined);
    const complete = await h.quotaFetch(`${base}/stream`, options('key-E', { body: undefined }));
    const r = complete.body.getReader();
    while (!(await r.read()).done) { /* Consume the real upstream body. */ }
    assert.equal(h.ends.at(-1).status, 'success');
  });
});

test('a recognized SSE terminal can preserve attempt success when the remaining body is cancelled', async () => {
  const h = harness();
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\ndata: [DONE]\n\n'));
  } });
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(body));
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  await response.finishQuotaAttempt();
  await reader.cancel();
  await h.linkUsage({ id: 31, attempt: response.quotaAttempt });
  assert.equal(h.ends.at(-1).status, 'success');
  assert.equal(h.ends.at(-1).usage_record_id, 31);
  assert.equal(h.ends.at(-1).total_tokens, 5);
});

test('parsed Playground streams use delivered frames and settle only after protocol validation', async () => {
  const { createPlaygroundSseReader } = require('../utils/playground-stream-state');
  for (const terminal of ['data: [DONE]', 'data: [DONE]\n\ndata: {"usage":{"prompt_tokens":777}}\n\n', '', 'event: error\n\n']) {
    const h = harness();
    const wire = 'data: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n'
      + `data: {"usage":{"prompt_tokens":999},"padding":"${'x'.repeat(256 * 1024)}"}\n\n${terminal}`;
    const response = await h.quotaFetch('mock', options('key', { quotaObserveParsedStream: true }), async () => new Response(wire));
    const reader = response.body.getReader();
    const readFrame = createPlaygroundSseReader('openai', null, response.observeQuotaFrame);
    const chunk = await reader.read();
    assert.equal(response.quotaAttempt.metadata.usage_quality, 'unknown');
    let completed = false;
    try {
      for (const frame of readFrame(chunk.value)) completed ||= frame.kind === 'done';
      const eof = await reader.read();
      assert.equal(eof.done, true);
      assert.equal(h.ends.length, 0);
      for (const frame of readFrame(eof.value, eof.done)) completed ||= frame.kind === 'done';
    } catch (error) {
      assert.equal(terminal, 'event: error\n\n');
      assert.match(error.message, /上游流式响应失败/);
    }
    await response.finishQuotaAttempt(completed);
    await reader.cancel();
    reader.releaseLock();
    assert.equal(h.ends.length, 1);
    assert.equal(h.ends[0].status, terminal.startsWith('data: [DONE]') ? 'success' : 'failed');
    assert.equal(h.ends[0].error_class, terminal.startsWith('data: [DONE]') ? null : 'protocol_error');
    assert.equal(h.ends[0].total_tokens, 5);
  }
});

test('parsed stream opt-in preserves automatic quota settlement on rejected responses', async () => {
  const h = harness();
  const response = await h.quotaFetch('mock', options('key', { quotaObserveParsedStream: true }), async () => new Response('rate limited', { status: 429 }));
  assert.equal(response.observeQuotaFrame, undefined);
  assert.equal(await response.text(), 'rate limited');
  assert.equal(h.ends[0].status, 'rejected');
});

test('network failure, timeout, abort before send and non-LLM exclusion', async () => {
  const h = harness();
  const state = { id: 'logical', attempts: [], skips: [] };
  await h.storage.run(state, async () => {
    await assert.rejects(h.quotaFetch('mock', options('key'), async () => { throw new Error('secret must not persist'); }));
    assert.equal(h.ends.at(-1).status, 'failed');
    assert.equal(JSON.stringify(h.ends).includes('secret'), false);
    const error = new Error('timeout'); error.name = 'TimeoutError';
    await assert.rejects(h.quotaFetch('mock', options('key2'), async () => { throw error; }));
    assert.equal(h.ends.at(-1).status, 'timeout');
    const controller = new AbortController(); controller.abort();
    await assert.rejects(h.quotaFetch('mock', options('key3', { signal: controller.signal }), async () => { throw controller.signal.reason; }));
    assert.equal(h.begins.length, 2);
    assert.equal(state.skips[0].reason, 'aborted_before_upstream');
    await h.quotaFetch('not-llm', {}, async () => new Response('{}'));
    assert.equal(h.begins.length, 2);
  });
});

test('concurrent request identity isolation and fail-open persistence', async () => {
  const h = harness();
  await Promise.all([1, 2].map(userId => h.storage.run({ id: String(userId), req: { apiUser: { userId } }, attempts: [], skips: [] }, async () => {
    const r = await h.quotaFetch('mock', options(String(userId)), async () => {
      await new Promise(resolve => setTimeout(resolve, userId === 1 ? 10 : 1));
      return new Response('{"usage":{"prompt_tokens":1,"completion_tokens":2}}');
    });
    await r.json();
    await h.linkUsage({ id: userId * 10 });
  })));
  for (const begin of h.begins) {
    assert.equal(h.ends.find(e => e.id === begin.id && e.usage_record_id)?.usage_record_id, begin.context.user_id * 10);
  }
  h.capture.beginAttempt = async () => { throw new Error('DB unavailable'); };
  assert.deepEqual(await (await h.quotaFetch('mock', options('key'), async () => new Response('{}'))).json(), {});
});

test('multi-round billing links each actual usage without copying aggregate tokens or duplicating cost', async () => {
  const h = harness();
  await h.storage.run({ id: 'agent', attempts: [], skips: [] }, async () => {
    const attempts = [];
    for (const tokens of [2, 9]) {
      const r = await h.quotaFetch('mock', options('key'), async () => new Response(JSON.stringify({ usage: { prompt_tokens: tokens, completion_tokens: 1 } })));
      await r.json(); attempts.push(r.quotaAttempt);
    }
    await h.linkUsage({ id: 50, points: 100, weightedTokens: 13, attempts });
    const links = h.ends.filter(e => e.usage_record_id === 50);
    assert.deepEqual(links.map(e => e.input_tokens), [2, 9]);
    assert.deepEqual(links.map(e => e.weighted_tokens), [3, 10]);
    assert.equal(links.reduce((sum, e) => sum + Number(e.points), 0), 100);
  });
});

test('authentication rejection and no upstream requests record skip facts', () => {
  const h = harness();
  const req = {};
  const res = new EventEmitter(); res.statusCode = 401;
  h.requestMiddleware(req, res, () => {});
  res.emit('finish'); res.emit('close');
  assert.equal(req._quotaRequestContext.skips.length, 1);
  assert.equal(req._quotaRequestContext.skips[0].reason, 'rejected_before_upstream');
});


test('HTTP truncated body and cancellation after headers terminate the actual attempt', async t => {
  const h = harness();
  const base = await mockServer(t);
  for (const method of ['text', 'json']) {
    const broken = await h.quotaFetch(`${base}/truncated`, options('key-A', { body: undefined }));
    await assert.rejects(broken[method]());
    assert.equal(h.ends.at(-1).status, 'failed');
    assert.equal(h.ends.at(-1).error_class, 'network_error');
  }
  const controller = new AbortController();
  const stream = await h.quotaFetch(`${base}/stream`, options('key-B', { body: undefined, signal: controller.signal }));
  const reader = stream.body.getReader();
  await reader.read();
  controller.abort();
  await assert.rejects(reader.read());
  assert.equal(h.ends.at(-1).status, 'cancelled');
  assert.equal(h.ends.at(-1).input_tokens, 3);
});

test('all API transport calls explicitly bind the selected provider and key', () => {
  const { source, modules } = require('./test-support/gateway-source');
  const direct = [...source.matchAll(/await fetchWithModelIdentity\([^,]+, \{([\s\S]*?)\}(?:, bodyMetadata)?\);/g)];
  assert.equal(direct.length, 4);
  for (const [, requestOptions] of direct) {
    assert.match(requestOptions, /quotaProvider:\s*(\w+),\s*quotaKey:\s*\1\.api_key\b/);
  }
  const retry = modules.get('upstream');
  assert.match(retry, /const fetchOpts = \{[^;]*quotaProvider: provider,\s*quotaKey: provider\.api_key,[^;]*\};/);
  assert.match(retry, /fetchWithModelIdentity\(url, fetchOpts, bodyMetadata\)/);
  const fusion = fs.readFileSync(require.resolve('../fusion/upstream-transport'), 'utf8');
  const fusionOptions = fusion.match(/proxyPool\.proxyFetch\((?:url|requestUrl), \{([\s\S]*?)\n\s*\}\);/)?.[1];
  assert.ok(fusionOptions);
  assert.match(fusionOptions, /quotaProvider: selectedProvider,\s*quotaModel: selectedProvider\._quotaModel(?: \|\| requestContext\?\.quotaModel)?,\s*quotaKey: apiKey/);
  for (const file of ['../fusion/model-upstream', '../fusion/synthesis-upstream']) {
    const code = fs.readFileSync(require.resolve(file), 'utf8');
    assert.match(code, /await sendFusionRequest\(/);
  }
  for (const file of ['../routes/agent', '../routes/playground']) {
    const code = fs.readFileSync(require.resolve(file), 'utf8');
    assert.equal(/await fetch\(url/.test(code), false);
    assert.match(code, /quotaFetch\((?:url|requestUrl)/);
  }
});

test('all buffered and stream consumers terminate without eager body reads', async () => {
  const h = harness();
  for (const method of ['arrayBuffer', 'blob', 'formData']) {
    const response = method === 'formData' ? new Response('a=b', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
      : new Response('{"usage":{"prompt_tokens":2,"completion_tokens":1}}');
    const r = await h.quotaFetch('mock', options('key'), async () => response);
    await r[method]();
    assert.equal(h.ends.at(-1).status, 'success');
  }
  for (const method of ['iterate', 'pipeTo', 'pipeThrough', 'tee']) {
    let reads = 0;
    const response = new Response(new ReadableStream({ pull(controller) {
      reads++;
      controller.enqueue(new TextEncoder().encode('data: {"usage":\n' + 'data: {"prompt_tokens":2,"completion_tokens":3}}\n\n'));
      controller.close();
    } }, { highWaterMark: 0 }));
    const r = await h.quotaFetch('mock', options('key'), async () => response);
    assert.equal(reads, 0);
    if (method === 'iterate') for await (const chunk of r.body) assert.ok(chunk.length);
    if (method === 'pipeTo') await r.body.pipeTo(new WritableStream({ write() {} }));
    if (method === 'pipeThrough') for await (const chunk of r.body.pipeThrough(new TransformStream())) assert.ok(chunk.length);
    if (method === 'tee') await Promise.all(r.body.tee().map(async branch => { for await (const chunk of branch) assert.ok(chunk.length); }));
    assert.equal(h.ends.at(-1).status, 'success');
    assert.equal(h.ends.at(-1).total_tokens, 5);
  }
});

test('response adapter preserves the reader lock and releases it after a pending read is cancelled', async () => {
  const h = harness();
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let reason;
  const raw = new ReadableStream({
    pull() { markStarted(); },
    cancel(value) { reason = value; },
  }, { highWaterMark: 0 });
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(raw));
  const direct = response.body.getReader();
  assert.equal(direct.read, direct.read);
  assert.throws(() => response.body.values(), TypeError);
  await assert.rejects(response.body.pipeTo(new WritableStream()), TypeError);
  await assert.rejects(response.body.cancel('locked'), TypeError);
  await assert.rejects(response.json(), TypeError);
  assert.equal(h.ends.length, 0);
  direct.releaseLock();
  await assert.rejects(direct.read(), TypeError);
  await assert.rejects(direct.cancel(), TypeError);
  assert.equal(h.ends.length, 0);

  const controller = new AbortController();
  const pipe = response.body.pipeTo(new WritableStream(), { signal: controller.signal });
  assert.equal(response.body.locked, true);
  await assert.rejects(response.text(), TypeError);
  await started;
  await assert.rejects(response.body.cancel('also locked'), TypeError);
  assert.equal(h.ends.length, 0);
  controller.abort('stopped');
  await assert.rejects(pipe, error => error === 'stopped');
  assert.equal(reason, 'stopped');
  assert.equal(raw.locked, false);
  assert.equal(response.body.locked, false);
  assert.equal(h.ends.at(-1).status, 'cancelled');
});

test('a competing buffered body read does not settle quota before the original read', async () => {
  const h = harness();
  let source;
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(new ReadableStream({
    start(controller) { source = controller; },
  }, { highWaterMark: 0 })));
  const original = response.json();
  await assert.rejects(response.text(), TypeError);
  assert.equal(h.ends.length, 0);
  source.enqueue(new TextEncoder().encode('{"usage":{"prompt_tokens":2,"completion_tokens":3}}'));
  source.close();
  await original;
  assert.equal(h.ends.length, 1);
  assert.equal(h.ends[0].status, 'success');
  assert.equal(h.ends[0].total_tokens, 5);
});

test('response adapter reports one terminal event even when a reader is cancelled during cleanup', async () => {
  const { createResponseObservation, wrapObservedResponse } = require('../utils/response-observation');
  const upstreamError = new Error('upstream interrupted');
  for (const mode of ['eof', 'error', 'cancel']) {
    const events = [];
    const raw = new ReadableStream({
      pull(controller) {
        if (mode === 'eof') controller.close();
        if (mode === 'error') controller.error(upstreamError);
      },
      cancel() { events.push('rawCancel'); },
    }, { highWaterMark: 0 });
    const observation = createResponseObservation({ maxFrameLength: 256, observe() {} });
    const response = wrapObservedResponse(new Response(raw), observation, {
      onEnd: () => events.push('end'),
      onError: error => { assert.equal(error, upstreamError); events.push('error'); },
      onCancelStart: () => events.push('cancelStart'),
      onCancel: () => events.push('cancel'),
    });
    const reader = response.body.getReader();
    if (mode === 'error') {
      await assert.rejects(reader.read(), upstreamError);
      await assert.rejects(reader.read(), upstreamError);
      await assert.rejects(reader.cancel(), upstreamError);
      assert.deepEqual(events, ['error']);
    } else {
      const pending = reader.read();
      if (mode === 'cancel') await Promise.all([reader.cancel(), reader.cancel()]);
      assert.equal((await pending).done, true);
      assert.equal((await reader.read()).done, true);
      await reader.cancel();
      assert.deepEqual(events, mode === 'eof' ? ['end'] : ['cancelStart', 'rawCancel', 'cancel']);
    }
    reader.releaseLock();
    assert.equal(raw.locked, false);
  }
});

test('duplicate terminal callbacks are serialized and usage corrections are retained', async () => {
  const h = harness();
  let active = 0;
  let peak = 0;
  const persist = h.capture.endAttempt;
  h.capture.endAttempt = async (id, metadata) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 5));
    await persist(id, metadata); active--;
  };
  const r = await h.quotaFetch('mock', options('key'), async (_url, init) => {
    init.quotaOnTerminal('failed', new Error('private error'));
    init.quotaOnTerminal('failed', new Error('private error'));
    return new Response('{"usage":{"prompt_tokens":2,"completion_tokens":3}}');
  });
  await r.json();
  assert.equal(peak, 1);
  assert.equal(h.ends.length, 2);
  assert.equal(h.ends.at(-1).status, 'failed');
  assert.equal(h.ends.at(-1).total_tokens, 5);
});

test('quota observation passes through every byte and recovers after an oversized SSE frame', async () => {
  const h = harness();
  const encoder = new TextEncoder();
  const chunks = [
    'data: ' + ' '.repeat(256 * 1024),
    '{"type":"error"}\rdata: {"type":"error"}\r',
    '\n\r\ndata: {"usage":{"input_tokens":2,\r',
    '\ndata: "output_tokens":3}}\r\rdata: {"usage":{"output_tokens":4}}',
  ];
  let index = 0;
  const body = new ReadableStream({ pull(controller) {
    if (index === chunks.length) controller.close();
    else controller.enqueue(encoder.encode(chunks[index++]));
  } });
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(body));
  const reader = response.body.getReader();
  for (const chunk of chunks) assert.deepEqual((await reader.read()).value, encoder.encode(chunk));
  assert.equal((await reader.read()).done, true);
  reader.releaseLock();
  assert.equal(h.ends.at(-1).status, 'success');
  assert.equal(h.ends.at(-1).input_tokens, 2);
  assert.equal(h.ends.at(-1).output_tokens, 4);
  assert.equal(h.ends.at(-1).total_tokens, 6);
});

test('quota and identity share a response while preserving their distinct frame limits', async () => {
  const h = harness();
  const { createModelIdentity, observeModelResponse } = require('../utils/model-identity');
  const body = 'data: {"model":"small","usage":{"input_tokens":2}}\r\n\r\n'
    + 'data: ' + ' '.repeat(256 * 1024) + '{"model":"large","usage":{"input_tokens":999}}';
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(body));
  const identity = createModelIdentity();
  assert.equal(observeModelResponse(response, identity), response, 'no second reader wrapper');
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), body);
  assert.equal((await reader.read()).done, true);
  reader.releaseLock();
  assert.equal(identity.snapshot().response_model, 'large');
  assert.equal(h.ends.at(-1).input_tokens, 2);
});

test('Responses quota snapshots retain explicit totals and merge cache-only frames', async () => {
  const h = harness();
  const frames = [
    { usage: { input_tokens: 12, cached_tokens: 8 }, response: { usage: { output_tokens: 3, total_tokens: 19 } } },
    { usage: { input_tokens_details: { cached_tokens: 0, cache_write_tokens: 4 }, completion_tokens: '3' } },
    { type: 'response.completed', response: { usage: { output_tokens: -1, total_tokens: -1, cached_tokens: -1 } } },
  ];
  for (const [tail, expected] of [[[], [12, 3, 0, 4, 19]], [[{ usage: { completion_tokens: 5 } }], [12, 5, 0, 4, 17]]]) {
    const wire = [...frames, ...tail].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('');
    const response = await h.quotaFetch('mock', options('key', { quotaProvider: { ...provider, format: 'responses' } }), async () => new Response(wire));
    await response.body.pipeTo(new WritableStream());
    const { input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens } = h.ends.at(-1);
    assert.deepEqual([input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens], expected);
  }
});

test('Gemini buffered usage records reasoning, cached tokens and upstream total', async () => {
  const h = harness();
  const payload = { usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, thoughtsTokenCount: 3, cachedContentTokenCount: 4, totalTokenCount: 16 } };
  const response = await h.quotaFetch('mock', options('key'), async () => Response.json(payload));
  assert.deepEqual(await response.json(), payload);
  const { usage_quality, input_tokens, output_tokens, cache_read_tokens, total_tokens } = h.ends.at(-1);
  assert.deepEqual({ usage_quality, input_tokens, output_tokens, cache_read_tokens, total_tokens }, {
    usage_quality: 'actual', input_tokens: 8, output_tokens: 5, cache_read_tokens: 4, total_tokens: 16,
  });
});

test('Anthropic quota usage counts cache reads and writes once across snapshots and billing links', async () => {
  const h = harness();
  const init = options('key', { quotaProvider: { ...provider, format: 'anthropic' } });
  const start = { input_tokens: 2, cache_read_input_tokens: 10, cache_creation_input_tokens: 3, output_tokens: 1 };
  const frames = [
    { type: 'message_start', message: { usage: { ...start, input_tokens: '2', cache_read_input_tokens: '10', image_tokens: 6 } }, usage: { output_tokens: 2 } },
    { type: 'message_delta', usage: { output_tokens: '4' } },
    { type: 'message_delta', usage: { cache_creation_input_tokens: 5 } },
    { type: 'message_delta', usage: { input_tokens: -1 } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('');
  const stream = await h.quotaFetch('mock', init, async () => new Response(frames));
  for await (const chunk of stream.body) assert.ok(chunk.length);
  const buffered = await h.quotaFetch('mock', init, async () => Response.json({ usage: { ...start, image_tokens: 4 } }));
  await buffered.json();

  const summarize = ({ input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens, weighted_tokens, image_tokens }) =>
    [input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens, weighted_tokens, image_tokens];
  await h.linkUsage({ id: 78, attempts: [stream.quotaAttempt, buffered.quotaAttempt], weightedTokens: 19 });
  const linked = h.ends.filter(row => row.usage_record_id === 78);
  assert.deepEqual(linked.map(summarize), [[17, 4, 10, 5, 21, 21, 6], [15, 1, 10, 3, 16, 16, 4]]);
});

test('Gemini streamed usage preserves an explicit total across cache-only or unchanged snapshots', async () => {
  const h = harness();
  const frames = [
    { promptTokenCount: 8, candidatesTokenCount: 2, cachedContentTokenCount: 4, toolUsePromptTokenCount: 1 },
    { thoughtsTokenCount: 3 },
    { totalTokenCount: 18 },
    { cachedContentTokenCount: 5, candidatesTokenCount: 2 },
    { promptTokenCount: -1 },
    {},
  ].map(usageMetadata => `data: ${JSON.stringify({ usageMetadata })}\n\n`).join('');
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(frames));
  for await (const chunk of response.body) assert.ok(chunk.length);
  const { usage_quality, input_tokens, output_tokens, cache_read_tokens, total_tokens } = h.ends.at(-1);
  assert.deepEqual({ usage_quality, input_tokens, output_tokens, cache_read_tokens, total_tokens }, {
    usage_quality: 'actual', input_tokens: 9, output_tokens: 5, cache_read_tokens: 5, total_tokens: 18,
  });
});

test('Gemini streamed usage recomputes an old total when the token components change', async () => {
  const h = harness();
  const frames = [
    { promptTokenCount: 8, candidatesTokenCount: 2, thoughtsTokenCount: 3, toolUsePromptTokenCount: 1, totalTokenCount: 18 },
    { candidatesTokenCount: 4 },
  ].map(usageMetadata => `data: ${JSON.stringify({ usageMetadata })}\n\n`).join('');
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(frames));
  for await (const chunk of response.body) assert.ok(chunk.length);
  assert.equal(h.ends.at(-1).output_tokens, 7);
  assert.equal(h.ends.at(-1).total_tokens, 16);
});

test('frozen identity stops requiring frame parses while quota still reads usage', async () => {
  const { createModelIdentity, observeModelResponse } = require('../utils/model-identity');
  const terminal = '{"type":"response.completed","response":{"model":"raw"}}';
  const oversizedForQuota = '{"model":"ignored","padding":"' + 'x'.repeat(256 * 1024) + '"}';
  const usage = '{"usage":{"input_tokens":7}}';
  const chunks = [
    Buffer.from(`data: ${terminal}\n\ndata: ${oversizedForQuota}\n\ndata: ${usage}\n\n`),
    Buffer.from(': later chunk\n\n'),
  ];
  const parse = JSON.parse;
  for (const quotaEnabled of [false, true]) {
    const h = harness();
    const raw = new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }));
    const response = quotaEnabled ? await h.quotaFetch('mock', options('key'), async () => raw) : raw;
    const identity = createModelIdentity();
    const reader = observeModelResponse(response, identity).body.getReader();
    const parsed = [];
    JSON.parse = function (text, ...args) {
      if (text === terminal || text === oversizedForQuota || text === usage) parsed.push(text);
      return parse(text, ...args);
    };
    try {
      for (const chunk of chunks) assert.equal((await reader.read()).value, chunk);
      assert.equal((await reader.read()).done, true);
    } finally {
      JSON.parse = parse;
      reader.releaseLock();
    }
    assert.deepEqual(parsed, quotaEnabled ? [terminal, usage] : [terminal]);
    assert.equal(identity.snapshot().response_model, 'raw');
    if (quotaEnabled) assert.equal(h.ends.at(-1).input_tokens, 7);
  }
});

test('shared SSE frames are parsed once even with two telemetry consumers', context => {
  const { createResponseObservation } = require('../utils/response-observation');
  const values = [];
  const observer = { maxFrameLength: 128, observe: value => values.push(value) };
  const observation = createResponseObservation(observer);
  observation.add({ ...observer });
  const parse = context.mock.method(JSON, 'parse');
  observation.push(Buffer.from('data: {"model":"raw"}\n\n'));
  observation.finish(true);
  assert.equal(parse.mock.callCount(), 1);
  assert.equal(values.length, 2);
  assert.equal(values[0], values[1]);
});

test('shared observation collects buffered identity before caller rewrites JSON', async () => {
  const h = harness();
  const { createModelIdentity, observeModelResponse } = require('../utils/model-identity');
  for (const method of ['json', 'text']) {
    const response = await h.quotaFetch('mock', options('key'), async () => new Response('{"model":"raw","usage":{"input_tokens":7}}'));
    const identity = createModelIdentity();
    assert.equal(observeModelResponse(response, identity), response);
    await response[method]();
    identity.observe({ model: 'rewritten' });
    assert.equal(identity.snapshot().response_model, 'raw');
    assert.equal(h.ends.at(-1).input_tokens, 7);
  }
});

test('cancelled shared observation lets only identity consume the residual frame', async () => {
  const h = harness();
  const { createModelIdentity, observeModelResponse } = require('../utils/model-identity');
  const bytes = new TextEncoder().encode('data: {"model":"partial","usage":{"input_tokens":999}}');
  const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); } });
  const response = await h.quotaFetch('mock', options('key'), async () => new Response(body));
  const identity = createModelIdentity();
  const reader = observeModelResponse(response, identity).body.getReader();
  assert.equal((await reader.read()).value, bytes);
  await reader.cancel();
  reader.releaseLock();
  assert.equal(identity.snapshot().response_model, 'partial');
  assert.equal(h.ends.at(-1).status, 'cancelled');
  assert.equal(h.ends.at(-1).input_tokens, undefined);
});

test('unknown usage receives estimated residual billing with exact cost conservation', async () => {
  const h = harness();
  const attempts = [];
  for (const body of ['{"usage":{"prompt_tokens":3,"completion_tokens":1}}', '{}', '{}']) {
    const r = await h.quotaFetch('mock', options('key'), async () => new Response(body));
    await r.json(); attempts.push(r.quotaAttempt);
  }
  await h.linkUsage({ id: 77, attempts, weightedTokens: 10, points: '0.000007' });
  const links = h.ends.filter(row => row.usage_record_id === 77);
  assert.deepEqual(links.map(row => row.weighted_tokens), [4, 3, 3]);
  assert.deepEqual(links.map(row => row.usage_quality), ['actual', 'estimated', 'estimated']);
  const { toMoneyMicros } = require('../utils/money');
  assert.equal(links.reduce((sum, row) => sum + toMoneyMicros(row.points), 0n), 7n);
});

test('multi-attempt billing applies observed image ratios and preserves explicit zero corrections', async () => {
  const h = harness();
  const attempts = [];
  const model = { image_ratio: 2 };
  for (const [format, frames] of [
    ['gemini', [
      { usageMetadata: { promptTokensDetails: [{ modality: 'IMAGE', tokenCount: 50 }] } },
      { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 } },
    ]],
    ['responses', [
      { response: { usage: { input_tokens: 100, output_tokens: 0, image_tokens: 50 } } },
      { usage: { input_tokens_details: { image_tokens: 0 } } },
      { response: { usage: { image_tokens: -1 } } },
    ]],
    ['anthropic', [
      { message: { usage: { input_tokens: 100, image_tokens: 25 } } },
      { usage: { output_tokens: 0 } },
    ]],
  ]) {
    const wire = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('');
    const response = await h.quotaFetch('mock', options('key', { quotaProvider: { ...provider, format }, quotaModel: model }),
      async () => new Response(wire));
    await response.body.pipeTo(new WritableStream());
    attempts.push(response.quotaAttempt);
  }
  await h.linkUsage({ id: 84, attempts, weightedTokens: 375, points: '0.000375' });
  const links = h.ends.filter(row => row.usage_record_id === 84);
  assert.deepEqual(links.map(row => row.image_tokens), [50, 0, 25]);
  assert.deepEqual(links.map(row => row.weighted_tokens), [150, 100, 125]);
  assert.deepEqual(links.map(row => row.points), ['0.000150', '0.000100', '0.000125']);
});

test('billing rounding never allocates points to zero-weight attempts when another attempt has weight', async () => {
  const h = harness();
  const attempts = [0, 1, 0, 1, 0].map((input_tokens, index) => ({
    id: String(index), metadata: { input_tokens, usage_quality: 'actual' },
  }));
  await h.linkUsage({ id: 79, attempts, weightedTokens: 2, points: '0.000003' });
  assert.deepEqual(h.ends.map(row => row.points), ['0.000000', '0.000001', '0.000000', '0.000002', '0.000000']);
  assert.ok(h.ends.every(row => row.usage_quality === 'actual'));
});

test('billing allocates sub-micro residual shares without charging zero-weight attempts', async () => {
  const h = harness();
  const attempts = [0, null, null, null].map((input, index) => ({
    id: String(index), metadata: input == null ? { usage_quality: 'unknown' } : { usage_quality: 'actual', input_tokens: input },
  }));
  await h.linkUsage({ id: 85, attempts, weightedTokens: '0.000001', points: '0.000012' });
  assert.deepEqual(h.ends.map(row => row.points), ['0.000000', '0.000004', '0.000004', '0.000004']);
  assert.deepEqual(h.ends.map(row => row.usage_quality), ['actual', 'estimated', 'estimated', 'estimated']);
});

test('billing splits points exactly when all attempt weights are zero', async () => {
  const h = harness();
  const attempts = Array.from({ length: 3 }, (_, index) => ({ id: String(index), metadata: { usage_quality: 'actual' } }));
  await h.linkUsage({ id: 80, attempts, weightedTokens: 0, points: '0.000005' });
  assert.deepEqual(h.ends.map(row => row.points), ['0.000001', '0.000002', '0.000002']);
  assert.ok(h.ends.every(row => row.usage_quality === 'estimated'));
});

test('single linked attempt uses committed billing without recalculating model cost', async () => {
  const h = harness();
  const attempt = {
    id: '1', metadata: { usage_quality: 'actual', input_tokens: 7 },
    get modelConfig() { assert.fail('committed single-attempt billing must not recalculate the weight'); },
  };
  await h.linkUsage({ id: 81, attempts: [null, attempt], weightedTokens: 9, points: '0.000009' });
  assert.deepEqual(h.ends, [{ id: '1', usage_record_id: 81, usage_quality: 'actual', input_tokens: 7, weighted_tokens: 9, points: '0.000009' }]);
});

test('explicit stage weights drive quota attribution without a second model-cost calculation', async () => {
  const h = harness();
  const captured = {
    id: '1', metadata: { usage_quality: 'actual', input_tokens: 2 },
    get modelConfig() { assert.fail('stage weight must not be recalculated'); },
  };
  const unknown = { id: '2', metadata: { usage_quality: 'unknown' } };
  await h.linkUsage({ id: 82, attemptWeights: new Map([[captured, 10], [unknown, 2]]), weightedTokens: 12, points: '0.000012' });
  assert.deepEqual(h.ends.map(row => [row.weighted_tokens, row.points, row.usage_quality]), [
    [10, '0.000010', 'actual'], [2, '0.000002', 'estimated']
  ]);
  await h.linkUsage({ id: 83, attemptWeights: new Map([[captured, 10]]), weightedTokens: 12, points: '0.000012' });
  assert.equal(h.ends.at(-1).weighted_tokens, 10);
  assert.equal(h.ends.at(-1).points, '0.000010');
  await h.linkUsage({ id: 86, attemptWeights: new Map([[captured, 5], [unknown, 0]]), weightedTokens: 12, points: '0.000024' });
  assert.deepEqual(h.ends.slice(-2).map(row => [row.weighted_tokens, row.points]), [[5, '0.000010'], [0, '0.000000']]);
});

test('real identity project/cwd snapshot and no-upstream persistence read final auth user', async () => {
  const h = harness();
  const rows = [];
  const db = { async query(sql, params) { rows.push({ sql, params }); } };
  const req = { apiUser: { userId: 9, teamId: 8, keyId: 7 } };
  await h.persistLogicalRequest({ id: 'logical', req, skips: [{ reason: 'cache_hit' }], startedAt: new Date() }, { statusCode: 200 }, db);
  assert.deepEqual(Array.from(rows[0].params).slice(1, 7), [9, 8, 7, 'project', 'session', 'test']);
  assert.equal(rows[0].params[10], 'cache_hit');
  const real = harness({ realIdentity: true });
  await real.persistLogicalRequest({ id: 'logical', req: { body: { cwd: '/workspace/project' }, headers: { 'x-session-id': 'session' } }, skips: [], startedAt: new Date() }, { statusCode: 200 }, db);
  assert.equal(rows[1].params[4], '/workspace/project');
  const identity = require('../utils/session-identity').extractRequestIdentity({ body: { cwd: '/workspace/project' }, headers: { 'x-session-id': 'session' } });
  assert.equal(identity.cwd, '/workspace/project');
  assert.equal(identity.sessionId, 'session');
});

test('PostgreSQL capture inserts complete attempts and schedules terminal sampling only once', async context => {
  const { Pool } = require('pg');
  const { randomUUID } = require('node:crypto');
  const cluster = createIsolatedPostgresFixture(context, 'terminal-once');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  const capture = require('../utils/request-quota-capture');
  await db.query('CREATE TABLE providers(id TEXT PRIMARY KEY)');
  await require('../utils/provider-quota-history').ensureQuotaHistorySchema(db);
  await capture.ensureRequestQuotaSchema(db);
  await require('../utils/quota-cycle-analysis').ensureQuotaCycleSchema(db);
  const statements = [];
  const instrumentedPool = {
    query(...args) { statements.push(args[0]); return db.query(...args); },
    async connect() {
      const client = await db.connect();
      return {
        query(...args) { statements.push(args[0]); return client.query(...args); },
        release() { client.release(); },
      };
    },
  };
  const owner = randomUUID();
  const provider = { id: 'fixture', quota_enabled: false };
  for (const mode of ['async', 'strict']) {
    const id = await capture.beginAttempt({}, provider, null, { pool: instrumentedPool, instanceId: owner, mode });
    assert.deepEqual((await db.query('SELECT capture_mode,owner_id,status FROM request_attempts WHERE id=$1', [id])).rows, [
      { capture_mode: mode, owner_id: owner, status: 'running' },
    ]);
  }
  assert.ok(statements.every(sql => !sql.startsWith('UPDATE request_attempts')));
  const id = randomUUID();
  const accountId = randomUUID();
  await db.query(`INSERT INTO provider_quota_accounts(id,identity,provider_id,label,scope) VALUES($1,'fixture','fixture','Fixture','key')`, [accountId]);
  await db.query(`INSERT INTO request_attempts(id,logical_request_id,provider_id,started_at,status,capture_status,capture_mode,account_id)
    VALUES($1,$2,'fixture',NOW(),'running','pending','async',$3)`, [id, randomUUID(), accountId]);
  await capture.endAttempt(id, { status: 'success', total_tokens: 10 }, { pool: db });
  await db.query(`UPDATE quota_capture_jobs SET status='running',lease_until=NOW()+INTERVAL '1 minute' WHERE attempt_id=$1`, [id]);
  await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key) VALUES($1,'tokens','token','daily')`, [accountId]);
  await db.query('DELETE FROM quota_cycle_dirty_attempts WHERE attempt_id=$1', [id]);
  statements.length = 0;
  await capture.endAttempt(id, { status: 'failed', usage_record_id: 77, total_tokens: 20, points: '0.000020' }, {
    pool: instrumentedPool, mode: 'strict', strictTimeoutMs: 100,
  });
  assert.equal(statements.filter(sql => sql.includes('request_attempts')).length, 1);
  assert.ok(statements.every(sql => !sql.includes('quota_capture_jobs')));
  assert.ok(statements.every(sql => !sql.includes('quota_cycle_series')));
  assert.deepEqual((await db.query('SELECT dirty,request_dirty FROM quota_cycle_series WHERE account_id=$1', [accountId])).rows,
    [{ dirty: true, request_dirty: true }]);
  assert.equal((await db.query('SELECT 1 FROM quota_cycle_dirty_attempts WHERE attempt_id=$1 AND ended_at IS NOT NULL', [id])).rowCount, 1);
  assert.deepEqual((await db.query('SELECT status,total_tokens,points,usage_record_id FROM request_attempts WHERE id=$1', [id])).rows, [
    { status: 'success', total_tokens: '20', points: '0.000020', usage_record_id: '77' },
  ]);
  assert.deepEqual((await db.query('SELECT phase,status FROM quota_capture_jobs WHERE attempt_id=$1', [id])).rows, [
    { phase: 'terminal', status: 'running' },
  ]);
  const concurrentId = randomUUID();
  await db.query(`INSERT INTO request_attempts(id,logical_request_id,provider_id,started_at,status,capture_status,capture_mode)
    VALUES($1,$2,'fixture',NOW(),'running','pending','async')`, [concurrentId, randomUUID()]);
  statements.length = 0;
  await Promise.all([
    capture.endAttempt(concurrentId, { status: 'success', input_tokens: 10 }, { pool: instrumentedPool }),
    capture.endAttempt(concurrentId, { status: 'failed', output_tokens: 5 }, { pool: instrumentedPool }),
  ]);
  assert.equal(statements.filter(sql => sql.includes('request_attempts')).length, 2);
  assert.equal(statements.filter(sql => sql.includes('INSERT INTO quota_capture_jobs')).length, 1);
  assert.deepEqual((await db.query('SELECT input_tokens,output_tokens FROM request_attempts WHERE id=$1', [concurrentId])).rows,
    [{ input_tokens: '10', output_tokens: '5' }]);
  await assert.rejects(capture.endAttempt(randomUUID(), {}, { pool: instrumentedPool }), /request_attempt_missing/);
});

test('PostgreSQL capture reads a reusable baseline and its ordered items in one query', async context => {
  const { Pool } = require('pg');
  const { randomUUID } = require('node:crypto');
  const cluster = createIsolatedPostgresFixture(context, 'quota-baseline');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  const capture = require('../utils/request-quota-capture');
  await db.query('CREATE TABLE providers(id TEXT PRIMARY KEY)');
  await require('../utils/provider-quota-history').ensureQuotaHistorySchema(db);
  await capture.ensureRequestQuotaSchema(db);
  const baselineReads = [];
  const instrumentedPool = {
    query: db.query.bind(db),
    async connect() {
      const client = await db.connect();
      return {
        query(sql, params) {
          if (sql.includes('FROM provider_quota_observation')) baselineReads.push(sql);
          return client.query(sql, params);
        },
        release() { client.release(); },
      };
    },
  };
  const provider = { id: 'fixture', name: 'Fixture', quota_enabled: true };
  const startedAt = '2026-01-01T00:00:03.000Z';
  const observedAt = '2026-01-01T00:00:01.000Z';
  const checkedAt = '2026-01-01T00:00:02.000Z';
  const attemptOptions = { pool: instrumentedPool, mode: 'async' };
  const begin = () => capture.beginAttempt({ started_at: startedAt }, provider, 'fixture-key', attemptOptions);
  const firstAttempt = await begin();
  const { account_id: accountId } = (await db.query('SELECT account_id FROM request_attempts WHERE id=$1', [firstAttempt])).rows[0];
  assert.deepEqual((await db.query('SELECT phase,status FROM quota_capture_jobs WHERE attempt_id=$1', [firstAttempt])).rows,
    [{ phase: 'baseline', status: 'pending' }]);
  const reusable = randomUUID();
  for (const [id, timestamp, status] of [[reusable, observedAt, 'partial'], [randomUUID(), checkedAt, 'success']]) {
    await db.query(`INSERT INTO provider_quota_batches(batch_id,provider_id,checked_at,source,status)
      VALUES($1,'fixture',$2,'fixture',$3)`, [id, checkedAt, status]);
    await db.query(`INSERT INTO provider_quota_observations(id,batch_id,provider_id,account_id,provider_name,source,checked_at,observed_at,status,quality)
      VALUES($1,$1::uuid::text,'fixture',$2,'Fixture','fixture',$3,$4,$5,'{"observation":true}')`, [id, accountId, checkedAt, timestamp, status]);
  }
  await db.query(`INSERT INTO provider_quota_observation_items(observation_id,account_id,provider_id,observed_at,kind,unit,window_key,remaining,quality)
    VALUES($1,$2,'fixture',$3,'tokens','token','weekly',20.50,'{"item":"weekly"}'),
          ($1,$2,'fixture',$3,'tokens','token','daily',10.25,'{"item":"daily"}')`, [reusable, accountId, observedAt]);

  baselineReads.length = 0;
  const attempt = await begin();
  assert.equal(baselineReads.length, 1);
  const { rows } = await db.query(`SELECT observation_id,sample_age_ms,reused,quality,normalized_snapshot
    FROM request_quota_samples WHERE attempt_id=$1 AND phase='baseline'`, [attempt]);
  assert.deepEqual(rows, [{
    observation_id: reusable, sample_age_ms: '2000', reused: true,
    quality: { observation: true, baseline_reference: true },
    normalized_snapshot: {
      account_id: accountId, observed_at: observedAt, checked_at: checkedAt, status: 'partial', quality: { observation: true },
      items: [['daily', '10.25'], ['weekly', '20.50']].map(([window_key, remaining]) => ({
        kind: 'tokens', unit: 'token', window_key, total: null, used: null, remaining, used_percent: null, resets_at: null,
        quality: { item: window_key },
      })),
    },
  }]);
  assert.equal((await db.query('SELECT 1 FROM quota_capture_jobs WHERE attempt_id=$1', [attempt])).rowCount, 0);
});

test('PostgreSQL capture only saves a completed sample for the current job lease', async context => {
  const { Pool } = require('pg');
  const { randomUUID } = require('node:crypto');
  const cluster = createIsolatedPostgresFixture(context, 'capture-finish');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  const capture = require('../utils/request-quota-capture');
  await db.query('CREATE TABLE providers(id TEXT PRIMARY KEY); CREATE TABLE settings(key TEXT PRIMARY KEY,value JSONB)');
  await db.query(`INSERT INTO settings VALUES('quota.request_capture_config','{"enabled":false}')`);
  await require('../utils/provider-quota-history').ensureQuotaHistorySchema(db);
  await capture.ensureRequestQuotaSchema(db);
  await require('../utils/quota-cycle-analysis').ensureQuotaCycleSchema(db);
  const accountId = randomUUID();
  await db.query(`INSERT INTO provider_quota_accounts(id,identity,provider_id,label,scope) VALUES($1,'fixture','fixture','Fixture','key')`, [accountId]);
  const jobs = [];
  for (const phase of ['baseline', 'terminal', 'terminal']) {
    const attemptId = randomUUID();
    const jobId = randomUUID();
    await db.query(`INSERT INTO request_attempts(id,logical_request_id,provider_id,started_at,status,capture_status,account_id)
      VALUES($1,$2,'fixture',NOW(),'success','pending',$3)`, [attemptId, randomUUID(), accountId]);
    await db.query(`INSERT INTO quota_capture_jobs(id,attempt_id,phase,status,account_id) VALUES($1,$2,$3,'pending',$4)`, [jobId, attemptId, phase, accountId]);
    jobs.push(jobId);
  }
  await db.query('DELETE FROM quota_cycle_dirty_attempts');
  await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key) VALUES($1,'tokens','token','daily')`, [accountId]);
  const [baselineId, terminalId, staleId] = jobs;
  const replacementLease = randomUUID();
  const statements = [];
  const instrumentedPool = {
    query: db.query.bind(db),
    async connect() {
      const client = await db.connect();
      return {
        async query(sql, params) {
          if (sql.includes('UPDATE quota_capture_jobs SET status=$3') && params[0] === staleId) {
            await db.query('UPDATE quota_capture_jobs SET lease_token=$2 WHERE id=$1', [staleId, replacementLease]);
          }
          statements.push(sql);
          return client.query(sql, params);
        },
        release() { client.release(); },
      };
    },
  };
  assert.deepEqual(await capture.runWorker({ pool: instrumentedPool }), { claimed: 3 });
  assert.ok(statements.every(sql => !sql.includes('quota_cycle_series')));
  assert.deepEqual((await db.query('SELECT dirty,request_dirty FROM quota_cycle_series WHERE account_id=$1', [accountId])).rows,
    [{ dirty: true, request_dirty: true }]);
  assert.deepEqual((await db.query(`SELECT j.id FROM quota_capture_jobs j JOIN quota_cycle_dirty_attempts d USING (attempt_id)`)).rows
    .map(row => row.id).sort(), [baselineId, terminalId].sort());
  const writes = statements.filter(sql => sql.includes('UPDATE quota_capture_jobs SET status=$3') || sql.includes('INSERT INTO request_quota_samples'));
  assert.equal(writes.length, 3);
  assert.ok(writes.every(sql => sql.includes('UPDATE quota_capture_jobs') && sql.includes('INSERT INTO request_quota_samples')));
  function expected(jobId, phase, captureStatus) {
    return { job_id: jobId, status: 'unsupported', lease_token: null, capture_status: captureStatus, sample_phase: phase,
      quality: { status: 'unsupported', error: 'capture_disabled', post_start_baseline: phase === 'baseline' }, normalized_snapshot: {} };
  }
  const { rows } = await db.query(`SELECT j.id AS job_id,j.status,j.lease_token,a.capture_status,s.phase AS sample_phase,s.quality,s.normalized_snapshot
    FROM quota_capture_jobs j JOIN request_attempts a ON a.id=j.attempt_id LEFT JOIN request_quota_samples s ON s.job_id=j.id`);
  assert.deepEqual(new Map(rows.map(row => [row.job_id, row])), new Map([
    [baselineId, expected(baselineId, 'baseline', 'pending')],
    [terminalId, expected(terminalId, 'terminal', 'unsupported')],
    [staleId, { job_id: staleId, status: 'running', lease_token: replacementLease, capture_status: 'pending', sample_phase: null,
      quality: null, normalized_snapshot: null }],
  ]));
});

test('PostgreSQL capture restores interrupted attempts with one write per batch', async context => {
  const { Pool } = require('pg');
  const { randomUUID } = require('node:crypto');
  const cluster = createIsolatedPostgresFixture(context, 'capture-recovery');
  const db = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(db);
  const capture = require('../utils/request-quota-capture');
  await db.query('CREATE TABLE providers(id TEXT PRIMARY KEY)');
  await require('../utils/provider-quota-history').ensureQuotaHistorySchema(db);
  await capture.ensureRequestQuotaSchema(db);
  const expiredOwner = randomUUID();
  const liveOwner = randomUUID();
  await db.query(`INSERT INTO quota_capture_instances(id,heartbeat_at,expires_at)
    VALUES($1,'2026-01-01T00:00:45Z',NOW()-INTERVAL '1 minute'),($2,NOW(),NOW()+INTERVAL '1 hour')`, [expiredOwner, liveOwner]);
  const pending = randomUUID();
  const unsupported = randomUUID();
  const alreadyQueued = randomUUID();
  const live = randomUUID();
  for (const [id, ownerId, second, captureStatus] of [
    [live, liveOwner, '00', 'pending'], [pending, expiredOwner, '01', 'pending'],
    [unsupported, null, '02', 'unsupported'], [alreadyQueued, expiredOwner, '03', 'unsupported'],
  ]) {
    await db.query(`INSERT INTO request_attempts(id,logical_request_id,provider_id,started_at,status,capture_status,owner_id)
      VALUES($1,$2,'fixture',$3,'running',$4,$5)`, [id, randomUUID(), `2026-01-01T00:00:${second}Z`, captureStatus, ownerId]);
  }
  await db.query(`INSERT INTO quota_capture_jobs(id,attempt_id,phase,status) VALUES($1,$2,'terminal','pending')`, [randomUUID(), alreadyQueued]);
  const statements = [];
  const pool = { query(sql, params) { statements.push(sql); return db.query(sql, params); } };
  await capture.getCaptureConfig(pool);
  statements.length = 0;
  assert.deepEqual(await capture.recoverInterruptedAttempts(pool, { recoveryBatchSize: 2 }), { recovered: 2 });
  assert.equal(statements.length, 1);
  const readState = async () => new Map((await db.query(`SELECT a.id,a.status,a.ended_at,a.termination_quality->>'end_time_basis' AS time_basis,
    j.status AS job_status,s.quality FROM request_attempts a LEFT JOIN quota_capture_jobs j ON j.attempt_id=a.id
    LEFT JOIN request_quota_samples s ON s.job_id=j.id`)).rows.map(({ id, ...rest }) => [id, rest]));
  const running = { status: 'running', ended_at: null, time_basis: null, job_status: null, quality: null };
  assert.deepEqual(await readState(), new Map([
    [live, running], [alreadyQueued, { ...running, job_status: 'pending' }],
    [pending, { status: 'failed', ended_at: new Date('2026-01-01T00:00:45Z'), time_basis: 'last_owner_heartbeat', job_status: 'pending', quality: null }],
    [unsupported, { status: 'failed', ended_at: new Date('2026-01-01T00:00:02Z'), time_basis: 'started_at_only', job_status: 'unsupported',
      quality: { status: 'unsupported', reason: 'capture_unavailable' } }],
  ]));
  assert.deepEqual(await capture.recoverInterruptedAttempts(pool), { recovered: 1 });
  assert.deepEqual((await readState()).get(alreadyQueued),
    { status: 'failed', ended_at: new Date('2026-01-01T00:00:45Z'), time_basis: 'last_owner_heartbeat', job_status: 'pending', quality: null });
  assert.deepEqual(await capture.recoverInterruptedAttempts(pool), { recovered: 0 });
});

test('logical request schema is idempotent in isolated PostgreSQL', async context => {
  const { Pool } = require('pg');
  const cluster = createIsolatedPostgresFixture(context, 'quota-logical');
  const admin = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(admin);
  const schema = `network_logical_${process.pid}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = cluster.track(new Pool({ ...cluster.connection, options: `-c search_path=${schema}` }));
  try {
    const h = harness();
    await h.ensureLogicalRequestSchema(db);
    await h.ensureLogicalRequestSchema(db);
    const id = require('node:crypto').randomUUID();
    const state = { id, req: { apiUser: { userId: 5, teamId: 6, keyId: 7 } }, startedAt: new Date(), skips: [{ reason: 'rejected_before_upstream' }] };
    await h.persistLogicalRequest(state, { statusCode: 401 }, db);
    await h.persistLogicalRequest(state, { statusCode: 401 }, db);
    const result = await db.query('SELECT * FROM quota_logical_requests');
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].user_id, 5);
    assert.equal(result.rows[0].skip_reason, 'rejected_before_upstream');
    assert.equal(result.rows[0].status, 'rejected');
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});


test('HTTP iteration, pipe, buffered consumption and protocol failure preserve terminal facts', async t => {
  const h = harness();
  const base = await mockServer(t);
  for (const method of ['arrayBuffer', 'blob', 'iterate', 'pipeTo']) {
    const stream = method === 'iterate' || method === 'pipeTo';
    const r = await h.quotaFetch(`${base}/${stream ? 'stream' : 'json'}`, options('key', { body: undefined }));
    if (method === 'iterate') for await (const chunk of r.body) assert.ok(chunk.length);
    else if (method === 'pipeTo') await r.body.pipeTo(new WritableStream({ write() {} }));
    else await r[method]();
    assert.equal(h.ends.at(-1).status, 'success');
    assert.equal(h.ends.at(-1).total_tokens, 7);
  }
  const failed = await h.quotaFetch('mock', options('key'), async () => new Response('data: {"type":"response.failed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n'));
  for await (const chunk of failed.body) assert.ok(chunk.length);
  assert.equal(h.ends.at(-1).status, 'failed');
  assert.equal(h.ends.at(-1).error_class, 'protocol_error');
  assert.equal(h.ends.at(-1).total_tokens, 3);
});

test('finish persistence is asynchronous, once-only and uses authentication set after middleware', async () => {
  const h = harness();
  const req = new EventEmitter();
  const res = new EventEmitter(); res.statusCode = 403;
  h.requestMiddleware(req, res, () => {});
  req.apiUser = { userId: 14, teamId: 15, keyId: 16 };
  res.emit('finish'); res.emit('close');
  await req._quotaRequestContext.persisted;
  assert.equal(req._quotaRequestContext.skips.length, 1);
  assert.equal(req._quotaRequestContext.signal.aborted, false);
});

function balanceHarness(db, linkUsage, {
  warn = () => {}, calculatePointsToDeduct = async ({ pointsCost }) => pointsCost,
  checkQuotaRules = async () => null,
} = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/balance'), 'utf8'), {
    module, exports: module.exports, setTimeout, clearTimeout,
    require(name) {
      if (name === '../models/database') return { pool: { async query() { return { rows: [] }; } } };
      if (name === '../logger') return { info() {}, warn, error() {} };
      if (name === './money') return require('../utils/money');
      if (name === './points-deduct') return { calculatePointsToDeduct, checkQuotaRules, hasAvailableQuota: rules =>
        Array.isArray(rules) && rules.some(rule => !rule.exceeded),
        getTeamQuotaRulesForSettlement: async (userId, teamId, client) => {
          if (!teamId) return null;
          await client.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
          return checkQuotaRules(userId, teamId, client);
        } };
      if (name === './quota-request-context') return { linkUsage };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  return args => module.exports.recordUsageAndDeduct({ pool: db, userId: 1, usageQuery: 'INSERT usage', usageValues: ['chat'], pointsCost: 2, ...args });
}

async function within(promise, ms = 3000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('billing/capture connection deadlock')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

test('billing cancellation before or during connection acquisition does not open a transaction', async () => {
  const controller = new AbortController();
  let connections = 0;
  let releases = 0;
  const bill = balanceHarness({ async connect() {
    connections++;
    controller.abort();
    return { query() { assert.fail('cancelled billing must not query'); }, release() { releases++; } };
  } }, () => assert.fail('cancelled billing must not link usage'));
  await assert.rejects(bill({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(connections, 0);
  await assert.rejects(bill({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(connections, 1);
  assert.equal(releases, 1);
});

test('billing releases max1 connection before capture and capture failure never rolls back committed debit', async () => {
  let held = false;
  let balance = 10;
  let deductions = 0;
  let commits = 0;
  let rollbacks = 0;
  let links = 0;
  const db = { async connect() {
    assert.equal(held, false, 'capture must not connect while billing holds the only client');
    held = true;
    let saved;
    return {
      async query(sql, values) {
        if (sql === 'BEGIN') saved = balance;
        if (sql === 'COMMIT') commits++;
        if (sql === 'ROLLBACK') { rollbacks++; balance = saved; }
        if (sql.startsWith('SELECT balance')) return { rows: [{ balance, team_id: null }] };
        if (sql.startsWith('UPDATE users')) { balance -= Number(values[0]); deductions++; }
        return { rows: [{ id: 22 }] };
      },
      release() { held = false; }
    };
  } };
  const bill = balanceHarness(db, async () => {
    const client = await db.connect();
    try { links++; throw new Error('capture unavailable'); } finally { client.release(); }
  });
  const result = await within(bill());
  assert.equal(result.ok, true);
  assert.equal(result.id, 22);
  assert.equal(result.pointsToDeduct, 2);
  assert.equal(balance, 8);
  assert.equal(commits, 1);
  assert.equal(rollbacks, 0);
  assert.equal(links, 1);
  await assert.rejects(bill({ pointsCost: 20 }), error => error.billingFailure === true);
  assert.equal(balance, 8);
  assert.equal(deductions, 1);
  assert.equal(commits, 1);
  assert.equal(rollbacks, 1);
  assert.equal(links, 1);
  assert.equal(held, false);
});

test('PostgreSQL max1 concurrent billing and attempt correction complete with exact debit and isolated failures', async context => {
  const { Pool } = require('pg');
  const cluster = createIsolatedPostgresFixture(context, 'quota-billing');
  const admin = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(admin);
  const schema = `network_billing_${process.pid}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = cluster.track(new Pool({ ...cluster.connection, max: 1, connectionTimeoutMillis: 1000, options: `-c search_path=${schema}` }));
  let links = 0;
  const captureWrites = [];
  const statements = [];
  db.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (sql, ...args) => { statements.push(sql); return query(sql, ...args); };
  });
  try {
    await db.query(`CREATE TABLE users(id INTEGER PRIMARY KEY,balance NUMERIC(20,6),team_id INTEGER,updated_at TIMESTAMPTZ);
      CREATE TABLE usage_records(id BIGSERIAL PRIMARY KEY,cost NUMERIC(20,6),equivalent_requests NUMERIC(18,8),image_tokens BIGINT DEFAULT 0);
      CREATE TABLE usage_detail(usage_record_id BIGINT PRIMARY KEY REFERENCES usage_records(id), cost NUMERIC(20,6) CHECK (cost >= 0));
      CREATE TABLE attempts(usage_record_id BIGINT PRIMARY KEY,points NUMERIC(20,6));
      INSERT INTO users(id,balance) VALUES(1,10)`);
    async function writeCapture({ id, points }) {
      const client = await db.connect();
      try {
        await client.query('INSERT INTO attempts VALUES($1,$2)', [id, points]);
        links++;
      } finally { client.release(); }
    }
    const bill = balanceHarness(db, usage => {
      const write = writeCapture(usage);
      captureWrites.push(write);
      return write;
    });
    const args = { usageQuery: 'INSERT INTO usage_records(cost) VALUES($1) RETURNING id', usageValues: [0] };
    const writeUsageDetail = (client, { id, pointsToDeduct }) => client.query('INSERT INTO usage_detail VALUES($1,$2)', [id, pointsToDeduct]);
    const results = await within(Promise.all([bill({ ...args, writeUsageDetail }), bill(args)]));
    assert.equal(results.every(result => result.ok && result.pointsToDeduct === 2), true);
    await within(Promise.all(captureWrites));
    assert.equal((await db.query('SELECT balance FROM users')).rows[0].balance, '6.000000');
    assert.equal((await db.query('SELECT SUM(points) AS points FROM attempts')).rows[0].points, '4.000000');
    assert.equal(links, 2);
    assert.deepEqual((await db.query('SELECT usage_records.cost, usage_detail.cost AS detail_cost FROM usage_detail JOIN usage_records ON usage_records.id=usage_detail.usage_record_id')).rows,
      [{ cost: '2.000000', detail_cost: '2.000000' }]);
    const failingCapture = balanceHarness(db, async () => {
      const client = await db.connect();
      try { throw new Error('capture fails after commit'); } finally { client.release(); }
    });
    const rollbackBefore = statements.filter(sql => sql === 'ROLLBACK').length;
    assert.equal((await within(failingCapture(args))).ok, true);
    assert.equal(statements.filter(sql => sql === 'ROLLBACK').length, rollbackBefore);
    assert.equal((await db.query('SELECT balance FROM users')).rows[0].balance, '4.000000');
    await assert.rejects(within(bill({ ...args, pointsCost: 100 })), error => error.billingFailure === true);
    await assert.rejects(within(bill({ ...args, usageQuery: 'INSERT INTO missing_table VALUES(1)' })), error => error.billingFailure === true);
    await assert.rejects(within(bill({ ...args, usageQuery: 'INSERT INTO usage_records(cost) VALUES($1)' })), { billingFailure: true, message: '用量记录未返回 ID' });
    await assert.rejects(within(bill({ ...args, writeUsageDetail: (client, { id }) => client.query('INSERT INTO usage_detail VALUES($1,-1)', [id]) })),
      error => error.billingFailure === true && error.code === '23514');
    assert.equal((await db.query('SELECT balance FROM users')).rows[0].balance, '4.000000');
    assert.equal((await db.query('SELECT COUNT(*) AS count FROM usage_records')).rows[0].count, '3');
    assert.equal(links, 2);
    assert.equal(statements.filter(sql => sql === 'ROLLBACK').length, rollbackBefore + 4);
    assert.equal((await db.query('SELECT COUNT(*) AS count FROM usage_detail')).rows[0].count, '1');

    const cancelled = new AbortController();
    await assert.rejects(within(bill({ ...args, signal: cancelled.signal, async writeUsageDetail(client, result) {
      await writeUsageDetail(client, result);
      cancelled.abort();
    } })), { name: 'AbortError' });
    assert.equal((await db.query('SELECT balance FROM users')).rows[0].balance, '4.000000');
    assert.equal((await db.query('SELECT COUNT(*) AS count FROM usage_records')).rows[0].count, '3');
    assert.equal((await db.query('SELECT COUNT(*) AS count FROM usage_detail')).rows[0].count, '1');
    assert.equal(statements.filter(sql => sql === 'ROLLBACK').length, rollbackBefore + 5);
    assert.equal(links, 2);

    const committed = new AbortController();
    const billThenDisconnect = balanceHarness(db, async () => { committed.abort(); });
    const result = await within(billThenDisconnect({ ...args, signal: committed.signal, writeUsageDetail }));
    assert.equal(result.ok, true);
    assert.equal(committed.signal.aborted, true);
    assert.equal((await db.query('SELECT balance FROM users')).rows[0].balance, '2.000000');
    assert.equal((await db.query('SELECT COUNT(*) AS count FROM usage_detail')).rows[0].count, '2');
    assert.equal(statements.filter(sql => sql === 'ROLLBACK').length, rollbackBefore + 5);
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});

test('PostgreSQL concurrent billing locks the account once before inserting usage with a user foreign key', async context => {
  const { Pool } = require('pg');
  const cluster = createIsolatedPostgresFixture(context, 'billing-lock-order');
  const db = cluster.track(new Pool({ ...cluster.connection, max: 2, options: '-c statement_timeout=2500' }));
  await cluster.assertIsolation(db);
  await db.query(`CREATE TABLE users(id INTEGER PRIMARY KEY, balance NUMERIC(20,6), team_id INTEGER, updated_at TIMESTAMPTZ);
    CREATE TABLE usage_records(id BIGSERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      cost NUMERIC(20,6), created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP, model_id TEXT, provider_id TEXT, request_type TEXT,
      tokens_used INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER, cached_tokens INTEGER, weighted_tokens BIGINT, equivalent_requests NUMERIC(18,8), image_tokens BIGINT DEFAULT 0, latency_ms INTEGER);
    CREATE TABLE teams(id INTEGER PRIMARY KEY, quota_rules JSONB);
    INSERT INTO teams VALUES(7, '[{"rule_type":"requests","rule_value":1,"duration_hours":24}]');
    INSERT INTO users(id, balance, team_id) VALUES(1, 5, 7)`);
  const quotaModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/points-deduct'), 'utf8'), {
    module: quotaModule,
    require(name) {
      if (name === '../models/database') return { pool: db };
      if (name === './money') return require('../utils/money');
      if (name === './quota-data') return { getUserQuotaBuffer: () => [{ created_at: new Date(), count: 1 }] };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  const connections = [];
  const bill = balanceHarness({ async connect() {
    const client = await db.connect();
    const statements = [];
    connections.push(statements);
    return {
      query(sql, values) { statements.push(sql); return client.query(sql, values); },
      release() { client.release(); },
    };
  } }, () => {}, { calculatePointsToDeduct: quotaModule.exports.calculatePointsToDeduct,
    checkQuotaRules: (userId, teamId, client) => quotaModule.exports.checkQuotaRules(userId, teamId, client),
    hasAvailableQuota: rules => quotaModule.exports.hasAvailableQuota(rules),
    getTeamQuotaRulesForSettlement: async (userId, teamId, client) => {
      if (!teamId) return null;
      await client.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      return quotaModule.exports.checkQuotaRules(userId, teamId, client);
    } });
  const args = { usageQuery: 'INSERT INTO usage_records(user_id, cost) VALUES($1, $2) RETURNING id', usageValues: [1, 0], weightedTokens: 2000000 };
  const results = await within(Promise.all([bill(args), bill(args)]));
  assert.deepEqual(results.map(result => result.pointsToDeduct).sort(), [0, 2]);
  assert.deepEqual((await db.query('SELECT cost FROM usage_records ORDER BY id')).rows.map(row => row.cost), ['0.000000', '2.000000']);
  assert.equal((await db.query('SELECT balance FROM users WHERE id = 1')).rows[0].balance, '3.000000');
  assert.equal(connections.flat().filter(sql => sql.startsWith('UPDATE usage_records')).length, 3);
  for (const statements of connections) {
    assert.match(statements[1], /^SELECT balance, team_id .* FOR NO KEY UPDATE$/);
    assert.equal(statements[2], 'SELECT id FROM teams WHERE id = $1 FOR UPDATE');
    assert.ok(statements.indexOf(args.usageQuery) > statements.indexOf('RELEASE SAVEPOINT model_trace_quota'));
    assert.equal(statements.filter(sql => sql.startsWith('SELECT balance')).length, 1);
  }

  await db.query('DELETE FROM usage_records');
  await db.query(`UPDATE teams SET quota_rules = '[{"rule_type":"requests","rule_value":0,"duration_hours":24}]' WHERE id=7`);
  const exhausted = await bill({ ...args, pointsCost: 99 });
  assert.equal(exhausted.pointsToDeduct, 2, 'exhausted Team rules charge weighted tokens / 1,000,000, independent of a modified pointsCost');
  await db.query('DELETE FROM usage_records');
  await db.query(`UPDATE teams SET quota_rules = '[{"rule_type":"requests","rule_value":1,"duration_hours":24}]' WHERE id=7`);
  await db.query('UPDATE users SET balance=3,team_id=NULL WHERE id=1');
  const modelTest = { exports: {} };
  const reporting = [];
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/model-test'), 'utf8'), {
    module: modelTest, AbortSignal,
    require(name) {
      if (name === '../models/database') return { pool: { async query(sql) {
        if (!sql.includes('SELECT m.id')) return { rows: [] };
        return { rows: [{ id: 'test-model', name: 'Test Model', model_enabled: true, provider_id: 'provider',
          provider_enabled: true, base_url: 'https://upstream.example', api_key: 'synthetic',
          model_multiplier: 1, cache_multiplier: 1, image_ratio: 2, automatic_billing_rates_enabled: true }] };
      } } };
      if (name === './billing') return { calculateCost: (_model, usage) => {
        assert.equal(_model.automatic_billing_rates_enabled, true);
        assert.equal(_model.image_ratio, 2);
        assert.equal(usage.imageTokens, 0);
        return { weightedTokens: 2000000, pointsCost: 2 };
      } };
      if (name === './balance') return { recordUsageAndDeduct: bill };
      if (name === './quota-data') return { recordQuotaData: (...entry) => reporting.push(entry) };
      if (name === '../logger') return { info() {}, warn() {} };
      if (name === './url-validator') {
        const validate = async url => ({ ok: true, url: new URL(url) });
        return { ...require('../utils/url-validator'), validateUrl: validate, validateProviderUrl: validate };
      }
      if (name === '../proxy-pool') return {
        getProxyAgent: async () => null,
        proxyFetch: async () => Response.json({ choices: [{ message: { content: 'test response' } }], usage: { prompt_tokens: 2, completion_tokens: 3, prompt_tokens_details: { image_tokens: 0 } } }),
      };
      return require(name.startsWith('./') ? `../utils/${name.slice(2)}` : name);
    },
  });
  const { testModel } = modelTest.exports;
  const result = await testModel('test-model', 1);
  assert.equal(result.ok, true);
  assert.equal(result.cost, 2, 'model tests keep their normal-balance charge');
  assert.deepEqual((await db.query('SELECT request_type, tokens_used, cost FROM usage_records')).rows,
    [{ request_type: 'model_test', tokens_used: 5, cost: '2.000000' }]);
  assert.equal((await quotaModule.exports.checkQuotaRules(1, 7))[0].used, 1, 'a persisted test is counted once while its reporting data is buffered');
  const rejected = await testModel('test-model', 1);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, '积分不足');
  assert.deepEqual(reporting, [[1, 'Test Model', 5, 2000000, 2]]);
  assert.equal((await quotaModule.exports.checkQuotaRules(1, 7))[0].used, 1, 'failed test settlement leaves no usage');
  assert.equal((await db.query('SELECT balance FROM users WHERE id = 1')).rows[0].balance, '1.000000');

  await context.test('settlement uses the locked team after a transfer or removal', async () => {
    await db.query(`UPDATE teams SET quota_rules = '[{"rule_type":"requests","rule_value":1,"duration_hours":24}]' WHERE id = 7;
      INSERT INTO teams VALUES (8, '[{"rule_type":"requests","rule_value":10,"duration_hours":24}]');
      INSERT INTO users(id, balance, team_id) VALUES (2, 5, 7)`);
    const settling = { ...args, userId: 2, usageValues: [2, 0], pointsCost: 1.5 };

    await db.query('UPDATE users SET team_id = 8 WHERE id = 2');
    assert.equal((await within(bill({ ...settling, teamId: 7 }))).pointsToDeduct, 0);

    await db.query('UPDATE users SET team_id = NULL WHERE id = 2');
    assert.equal((await within(bill({ ...settling, teamId: 8 }))).pointsToDeduct, 1.5);
    assert.deepEqual((await db.query('SELECT cost FROM usage_records WHERE user_id = 2 ORDER BY id')).rows,
      [{ cost: '0.000000' }, { cost: '1.500000' }]);
    assert.equal((await db.query('SELECT balance FROM users WHERE id = 2')).rows[0].balance, '3.500000');
  });
});

test('slow begin does not delay forwarding and late id receives one combined terminal and billing update', async () => {
  const h = harness();
  const begin = h.capture.beginAttempt;
  h.capture.beginAttempt = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 1500));
    return begin(...args);
  };
  const started = Date.now();
  let sentAt;
  const r = await h.quotaFetch('mock', options('key'), async () => {
    sentAt = Date.now();
    return new Response('{"usage":{"prompt_tokens":2,"completion_tokens":1}}');
  });
  assert.ok(sentAt - started < 1000);
  await r.json();
  await h.linkUsage({ attempt: r.quotaAttempt, id: 123, points: 2 });
  assert.ok(Date.now() - started < 1300);
  await r.quotaAttempt.persistence;
  assert.equal(h.ends.length, 1);
  assert.equal(h.ends.at(-1).id, h.begins[0].id);
  assert.equal(h.ends.at(-1).usage_record_id, 123);
  assert.equal(h.ends.at(-1).status, 'success');
  assert.equal(h.persistenceHealth.pending, 0);
  assert.ok(h.persistenceHealth.timedOut > 0);
});

test('attempt persistence coalesces queued updates and can retry an unchanged failed write', async () => {
  const h = harness();
  const captureEnd = h.capture.endAttempt;
  let release;
  let started;
  let failNext = false;
  const entered = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  h.capture.endAttempt = async (id, snapshot) => {
    if (snapshot.usage_record_id == null) {
      started();
      await blocked;
    }
    if (failNext) {
      failNext = false;
      throw new Error('fixture end write failed');
    }
    await captureEnd(id, snapshot);
  };
  const response = await h.quotaFetch('mock', options('key'), async () => new Response('{}'));
  const attempt = response.quotaAttempt;
  const consumed = response.json();
  await entered;
  const updates = [1, 2, 3].map(points => h.linkUsage({ attempt, id: 84, points }));
  assert.equal(h.persistenceHealth.pending, 1);
  release();
  await Promise.all([consumed, ...updates]);
  assert.deepEqual(h.ends.map(row => [row.status, row.usage_record_id, row.points]), [
    ['success', undefined, undefined], ['success', 84, 3],
  ]);
  failNext = true;
  await h.linkUsage({ attempt, id: 84, points: 4 });
  assert.equal(h.ends.length, 2);
  await h.linkUsage({ attempt, id: 84, points: 4 });
  assert.equal(h.ends.at(-1).points, 4);
  await h.linkUsage({ attempt, id: 84, points: 4 });
  assert.equal(h.ends.length, 3);
});

test('pending config/end cannot block forwarding, EOF or usage linking', async () => {
  const h = harness();
  h.capture.getCaptureConfig = () => new Promise(() => {});
  h.capture.endAttempt = () => new Promise(() => {});
  let sentAt;
  const started = Date.now();
  const r = await h.quotaFetch('mock', options('key'), async () => {
    sentAt = Date.now();
    return new Response('data: [DONE]\n\n');
  });
  assert.ok(sentAt - started < 1000);
  const reader = r.body.getReader();
  await reader.read();
  const eof = Date.now();
  assert.equal((await reader.read()).done, true);
  assert.ok(Date.now() - eof < 1000);
  await within(h.linkUsage({ attempt: r.quotaAttempt, id: 5 }), 1000);
});

test('capture pending operations are capped and strict has a separate bounded budget', async () => {
  const h = harness();
  h.capture.getCaptureConfig = async () => ({ mode: 'strict' });
  const r = await h.quotaFetch('mock', options('key'), async () => new Response('{}'));
  assert.equal(r.quotaAttempt.deadline, 25000);
  await r.json();
  h.persistenceHealth.pending = 1000;
  const previous = h.begins.length;
  const skipped = await h.quotaFetch('mock', options('key'), async () => new Response('{}'));
  await skipped.json();
  assert.equal(h.begins.length, previous);
  assert.ok(h.persistenceHealth.rejected > 0);
});

test('committed fusion billing returns while its selected attempt links are pending', async () => {
  const { storage } = harness();
  let held = false;
  let committed = false;
  let linked;
  let rejectCapture;
  const capture = new Promise((_, reject) => { rejectCapture = reject; });
  const success = { ended: true, metadata: { status: 'success' } };
  const attemptWeights = new Map([[success, 7]]);
  const attempts = [success, { ended: true, metadata: { status: 'success' } }];
  const warnings = [];
  const db = { async connect() {
    held = true;
    return { async query(sql) {
      if (sql === 'COMMIT') committed = true;
      if (sql.startsWith('SELECT balance')) return { rows: [{ balance: 10 }] };
      return { rows: [{ id: 1 }] };
    }, release() { held = false; } };
  } };
  const bill = balanceHarness(db, usage => {
    linked = { usage, committed, held };
    return capture;
  }, { warn: message => warnings.push(message) });
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  const result = await Promise.race([
    storage.run({ attempts }, () => bill({ quotaAttemptWeights: attemptWeights, weightedTokens: 7 })),
    nextTurn()
  ]);
  assert.ok(result, 'billing must return without waiting for capture');
  assert.equal(result.ok, true);
  const { usage, committed: captureAfterCommit, held: captureHeldClient } = linked;
  assert.equal(captureAfterCommit, true);
  assert.equal(captureHeldClient, false);
  assert.deepEqual({ ...usage }, { id: 1, points: 2, weightedTokens: 7, attemptWeights });
  assert.equal(usage.attemptWeights, attemptWeights);
  rejectCapture(new Error('late capture failure'));
  await nextTurn();
  assert.deepEqual(warnings, ['[QuotaRequestDegraded] operation=link_usage reason=capture_unavailable']);
});

test('ordinary billing leaves attempt selection to quota capture even when an SQL value is fusion', async () => {
  const { storage } = harness();
  const attempts = [{ ended: true, metadata: { status: 'success' } }];
  const db = { async connect() {
    return { async query(sql) {
      return { rows: [sql.startsWith('SELECT balance') ? { balance: 10 } : { id: 1 }] };
    }, release() {} };
  } };
  const captures = [];
  const bill = balanceHarness(db, usage => captures.push(usage));
  await storage.run({ attempts }, () => bill({ usageValues: ['fusion'] }));
  assert.equal(captures.length, 1);
  assert.equal(captures[0].attemptWeights, undefined);
});

test('real rejected logical request never persists credential text in project/session', async context => {
  const { Pool } = require('pg');
  const cluster = createIsolatedPostgresFixture(context, 'quota-redaction');
  const admin = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(admin);
  const schema = `network_redaction_${process.pid}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = cluster.track(new Pool({ ...cluster.connection, options: `-c search_path=${schema}` }));
  try {
    const h = harness({ realIdentity: true });
    await h.ensureLogicalRequestSchema(db);
    await h.persistLogicalRequest({ id: require('node:crypto').randomUUID(), startedAt: new Date(), skips: [{ reason: 'rejected_before_upstream' }],
      req: { body: { project: 'api_key=sk-review-secret' }, headers: { 'x-session-id': 'Bearer sk-review-secret' } } }, { statusCode: 401 }, db);
    const row = (await db.query('SELECT * FROM quota_logical_requests')).rows[0];
    assert.equal(JSON.stringify(row).includes('sk-review-secret'), false);
    assert.match(row.project_id, /^redacted:[a-f0-9]{64}$/);
    assert.match(row.session_id, /^redacted:[a-f0-9]{64}$/);
    assert.equal(row.status, 'rejected');
    assert.equal(h.safeText('a'.repeat(1000), 128).length, 128);
  } finally { await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
});
