'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildPages } = require('../tui/pages');
const { runPagedTui } = require('../tui/engine');
const { terminal, tick, until, clickText } = require('./helpers/tty');

function makeRuntime() { return { client: {}, cfg: { tui: { days: 30 } }, profileName: 'test' }; }
function fixtureApi(calls = []) {
  return async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/user/model-library') return { teams: [{ team_id: 2, team_name: 'Team A', providers: [{ provider_id: 'p1', provider_name: 'Provider A', model_count: 2, visible_model_count: 2, test_summary: { tested: 2, success: 1, avg_latency_ms: 42 } }] }], starred_models: [], available_series: ['S'], total_models: 2 };
    if (path === '/api/user/api-keys') return [{ id: 1, name: 'Main Key', permissions: ['gateway.chat'], current_model_name: 'Bound Model', model_queue: [] }];
    if (path === '/api/user/team/2/provider/p1/models') return { models: [{ model_id: 'm1', name: 'Model One', alias: 'Model One Alias', provider: 'p1', team_id: 2, team_name: 'Team A', provider_name: 'Provider A', series: 'S', model_multiplier: 1.2, input_price_per_1k_tokens: 0.1, output_price_per_1k_tokens: 0.2, description: 'A useful model', test_ok: true, test_latency_ms: 21, is_starred: true, tags: [{ name: 'Featured' }] }, { model_id: 'm2', name: 'Model Two', provider: 'p1', team_id: 2, team_name: 'Team A', provider_name: 'Provider A', test_ok: false, test_error: 'Unavailable' }], pagination: { page: 1, total: 2, limit: 30, total_pages: 1, has_prev: false, has_next: false } };
    return {};
  };
}

test('model library renders framed model cards, key selector and status in a real terminal', { timeout: 15000 }, async () => {
  const runtime = makeRuntime();
  runtime.libraryProvider = { team_id: 2, provider_id: 'p1', provider_name: 'Provider A' };
  const page = buildPages(runtime).find(item => item.id === 'model-library');
  const tty = terminal(160, 42);
  const task = runPagedTui({ ...tty, env: { NO_COLOR: '1' }, api: fixtureApi(), pages: [page], authenticate: async () => true });
  try {
    await until(() => tty.screen().includes('Provider A'));
    const initialScreen = tty.screen();
    assert.ok(initialScreen.includes('选择 API Key'), `key selector missing:\n${initialScreen}`);
    assert.ok(initialScreen.includes('Key：Main Key'), `status bar missing key state:\n${initialScreen}`);
    const initial = await page.load(fixtureApi());
    const provider = initial.sections.find(section => section.title === '供应商').cards[0];
    assert.equal(typeof provider.run, 'function', 'provider card is the model directory entry point');
    await provider.run({ refresh: async () => {} });
    assert.equal(runtime.libraryProvider.provider_id, 'p1');
    await until(() => tty.screen().includes('Model One Alias'));
    const screen = tty.screen();
    for (const text of ['╭', '╮', '│  Model One Alias', '│  输入价：0.1', '│  测试通过']) assert.ok(screen.includes(text), `terminal missing ${text}:\n${screen}`);
    const modelSection = (await page.load(fixtureApi())).sections.find(section => section.title.includes('模型目录'));
    assert.equal(modelSection.cards.length, 2);
    assert.ok(modelSection.cards.every(card => typeof card.run === 'function'));
  } finally { tty.input.write('\x03'); await tick(20); tty.input.write('q'); await task; }
});

test('model card testing requires pricing confirmation', async () => {
  const calls = [];
  const runtime = makeRuntime();
  runtime.libraryProvider = { team_id: 2, provider_id: 'p1', provider_name: 'Provider A' };
  const page = buildPages(runtime).find(item => item.id === 'model-library');
  const section = (await page.load(fixtureApi(calls))).sections.find(item => item.title.includes('模型目录'));
  let confirmMessage = '';
  await section.cards[0].run({ choose: async (_title, options) => { assert.ok(options.some(option => option.value === 'test')); return 'test'; }, confirm: async (_title, message) => { confirmMessage = message; return false; } });
  assert.match(confirmMessage, /真实测试请求/);
  assert.equal(calls.some(call => call.options.method === 'POST'), false);
});

