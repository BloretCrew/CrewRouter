'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const CLI_ENTRY = path.resolve(__dirname, '..', 'index.js');

function temporary(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cr-${prefix}-`));
}

function startServer() {
  const requests = [];
  let notifications = { barkEnabled: false, barkServerKey: '', barkEndpoint: 'https://api.day.app', notifyQuota: true, notifyErrors: true };
  let rules = {
    pushEnabled: false,
    digest: { enabled: true, windowSeconds: 60 },
    selection: { harnesses: [], eventTypes: [] },
    available: {
      harnesses: ['claude_code', 'codex', 'grok', 'opencode', 'qwen_code', 'hermes', 'openclaw', 'deepseek_harness'],
      eventTypes: ['session_start', 'session_end', 'prompt_submit', 'tool_use', 'tool_use_failure', 'permission_denied', 'notification', 'response_stop', 'response_stop_failure', 'subagent_start', 'subagent_stop', 'pre_compact', 'post_compact'],
    },
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const url = new URL(req.url, 'http://127.0.0.1');
      const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers };
      requests.push(entry);
      const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

      if (req.method === 'GET' && url.pathname === '/v1/models') return json(200, { data: [] });
      if (url.pathname === '/api/admin/providers') return json(403, { error: 'admin required', code: 'admin_required' });
      if (url.pathname === '/api/user/notification-settings' && req.method === 'GET') return json(200, notifications);
      if (url.pathname === '/api/user/notification-settings' && req.method === 'PUT') {
        notifications = { ...notifications, ...body };
        return json(200, { success: true });
      }
      if (url.pathname === '/api/user/notification-settings/test' && req.method === 'POST') return json(200, { success: true, message: '测试通知已发送。' });
      if (url.pathname === '/api/user/hook-notify-rules' && req.method === 'GET') return json(200, rules);
      if (url.pathname === '/api/user/hook-notify-rules/push-enabled' && req.method === 'PUT') {
        rules = { ...rules, pushEnabled: body.enabled === true };
        return json(200, { success: true, pushEnabled: rules.pushEnabled });
      }
      if (url.pathname === '/api/user/hook-notify-rules/digest' && req.method === 'PUT') {
        rules = { ...rules, digest: { ...rules.digest, enabled: body.enabled === true } };
        return json(200, { success: true, digest: { enabled: rules.digest.enabled } });
      }
      if (url.pathname === '/api/user/hook-notify-rules/selection' && req.method === 'PUT') {
        rules = { ...rules, selection: { harnesses: body.harnesses || [], eventTypes: body.eventTypes || [] } };
        return json(200, { success: true, ruleCount: 1 });
      }
      if (url.pathname === '/api/user/notifications' && req.method === 'GET') {
        return json(200, [{ id: 1, title: '额度不足', body: '余额较低', read_at: null, created_at: '2026-12-09T00:00:00Z' }]);
      }
      if (url.pathname === '/api/user/notifications' && req.method === 'DELETE') return json(200, { success: true });
      if (url.pathname === '/api/client-events/live') {
        return json(200, { window: 86400, sources: [{ harness: 'claude_code', total_events: 3, last_event_at: '2026-12-09T01:00:00Z' }] });
      }
      return json(404, { error: 'not found' });
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }));
    server.on('error', reject);
  });
}

function runCli(args, { input = '', env = {} } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env: { ...process.env, NO_COLOR: '1', CR_SKIP_DSH_PROMPT: '1', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function parseJson(result) {
  try { return JSON.parse(result.stdout); } catch { throw new Error(`stdout is not JSON:\n${result.stdout}\nstderr:\n${result.stderr}`); }
}

test('notify bark merges server settings and never echoes the stored key', async () => {
  const cliHome = temporary('notify-home');
  const capture = await startServer();
  try {
    const env = {
      CR_CLI_HOME: cliHome,
      CREWROUTER_URL: `http://127.0.0.1:${capture.port}`,
      CREWROUTER_API_KEY: 'test-api-key',
    };
    const first = await runCli(['notify', 'bark', '--enabled', '--key-stdin', '--quota', 'off', '--json'], { env, input: 'fresh-key\n' });
    assert.equal(first.code, 0, first.stderr);
    const firstData = parseJson(first);
    assert.equal(firstData.ok, true);
    assert.equal(firstData.data.notifications.barkEnabled, true);
    assert.equal(firstData.data.notifications.barkServerKeyConfigured, true);
    assert.equal(firstData.data.notifications.notifyQuota, false);
    assert.equal(first.stdout.includes('fresh-key'), false);
    const firstWrite = capture.requests.find(request => request.path === '/api/user/notification-settings' && request.method === 'PUT');
    assert.deepEqual(firstWrite.body, {
      barkEnabled: true,
      barkServerKey: 'fresh-key',
      barkEndpoint: 'https://api.day.app',
      notifyQuota: false,
      notifyErrors: true,
    });

    const second = await runCli(['notify', 'bark', '--endpoint', 'https://push.example', '--errors', 'off', '--json'], { env });
    assert.equal(second.code, 0, second.stderr);
    const writes = capture.requests.filter(request => request.path === '/api/user/notification-settings' && request.method === 'PUT');
    const secondWrite = writes.at(-1);
    assert.equal(secondWrite.body.barkServerKey, 'fresh-key');
    assert.equal(secondWrite.body.barkEnabled, true);
    assert.equal(secondWrite.body.barkEndpoint, 'https://push.example');
    assert.equal(secondWrite.body.notifyErrors, false);
    assert.equal(second.stdout.includes('fresh-key'), false);
  } finally {
    await new Promise(resolve => capture.server.close(resolve));
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('notify bark refuses to enable without a key and refuses clear-key while enabled', async () => {
  const cliHome = temporary('notify-home');
  const capture = await startServer();
  try {
    const env = {
      CR_CLI_HOME: cliHome,
      CREWROUTER_URL: `http://127.0.0.1:${capture.port}`,
      CREWROUTER_API_KEY: 'test-api-key',
    };
    const missing = await runCli(['notify', 'bark', '--enabled', '--json'], { env });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Server Key/);
    assert.equal(capture.requests.some(request => request.path === '/api/user/notification-settings' && request.method === 'PUT'), false);

    await runCli(['notify', 'bark', '--enabled', '--key', 'stored-key', '--json'], { env });
    const conflicting = await runCli(['notify', 'bark', '--clear-key', '--json'], { env });
    assert.equal(conflicting.code, 2);
    assert.match(conflicting.stderr, /先关闭 Bark/);
  } finally {
    await new Promise(resolve => capture.server.close(resolve));
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('notify events maps CLI harness ids, preserves unset dimensions and accepts all', async () => {
  const cliHome = temporary('notify-home');
  const capture = await startServer();
  try {
    const env = {
      CR_CLI_HOME: cliHome,
      CREWROUTER_URL: `http://127.0.0.1:${capture.port}`,
      CREWROUTER_API_KEY: 'test-api-key',
    };
    const first = await runCli([
      'notify', 'events', '--enabled', '--harnesses', 'claude-code,codex',
      '--event-types', 'tool_use,prompt_submit', '--json',
    ], { env });
    assert.equal(first.code, 0, first.stderr);
    const firstData = parseJson(first);
    assert.deepEqual(firstData.data.events, {
      pushEnabled: true,
      digest: { enabled: true, windowSeconds: 60 },
      harnesses: ['claude_code', 'codex'],
      eventTypes: ['tool_use', 'prompt_submit'],
    });
    const selection = capture.requests.find(request => request.path === '/api/user/hook-notify-rules/selection');
    assert.deepEqual(selection.body, { harnesses: ['claude_code', 'codex'], eventTypes: ['tool_use', 'prompt_submit'] });

    const second = await runCli(['notify', 'events', '--event-types', 'all', '--json'], { env });
    assert.equal(second.code, 0, second.stderr);
    const writes = capture.requests.filter(request => request.path === '/api/user/hook-notify-rules/selection');
    assert.deepEqual(writes.at(-1).body, { harnesses: ['claude_code', 'codex'], eventTypes: [] });

    const invalid = await runCli(['notify', 'events', '--event-types', 'made_up', '--json'], { env });
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /不支持的事件类型/);
    assert.equal(capture.requests.filter(request => request.path === '/api/user/hook-notify-rules/selection').length, 2);

    const off = await runCli(['notify', 'events', '--digest', 'off', '--json'], { env });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(parseJson(off).data.events.digest.enabled, false);
    const digestWrite = capture.requests.find(request => request.path === '/api/user/hook-notify-rules/digest');
    assert.deepEqual(digestWrite.body, { enabled: false });
  } finally {
    await new Promise(resolve => capture.server.close(resolve));
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('notify status reports settings, local hooks and recent harness reports', async () => {
  const cliHome = temporary('notify-home');
  const hookHome = temporary('notify-hook-home');
  const spoolDir = temporary('notify-spool');
  const capture = await startServer();
  try {
    const env = {
      CR_CLI_HOME: cliHome,
      CR_HOOK_HOME: hookHome,
      CR_HOOK_SPOOL_DIR: spoolDir,
      CREWROUTER_URL: `http://127.0.0.1:${capture.port}`,
      CREWROUTER_API_KEY: 'test-api-key',
    };
    await runCli(['notify', 'bark', '--enabled', '--key', 'stored-key', '--json'], { env });
    await runCli(['notify', 'events', '--enabled', '--harnesses', 'claude-code', '--event-types', 'tool_use', '--json'], { env });
    const status = await runCli(['notify', 'status', '--json'], { env });
    assert.equal(status.code, 0, status.stderr);
    const data = parseJson(status).data;
    assert.equal(data.authenticated, true);
    assert.equal(data.notifications.barkEnabled, true);
    assert.equal(data.notifications.barkServerKeyConfigured, true);
    assert.equal(status.stdout.includes('stored-key'), false);
    assert.equal(data.events.pushEnabled, true);
    assert.deepEqual(data.events.harnesses, ['claude_code']);
    assert.deepEqual(data.events.eventTypes, ['tool_use']);
    assert.equal(data.events.available.eventTypes.includes('post_compact'), true);
    assert.equal(Array.isArray(data.hooks), true);
    assert.equal(data.hooks.length, 5);
    assert.equal(data.spool.count, 0);
    assert.equal(data.live.sources[0].harness, 'claude_code');
  } finally {
    await new Promise(resolve => capture.server.close(resolve));
    fs.rmSync(cliHome, { recursive: true, force: true });
    fs.rmSync(hookHome, { recursive: true, force: true });
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});

test('notify clear requires --yes, and list/test hit the expected endpoints', async () => {
  const cliHome = temporary('notify-home');
  const capture = await startServer();
  try {
    const env = {
      CR_CLI_HOME: cliHome,
      CREWROUTER_URL: `http://127.0.0.1:${capture.port}`,
      CREWROUTER_API_KEY: 'test-api-key',
    };
    const refused = await runCli(['notify', 'clear'], { env });
    assert.equal(refused.code, 2);
    assert.equal(capture.requests.some(request => request.path === '/api/user/notifications' && request.method === 'DELETE'), false);

    const cleared = await runCli(['notify', 'clear', '--yes', '--json'], { env });
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.equal(capture.requests.some(request => request.path === '/api/user/notifications' && request.method === 'DELETE'), true);

    const list = await runCli(['notify', 'list', '--limit', '5', '--json'], { env });
    assert.equal(list.code, 0, list.stderr);
    assert.equal(parseJson(list).data.notifications[0].title, '额度不足');
    const listed = capture.requests.find(request => request.path === '/api/user/notifications' && request.method === 'GET');
    assert.equal(listed.query.limit, '5');

    const tested = await runCli(['notify', 'test', '--json'], { env });
    assert.equal(tested.code, 0, tested.stderr);
    assert.equal(parseJson(tested).data.sent, true);
    assert.equal(capture.requests.some(request => request.path === '/api/user/notification-settings/test' && request.method === 'POST'), true);
  } finally {
    await new Promise(resolve => capture.server.close(resolve));
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('notify status still reports local hooks when the CLI is not logged in', async () => {
  const cliHome = temporary('notify-home');
  const hookHome = temporary('notify-hook-home');
  try {
    const env = { CR_CLI_HOME: cliHome, CR_HOOK_HOME: hookHome, CREWROUTER_URL: 'http://127.0.0.1:9' };
    const result = await runCli(['notify', 'status', '--json'], { env });
    assert.equal(result.code, 3);
    const data = parseJson(result).data;
    assert.equal(data.authenticated, false);
    assert.match(data.authError, /登录/);
    assert.equal(data.notifications, null);
    assert.equal(data.hooks.length, 5);
  } finally {
    fs.rmSync(cliHome, { recursive: true, force: true });
    fs.rmSync(hookHome, { recursive: true, force: true });
  }
});

test('notify hooks delegates to the existing hooks command', async () => {
  const cliHome = temporary('notify-home');
  const hookHome = temporary('notify-hook-home');
  try {
    const env = { CR_CLI_HOME: cliHome, CR_HOOK_HOME: hookHome };
    const result = await runCli(['notify', 'hooks', 'status', '--json'], { env });
    assert.equal(result.code, 0, result.stderr);
    const data = parseJson(result).data;
    assert.equal(data.items.length, 5);
    assert.equal(data.items.every(item => item.managed === false), true);
  } finally {
    fs.rmSync(cliHome, { recursive: true, force: true });
    fs.rmSync(hookHome, { recursive: true, force: true });
  }
});
