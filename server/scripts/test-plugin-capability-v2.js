'use strict';

// 能力导向插件扩展契约测试：路由策略、模型解析钩子、提示词模板/上下文提供者、
// 只读观察者、MCP resources/prompts、工具超时/Agent 可见性与 host 权限门控。

const assert = require('node:assert/strict');
const hooks = require('../plugins/hooks');
const routing = require('../utils/provider-routing');
const prompts = require('../utils/plugin-prompt-registry');
const mcpProviders = require('../mcp/plugin-mcp-providers');
const tools = require('../utils/plugin-tool-registry');
const modelResolution = require('../routes/gateway/model-resolution');
const host = require('../plugins/host');

const wait = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

async function testProviderRouting() {
  hooks.unsubscribePlugin('cap-routing');
  const candidates = [
    { id: 'a', name: 'A', weight: 1, api_key: 'secret-a' },
    { id: 'b', name: 'B', weight: 2, api_key: 'secret-b' },
    { id: 'c', name: 'C', weight: 1 },
  ];
  let seenPayload = null;
  hooks.subscribe('cap-routing', 'provider:select', async (payload) => {
    seenPayload = payload;
    return { order: ['c', 'ghost', 'b', 'c'] };
  });
  const ordered = await routing.applyProviderSelect({ candidates, group: 'g', providerId: 'a' });
  assert.deepEqual(ordered.map(item => item.id), ['c', 'b', 'a']);
  assert.equal('api_key' in seenPayload.candidates[0], false, '路由策略不能看到密钥');
  assert.ok(seenPayload.capabilities.some(item => item.id === 'a' && item.healthy === true));

  // 越权/非法返回与异常都 fail-open
  hooks.unsubscribePlugin('cap-routing');
  hooks.subscribe('cap-routing', 'provider:select', async () => ({ order: ['not-a-candidate'] }));
  const fallback = await routing.applyProviderSelect({ candidates, group: 'g' });
  assert.deepEqual(fallback.map(item => item.id), ['a', 'b', 'c']);
  hooks.unsubscribePlugin('cap-routing');
  hooks.subscribe('cap-routing', 'provider:select', async () => { throw new Error('boom'); });
  const afterError = await routing.applyProviderSelect({ candidates, group: 'g' });
  assert.deepEqual(afterError.map(item => item.id), ['a', 'b', 'c']);

  hooks.unsubscribePlugin('cap-routing');
  hooks.subscribe('cap-routing', 'proxy:select', async () => ['p2', 'bad', 'p1']);
  const proxies = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  assert.deepEqual((await routing.applyProxySelect({ candidates: proxies, providerId: 'a' })).map(item => item.id), ['p2', 'p1', 'p3']);
  hooks.unsubscribePlugin('cap-routing');
}

async function testModelResolutionHooks() {
  hooks.unsubscribePlugin('cap-model');
  hooks.subscribe('cap-model', 'model:queue', async () => ['queue-b', 'queue-a']);
  hooks.subscribe('cap-model', 'model:resolve', async () => ({ queue: ['queue-a', 'evil', 'queue-a'] }));
  const req = {
    body: { model: 'requested', messages: [{ role: 'user', content: 'hi' }] },
    apiUser: { userId: 7, teamId: 3, keyId: 9 },
  };
  const resolved = await modelResolution.resolveRequestModelQueue(req, {
    userId: 7, keyId: 9, modelQueue: ['queue-a', 'queue-b'], currentModelId: 'queue-a', harnessModels: {},
  }, { requestType: 'chat' });
  assert.deepEqual(resolved.queue, ['queue-a']);
  assert.equal(modelResolution.normalizeQueueResult({ queue: ['x', 'x'] }, ['a']), null);
  hooks.unsubscribePlugin('cap-model');
}

