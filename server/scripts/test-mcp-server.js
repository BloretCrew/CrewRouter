'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createMcpRouter } = require('../routes/mcp');

function startTestServer() {
  const app = express();
  app.use(express.json());

  const calls = [];

  // Mock internal CR routes so contract-engine's callSelfHttp exercises real HTTP
  app.get('/api/instance', (_req, res) => res.json({ edition: 'team', name: 'CrewRouter Test' }));
  app.get('/api/version', (_req, res) => res.json({ version: '27.0.0-test' }));
  app.get('/api/user/current-model', (_req, res) => res.json({ modelId: 'gpt-4.1' }));
  app.put('/api/user/current-model', (req, res) => {
    calls.push({ path: '/api/user/current-model', body: req.body });
    res.json({ ok: true, modelId: req.body.modelId });
  });
  app.get('/api/user/models', (_req, res) => res.json([
    { id: 'gpt-4.1', name: 'GPT-4.1' },
    { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
  ]));
  app.get('/api/user/api-keys', (_req, res) => res.json([
    { id: 'key-1', name: 'dev-key', key_value: 'sk-1234567890abcdef', secret: 'super-secret' },
  ]));
  app.post('/api/user/api-keys', (req, res) => {
    res.status(201).json({ id: 'key-2', name: req.body.name, api_key: 'sk-created9876543210' });
  });
  app.put('/api/user/api-keys/:id/request-model-bindings', (req, res) => {
    calls.push({ path: `/api/user/api-keys/${req.params.id}/request-model-bindings`, body: req.body });
    res.json({ ok: true, id: req.params.id, bindings: req.body });
  });
  app.put('/api/user/api-keys/:id/models', (req, res) => {
    calls.push({ path: `/api/user/api-keys/${req.params.id}/models`, body: req.body });
    res.json({ ok: true, id: req.params.id, models: req.body.models });
  });
  app.delete('/api/user/api-keys/:id', (req, res) => {
    calls.push({ method: 'DELETE', path: `/api/user/api-keys/${req.params.id}` });
    res.json({ ok: true, deleted: req.params.id });
  });
  app.get('/api/user/stats', (_req, res) => res.json({ totalRequests: 42, totalTokens: 12000 }));
  app.get('/api/user/usage', (_req, res) => res.json({ items: [] }));
  app.get('/api/user/balance', (_req, res) => res.json({ balance: 99.5, refund_balance: 0 }));
  app.post('/v1/chat/completions', (req, res) => {
    calls.push({ path: '/v1/chat/completions', body: req.body });
    res.json({ id: 'chatcmpl-1', model: req.body.model, choices: [{ message: { role: 'assistant', content: 'pong' } }] });
  });

  const mcpRouter = createMcpRouter({
    resolveAuth: async (req) => {
      const auth = String(req.headers.authorization || '');
      if (auth === 'Bearer user-token') {
        return { authType: 'api_key', userId: 10, username: 'alice', isAdmin: false, scopes: null };
      }
      if (auth === 'Bearer admin-token') {
        return { authType: 'oauth_app', userId: 1, username: 'root', isAdmin: true, scopes: ['gateway:invoke', 'console:read', 'console:write', 'keys:manage', 'providers:manage', 'admin:manage'] };
      }
      if (auth === 'Bearer low-scope-token') {
        return { authType: 'oauth_app', userId: 10, username: 'alice', isAdmin: false, scopes: ['gateway:invoke'] };
      }
      return null;
    },
  });

  app.use('/mcp', mcpRouter);

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        calls,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function rpc(baseUrl, token, method, params, extraHeaders = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, headers: res.headers, json, text };
}

test('MCP unauthenticated request returns 401 with RFC 9728 WWW-Authenticate', async (t) => {
  const { server, baseUrl } = await startTestServer();
  t.after(() => server.close());

  const res = await rpc(baseUrl, null, 'initialize', {});
  assert.equal(res.status, 401);
  const wwwAuth = res.headers.get('www-authenticate') || '';
  assert.match(wwwAuth, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
});

test('MCP initialize, session lifecycle, SSE response, and tools/list RBAC', async (t) => {
  const { server, baseUrl } = await startTestServer();
  t.after(() => server.close());

  const init = await rpc(baseUrl, 'user-token', 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get('mcp-session-id');
  assert.ok(sessionId);
  assert.equal(init.json.result.serverInfo.name, 'crewrouter-mcp');

  // User tools/list must exclude admin-only tools
  const userTools = await rpc(baseUrl, 'user-token', 'tools/list', {}, { 'mcp-session-id': sessionId });
  const userToolNames = userTools.json.result.tools.map((x) => x.name);
  assert.ok(userToolNames.includes('cr_switch_model_binding'));
  assert.ok(!userToolNames.includes('cr_toggle_provider'));

  // Low-scope OAuth token only gets gateway + non-scoped tools
  const lowTools = await rpc(baseUrl, 'low-scope-token', 'tools/list', {});
  const lowToolNames = lowTools.json.result.tools.map((x) => x.name);
  assert.ok(lowToolNames.includes('cr_chat'));
  assert.ok(!lowToolNames.includes('cr_create_key'));

  // Admin gets admin tools
  const adminTools = await rpc(baseUrl, 'admin-token', 'tools/list', {});
  const adminToolNames = adminTools.json.result.tools.map((x) => x.name);
  assert.ok(adminToolNames.includes('cr_toggle_provider'));

  // SSE-only Accept header returns text/event-stream
  const sseRes = await rpc(baseUrl, 'user-token', 'ping', {}, {
    accept: 'text/event-stream',
    'mcp-session-id': sessionId,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
  assert.match(sseRes.text, /^event: message\ndata: /);

  // DELETE closes session
  const del = await fetch(`${baseUrl}/mcp`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer user-token', 'mcp-session-id': sessionId },
  });
  assert.equal(del.status, 204);

  const afterDel = await rpc(baseUrl, 'user-token', 'ping', {}, { 'mcp-session-id': sessionId });
  assert.equal(afterDel.status, 404);
});

test('MCP model switching, masking, chat, and high-risk confirmation', async (t) => {
  const { server, baseUrl, calls } = await startTestServer();
  t.after(() => server.close());

  // 1. Switch model binding
  const sw = await rpc(baseUrl, 'user-token', 'tools/call', {
    name: 'cr_switch_model_binding',
    arguments: { keyId: 'key-1', mode: 'request-model-bindings', bindings: { 'claude-sonnet-4': 'gpt-4.1' } },
  });
  const swData = JSON.parse(sw.json.result.content[0].text);
  assert.equal(swData.ok, true);
  assert.equal(calls.at(-1).path, '/api/user/api-keys/key-1/request-model-bindings');

  // 2. Masking on list_keys vs allowCreatedKey on create_key
  const listKeys = await rpc(baseUrl, 'user-token', 'tools/call', { name: 'cr_list_keys', arguments: {} });
  const keysData = JSON.parse(listKeys.json.result.content[0].text);
  assert.equal(keysData.data[0].secret, '[REDACTED]');
  assert.match(keysData.data[0].key_value, /^sk-123\*\*\*cdef$/);

  const createKey = await rpc(baseUrl, 'user-token', 'tools/call', {
    name: 'cr_create_key',
    arguments: { name: 'new-mcp-key' },
  });
  const createdData = JSON.parse(createKey.json.result.content[0].text);
  assert.equal(createdData.data.api_key, 'sk-created9876543210');

  // 3. cr_chat
  const chat = await rpc(baseUrl, 'user-token', 'tools/call', {
    name: 'cr_chat',
    arguments: { model: 'gpt-4.1', messages: [{ role: 'user', content: 'ping' }] },
  });
  const chatData = JSON.parse(chat.json.result.content[0].text);
  assert.equal(chatData.data.choices[0].message.content, 'pong');

  // 4. Contract engine search & high-risk confirmation
  const searchOps = await rpc(baseUrl, 'user-token', 'tools/call', {
    name: 'cr_list_operations',
    arguments: { search: 'api-keys', method: 'DELETE' },
  });
  const opsData = JSON.parse(searchOps.json.result.content[0].text);
  assert.ok(opsData.operations.length > 0);
  const delOpId = opsData.operations.find((o) => o.path === '/api/user/api-keys/:id')?.operationId;
  assert.ok(delOpId);

  const previewDel = await rpc(baseUrl, 'user-token', 'tools/call', {
    name: 'cr_invoke_operation',
    arguments: { operationId: delOpId, pathParams: { id: 'key-1' } },
  });
  const previewJson = JSON.parse(previewDel.json.result.content[0].text);
  assert.equal(previewJson.requiresConfirmation, true);

  const execDel = await rpc(baseUrl, 'user-token', 'tools/call', {
    name: 'cr_invoke_operation',
    arguments: { operationId: delOpId, pathParams: { id: 'key-1' }, confirm: true },
  });
  const execJson = JSON.parse(execDel.json.result.content[0].text);
  assert.equal(execJson.ok, true);
  assert.equal(execJson.data.deleted, 'key-1');
});

test('MCP resources and prompts work end-to-end', async (t) => {
  const { server, baseUrl } = await startTestServer();
  t.after(() => server.close());

  const resList = await rpc(baseUrl, 'user-token', 'resources/list', {});
  assert.ok(resList.json.result.resources.some((r) => r.uri === 'crewrouter://models'));

  const resRead = await rpc(baseUrl, 'user-token', 'resources/read', { uri: 'crewrouter://models' });
  assert.match(resRead.json.result.contents[0].text, /gpt-4\.1/);

  const promptList = await rpc(baseUrl, 'user-token', 'prompts/list', {});
  assert.ok(promptList.json.result.prompts.some((p) => p.name === 'switch-model-for-client'));

  const promptGet = await rpc(baseUrl, 'user-token', 'prompts/get', {
    name: 'switch-model-for-client',
    arguments: { targetModel: 'gpt-4.1' },
  });
  assert.match(promptGet.json.result.messages[0].content.text, /gpt-4\.1/);
});
