'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-cli-deploy-'));
  process.env.CR_CLI_HOME = home;
  return home;
}

test('detectDocker recognizes docker compose v2, v1, and missing docker', () => {
  const { detectDocker } = require('../lib/docker');

  const missing = detectDocker({
    run: () => ({ status: 1, error: new Error('ENOENT') }),
  });
  assert.equal(missing.installed, false);
  assert.equal(missing.composeCmd, null);

  const v2 = detectDocker({
    run: (bin, args) => {
      if (bin === 'docker' && args[0] === '--version') return { status: 0, stdout: 'Docker version 27.0.0' };
      if (bin === 'docker' && args[0] === 'info') return { status: 0, stdout: '27.0.0' };
      if (bin === 'docker' && args[0] === 'compose') return { status: 0, stdout: 'Docker Compose version v2.29.0' };
      return { status: 1 };
    },
  });
  assert.equal(v2.installed, true);
  assert.equal(v2.daemonRunning, true);
  assert.deepEqual(v2.composeCmd, ['docker', 'compose']);

  const v1 = detectDocker({
    run: (bin, args) => {
      if (bin === 'docker' && args[0] === '--version') return { status: 0, stdout: 'Docker version 24.0.0' };
      if (bin === 'docker' && args[0] === 'info') return { status: 0, stdout: '24.0.0' };
      if (bin === 'docker' && args[0] === 'compose') return { status: 1 };
      if (bin === 'docker-compose') return { status: 0, stdout: 'docker-compose version 1.29.2' };
      return { status: 1 };
    },
  });
  assert.deepEqual(v1.composeCmd, ['docker-compose']);
});

test('writeDeployFiles generates 0600 .env, compose yaml, optional Caddyfile, and preserves secrets', () => {
  const { writeDeployFiles, parseEnvFile } = require('../lib/docker');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-deploy-files-'));

  const first = writeDeployFiles(dir, { port: 20003, host: '1.2.3.4' });
  assert.ok(fs.existsSync(first.composePath));
  assert.ok(fs.existsSync(first.envPath));
  assert.equal(first.caddyPath, null);
  assert.equal(fs.statSync(first.envPath).mode & 0o777, 0o600);

  const env1 = parseEnvFile(first.envPath);
  assert.equal(env1.CR_APP_PORT, '20003');
  assert.equal(env1.CR_APP_HOST, '1.2.3.4');
  assert.ok(env1.CR_SESSION_SECRET.length >= 32);
  assert.ok(env1.CR_DB_PASSWORD.length >= 16);

  const second = writeDeployFiles(dir, { port: 20004, domain: 'router.example.com' });
  assert.ok(fs.existsSync(second.caddyPath));
  const env2 = parseEnvFile(second.envPath);
  assert.equal(env2.CR_APP_PORT, '20004');
  assert.equal(env2.CR_SESSION_SECRET, env1.CR_SESSION_SECRET);
  assert.equal(env2.CR_DB_PASSWORD, env1.CR_DB_PASSWORD);
  assert.match(fs.readFileSync(second.composePath, 'utf8'), /caddy:2-alpine/);
  assert.match(fs.readFileSync(second.caddyPath, 'utf8'), /router\.example\.com/);
});

test('runRemoteSetup completes edition, mode, and admin setup idempotently', async () => {
  const { runRemoteSetup } = require('../lib/setup');
  const { CliClient } = require('../lib/client');

  let state = { needsSetup: true, needsEdition: true, dbReady: true, authMode: null, edition: null };
  const calls = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && req.url === '/api/setup/status') {
        res.end(JSON.stringify(state));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/setup/edition') {
        calls.push({ path: req.url, body: parsed });
        state = { ...state, edition: parsed.edition, needsEdition: false };
        res.end(JSON.stringify({ success: true, edition: parsed.edition }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/setup/mode') {
        calls.push({ path: req.url, body: parsed });
        state = { ...state, authMode: parsed.mode };
        res.end(JSON.stringify({ success: true, authMode: parsed.mode }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/setup/admin') {
        calls.push({ path: req.url, body: parsed });
        state = { ...state, needsSetup: false };
        res.end(JSON.stringify({ success: true, user: { username: parsed.username, is_admin: true } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const client = new CliClient({ baseUrl: `http://127.0.0.1:${port}` });
    const res1 = await runRemoteSetup(client, {
      edition: 'team',
      mode: 'passport',
      username: 'admin',
      email: 'admin@example.com',
      password: 'secret-password',
    });
    assert.equal(res1.alreadyConfigured, false);
    assert.equal(res1.edition, 'team');
    assert.equal(calls.length, 3);

    // Second call should be a no-op
    const res2 = await runRemoteSetup(client, { username: 'admin', email: 'admin@example.com', password: 'secret-password' });
    assert.equal(res2.alreadyConfigured, true);
    assert.equal(calls.length, 3);
  } finally {
    server.close();
  }
});

test('deployService writes compose/env, saves docker service state, and sets local profile', async () => {
  freshHome();
  const { deployService } = require('../lib/commands/deploy');
  const config = require('../lib/config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-deploy-svc-'));
  const composeCalls = [];

  const result = await deployService({
    dir,
    port: 21003,
    host: '10.0.0.5',
    timeoutMs: 5000,
  }, {
    detectDocker: () => ({ installed: true, daemonRunning: true, composeCmd: ['docker', 'compose'], composeLabel: 'docker compose' }),
    portFree: async () => true,
    runCompose: (cmd, deployDir, args) => { composeCalls.push({ cmd, deployDir, args }); return { status: 0, stdout: '' }; },
    probeHealth: async () => ({ ok: true, version: { name: 'CrewRouter', version: '27.0.0' }, setup: { needsSetup: true, needsEdition: true, dbReady: true } }),
  });

  assert.equal(result.runtime, 'docker');
  assert.equal(result.port, 21003);
  assert.equal(result.publicUrl, 'http://10.0.0.5:21003');
  assert.equal(composeCalls.length, 2);
  assert.deepEqual(composeCalls[0].args, ['pull']);
  assert.deepEqual(composeCalls[1].args, ['up', '-d', '--remove-orphans']);

  const savedState = config.loadServiceState();
  assert.equal(savedState.runtime, 'docker');
  assert.equal(savedState.deployDir, dir);
  assert.equal(savedState.port, 21003);

  const cfg = config.loadConfig();
  assert.equal(cfg.currentProfile, 'local');
  assert.equal(cfg.profiles.local.port, 21003);
});

test('parseArgs supports deploy flags', () => {
  const { parseArgs } = require('../index');
  const args = parseArgs([
    'deploy', '--yes', '--port', '20004', '--domain', 'router.example.com',
    '--edition', 'team', '--admin-user', 'rootadmin', '--no-pull',
  ]);
  assert.equal(args._[0], 'deploy');
  assert.equal(args.yes, true);
  assert.equal(args.port, '20004');
  assert.equal(args.domain, 'router.example.com');
  assert.equal(args.edition, 'team');
  assert.equal(args['admin-user'], 'rootadmin');
  assert.equal(args['no-pull'], true);
});
