'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { zstdCompressSync } = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter, getEventListeners } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { combineAbortSignals, releaseCombinedAbortSignal, waitForResponseDrain } = require('../utils/request-lifecycle');
const { createStreamReaderCleanup, watchClientStreamReader } = require('../utils/stream-reader-cleanup');
const { MAX_UPSTREAM_ATTEMPTS, canRetryUpstreamError, isTerminalUpstreamError } = require('../utils/upstream-retry-policy');

const filename = path.resolve(__dirname, '../proxy-pool.js');
const localRequire = createRequire(filename);
const logs = [];
let queryProxySettings;
let dispatchAxios;
const sandbox = {
  module: { exports: {} },
  require(name) {
    if (name === './models/database') return { pool: { query(sql) {
      if (!queryProxySettings) assert.fail('Database access is forbidden');
      return queryProxySettings(sql);
    } } };
    if (name === './logger') return { info: line => logs.push(line), warn: line => logs.push(line) };
    if (name === './utils/quota-request-context') return { quotaFetch: (url, options, transport) => transport(url, options) };
    if (name === 'axios') {
      const axios = localRequire(name);
      return Object.assign(options => dispatchAxios ? dispatchAxios(options) : axios(options), { isCancel: axios.isCancel });
    }
    return localRequire(name);
  },
  process, Buffer, URL, URLSearchParams, AbortController, AbortSignal, Response, Headers, ReadableStream, setTimeout, clearTimeout
};
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
const { getProxyAgent, getProxyRoute, proxyFetch } = sandbox.module.exports;

test('proxy route resolves system settings once and keeps the selected agent contract', async () => {
  const url = 'http://proxy.example:8080';
  let reads = 0;
  let applyAll = true;
  queryProxySettings = async sql => {
    assert.match(sql, /system_proxy_enabled/);
    reads++;
    return { rows: [
      { key: 'system_proxy_enabled', value: JSON.stringify(applyAll) },
      { key: 'system_proxy_url', value: JSON.stringify(url) },
    ] };
  };
  try {
    const global = await getProxyRoute({ id: 'provider' });
    assert.equal(reads, 1);
    assert.equal(global.maxAttempts, 1);
    assert.equal(global.proxyInfo.proxyId, 'system:global');
    assert.equal(global.proxyInfo.proxyUrl, url);
    global.proxyInfo.agent.destroy();

    applyAll = false;
    const single = await getProxyAgent({ id: 'provider', proxy_enabled: true, proxy_mode: 'single', proxy_use_system: true });
    assert.equal(reads, 2);
    assert.equal(single.proxyId, 'single:provider');
    assert.equal(single.proxyUrl, url);
    single.agent.destroy();

    const direct = await getProxyRoute({ id: 'provider' });
    assert.equal(reads, 3);
    assert.equal(direct.proxyInfo, null);
    assert.equal(direct.maxAttempts, 1);
  } finally { queryProxySettings = undefined; }
});

test('proxy pool keeps affinity and caps attempts from the resolved list', async () => {
  const proxies = Array.from({ length: MAX_UPSTREAM_ATTEMPTS + 1 }, (_, index) => ({
    id: `proxy-${index}`, url: `http://proxy.example:${8000 + index}`, enabled: index !== 0,
  }));
  const provider = { id: 'pool-provider', proxy_enabled: true, proxy_pool: proxies };
  const first = await getProxyRoute(provider, 'test-affinity');
  const second = await getProxyRoute(provider, 'test-affinity');
  try {
    assert.equal(first.maxAttempts, MAX_UPSTREAM_ATTEMPTS);
    assert.notEqual(first.proxyInfo.proxyId, proxies[0].id);
    assert.equal(second.proxyInfo.proxyId, first.proxyInfo.proxyId);
  } finally {
    first.proxyInfo?.agent.destroy();
    second.proxyInfo?.agent.destroy();
  }
});

