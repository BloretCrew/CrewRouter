'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const store = require('../utils/github-actions-bindings');
const { consoleScope } = require('../utils/oauth-scopes');
const clients = require('../utils/oauth-clients');

function mockDb({ keyPermissions = ['gateway.chat'], keyEnabled = true, existingIdentity = null } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM user_identities')) return { rows: existingIdentity ? [existingIdentity] : [] };
      if (sql.includes('FROM api_keys WHERE id = $1 AND user_id = $2')) {
        return { rows: [{ id: 42, name: 'alice-key', enabled: keyEnabled, expires_at: null, permissions: keyPermissions }] };
      }
      if (sql.includes('INSERT INTO github_actions_bindings')) {
        return { rows: [{ id: 1, repository: params[1], api_key_id: params[4], workflow_path: params[5] }] };
      }
      return { rows: [] };
    },
  };
}

test('minimal OAuth client blora-github-actions exposes only gateway:invoke and github_actions:manage', async () => {
  const noDb = { async query() { throw Object.assign(new Error('no table'), { code: '42P01' }); } };
  const client = await clients.resolveClient(noDb, {}, 'blora-github-actions');
  assert.equal(client.enabled, true);
  assert.equal(client.first_party, true);
  assert.deepEqual(Array.from(client.scopes), ['gateway:invoke', 'github_actions:manage']);
  assert.equal(clients.normalizeScopeRequest('gateway:invoke github_actions:manage', client), 'gateway:invoke github_actions:manage');
  assert.equal(clients.normalizeScopeRequest('gateway:invoke keys:manage', client), null);
  assert.equal(consoleScope('GET', '/api/user/github-actions-bindings'), 'github_actions:manage');
  assert.equal(consoleScope('POST', '/api/user/github-actions-bindings'), 'github_actions:manage');
  assert.equal(consoleScope('DELETE', '/api/user/github-actions-bindings/3'), 'github_actions:manage');
});

test('prepareUserBinding resolves numeric GitHub actor id once and rejects unowned or non-gateway keys', async () => {
  const db = mockDb();
  let lookedUp = null;
  const prepared = await store.prepareUserBinding(db, 77, {
    repository: 'https://github.com/BloretCrew/Blora-Agent.git',
    githubUsername: 'octocat',
    apiKeyId: 42,
  }, {
    resolveGithubLogin: async login => { lookedUp = login; return { actorId: '583231', login: 'octocat' }; },
  });
  assert.equal(lookedUp, 'octocat');
  assert.equal(prepared.actorId, '583231');
  assert.equal(prepared.repository, 'BloretCrew/Blora-Agent');
  assert.equal(prepared.workflowPath, '.github/workflows/blora.yml');

  const noPermDb = mockDb({ keyPermissions: [] });
  await assert.rejects(
    store.prepareUserBinding(noPermDb, 77, { repository: 'a/b', githubUsername: 'octocat', apiKeyId: 42 }, {
      resolveGithubLogin: async () => ({ actorId: '583231', login: 'octocat' }),
    }),
    /gateway\.chat/
  );
});

test('verifyBindingClaims rejects forbidden events, wildcard refs and non-allow-listed repos', () => {
  const base = {
    event_name: 'issue_comment', repository: 'org/repo', ref: 'refs/heads/main',
    sub: 'repo:org/repo:ref:refs/heads/main', actor: 'octocat', actor_id: '123',
  };
  assert.equal(store.verifyBindingClaims(base, { allowedRepositories: [] }).ok, true);
  assert.equal(store.verifyBindingClaims({ ...base, event_name: 'pull_request' }, {}).error, 'untrusted_event');
  assert.equal(store.verifyBindingClaims({ ...base, event_name: 'pull_request_review_comment' }, {}).error, 'untrusted_event');
  assert.equal(store.verifyBindingClaims(base, { allowedRepositories: ['other/repo'] }).error, 'trust_policy_denied');
  assert.equal(store.verifyBindingClaims({ ...base, ref: 'refs/tags/v1' }, {}).error, 'trust_policy_denied');
});
