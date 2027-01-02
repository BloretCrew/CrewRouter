'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const routeSource = fs.readFileSync(path.resolve(__dirname, '../routes/github-actions-oidc.js'), 'utf8').replace("setInterval(() => {\n  const cutoff = Date.now() - 60_000;\n  for (const [key, timestamps] of exchangeAttempts) {\n    const current = timestamps.filter(timestamp => timestamp > cutoff);\n    if (current.length) exchangeAttempts.set(key, current);\n    else exchangeAttempts.delete(key);\n  }\n}, 60_000).unref?.();", '');
const config = { app: { publicOrigin: 'https://router.example.com' }, githubActionsOidc: {
  enabled: true, userId: 7, eventName: 'push', audience: 'https://router.example.com/oauth/github-actions',
  repositories: ['acme/service'], refs: ['refs/heads/main'], workflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'], subjects: ['repo:acme/service:ref:refs/heads/main'],
} };

function response() {
  return { headers: {}, set(name, value) { this.headers[name.toLowerCase()] = value; return this; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
function make({ assertion = 'assertion', verified = { claims: { repository: 'acme/service', ref: 'refs/heads/main', workflow_ref: config.githubActionsOidc.workflows[0], sub: config.githubActionsOidc.subjects[0], event_name: 'push', jti: 'run-id-1' } }, keyRows = [{ id: 42 }], insertError, onVerify, adminPolicy = { enabled: false, allowedRepositories: [] }, bindingResolution } = {}) {
  const state = { queries: [], response: null, verifyOptions: null };
  const policy = { ...adminPolicy };
  const pool = { async query(sql, params) {
    state.queries.push({ sql, params });
    if (sql.startsWith('SELECT value FROM settings WHERE key')) {
      return { rows: [{ value: JSON.stringify(policy) }] };
    }
    const trimmedSql = sql.trim();
    if (trimmedSql.startsWith('CREATE TABLE IF NOT EXISTS github_actions_') || trimmedSql.startsWith('CREATE INDEX IF NOT EXISTS idx_github_actions_')) return { rows: [] };
    if (trimmedSql.startsWith('ALTER TABLE github_actions_')) return { rows: [] };
    if (sql.includes('FROM github_actions_bindings b')) {
      return { rows: bindingResolution ? [bindingResolution] : [] };
    }
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS github_actions_oidc_assertions')) return { rows: [] };
    if (sql.startsWith('DELETE FROM github_actions_oidc_assertions')) return { rows: [] };
    if (sql.includes('SELECT 1 FROM api_keys WHERE github_oidc_enabled = TRUE')) {
      return { rows: state.anyKeyEnabled === false ? [] : [{ ok: 1 }] };
    }
    if (sql.includes('FROM api_keys ak') && sql.includes('ak.github_oidc_enabled = TRUE')) {
      assert(sql.includes('schedule_enabled IS DISTINCT FROM TRUE'));
      assert(sql.includes('suspended_at IS NULL'));
      state.boundQueryParams = params;
      return { rows: state.boundKeyRows || [] };
    }
    if (sql.includes('FROM api_keys ak')) {
      assert(sql.includes('schedule_enabled IS DISTINCT FROM TRUE'));
      assert(sql.includes('suspended_at IS NULL'));
      return { rows: keyRows };
    }
    if (sql.includes('INSERT INTO github_actions_oidc_assertions')) return { rowCount: 1, rows: [] };
    if (sql.includes('INSERT INTO oauth_tokens')) { if (insertError) throw insertError; return { rows: [] }; }
    throw new Error('unexpected SQL: ' + sql);
  } };
  const githubOidc = { getTrustPolicy: value => value.githubActionsOidc.enabled ? (value.githubActionsOidc.audience === `${value.app.publicOrigin}/oauth/github-actions` ? { ...value.githubActionsOidc, allowedRepositories: value.githubActionsOidc.repositories, allowedRefs: value.githubActionsOidc.refs, allowedWorkflows: value.githubActionsOidc.workflows, allowedSubjects: value.githubActionsOidc.subjects, eventName: value.githubActionsOidc.eventName } : null) : null,
    verifyGitHubActionsToken: async (token, opts) => { state.assertion = token; state.verifyOptions = opts; return onVerify ? onVerify(token, opts) : verified; } };
  const module = { exports: {} };
  vm.runInNewContext(routeSource, {
    require(name) {
      if (name === 'express') return { Router: () => ({ post(_path, handler) { state.handler = handler; } }) };
      if (name === 'node:crypto') return require('node:crypto');
      if (name === '../models/database') return { pool };
      if (name === '../config-loader') return config;
      if (name === '../logger') return { warn() {}, info() {}, error() {} };
      if (name === '../utils/github-oidc') return githubOidc;
      if (name === '../utils/github-actions-oidc-config') {
        return {
          getEffectiveTrustPolicy: async () => githubOidc.getTrustPolicy(
            state.policyOverride !== undefined
              ? { ...config, githubActionsOidc: state.policyOverride }
              : config
          ),
        };
      }
      if (name === '../utils/github-actions-bindings') return require('../utils/github-actions-bindings');
      if (name === './oauth') return { ensureOAuthTables: async () => {} };
      throw new Error('unexpected require: ' + name);
    },
    module, exports: module.exports,
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
  });
  const req = { body: { assertion } };
  const res = response();
  return { state, req, res, run: () => state.handler(req, res) };
}

test('OIDC assertion exchanges for a short-lived CrewRouter gateway token bound to configured user/key', async () => {
  const f = make();
  await f.run();
  assert.equal(f.res.statusCode, undefined);
  assert.equal(f.res.body.token_type, 'Bearer');
  assert.equal(f.res.body.scope, 'gateway:invoke');
  assert.equal(f.res.body.expires_in, 600);
  assert.match(f.res.body.access_token, /^crh_[A-Za-z0-9_-]+$/);
  assert.equal(f.res.headers['cache-control'], 'no-store');
  const insert = f.state.queries.find(item => item.sql.includes('INSERT INTO oauth_tokens'));
  assert.equal(JSON.stringify(insert.params.slice(1)), JSON.stringify([7, 42, 'github-actions-oidc', 'gateway:invoke', '600']));
  assert.notEqual(insert.params[0], f.res.body.access_token);
  assert.equal(JSON.stringify(f.res.body).includes('assertion'), false);
});

test('OIDC endpoint is dark when federation is disabled or audience mismatches public origin', async () => {
  const f = make();
  config.githubActionsOidc.enabled = false;
  await f.run();
  assert.equal(f.res.statusCode, 404);
  config.githubActionsOidc.enabled = true;
  const mismatch = make();
  config.githubActionsOidc.audience = 'https://other.example/aud';
  await mismatch.run();
  assert.equal(mismatch.res.statusCode, 404);
  config.githubActionsOidc.audience = 'https://router.example.com/oauth/github-actions';
});

test('untrusted assertion is rejected and no access token row is written', async () => {
  const f = make({ verified: { error: 'trust_policy_denied' } });
  await f.run();
  assert.equal(f.res.statusCode, 401);
  assert.equal(f.state.queries.some(item => item.sql.includes('INSERT INTO oauth_tokens')), false);
});

test('no eligible gateway key denies token exchange', async () => {
  const f = make({ keyRows: [] });
  await f.run();
  assert.equal(f.res.statusCode, 403);
  assert.equal(f.state.queries.some(item => item.sql.includes('INSERT INTO oauth_tokens')), false);
});

test('rate limit is counted per verified repository and invalid assertions do not drain the repo quota', async () => {
  let valid = true;
  const f = make({
    onVerify: () => {
      if (valid) return { claims: { repository: 'acme/service', ref: 'refs/heads/main', workflow_ref: config.githubActionsOidc.workflows[0], sub: config.githubActionsOidc.subjects[0], event_name: 'push', jti: `jti-${Math.random()}` } };
      return { error: 'invalid_token' };
    },
  });
  for (let i = 0; i < 25; i++) {
    valid = false;
    await f.run();
    assert.equal(f.res.statusCode, 401);
  }
  valid = true;
  for (let i = 0; i < 20; i++) {
    await f.run();
    assert.equal(f.res.body.token_type, 'Bearer');
  }
  await f.run();
  assert.equal(f.res.statusCode, 429);
  assert.equal(f.res.headers['retry-after'], '60');
  assert.equal(f.res.body.error, 'slow_down');
});

test('stored settings policy overrides config.json policy without restart', async () => {
  const f = make();
  await f.run();
  assert.equal(f.res.body.token_type, 'Bearer');

  // Disable via stored settings while config.json keeps enabled=true.
  f.state.policyOverride = { ...config.githubActionsOidc, enabled: false };
  await f.run();
  assert.equal(f.res.statusCode, 404);

  // Change bound userId in stored settings -> immediately applied on next request.
  f.state.policyOverride = { ...config.githubActionsOidc, userId: 9 };
  await f.run();
  const insert = f.state.queries.filter(item => item.sql.includes('INSERT INTO oauth_tokens')).pop();
  assert.equal(insert.params[1], 9);
});

test('per-key OIDC binding exchanges without admin policy and binds token to that exact key owner', async () => {
  const f = make({ keyRows: [] });
  f.state.boundKeyRows = [{ id: 88, user_id: 33 }];
  await f.run();
  assert.equal(f.res.statusCode, undefined);
  assert.equal(f.res.body.token_type, 'Bearer');
  const insert = f.state.queries.find(item => item.sql.includes('INSERT INTO oauth_tokens'));
  assert.equal(insert.params[1], 33);
  assert.equal(insert.params[2], 88);
  assert.deepEqual(JSON.parse(f.state.boundQueryParams[0]), ['acme/service']);
});

test('per-key OIDC binding is dark when both admin policy and key bindings are disabled', async () => {
  config.githubActionsOidc.enabled = false;
  const f = make();
  f.state.anyKeyEnabled = false;
  await f.run();
  assert.equal(f.res.statusCode, 404);
  config.githubActionsOidc.enabled = true;
});

test('per-key OIDC binding works outside admin allowlist and takes precedence over legacy user key', async () => {
  const f = make({
    verified: { claims: { repository: 'other/repo', ref: 'refs/heads/dev', workflow_ref: 'other/repo/.github/workflows/a.yml@refs/heads/dev', sub: 'repo:other/repo:ref:refs/heads/dev', event_name: 'push', jti: 'per-key-1' } },
    keyRows: [{ id: 42 }],
  });
  f.state.boundKeyRows = [{ id: 99, user_id: 55 }];
  await f.run();
  assert.equal(f.res.body.token_type, 'Bearer');
  const insert = f.state.queries.find(item => item.sql.includes('INSERT INTO oauth_tokens'));
  assert.equal(insert.params[1], 55);
  assert.equal(insert.params[2], 99);
  assert.equal(f.state.queries.some(item => item.sql.includes('AND ak.user_id = $1')), false, 'legacy fallback skipped when per-key matched');
});

test('legacy admin policy still matches when no per-key binding matches the repository', async () => {
  const f = make({ keyRows: [{ id: 42 }] });
  f.state.boundKeyRows = [];
  await f.run();
  assert.equal(f.res.body.token_type, 'Bearer');
  const insert = f.state.queries.find(item => item.sql.includes('INSERT INTO oauth_tokens'));
  assert.equal(insert.params[1], 7);
  assert.equal(insert.params[2], 42);
});

const ghClaims = {
  repository: 'BloretCrew/Blora-Agent',
  ref: 'refs/heads/main',
  sub: 'repo:BloretCrew/Blora-Agent:ref:refs/heads/main',
  workflow_ref: 'BloretCrew/Blora-Agent/.github/workflows/blora.yml@refs/heads/main',
  event_name: 'issue_comment',
  actor: 'octocat',
  actor_id: '12345',
  jti: 'gh-binding-jti-1',
  exp: Math.floor(Date.now() / 1000) + 300,
};

test('binding mode: issues token bound to the matching actor\'s own user and API key (config.json untouched)', async () => {
  const f = make({
    adminPolicy: { enabled: true, allowedRepositories: [] },
    verified: { claims: ghClaims },
    bindingResolution: { binding_id: 11, workflow_path: '.github/workflows/blora.yml', key_id: 909, user_id: 88, github_login: 'octocat' },
  });
  await f.run();
  assert.equal(f.state.verifyOptions.bindingMode, true);
  assert.equal(f.state.verifyOptions.audience, 'https://router.example.com/oauth/github-actions');
  assert.equal(f.res.statusCode, undefined);
  assert.match(f.res.body.access_token, /^crh_/);
  const insert = f.state.queries.find(item => item.sql.includes('INSERT INTO oauth_tokens'));
  assert.deepEqual(Array.from(insert.params.slice(1)), [88, 909, 'github-actions-oidc', 'gateway:invoke', '600']);
});

test('binding mode: unknown commenter or unbound repository is refused without spending any user\'s key', async () => {
  const f = make({
    adminPolicy: { enabled: true, allowedRepositories: [] },
    verified: { claims: ghClaims },
    bindingResolution: null,
  });
  await f.run();
  assert.equal(f.res.statusCode, 403);
  assert.equal(f.res.body.error, 'github_actions_binding_required');
  assert.equal(f.state.queries.some(item => item.sql.includes('INSERT INTO oauth_tokens')), false);
});

test('binding mode: enforces admin repository allow-list, forbidden events and exact workflow_ref', async () => {
  const outsideAllowList = make({
    adminPolicy: { enabled: true, allowedRepositories: ['other/repo'] },
    verified: { claims: ghClaims },
  });
  await outsideAllowList.run();
  assert.equal(outsideAllowList.res.statusCode, 401);

  const wrongEvent = make({
    adminPolicy: { enabled: true, allowedRepositories: [] },
    verified: { claims: { ...ghClaims, event_name: 'pull_request' } },
  });
  await wrongEvent.run();
  assert.equal(wrongEvent.res.statusCode, 401);

  const wrongWorkflow = make({
    adminPolicy: { enabled: true, allowedRepositories: [] },
    verified: { claims: { ...ghClaims, workflow_ref: 'BloretCrew/Blora-Agent/.github/workflows/evil.yml@refs/heads/main' } },
    bindingResolution: { binding_id: 11, workflow_path: '.github/workflows/blora.yml', key_id: 909, user_id: 88, github_login: 'octocat' },
  });
  await wrongWorkflow.run();
  assert.equal(wrongWorkflow.res.statusCode, 403);
  assert.equal(wrongWorkflow.state.queries.some(item => item.sql.includes('INSERT INTO oauth_tokens')), false);
});
