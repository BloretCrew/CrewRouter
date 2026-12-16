'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const {
  EVENT_TYPES, normalizeHook, mapHookEvent, redact, serverHarnessId,
} = require('../lib/hooks/events');
const {
  reportHook, flushSpool, clientSender,
} = require('../lib/hooks/reporter');
const {
  enqueueSpool, listSpoolEntries, spoolStats, pruneSpool,
} = require('../lib/hooks/spool');
const {
  HOOK_ADAPTER_IDS, installHooks, uninstallHooks, detectHooks,
} = require('../lib/hooks/adapters');

const CLI_ENTRY = path.resolve(__dirname, '..', 'index.js');

function temporary(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cr-${prefix}-`));
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function snapshot(files) {
  return files.map(file => {
    try { return fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  });
}

test('native P1 hook payloads map to canonical events and redact secrets and commands', () => {
  const fixtures = [
    {
      id: 'claude-code',
      harness: 'claude_code',
      event: 'tool_use',
      payload: {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-session-1',
        tool_name: 'Bash',
        tool_use_id: 'toolu_0123456789abcdef',
        cwd: '/repo/claude',
        tool_input: {
          command: 'curl -H "Authorization: Bearer sk-live-secret1234567890" https://example.com?token=abc',
          api_key: 'sk-abcdef1234567890',
        },
      },
      secret: 'sk-live-secret1234567890',
    },
    {
      id: 'codex',
      harness: 'codex',
      event: 'session_start',
      payload: { hook_event_name: 'SessionStart', session_id: 'codex-session-1', cwd: '/repo/codex' },
    },
    {
      id: 'qwen-code',
      harness: 'qwen_code',
      event: 'response_stop',
      payload: { hook_event_name: 'Stop', session_id: 'qwen-session-1' },
    },
    {
      id: 'grok',
      harness: 'grok',
      event: 'tool_use_failure',
      payload: {
        hook_event_name: 'PostToolUseFailure',
        session_id: 'grok-session-1',
        tool_name: 'run_terminal_command',
        tool_use_id: 'call_0123456789abcdef',
        error: 'command failed: curl -H "Authorization: Bearer crh_secretvalue123456" https://x.example',
      },
      secret: 'crh_secretvalue123456',
    },
    {
      id: 'opencode',
      harness: 'opencode',
      event: 'tool_use',
      payload: {
        type: 'tool.execute.after',
        session_id: 'opencode-session-1',
        tool_name: 'bash',
        tool_use_id: 'tool_0123456789abcdef',
      },
    },
  ];

  for (const fixture of fixtures) {
    assert.equal(serverHarnessId(fixture.id), fixture.harness);
    const normalized = normalizeHook(fixture.payload, fixture.id, undefined, {
      now: 1700000000000, clientVersion: '27.0.0-beta.5',
    });
    assert.equal(normalized.harness, fixture.harness, fixture.id);
    assert.equal(normalized.event, fixture.event, fixture.id);
    assert.ok(EVENT_TYPES.includes(normalized.event));
    assert.match(normalized.event_id, /^[A-Za-z0-9_-]{16,128}$/);
    assert.equal(normalized.ts, 1700000000);
    assert.equal(normalized.hook_version, '1.0.0');
    assert.equal(normalized.client_version, '27.0.0-beta.5');
    if (fixture.secret) {
      const serialized = JSON.stringify(normalized);
      assert.equal(serialized.includes(fixture.secret), false, `${fixture.id} leaked a credential`);
      assert.equal(serialized.includes('sk-abcdef1234567890'), false, `${fixture.id} leaked a tool-input key`);
    }
    if (fixture.id === 'claude-code') {
      assert.equal('command' in normalized.detail.tool_input_keys, false);
      assert.deepEqual(normalized.detail.tool_input_keys, ['api_key', 'command']);
      assert.equal(JSON.stringify(normalized.detail).includes('curl'), false);
      assert.equal(normalized.tool_use_id, 'toolu_0123456789abcdef');
    }
  }

  const codexStop = normalizeHook({
    hook_event_name: 'Stop',
    session_id: 'codex-stop-session',
    turn_id: 'turn-codex-123',
    stop_hook_active: false,
    last_assistant_message: 'not reported to the server',
  }, 'codex', undefined, { now: 1700000000000 });
  assert.equal(codexStop.event, 'response_stop');
  assert.equal(codexStop.detail.turn_id, 'turn-codex-123');
  assert.equal(codexStop.detail.stop_hook_active, false);
  assert.equal('last_assistant_message' in codexStop.detail, false);

  assert.equal(mapHookEvent({ hook_event_name: 'NotARealEvent' }), null);
  assert.equal(mapHookEvent({}, 'session.started'), 'session_start');
  assert.match(redact('Authorization: Bearer sk-secret1234567890'), /\[REDACTED\]/);
  assert.match(redact('curl https://example.com/?token=abc'), /\[REDACTED_COMMAND\]/);
});

test('reportHook spools before delivery, stays fail-open, and flush clears successful entries', async () => {
  const dir = temporary('hook-spool');
  try {
    const payload = normalizeHook({
      hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Bash', tool_use_id: 'toolu_0123456789abcdef',
    }, 'claude-code', undefined, { now: 1700000000000 });

    const missing = await reportHook(payload, { spoolDir: dir });
    assert.equal(missing.ok, false);
    assert.equal(missing.spooled, true);
    assert.equal(spoolStats(dir).count, 1);
    const [entry] = listSpoolEntries(dir);
    assert.equal(modeOf(entry.file), 0o600);
    assert.equal(modeOf(dir), 0o700);

    const offline = await reportHook(payload, {
      spoolDir: dir,
      now: 1700000001000,
      send: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal(offline.ok, false);
    assert.equal(spoolStats(dir).count, 2);

    const delivered = [];
    const flushed = await flushSpool({
      spoolDir: dir,
      send: async body => { delivered.push(body); return { ok: true }; },
    });
    assert.equal(flushed.sent, 2);
    assert.equal(flushed.failed, 0);
    assert.equal(flushed.count, 0);
    assert.equal(delivered.length, 2);
    assert.equal(delivered[0].event_id, payload.event_id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clientSender retries transient delivery failures without retrying authorization errors', async () => {
  const responses = [
    Object.assign(new Error('rate limited'), { statusCode: 429 }),
    { ok: true },
  ];
  let calls = 0;
  const retried = clientSender({
    client: {
      request: async () => {
        calls += 1;
        if (responses[calls - 1] instanceof Error) throw responses[calls - 1];
        return responses[calls - 1];
      },
    },
  }, { sleep: async () => {} });
  const recovered = await retried({ event: 'tool_use' });
  assert.equal(recovered.ok, true);
  assert.equal(calls, 2);

  calls = 0;
  const unauthorized = clientSender({
    client: {
      request: async () => {
        calls += 1;
        throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
      },
    },
  }, { sleep: async () => {} });
  const rejected = await unauthorized({ event: 'tool_use' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.statusCode, 401);
  assert.equal(calls, 1);
});

test('spool is bounded by entry count and size', () => {
  const dir = temporary('hook-spool-bound');
  try {
    for (let index = 0; index < 5; index += 1) {
      enqueueSpool({ event: 'tool_use', index }, { dir, now: 1700000000000 + index });
    }
    assert.equal(spoolStats(dir).count, 5);
    pruneSpool(dir, { maxEntries: 2, maxBytes: 1024 * 1024 });
    assert.equal(spoolStats(dir).count, 2);
    const kept = listSpoolEntries(dir).map(entry => readJson(entry.file).payload.index);
    assert.deepEqual(kept, [3, 4]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('all five P1 adapters merge, back up, dry-run without writes, and uninstall only CrewRouter entries', () => {
  const home = temporary('hook-adapters');
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      theme: 'dark',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo foreign', timeout: 3 }] }],
        CustomEvent: [{ hooks: [{ type: 'command', command: 'echo custom' }] }],
      },
    }, null, 2));
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), JSON.stringify({
      model: 'gpt-5', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo codex-foreign' }] }] },
    }, null, 2));
    fs.mkdirSync(path.join(home, '.qwen'), { recursive: true });
    fs.writeFileSync(path.join(home, '.qwen', 'settings.json'), JSON.stringify({ theme: 'qwen', hooks: {} }, null, 2));

    const status = detectHooks({ homeDir: home });
    assert.deepEqual(status.map(item => item.id), [...HOOK_ADAPTER_IDS]);
    assert.equal(status.every(item => item.managed === false), true);

    const targetFiles = status.map(item => item.config_path);
    const before = snapshot(targetFiles);
    const firstPlans = HOOK_ADAPTER_IDS.map(id => installHooks(id, { homeDir: home, cliEntry: CLI_ENTRY, dryRun: true }));
    const secondPlans = HOOK_ADAPTER_IDS.map(id => installHooks(id, { homeDir: home, cliEntry: CLI_ENTRY, dryRun: true }));
    assert.deepEqual(secondPlans, firstPlans);
    assert.deepEqual(snapshot(targetFiles), before);
    assert.equal(firstPlans.every(plan => plan.dry_run === true && plan.wrote === false), true);
    assert.equal(fs.readdirSync(path.join(home, '.claude')).filter(name => name.includes('.bak.')).length, 0);

    const installed = HOOK_ADAPTER_IDS.map(id => installHooks(id, { homeDir: home, cliEntry: CLI_ENTRY, dryRun: false }));
    assert.equal(installed.every(result => result.wrote === true), true);
    assert.equal(installed.every(result => result.changed === true), true);
    assert.ok(installed.find(result => result.id === 'claude-code').backup);
    assert.ok(installed.find(result => result.id === 'codex').backup);
    assert.ok(installed.find(result => result.id === 'qwen-code').backup);

    if (process.platform !== 'win32') {
      for (const file of targetFiles.filter(file => fs.existsSync(file))) {
        assert.equal(modeOf(file), 0o600, file);
      }
    }

    const claude = readJson(path.join(home, '.claude', 'settings.json'));
    assert.equal(claude.theme, 'dark');
    assert.equal(claude.hooks.CustomEvent[0].hooks[0].command, 'echo custom');
    assert.equal(claude.hooks.PreToolUse[0].hooks[0].command, 'echo foreign');
    assert.equal(claude.hooks.PreToolUse[1].hooks[0].command.includes('hook --harness claude-code'), true);
    const codex = readJson(path.join(home, '.codex', 'hooks.json'));
    assert.equal(codex.model, 'gpt-5');
    assert.equal(codex.hooks.Stop[0].hooks[0].command, 'echo codex-foreign');
    const opencodeSource = fs.readFileSync(path.join(home, '.config', 'opencode', 'plugins', 'crewrouter.js'), 'utf8');
    assert.match(opencodeSource, /crewrouter-managed-hook: opencode/);
    assert.match(opencodeSource, /hook.*opencode/);

    const backupsAfterInstall = fs.readdirSync(path.join(home, '.claude')).filter(name => name.includes('.bak.')).length;
    const reinstalled = installHooks('claude-code', { homeDir: home, cliEntry: CLI_ENTRY, dryRun: false });
    assert.equal(reinstalled.changed, false);
    assert.equal(reinstalled.wrote, false);
    assert.equal(fs.readdirSync(path.join(home, '.claude')).filter(name => name.includes('.bak.')).length, backupsAfterInstall);

    const afterInstall = snapshot(targetFiles);
    for (const id of HOOK_ADAPTER_IDS) {
      const plan = uninstallHooks(id, { homeDir: home, dryRun: true });
      assert.equal(plan.wrote, false);
    }
    assert.deepEqual(snapshot(targetFiles), afterInstall);

    for (const id of HOOK_ADAPTER_IDS) {
      const result = uninstallHooks(id, { homeDir: home, dryRun: false });
      assert.equal(result.wrote, true, id);
    }
    assert.equal(detectHooks({ homeDir: home }).every(item => item.managed === false), true);

    const claudeAfter = readJson(path.join(home, '.claude', 'settings.json'));
    assert.equal(claudeAfter.theme, 'dark');
    assert.equal(claudeAfter.hooks.CustomEvent[0].hooks[0].command, 'echo custom');
    assert.equal(claudeAfter.hooks.PreToolUse.length, 1);
    assert.equal(claudeAfter.hooks.PreToolUse[0].hooks[0].command, 'echo foreign');
    const codexAfter = readJson(path.join(home, '.codex', 'hooks.json'));
    assert.equal(codexAfter.model, 'gpt-5');
    assert.equal(codexAfter.hooks.Stop[0].hooks[0].command, 'echo codex-foreign');
    assert.equal(fs.existsSync(path.join(home, '.grok', 'hooks', 'crewrouter-helper.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'crewrouter.js')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Codex install records the exact hook and local event activity for trust diagnostics', async () => {
  const home = temporary('hook-codex-state');
  try {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const installed = installHooks('codex', { homeDir: home, cliEntry: CLI_ENTRY, dryRun: false });
    assert.equal(installed.wrote, true);
    assert.match(installed.command, /--state-file/);
    const detected = detectHooks({ homeDir: home }).find(item => item.id === 'codex');
    assert.equal(detected.managed, true);
    assert.equal(detected.command_matches, true);
    assert.equal(detected.last_event_at, null);
    assert.equal(detected.last_event, null);

    const stateFile = path.join(home, '.codex', 'crewrouter-hook-state.json');
    const payload = JSON.stringify({ hook_event_name: 'Notification', session_id: 'codex-state-session', cwd: '/repo/codex' });
    const spoolDir = path.join(home, 'spool');
    const result = await runCli(['hook', '--harness', 'codex', '--state-file', stateFile], {
      input: payload,
      env: { CR_HOOK_SPOOL_DIR: spoolDir },
    });
    assert.equal(result.code, 0, result.stderr);
    const after = detectHooks({ homeDir: home }).find(item => item.id === 'codex');
    assert.equal(after.last_event, 'notification');
    assert.match(after.last_event_at, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function startCaptureServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      requests.push({ headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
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
      env: { ...process.env, NO_COLOR: '1', ...env },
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

test('real cr hook reports to a fake endpoint, then a later flush delivers an offline spool entry', async () => {
  const cliHome = temporary('hook-cli-home');
  const spoolDir = temporary('hook-cli-spool');
  const capture = await startCaptureServer();
  try {
    const env = {
      CR_CLI_HOME: cliHome,
      CR_HOOK_SPOOL_DIR: spoolDir,
      CREWROUTER_URL: `http://127.0.0.1:${capture.port}`,
      CREWROUTER_API_KEY: 'test-api-key',
    };
    const fixture = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'cli-session',
      tool_name: 'Bash',
      tool_use_id: 'toolu_0123456789abcdef',
      cwd: '/repo/cli',
      tool_input: { command: 'curl https://example.com?token=secret', api_key: 'sk-secret1234567890' },
    });

    const first = await runCli(['hook', '--harness', 'claude-code'], { input: fixture, env });
    assert.equal(first.code, 0, first.stderr);
    const second = await runCli(['hook', '--harness', 'claude-code'], { input: fixture, env });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(capture.requests.length, 2);
    for (const captured of capture.requests) {
      assert.equal(captured.body.harness, 'claude_code');
      assert.equal(captured.body.event, 'tool_use');
      assert.equal(captured.body.tool_use_id, 'toolu_0123456789abcdef');
      assert.equal(captured.body.hook_version, '1.0.0');
      assert.ok(captured.body.client_version);
      assert.ok(captured.body.machine_id);
      assert.match(captured.body.event_id, /^[A-Za-z0-9_-]{16,128}$/);
      assert.equal(JSON.stringify(captured.body).includes('sk-secret1234567890'), false);
      assert.equal(JSON.stringify(captured.body).includes('curl https://example.com'), false);
    }
    assert.equal(capture.requests[0].body.event_id, capture.requests[1].body.event_id);
    assert.equal(spoolStats(spoolDir).count, 0);

    const closedPort = await new Promise(resolve => {
      const server = http.createServer();
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        server.close(() => resolve(port));
      });
    });
    const offline = await runCli(['hook', '--harness', 'claude-code'], {
      input: fixture,
      env: { ...env, CREWROUTER_URL: `http://127.0.0.1:${closedPort}` },
    });
    assert.equal(offline.code, 0, offline.stderr);
    assert.equal(spoolStats(spoolDir).count, 1);

    const flushed = await runCli(['hooks', 'flush', '--json'], { env });
    assert.equal(flushed.code, 0, flushed.stderr);
    assert.equal(capture.requests.length, 3);
    assert.equal(capture.requests[2].body.event_id, capture.requests[0].body.event_id);
    assert.equal(spoolStats(spoolDir).count, 0);
  } finally {
    await new Promise(resolve => capture.server.close(resolve));
    fs.rmSync(cliHome, { recursive: true, force: true });
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});