test('proxy route retries each enabled candidate at most once using the same settings read', async () => {
  let reads = 0;
  const proxies = Array.from({ length: 4 }, (_, index) => ({
    id: `proxy-${index}`, url: `http://proxy.example:${9000 + index}`, enabled: index !== 0,
  }));
  queryProxySettings = async () => {
    reads++;
    return { rows: [{ key: 'proxy_pool_manual_proxies', value: JSON.stringify(proxies) }] };
  };
  const selected = [];
  try {
    const route = await getProxyRoute({ id: 'global-pool-provider', proxy_enabled: true }, 'request-affinity');
    for (let proxy = route.proxyInfo; proxy; proxy = route.nextProxy()) selected.push(proxy);
    assert.equal(reads, 1);
    assert.equal(route.maxAttempts, 3);
    assert.deepEqual(selected.map(proxy => proxy.proxyId).sort(), proxies.slice(1).map(proxy => proxy.id));
  } finally {
    queryProxySettings = undefined;
    for (const proxy of selected) proxy.agent.destroy();
  }
});

async function withServer(run) {
  let count = 0;
  const received = new EventEmitter();
  const timers = new Set();
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    count++;
    received.emit('request', req.url);
    if (req.url.startsWith('/redirect')) { res.writeHead(307, { Location: '/target' }); res.end(); return; }
    if (req.url.startsWith('/pending')) return;
    if (['/zstd', '/zstd-pending', '/zstd-invalid'].includes(req.url)) {
      res.once('close', () => received.emit('upstream-close', req.url));
      res.writeHead(200, { 'Content-Encoding': 'zstd' });
      const frame = req.url === '/zstd-invalid' ? Buffer.from('invalid zstd frame') : zstdCompressSync('compressed upstream body');
      if (req.url === '/zstd') res.end(frame);
      else res.write(frame);
      return;
    }
    if (req.url.startsWith('/truncate')) {
      res.writeHead(200, { 'Content-Length': '1000' });
      res.write('partial');
      const timer = setTimeout(() => { timers.delete(timer); res.destroy(); }, 25);
      timers.add(timer);
      return;
    }
    if (req.url.startsWith('/stream')) {
      res.writeHead(200);
      res.write('first');
      return;
    }
    if (req.url.startsWith('/reset')) { req.socket.destroy(); return; }
    res.end('ok');
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agent = new http.Agent();
  try {
    await run({ base: `http://127.0.0.1:${server.address().port}`, agent, received, count: () => count });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    agent.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

function assertTerminal(error, context) {
  assert.equal(canRetryUpstreamError(error, context), false);
  assert.equal(isTerminalUpstreamError(error, context), true);
  return true;
}

test('fetch adapter does not copy buffered upstream bytes before a body read', async () => {
  const upstream = new PassThrough();
  const payload = Buffer.from('one complete upstream chunk');
  upstream.end(payload);
  dispatchAxios = async config => ({ config, data: upstream, status: 200, headers: {} });
  try {
    const context = {};
    const response = await proxyFetch('http://fixture.invalid', { requestContext: context });
    await nextTurn();
    assert.equal(upstream.readableLength, payload.length);
    assert.equal(context.lastAttempt.phase, 'headers');
    assert.equal(await response.text(), payload.toString());
    assert.equal(context.lastAttempt.phase, 'completed');
  } finally {
    dispatchAxios = undefined;
    upstream.destroy();
  }
});

test('upstream response construction failure closes the source and reports failure once', async () => {
  const upstream = new PassThrough();
  dispatchAxios = async config => ({ config, data: upstream, status: 200, headers: { 'invalid header': 'value' } });
  const context = {};
  const terminals = [];
  try {
    await assert.rejects(proxyFetch('http://fixture.invalid', {
      requestContext: context,
      quotaOnTerminal: (status, error) => terminals.push({ status, error }),
    }), error => {
      assert.equal(error.name, 'TypeError');
      assert.equal(terminals[0]?.error, error);
      return true;
    });
    await nextTurn();
    assert.equal(upstream.destroyed, true);
    assert.equal(context.lastAttempt.responseStarted, true);
    assert.equal(context.lastAttempt.phase, 'failed');
    assert.deepEqual(terminals.map(event => event.status), ['failed']);
  } finally {
    dispatchAxios = undefined;
    upstream.destroy();
  }
});

test('bodyless responses drain without decoding representation headers', async () => {
  const upstream = new PassThrough();
  upstream.end();
  dispatchAxios = async config => ({ config, data: upstream, status: 304, headers: { 'content-encoding': 'zstd' } });
  const context = {};
  try {
    const response = await proxyFetch('http://fixture.invalid', { requestContext: context });
    assert.equal(response.body, null);
    assert.equal(response.headers.get('content-encoding'), 'zstd');
    await nextTurn();
    assert.equal(context.lastAttempt.phase, 'completed');
  } finally {
    dispatchAxios = undefined;
    upstream.destroy();
  }
});

test('pre-aborted options/context signals never send or consume budget', async () => {
  await withServer(async ({ base, agent, count }) => {
    for (const source of ['options', 'context']) {
      const controller = new AbortController();
      controller.abort();
      const context = { upstreamAttempts: 4, signal: source === 'context' ? controller.signal : undefined };
      const live = new AbortController();
      await assert.rejects(proxyFetch(base, {
        agent, requestContext: context, signal: source === 'options' ? controller.signal : live.signal
      }), error => error.code === 'ERR_CANCELED' && assertTerminal(error, context));
      assert.equal(context.upstreamAttempts, 4);
      assert.equal(context.lastAttempt, undefined);
    }
    assert.equal(count(), 0);
  });
});

test('either merged signal cancels real Axios while awaiting headers', async () => {
  await withServer(async ({ base, agent, received, count }) => {
    for (const source of ['options', 'context']) {
      const optionsController = new AbortController();
      const contextController = new AbortController();
      const context = { signal: contextController.signal };
      const arrived = new Promise(resolve => received.once('request', resolve));
      const request = proxyFetch(base + '/pending', { agent, signal: optionsController.signal, requestContext: context });
      const rejected = assert.rejects(request, error => error.name === 'AbortError' && assertTerminal(error, context));
      await arrived;
      (source === 'options' ? optionsController : contextController).abort();
      await rejected;
      assert.equal(context.upstreamAttempts, 1);
      assert.equal(context.lastAttempt.responseStarted, false);
      assert.equal(context.lastAttempt.phase, 'failed');
    }
    assert.equal(count(), 2);
  });
});

test('2xx truncated body is terminal for buffered and reader consumption', async () => {
  await withServer(async ({ base, agent }) => {
    for (const readerMode of [false, true]) {
      const context = {};
      const response = await proxyFetch(base + '/truncate', { agent, requestContext: context });
      assert.equal(response.status, 200);
      assert.equal(context.lastAttempt.responseStarted, true);
      assert.equal(context.lastAttempt.status, 200);
      await assert.rejects(async () => {
        if (!readerMode) return response.text();
        const reader = response.body.getReader();
        try { while (!(await reader.read()).done) {} } finally { reader.releaseLock(); }
      }, error => assertTerminal(error, context));
      assert.equal(context.lastAttempt.phase, 'failed');
      assert.equal(context.upstreamAttempts, 1);
    }
  });
});

test('Zstd decoding drains completed responses and closes the source on body cancellation', { skip: !zstdCompressSync, timeout: 2000 }, async () => {
  await withServer(async ({ base, agent, received }) => {
    const response = await proxyFetch(base + '/zstd', { agent });
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(await response.text(), 'compressed upstream body');

    const closed = new Promise(resolve => received.on('upstream-close', url => {
      if (url === '/zstd-pending') resolve();
    }));
    const context = {};
    const pending = await proxyFetch(base + '/zstd-pending', { agent, requestContext: context });
    await pending.body.cancel();
    await closed;
    assert.equal(context.lastAttempt.phase, 'failed');
  });
});

test('invalid Zstd closes the source and reports a terminal body error', { skip: !zstdCompressSync, timeout: 2000 }, async () => {
  await withServer(async ({ base, agent, received, count }) => {
    const closed = new Promise(resolve => received.once('upstream-close', resolve));
    const context = {};
    const response = await proxyFetch(base + '/zstd-invalid', { agent, requestContext: context });
    await assert.rejects(response.text(), error => assertTerminal(error, context));
    assert.equal(await closed, '/zstd-invalid');
    assert.equal(context.lastAttempt.phase, 'failed');
    assert.equal(count(), 1);
  });
});

test('context cancellation remains active after 2xx headers', async () => {
  await withServer(async ({ base, agent }) => {
    const controller = new AbortController();
    const context = { signal: controller.signal };
    const response = await proxyFetch(base + '/stream', {
      agent, signal: new AbortController().signal, requestContext: context
    });
    const rejected = assert.rejects(response.text(), error => assertTerminal(error, context));
    controller.abort();
    await rejected;
    assert.equal(context.lastAttempt.status, 200);
    assert.equal(context.lastAttempt.responseStarted, true);
  });
});

test('timeout and connection reset are terminal on real HTTP', async () => {
  await withServer(async ({ base, agent }) => {
    const context = {};
    await assert.rejects(proxyFetch(base + '/pending', {
      agent, signal: AbortSignal.timeout(40), requestContext: context
    }), error => error.name === 'TimeoutError' && assertTerminal(error, context));
    const resetContext = {};
    await assert.rejects(proxyFetch(base + '/reset', { agent, requestContext: resetContext }),
      error => error.code === 'ECONNRESET' && assertTerminal(error, resetContext));
  });
});

test('shared concurrent budget sends exactly 12 requests, never counts rejection', async () => {
  await withServer(async ({ base, agent, count }) => {
    const context = {};
    const results = await Promise.allSettled(Array.from({ length: 20 }, async () => {
      const response = await proxyFetch(base, { agent, requestContext: context });
      return response.text();
    }));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 12);
    const rejected = results.filter(result => result.status === 'rejected');
    assert.equal(rejected.length, 8);
    for (const result of rejected) {
      assert.equal(result.reason.code, 'upstream_attempt_limit');
      assertTerminal(result.reason, context);
    }
    assert.equal(count(), 12);
    assert.equal(context.upstreamAttempts, 12);
    assert.equal(context.lastAttempt.number, 12);
    await assert.rejects(proxyFetch(base, { agent, requestContext: context }),
      error => error.code === 'upstream_attempt_limit');
    assert.equal(context.upstreamAttempts, 12);
    assert.equal(count(), 12);
  });
});

test('concurrent contexts isolate attempt state and cancellation', async () => {
  await withServer(async ({ base, agent, received }) => {
    const controller = new AbortController();
    const canceled = { signal: controller.signal };
    const successful = {};
    const arrived = new Promise(resolve => received.once('request', resolve));
    const pending = proxyFetch(base + '/pending', { agent, requestContext: canceled });
    const rejected = assert.rejects(pending, error => assertTerminal(error, canceled));
    await arrived;
    const response = await proxyFetch(base, { agent, requestContext: successful });
    assert.equal(await response.text(), 'ok');
    controller.abort();
    await rejected;
    assert.equal(canceled.lastAttempt.responseStarted, false);
    assert.equal(successful.lastAttempt.responseStarted, true);
    assert.equal(successful.lastAttempt.phase, 'completed');
    assert.notEqual(canceled.lastAttempt, successful.lastAttempt);
  });
});

test('refused connection can retry until budget exhausted', async () => {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const agent = new http.Agent();
  const context = {};
  try {
    for (let number = 1; number <= 12; number++) {
      await assert.rejects(proxyFetch(`http://127.0.0.1:${port}`, { agent, requestContext: context }), error => {
        assert.equal(error.code, 'ECONNREFUSED');
        assert.equal(canRetryUpstreamError(error, context), number < 12);
        return true;
      });
      assert.equal(context.upstreamAttempts, number);
    }
    await assert.rejects(proxyFetch(`http://127.0.0.1:${port}`, { agent, requestContext: context }),
      error => error.code === 'upstream_attempt_limit' && assertTerminal(error, context));
  } finally { agent.destroy(); }
});

test('retry policy is a conservative allowlist', () => {
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']) {
    assert.equal(canRetryUpstreamError({ code }, {}), true);
    assertTerminal({ code }, { lastAttempt: { responseStarted: true, status: 200 } });
    assertTerminal({ code }, { lastAttempt: { responseStarted: false, status: 503 } });
    assertTerminal({ code, response: { status: 500 } }, {});
  }
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'ERR_CANCELED', 'ABORT_ERR', 'upstream_attempt_limit', 'EPIPE', 'UNKNOWN']) {
    assertTerminal({ code }, {});
  }
  for (const name of ['AbortError', 'CanceledError', 'TimeoutError']) assertTerminal({ name, code: 'ENOTFOUND' }, {});
  assertTerminal(new Error('unknown failure'), {});
});