test('model library renders graphical uptime bars, quota progress bars, inline chips and direct card clicks', { timeout: 15000 }, async () => {
  const runtime = makeRuntime();
  runtime.libraryProvider = { team_id: 2, provider_id: 'p1', provider_name: 'Provider A' };
  const api = async path => {
    if (path === '/api/user/model-library') return { teams: [{ team_id: 2, team_name: 'Team A', providers: [{ provider_id: 'p1', provider_name: 'Provider A', model_count: 2, visible_model_count: 2, test_summary: { tested: 2, success: 1, avg_latency_ms: 42 } }] }], starred_models: [], available_series: ['S'], total_models: 2 };
    if (path === '/api/user/api-keys') return [{ id: 1, name: 'Main Key', permissions: ['gateway.chat'], current_model_id: 'm1', current_model_name: 'Model One Alias', current_model_provider_name: 'Provider A', model_queue: [] }];
    if (path === '/api/user/providers/quota') return { providers: [{ id: 'p1', name: 'Provider A', status: 'ok', quota: { periods: [{ key: 'five_hour', percent: 60 }] } }] };
    if (path === '/api/user/models/uptime') return { items: { m1: { uptime_pct: 99.5, label: 'Normal', spark: Array(96).fill('ok') }, m2: { uptime_pct: 80.0, label: 'Outage', spark: [...Array(80).fill('ok'), ...Array(16).fill('outage')] } } };
    if (path === '/api/user/team/2/provider/p1/models') return { models: [{ model_id: 'm1', name: 'Model One', alias: 'Model One Alias', provider: 'p1', team_id: 2, team_name: 'Team A', provider_name: 'Provider A', series: 'S', model_multiplier: 1.2, input_price_per_1k_tokens: 0.1, output_price_per_1k_tokens: 0.2, test_ok: true, test_latency_ms: 21, is_starred: true }, { model_id: 'm2', name: 'Model Two', provider: 'p1', team_id: 2, team_name: 'Team A', provider_name: 'Provider A', test_ok: false, test_error: 'Unavailable' }], pagination: { page: 1, total: 2, limit: 30, total_pages: 1, has_prev: false, has_next: false } };
    return {};
  };
  const page = buildPages(runtime).find(item => item.id === 'model-library');
  const tty = terminal(160, 52);
  const task = runPagedTui({ ...tty, env: { NO_COLOR: '1' }, api, pages: [page], authenticate: async () => true });
  try {
    await until(() => tty.screen().includes('Model Two'));
    const screen = tty.screen();
    assert.ok(screen.includes('[ 选择 API Key ]'), `inline chip missing:\n${screen}`);
    assert.ok(screen.includes('24h 在线率:') && screen.includes('99.50%'), `binding uptime missing:\n${screen}`);
    assert.ok(screen.includes('5 小时窗口') && screen.includes('60%'), `quota progress bar missing:\n${screen}`);
    assert.ok(screen.includes('▇') && screen.includes('80.00%'), `model card uptime bar missing:\n${screen}`);
    const cardLines = screen.split(/\r?\n/).filter(line => line.includes('╭') || line.includes('╰') || (line.includes('│  ') && line.includes('  │')));
    const firstTop = cardLines.find(line => line.includes('╭'));
    assert.ok(firstTop, 'card top border missing');
    const topCols = [...firstTop].flatMap((ch, idx) => (ch === '╭' || ch === '╮') ? [idx] : []);
    for (const line of cardLines) {
      if (line.includes('╭') || line.includes('╰')) {
        assert.ok(line.includes('╮') || line.includes('╯'), `unclosed card border:\n${line}`);
      }
    }
    assert.equal(cardLines.filter(line => line.includes('╭')).length, cardLines.filter(line => line.includes('╰')).length);
    assert.ok(topCols.length >= 2);
    await clickText(tty, 'Model Two');
    await until(() => tty.screen().includes('模型 · Model Two'));
    assert.ok(!tty.screen().includes('选择模型卡片'), 'clicking second card should open its menu directly');
    assert.ok(!tty.screen().includes('正在处理'), 'modal dialog must not display processing spinner');
    const rawBefore = tty.raw().length;
    await tick(250);
    assert.equal(tty.raw().length, rawBefore, 'modal dialog must not flicker/redraw while idle');
  } finally { tty.input.write('\x03'); await tick(20); tty.input.write('q'); await task; }
});

