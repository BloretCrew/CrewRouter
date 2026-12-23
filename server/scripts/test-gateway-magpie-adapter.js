'use strict';
// 验证 Magpie 网关适配器：探测、目录拉取、媒体与路由组归一化、价格元数据映射、错误处理。
const assert = require('node:assert/strict');
const http = require('node:http');
const magpie = require('../utils/gateway-adapters/magpie');
const validator = require('../utils/url-validator');
const store = require('../utils/provider-private-origins-store');

async function main() {
  assert.throws(() => magpie.normalizeRootUrl('file:///etc/passwd'), /HTTP\(S\)/);
  assert.throws(() => magpie.normalizeRootUrl('https://u:p@example.com'), /不带凭据/);
  assert.equal(magpie.normalizeRootUrl('http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425');
  assert.equal(magpie.normalizeRootUrl('https://gw.example.test/'), 'https://gw.example.test');
  assert.deepEqual(magpie.buildChildDefaults({ base_url: 'http://127.0.0.1:3425/v1/' }), {
    base_url: 'http://127.0.0.1:3425',
    format: 'openai',
    endpoints: [
      { url: 'http://127.0.0.1:3425', format: 'responses', enabled: true, label: 'Responses' },
      { url: 'http://127.0.0.1:3425', format: 'anthropic', enabled: true, label: 'Anthropic' },
      { url: 'http://127.0.0.1:3425', format: 'gemini', enabled: true, label: 'Gemini' },
    ],
  });

  // 归一化与价格
  const chat = magpie.normalizeEntry({
    id: 'openai/gpt-5', owned_by: 'openai', display_name: 'GPT-5', reasoning: true,
    context_window: 400000, max_output_tokens: 128000, modalities: { input: ['text', 'image'], output: ['text'] },
    native_endpoints: ['/v1/chat/completions', '/v1/responses'],
    magpie_by: 'OpenAI', magpie_price: { input: 1.25, output: 10, cache_read: 0.125, cache_write: 2 },
  }, 'chat');
  assert.equal(chat.upstream_provider, 'openai');
  assert.equal(chat.kind, 'provider');
  assert.equal(chat.model_kind, 'chat');
  assert.equal(chat.reasoning, true);
  assert.equal(chat.supports_images, true);
  assert.deepEqual(chat.price_usd_per_million, { input: 1.25, output: 10, cached_read: 0.125 });
  assert.equal(chat.context_length, 400000);
  assert.equal(chat.max_output_tokens, 128000);

  const group = magpie.normalizeEntry({
    id: 'group/my-team', owned_by: 'openai', display_name: 'My Team', magpie_by: 'routing group',
  }, 'chat');
  assert.equal(group.upstream_provider, 'group');
  assert.equal(group.kind, 'group');

  const auto = magpie.normalizeEntry({ id: 'auto/gpt-5', owned_by: 'openai' }, 'chat');
  assert.equal(auto.upstream_provider, 'group');
  assert.equal(auto.kind, 'group');

  const image = magpie.normalizeEntry({
    id: 'openai/gpt-image-1', owned_by: 'openai', display_name: 'GPT Image', kind: 'image',
    modalities: { input: ['text', 'image'], output: ['image'] },
    supported_endpoint_types: ['image-generation'],
  }, 'media');
  assert.equal(image.model_kind, 'image');
  assert.equal(image.supports_images, true);

  const embedding = magpie.normalizeEntry({
    id: 'openai/text-embedding-3', owned_by: 'openai', kind: 'embedding',
    native_endpoints: ['/v1/embeddings'],
  }, 'media');
  assert.equal(embedding.model_kind, 'embedding');
  assert.deepEqual(embedding.native_endpoints, ['/v1/embeddings']);

  // OpenRouter pricing fallback when magpie_price absent
  const fallback = magpie.normalizeEntry({
    id: 'a/b', owned_by: 'a', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' },
  }, 'chat');
  assert.deepEqual(fallback.price_usd_per_million, { input: 3, output: 15, cached_read: 0.3 });

  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/hello') return res.end(JSON.stringify({ name: 'magpie', version: '1.2.3' }));
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ object: 'list', data: [
        { id: 'openai/gpt-5', owned_by: 'openai', display_name: 'GPT-5', reasoning: true, modalities: { input: ['text', 'image'] }, magpie_price: { input: 1.25, output: 10, cache_read: 0.125 } },
        { id: 'group/team-a', owned_by: 'openai', display_name: 'Team A', magpie_by: 'routing group' },
        { id: 'auto/gpt-5', owned_by: 'openai', display_name: 'Auto GPT-5' },
      ] }));
    }
    if (req.url.startsWith('/v1/models?kind=')) {
      return res.end(JSON.stringify({ object: 'list', data: [
        { id: 'openai/gpt-image-1', owned_by: 'openai', display_name: 'GPT Image', kind: 'image', modalities: { input: ['text', 'image'], output: ['image'] } },
        { id: 'openai/text-embedding-3', owned_by: 'openai', display_name: 'Embed 3', kind: 'embedding', native_endpoints: ['/v1/embeddings'] },
        { id: 'openai/whisper', owned_by: 'openai', display_name: 'Whisper', kind: 'transcription', native_endpoints: ['/v1/audio/transcriptions'] },
      ] }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const previousLoad = store.getProviderPrivateOrigins;
  try {
    store.getProviderPrivateOrigins = async () => origin;
    validator.setProviderPrivateOrigins(origin);

    const gateway = { base_url: origin, api_key: 'gw-secret', options: { include_chat: true, include_media: true, include_groups: true } };
    const hello = await magpie.probe(gateway);
    assert.deepEqual(hello, { ok: true, type: 'magpie', version: '1.2.3' });
    assert.equal(requests.at(-1).headers.authorization, 'Bearer gw-secret');

    const entries = await magpie.fetchCatalog(gateway);
    assert.equal(entries.length, 6, JSON.stringify(entries.map(e => e.upstream_model_id)));
    const byId = Object.fromEntries(entries.map(e => [e.upstream_model_id, e]));
    assert.equal(byId['openai/gpt-5'].model_kind, 'chat');
    assert.equal(byId['group/team-a'].kind, 'group');
    assert.equal(byId['auto/gpt-5'].kind, 'group');
    assert.equal(byId['openai/gpt-image-1'].model_kind, 'image');
    assert.equal(byId['openai/text-embedding-3'].model_kind, 'embedding');
    assert.equal(byId['openai/whisper'].model_kind, 'transcription');

    const chatReq = requests.find(r => r.url === '/v1/models');
    assert.equal(chatReq.headers['x-magpie-drawers'], '1');
    assert.equal(chatReq.headers['x-magpie-prices'], '1');
    assert.equal(chatReq.headers.authorization, 'Bearer gw-secret');
    const mediaReq = requests.find(r => r.url.startsWith('/v1/models?kind='));
    assert.equal(mediaReq.headers['x-magpie-videomakers'], '1');
    assert.equal(mediaReq.headers['x-magpie-serving'], '1');
    assert.ok(mediaReq.url.includes('kind=image,video,embedding,rerank,speech,transcription'));

    // 过滤范围
    const chatOnly = await magpie.fetchCatalog({ ...gateway, options: { include_chat: true, include_media: false, include_groups: false } });
    assert.deepEqual(chatOnly.map(e => e.upstream_model_id), ['openai/gpt-5']);
    const mediaOnly = await magpie.fetchCatalog({ ...gateway, options: { include_chat: false, include_media: true, include_groups: false } });
    assert.deepEqual(mediaOnly.map(e => e.upstream_model_id).sort(), ['openai/gpt-image-1', 'openai/text-embedding-3', 'openai/whisper']);

    // 探测类型不匹配
    const fakeServer = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ name: 'other' })); });
    await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
    try {
      const fakeOrigin = `http://127.0.0.1:${fakeServer.address().port}`;
      store.getProviderPrivateOrigins = async () => `${origin},${fakeOrigin}`;
      validator.setProviderPrivateOrigins(`${origin},${fakeOrigin}`);
      await assert.rejects(magpie.probe({ base_url: fakeOrigin }), /不是 Magpie/);
    } finally { await new Promise(resolve => fakeServer.close(resolve)); }

    // 非 JSON / 空列表
    const badServer = http.createServer((req, res) => { res.statusCode = 200; res.end('not-json'); });
    await new Promise(resolve => badServer.listen(0, '127.0.0.1', resolve));
    try {
      const badOrigin = `http://127.0.0.1:${badServer.address().port}`;
      store.getProviderPrivateOrigins = async () => `${origin},${badOrigin}`;
      validator.setProviderPrivateOrigins(`${origin},${badOrigin}`);
      await assert.rejects(magpie.fetchCatalog({ base_url: badOrigin }), /不是 JSON/);
    } finally { await new Promise(resolve => badServer.close(resolve)); }

    const emptyServer = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ object: 'list', data: [] })); });
    await new Promise(resolve => emptyServer.listen(0, '127.0.0.1', resolve));
    try {
      const emptyOrigin = `http://127.0.0.1:${emptyServer.address().port}`;
      store.getProviderPrivateOrigins = async () => `${origin},${emptyOrigin}`;
      validator.setProviderPrivateOrigins(`${origin},${emptyOrigin}`);
      await assert.rejects(magpie.fetchCatalog({ base_url: emptyOrigin }), /没有可用模型/);
    } finally { await new Promise(resolve => emptyServer.close(resolve)); }
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.getProviderPrivateOrigins = previousLoad;
    validator.setProviderPrivateOrigins('');
  }
  console.log('Magpie gateway adapter tests passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