async function testPromptRegistry() {
  prompts.reset();
  prompts.registerTemplate({
    pluginId: 'cap-prompts',
    name: 'team-template',
    description: 'team prompt',
    match: { requestTypes: ['openai'] },
    template: 'Team={{vars.team}} Model={{model}}',
  });
  prompts.registerContextProvider({
    pluginId: 'cap-prompts',
    name: 'team-context',
    match: { requestTypes: ['openai'] },
    provide: async () => 'CTX-TEAM',
  });
  const req = {
    body: { model: 'gpt-x', metadata: { prompt_vars: { team: 'infra' } }, messages: [{ role: 'user', content: 'hi' }] },
    apiUser: { userId: 1, username: 'u' },
  };
  const applied = await prompts.applyRequestExtensions(req, { model: 'gpt-x', requestType: 'openai' });
  assert.deepEqual(applied.appliedTemplates, ['team-template']);
  assert.deepEqual(applied.appliedContextProviders, ['team-context']);
  assert.equal(req.body.messages[0].role, 'system');
  assert.match(req.body.messages[0].content, /Team=infra Model=gpt-x/);
  assert.match(req.body.messages[0].content, /CTX-TEAM/);
  // 同一个请求不重复追加
  await prompts.applyRequestExtensions(req, { model: 'gpt-x', requestType: 'openai' });
  assert.equal(req.body.messages.filter(m => m.role === 'system').length, 1);

  const anthropicReq = { body: { model: 'claude', system: 'base', messages: [] } };
  await prompts.appendSystemText(anthropicReq.body, 'extra');
  assert.equal(anthropicReq.body.system, 'base\n\nextra');
  const responsesReq = { body: { instructions: 'base', input: 'hi' } };
  await prompts.appendSystemText(responsesReq.body, 'extra');
  assert.equal(responsesReq.body.instructions, 'base\n\nextra');
  const geminiReq = { body: { systemInstruction: { parts: [{ text: 'base' }] } } };
  assert.equal(await prompts.appendSystemText(geminiReq.body, 'extra'), true);
  assert.equal(geminiReq.body.systemInstruction.parts.length, 2);

  prompts.registerContextProvider({ pluginId: 'cap-prompts', name: 'broken', provide: async () => { throw new Error('ctx fail'); } });
  const safeReq = { body: { messages: [] } };
  await prompts.applyRequestExtensions(safeReq, { requestType: 'openai' });
  assert.ok(Array.isArray(safeReq.body.messages));
  assert.equal(prompts.unregisterPlugin('cap-prompts'), 3);
}

async function testObserver() {
  const events = [];
  hooks.unsubscribePlugin('cap-observer');
  hooks.subscribe('cap-observer', 'gateway:observe', async (payload) => { events.push(payload.event); return payload; });
  const summary = hooks.summarizeForObserver('gateway:requestReceived', { body: { secret: 'TOKEN' }, model: 'm1' }, { requestType: 'openai' });
  assert.equal(summary.event, 'request.received');
  assert.equal('body' in summary, false);
  assert.ok(summary.bodyBytes > 0);
  hooks.emitObserver('gateway:requestReceived', { body: { secret: 'TOKEN' }, model: 'm1' }, { requestType: 'openai' });
  hooks.observe({ event: 'request.completed', status: 200, latencyMs: 5, model: 'm1', requestType: 'openai' });
  await wait(40);
  assert.ok(events.some(event => event.event === 'request.received'));
  assert.ok(events.some(event => event.event === 'request.completed'));
  hooks.unsubscribePlugin('cap-observer');
}

async function testMcpProviders() {
  mcpProviders.reset();
  const resource = mcpProviders.registerResource({
    pluginId: 'cap-mcp', name: 'stats', description: 'stats',
    read: () => ({ ok: true, count: 2 }),
  });
  assert.equal(resource.uri, 'crewrouter://plugins/cap-mcp/stats');
  assert.throws(() => mcpProviders.registerResource({ pluginId: 'cap-mcp', name: 'bad uri', read() {} }), /名称无效/);
  assert.throws(() => mcpProviders.registerResource({ pluginId: 'cap-mcp', name: 'xy', uri: 'crewrouter://other/xy', read() {} }), /URI/);
  const resources = require('../mcp/resources');
  assert.ok((await resources.listResources()).some(item => item.uri === resource.uri));
  const contents = await resources.readResource(resource.uri, {});
  assert.equal(contents[0].mimeType, 'application/json');
  assert.match(contents[0].text, /"count": 2/);

  const prompt = mcpProviders.registerPrompt({
    pluginId: 'cap-mcp', name: 'helper', description: 'help',
    arguments: [{ name: 'q', required: true }],
    get: (args) => `answer ${args.q}`,
  });
  assert.equal(prompt.name, 'cap_mcp_helper');
  const promptsApi = require('../mcp/prompts');
  assert.ok((await promptsApi.listPrompts()).some(item => item.name === 'cap_mcp_helper'));
  const result = await promptsApi.getPrompt('cap_mcp_helper', { q: '42' });
  assert.equal(result.messages[0].content.text, 'answer 42');
  assert.equal(mcpProviders.unregisterPlugin('cap-mcp'), 2);
}