test('model library shows key switcher chips and preserves scroll when expanding a provider', { timeout: 15000 }, async () => {
  const runtime = makeRuntime();
  const api = async path => {
    if (path === '/api/user/model-library') return { teams: [{ team_id: 2, team_name: 'Team A', providers: [{ provider_id: 'p1', provider_name: 'Provider A', model_count: 1, visible_model_count: 1, test_summary: { tested: 1, success: 1, avg_latency_ms: 20 } }] }], starred_models: [], available_series: [], total_models: 1 };
    if (path === '/api/user/api-keys') return [{ id: 1, name: 'Main Key', permissions: ['gateway.chat'], current_model_name: 'Model One', model_queue: [] }, { id: 2, name: 'Backup Key', permissions: ['gateway.messages'], current_model_name: 'Model Two', model_queue: [] }];
    if (path === '/api/user/team/2/provider/p1/models') return { models: [{ model_id: 'm1', name: 'Model One', provider: 'p1', team_id: 2, team_name: 'Team A', provider_name: 'Provider A', test_ok: true, test_latency_ms: 20 }], pagination: { page: 1, total: 1, limit: 30, total_pages: 1, has_prev: false, has_next: false } };
    return {};
  };
  const page = buildPages(runtime).find(item => item.id === 'model-library');
  const tty = terminal(160, 30);
  const task = runPagedTui({ ...tty, env: { NO_COLOR: '1' }, api, pages: [page], authenticate: async () => true });
  try {
    await until(() => tty.screen().includes('[ ● Main Key ]') && tty.screen().includes('[ ○ Backup Key ]'));
    tty.input.write('\x1b[<65;60;10M\x1b[<65;60;10M'); // scroll down before clicking Provider A
    await until(() => tty.screen().includes('Provider A'), { tries: 400 });
    await clickText(tty, 'Provider A');
    await until(() => tty.screen().includes('Provider A · 模型目录'));
    assert.ok(!tty.screen().includes('正在加载，请稍候'), 'refreshing provider should not flash loading screen');
    assert.ok(tty.screen().includes('Provider A · 模型目录'), 'expanded models appear below providers without jumping to top');
  } finally { tty.input.write('q'); await task; }
});

function bindingApi(calls) {
  return async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/user/model-library') return { teams: [], starred_models: [], available_series: [], total_models: 0 };
    if (path === '/api/user/api-keys') return [{ id: 1, name: 'Main Key', permissions: ['gateway.chat'], model_queue: [] }];
    if (path === '/api/user/provider-tags') return [];
    if (path === '/api/user/providers/quota') return { providers: [] };
    if (path === '/api/user/api-keys/1/models') return { queue: [] };
    if (path === '/api/user/api-keys/1/harness-models') return { harness_models: [], available_harnesses: [{ id: 'claude_code', label: 'Claude Code' }] };
    if (path === '/api/user/api-keys/1/request-model-bindings') return { bindings: [], models: [{ id: 'm2', name: 'Model Two' }], available_harnesses: [{ id: 'claude_code', label: 'Claude Code' }] };
    return {};
  };
}