test('attempt logs expose only anonymous state, never request secrets', async () => {
  await withServer(async ({ base, agent }) => {
    const start = logs.length;
    const response = await proxyFetch(base + '/secret-path?token=secret-query', {
      agent, method: 'POST', headers: { authorization: 'Bearer secret-header' }, body: 'secret-body', requestContext: {}
    });
    await response.text();
    const lines = logs.slice(start);
    assert(lines.length >= 3);
    for (const line of lines) {
      assert.match(line, /^\[UpstreamAttempt\] request=untracked purpose=unspecified number=\d+ phase=(sending|headers|completed|failed) status=(none|\d+) responseStarted=(true|false)$/);
      assert(!line.includes('secret'));
      assert(!line.includes(base));
    }
  });
});

test('drain wait resolves or rejects and cleans all listeners', { timeout: 1500 }, async () => {
  for (const event of ['drain', 'close', 'finish', 'ended-before-drain', 'error', 'abort', 'preabort', 'closed', 'ready']) {
    const res = new EventEmitter();
    res.writableNeedDrain = event !== 'ready';
    res.destroyed = event === 'closed';
    const controller = new AbortController();
    if (event === 'preabort') controller.abort();
    const promise = waitForResponseDrain(res, controller.signal);
    const completion = ['drain', 'ready'].includes(event)
      ? promise : assert.rejects(promise);
    if (event === 'abort') controller.abort();
    else if (event === 'error') res.emit('error', new Error('fixture error'));
    else if (event === 'ended-before-drain') { res.writableEnded = true; res.emit('drain'); }
    else if (['drain', 'close', 'finish'].includes(event)) res.emit(event);
    await completion;
    for (const name of ['drain', 'close', 'finish', 'error']) assert.equal(res.listenerCount(name), 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

test('ending a backpressured writable without close rejects the drain wait', { timeout: 1500 }, async () => {
  let completeWrite;
  const res = new Writable({
    autoDestroy: false,
    highWaterMark: 1,
    write(_chunk, _encoding, callback) { completeWrite = callback; },
  });
  assert.equal(res.write('frame'), false);
  const pending = assert.rejects(waitForResponseDrain(res), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  res.end();
  completeWrite();
  await pending;
  assert.equal(res.writableFinished, true);
  assert.equal(res.destroyed, false);
  for (const name of ['drain', 'close', 'finish', 'error']) assert.equal(res.listenerCount(name), 0);
});

test('concurrent reader cleanup shares cancellation and releases the lock once', { timeout: 1500 }, async () => {
  let settleCancellation;
  let startCancellation;
  const cancellationStarted = new Promise(resolve => { startCancellation = resolve; });
  const cancellation = new Promise(resolve => { settleCancellation = resolve; });
  let canceled = 0;
  let released = 0;
  const cleanup = createStreamReaderCleanup({
    cancel() { canceled++; startCancellation(); return cancellation; },
    releaseLock() { released++; },
  });
  try {
    const first = cleanup.close();
    const second = cleanup.close();
    assert.equal(first, second);
    await cancellationStarted;
    assert.equal(released, 0);
    cleanup.interrupt();
    await Promise.all([first, second]);
    assert.equal(cleanup.close(), first);
    assert.equal(canceled, 1);
    assert.equal(released, 1);
  } finally {
    settleCancellation();
  }
});

test('stream writer waits for drain and samples backpressure without counting accepted writes', async () => {
  const res = new EventEmitter();
  const samples = [];
  const upstream = watchClientStreamReader({}, res, undefined, count => samples.push(count));
  res.write = () => true;
  await upstream.write('accepted');
  assert.equal(upstream.backpressureCount, 0);
  res.write = () => false;
  try {
    for (let count = 1; count <= 11; count++) {
      const pending = upstream.write('blocked');
      assert.equal(res.listenerCount('drain'), 1);
      res.emit('drain');
      await pending;
    }
    assert.equal(upstream.backpressureCount, 11);
    assert.deepEqual(samples, [1, 2, 3, 10]);
  } finally {
    await upstream.close();
  }
  assert.equal(res.listenerCount('close'), 0);
});

test('stream writer detects a synchronous close before registering for drain', { timeout: 1500 }, async () => {
  const res = new EventEmitter();
  let canceled = false;
  const upstream = watchClientStreamReader({ cancel() { canceled = true; } }, res);
  res.write = () => { res.emit('close'); return false; };
  try {
    await assert.rejects(upstream.write('frame'), { code: 'ERR_CANCELED' });
    assert.equal(res.listenerCount('drain'), 0);
  } finally {
    await upstream.close();
  }
  assert.equal(canceled, true);
});

test('response finish cancels a pending upstream read without a close event', { timeout: 1500 }, async () => {
  let canceled = 0;
  const body = new ReadableStream({ cancel() { canceled++; } });
  const reader = body.getReader();
  const res = new EventEmitter();
  const upstream = watchClientStreamReader(reader, res);
  try {
    const pending = reader.read();
    res.emit('finish');
    assert.equal((await pending).done, true);
    assert.throws(upstream.assertConnected, { code: 'ERR_CANCELED' });
  } finally {
    await upstream.close();
  }
  assert.equal(canceled, 1);
  assert.equal(body.locked, false);
  assert.equal(res.listenerCount('finish'), 0);
  assert.equal(res.listenerCount('close'), 0);
});

test('fallback combined signals retain abort reason and release listeners', () => {
  const lifecycleFilename = path.resolve(__dirname, '../utils/request-lifecycle.js');
  const fallback = { module: { exports: {} }, AbortSignal: {}, AbortController };
  vm.runInNewContext(fs.readFileSync(lifecycleFilename, 'utf8'), fallback, { filename: lifecycleFilename });
  const { combineAbortSignals: combine, releaseCombinedAbortSignal: release } = fallback.module.exports;
  for (const abort of [true, false]) {
    const first = new AbortController();
    const second = new AbortController();
    const signal = combine(first.signal, second.signal);
    assert.equal(getEventListeners(first.signal, 'abort').length, 1);
    if (abort) {
      const reason = new Error('fixture reason');
      second.abort(reason);
      assert.equal(signal.reason, reason);
    } else release(signal);
    assert.equal(getEventListeners(first.signal, 'abort').length, 0);
    assert.equal(getEventListeners(second.signal, 'abort').length, 0);
  }
  const preaborted = new AbortController();
  preaborted.abort(new Error('already aborted'));
  const live = new AbortController();
  const signal = combine(live.signal, preaborted.signal);
  assert.equal(signal.reason, preaborted.signal.reason);
  assert.equal(getEventListeners(live.signal, 'abort').length, 0);
  assert.equal(combineAbortSignals(live.signal, live.signal), live.signal);
  releaseCombinedAbortSignal(live.signal);
});


test('generation POST does not follow redirects outside the attempt budget', async () => {
  await withServer(async ({ base, agent, count }) => {
    const context = {};
    const response = await proxyFetch(base + '/redirect', { method: 'POST', body: '{}', agent, requestContext: context });
    assert.equal(response.status, 307);
    await response.text();
    assert.equal(count(), 1);
    assert.equal(context.upstreamAttempts, 1);
  });
});

test('duplicate provider credentials are attempted once in either selection mode', () => {
  const { buildKeyAttemptOrder } = require('../utils/provider-keys');
  for (const api_key_select_mode of ['order', 'weight']) {
    const keys = buildKeyAttemptOrder({ api_key_select_mode, api_keys: ['first', 'first', 'second'] });
    assert.equal(keys.length, 2);
    assert.deepEqual(new Set(keys), new Set(['first', 'second']));
  }
});


test('retry classification uses the failed attempt during shared concurrent calls', () => {
  const context = { lastAttempt: { responseStarted: true, status: 200 } };
  assert.equal(canRetryUpstreamError({ code: 'ECONNREFUSED', upstreamAttempt: { responseStarted: false, status: null } }, context), true);
  assert.equal(canRetryUpstreamError({ code: 'ECONNREFUSED', upstreamAttempt: { responseStarted: true, status: 200 } }, { lastAttempt: { responseStarted: false } }), false);
});