async function testToolsAndHost() {
  tools.reset();
  let signalSeen = null;
  tools.register({
    pluginId: 'cap-tools', name: 'cap_tools_echo', description: 'echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    timeoutMs: 1000,
    agents: ['agent-a'],
    handler: async (args, ctx) => { signalSeen = ctx.signal; return { text: args.text }; },
  });
  const ok = await tools.execute('cap_tools_echo', { text: 'hi' }, { userId: 1 });
  assert.deepEqual(ok, { text: 'hi' });
  assert.ok(signalSeen instanceof AbortSignal);
  assert.equal(tools.listForContext({ agent: 'agent-b' }).length, 0);
  assert.equal(tools.listForContext({ agent: 'agent-a' }).length, 1);
  tools.register({
    pluginId: 'cap-tools', name: 'cap_tools_slow', description: 'slow',
    inputSchema: { type: 'object', properties: {} },
    timeoutMs: 100,
    handler: async () => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 300)),
  });
  const timedOut = await tools.execute('cap_tools_slow', {}, {});
  assert.match(timedOut.error, /超时/);
  assert.throws(() => tools.register({
    pluginId: 'cap-tools', name: 'cap_tools_bad', description: 'bad',
    inputSchema: { type: 'object' }, timeoutMs: 999999, handler: () => ({ ok: true }),
  }), /timeoutMs/);
  tools.unregisterPlugin('cap-tools');

  const ctx = host.buildContext({
    id: 'cap-host',
    manifest: { id: 'cap-host', name: 'Host', permissions: ['prompts:modify', 'mcp:register', 'observer:register', 'gateway:modify', 'provider:register'] },
    config: {},
  }, hooks, '[cap-host]');
  assert.equal(typeof ctx.registerPromptTemplate, 'function');
  assert.equal(typeof ctx.registerMcpResource, 'function');
  assert.equal(typeof ctx.registerMcpPrompt, 'function');
  ctx.on('gateway:observe', async payload => payload);
  ctx.on('model:resolve', async payload => payload);
  ctx.on('proxy:select', async payload => payload);
  assert.throws(() => ctx.on('unknown:hook', () => {}), /未知或不允许/);
  hooks.unsubscribePlugin('cap-host');

  const noPermCtx = host.buildContext({
    id: 'cap-host-none',
    manifest: { id: 'cap-host-none', name: 'NoPerm', permissions: [] },
    config: {},
  }, hooks, '[cap-none]');
  assert.equal(noPermCtx.registerPromptTemplate, undefined);
  assert.equal(noPermCtx.registerMcpResource, undefined);
  assert.ok(host.KNOWN_PERMISSIONS.has('observer:register'));
  assert.ok(host.KNOWN_PERMISSIONS.has('prompts:modify'));
  assert.ok(host.KNOWN_PERMISSIONS.has('mcp:register'));
  assert.equal(host.HOOK_PERMISSIONS['gateway:observe'], 'observer:register');
  assert.equal(host.HOOK_PERMISSIONS['model:resolve'], 'provider:register');
  assert.equal(host.HOOK_PERMISSIONS['proxy:select'], 'provider:register');
  prompts.reset();
  mcpProviders.reset();
}

(async () => {
  hooks.unsubscribePlugin('cap-routing');
  hooks.unsubscribePlugin('cap-model');
  hooks.unsubscribePlugin('cap-observer');
  await testProviderRouting();
  await testModelResolutionHooks();
  await testPromptRegistry();
  await testObserver();
  await testMcpProviders();
  await testToolsAndHost();
  console.log('PASS capability v2 plugin extensions: routing, model hooks, prompts/context, observer, MCP providers, tools, host permissions');
})().catch((error) => { console.error('FAIL', error); process.exit(1); });