test('model library hides and unhides individual providers', async () => {
  const calls = [];
  const page = buildPages(makeRuntime()).find(item => item.id === 'model-library');
  const data = await page.load(fixtureApi(calls));
  const section = data.sections.find(item => item.title === '供应商');
  const action = section.actions.find(item => item.label === '隐藏 / 显示供应商');
  assert.ok(action, 'provider visibility action should be available');
  await action.run({
    choose: async (_title, options) => { assert.ok(options.some(option => option.value === '2::p1')); return '2::p1'; },
    notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/user/model-library/hidden' && call.options.method === 'PUT');
  assert.deepEqual(write.options.body, { scope: 'provider', teamId: 2, providerId: 'p1', hidden: true });
  calls.length = 0;
  const hiddenLibrary = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/user/model-library') return { teams: [{ team_id: 2, team_name: 'Team A', providers: [{ provider_id: 'p1', provider_name: 'Provider A', is_hidden: true }] }], starred_models: [], available_series: [], total_models: 0 };
    if (path === '/api/user/api-keys') return [{ id: 1, name: 'Main Key', permissions: ['gateway.chat'], model_queue: [] }];
    return {};
  };
  const hiddenData = await page.load(hiddenLibrary);
  await hiddenData.sections.find(item => item.title === '供应商').actions[0].run({
    choose: async (_title, options) => { assert.ok(options[0].label.includes('已隐藏')); return '2::p1'; },
    notify() {}, refresh: async () => {},
  });
  assert.deepEqual(calls.find(call => call.path === '/api/user/model-library/hidden').options.body, { scope: 'provider', teamId: 2, providerId: 'p1', hidden: false });
});

test('model library lists unviewed trace reports and exports report JSON', async () => {
  const calls = [];
  const reports = [
    { public_id: 'tr-new', api_key_name: 'Main Key', started_at: '2026-12-01T00:00:00Z', summary: { requests: 3, succeeded: 2, failed: 1, tokens: 1234 } },
    { public_id: 'tr-old', api_key_name: 'Old Key', started_at: '2026-11-30T00:00:00Z', summary: { requests: 1, succeeded: 1, failed: 0, tokens: 20 } },
  ];
  const api = async (endpoint, options = {}) => {
    calls.push({ endpoint, options });
    if (endpoint === '/api/user/model-library') return { teams: [], starred_models: [], available_series: [], total_models: 0 };
    if (endpoint === '/api/user/api-keys') return [{ id: 1, name: 'Main Key', permissions: ['gateway.chat'], model_queue: [] }];
    if (endpoint === '/api/user/provider-tags') return [];
    if (endpoint === '/api/user/providers/quota') return { providers: [] };
    if (endpoint === '/api/user/api-keys/1/models') return { queue: [] };
    if (endpoint === '/api/user/trace-sessions' && options.query?.unviewed === 1) return [reports[0]];
    if (endpoint === '/api/user/trace-sessions') return reports;
    if (endpoint === '/api/user/trace-sessions/tr-new') return { session: reports[0], events: [{ created_at: '2026-12-01T00:00:01Z', request_type: 'messages', ok: false, http_status: 502, resolved_model: 'm1', tokens_used: 12, latency_ms: 30, semantics: { route: 'fallback' } }] };
    if (endpoint === '/api/user/trace-sessions/tr-new/export') return { statusCode: 200, headers: { 'content-type': 'application/json' }, text: '{"session":{"public_id":"tr-new"},"events":[]}' };
    return {};
  };
  const page = buildPages(makeRuntime()).find(item => item.id === 'model-library');
  const data = await page.load(api);
  const action = data.actions.find(item => item.label === '跟踪报告');
  assert.ok(action, 'trace report action should be available');
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cr-trace-export-'));
  const target = path.join(tempDir, 'trace.json');
  let shown = '';
  let stage = 'report';
  await action.run({
    choose: async (_title, options) => {
      if (stage === 'report') { stage = 'format'; assert.ok(options[0].label.startsWith('● tr-new')); return 'tr-new'; }
      assert.ok(options.some(option => option.value === 'json'));
      return 'json';
    },
    show: async (_title, body) => { shown = body; },
    ask: async () => target,
    confirm: async () => true,
    notify() {}, refresh: async () => {},
  });
  assert.match(shown, /请求：3 项 · 成功 2 · 失败 1 · 1,234 tokens/);
  assert.match(shown, /messages · \{"route":"fallback"\} · m1 · 失败 \(502\)/);
  assert.equal(await fs.readFile(target, 'utf8'), '{"session":{"public_id":"tr-new"},"events":[]}');
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('model library sets harness-specific model bindings', async () => {
  const calls = [];
  const page = buildPages(makeRuntime()).find(item => item.id === 'model-library');
  const data = await page.load(bindingApi(calls));
  const section = data.sections.find(item => item.title === '当前 Key 绑定');
  const action = section.actions.find(item => item.label === 'Harness 专属模型');
  assert.ok(action, 'harness binding action should be available');
  await action.run({
    choose: async (_title, options) => options.some(option => option.value === 'set:claude_code') ? 'set:claude_code' : 'm2',
    notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/user/api-keys/1/harness-models' && call.options.method === 'PUT');
  assert.deepEqual(write.options.body, { harness: 'claude_code', modelId: 'm2' });
});

test('model library saves request-name mappings for the selected key', async () => {
  const calls = [];
  const page = buildPages(makeRuntime()).find(item => item.id === 'model-library');
  const data = await page.load(bindingApi(calls));
  const section = data.sections.find(item => item.title === '当前 Key 绑定');
  const action = section.actions.find(item => item.label === '请求名映射');
  assert.ok(action, 'request-name mapping action should be available');
  await action.run({
    choose: async (_title, options) => options.some(option => option.value === 'add') ? 'add' : 'm2',
    form: async () => ({ request_model_name: 'reasoning', harness: 'claude_code' }),
    notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/user/api-keys/1/request-model-bindings' && call.options.method === 'PUT');
  assert.deepEqual(write.options.body, { bindings: [{ requestModelName: 'reasoning', harness: 'claude_code', modelId: 'm2' }] });
});
