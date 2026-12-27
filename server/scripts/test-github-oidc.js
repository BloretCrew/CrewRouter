'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const oidc = require('../utils/github-oidc');

function b64(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function fixture({ changes = {}, keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwk = keyPair.publicKey.export({ format: 'jwk' });
  const header = { alg: 'RS256', typ: 'JWT', kid: 'fixture-kid' };
  const claims = {
    iss: oidc.ISSUER,
    aud: 'https://router.example/oauth/github-actions',
    sub: 'repo:acme/service:ref:refs/heads/main',
    repository: 'acme/service',
    ref: 'refs/heads/main',
    workflow_ref: 'acme/service/.github/workflows/ci.yml@refs/heads/main',
    event_name: 'push',
    iat: now,
    exp: now + 300,
    jti: 'run-id-1',
    ...changes,
  };
  const signingInput = `${b64(header)}.${b64(claims)}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), keyPair.privateKey).toString('base64url');
  const token = `${signingInput}.${signature}`;
  return { token, claims, jwks: { keys: [{ ...jwk, kid: 'fixture-kid', use: 'sig', alg: 'RS256' }] } };
}

const policy = {
  audience: 'https://router.example/oauth/github-actions',
  eventName: 'push',
  allowedRepositories: ['acme/service'],
  allowedRefs: ['refs/heads/main'],
  allowedWorkflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'],
  allowedSubjects: ['repo:acme/service:ref:refs/heads/main'],
};

test('valid GitHub Actions JWT matches issuer, audience, signature, time and exact trust lists', () => {
  const f = fixture();
  assert.equal(oidc.verifyJwt(f.token, f.jwks, policy).claims.repository, f.claims.repository);
});

test('rejects malformed token, bad signature and wrong claims', () => {
  const f = fixture();
  assert.equal(oidc.verifyJwt('not.jwt', f.jwks, policy).error, 'invalid_token');
  assert.equal(oidc.verifyJwt(`${f.token.slice(0, -1)}x`, f.jwks, policy).error, 'invalid_signature');
  for (const [changes, expected] of [[{ aud: 'wrong' }, 'invalid_claims'], [{ repository: 'fork/evil' }, 'trust_policy_denied'], [{ event_name: 'pull_request' }, 'untrusted_event']]) {
    const altered = fixture({ changes });
    assert.equal(oidc.verifyJwt(altered.token, altered.jwks, policy).error, expected);
  }
});

test('rejects expired, future-issued and excessive lifetime JWTs', () => {
  const f = fixture();
  for (const changes of [{ exp: Math.floor(Date.now() / 1000) - 600 }, { iat: Math.floor(Date.now() / 1000) + 3600 }, { exp: Math.floor(Date.now() / 1000) + 3600 }]) {
    const altered = fixture({ changes });
    assert.equal(oidc.verifyJwt(altered.token, altered.jwks, policy).error, 'invalid_time');
  }
});

test('OIDC trust is disabled or incomplete unless explicit user and repository/ref/workflow lists exist', () => {
  assert.equal(oidc.getTrustPolicy({ githubActionsOidc: { enabled: false, userId: 1, repositories: ['acme/service'], refs: ['refs/heads/main'], workflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'] } }), null);
  assert.equal(oidc.getTrustPolicy({ githubActionsOidc: { enabled: true, userId: 1, audience: 'https://router.example/oauth/github-actions', repositories: ['*'], refs: ['refs/heads/main'], workflows: ['workflow'], subjects: ['repo:acme/service:ref:refs/heads/main'] } }), null);
  assert.equal(oidc.getTrustPolicy({ app: { publicOrigin: 'https://router.example' }, githubActionsOidc: { enabled: true, userId: 1, audience: 'https://router.example/oauth/github-actions', repositories: ['acme/service'], refs: ['refs/heads/main'], workflows: ['workflow'], subjects: ['*'] } }), null);
  assert.equal(oidc.getTrustPolicy({ app: { publicOrigin: 'https://router.example' }, githubActionsOidc: { enabled: true, userId: 1, eventName: 'push', audience: 'https://router.example/oauth/github-actions', repositories: ['acme/service'], refs: ['refs/heads/main'], workflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'], subjects: ['repo:acme/service:ref:refs/heads/main'] } }).audience, 'https://router.example/oauth/github-actions');
  assert.equal(oidc.getTrustPolicy({ app: { publicOrigin: 'http://router.example' }, githubActionsOidc: { enabled: true, userId: 1, audience: 'http://router.example/oauth/github-actions', repositories: ['acme/service'], refs: ['refs/heads/main'], workflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'], subjects: ['repo:acme/service:ref:refs/heads/main'] } }), null);
});

test('issue_comment is supported explicitly and multiple event names can be combined', () => {
  const base = {
    app: { publicOrigin: 'https://router.example' },
    githubActionsOidc: {
      enabled: true, userId: 1, audience: 'https://router.example/oauth/github-actions',
      repositories: ['acme/service'], refs: ['refs/heads/main'],
      workflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'],
      subjects: ['repo:acme/service:ref:refs/heads/main'],
    },
  };
  assert.equal(oidc.getTrustPolicy(base), null, 'missing eventName must not default silently');

  const single = { ...base, githubActionsOidc: { ...base.githubActionsOidc, eventName: 'issue_comment' } };
  const singleTrust = oidc.getTrustPolicy(single);
  assert.equal(singleTrust.eventName, 'issue_comment');
  const commentToken = fixture({ changes: { event_name: 'issue_comment' } });
  const plainToken = fixture();
  assert.ok(oidc.verifyJwt(commentToken.token, commentToken.jwks, singleTrust).claims);
  assert.equal(oidc.verifyJwt(plainToken.token, plainToken.jwks, singleTrust).error, 'untrusted_event');

  const multi = oidc.getTrustPolicy({ ...base, githubActionsOidc: { ...base.githubActionsOidc, eventNames: ['push', 'issue_comment'] } });
  assert.deepEqual(Array.from(multi.allowedEventNames), ['push', 'issue_comment']);
  assert.ok(oidc.verifyJwt(plainToken.token, plainToken.jwks, multi).claims);
  assert.ok(oidc.verifyJwt(commentToken.token, commentToken.jwks, multi).claims);
  const prToken = fixture({ changes: { event_name: 'pull_request' } });
  assert.equal(oidc.verifyJwt(prToken.token, prToken.jwks, multi).error, 'untrusted_event');

  const csv = oidc.getTrustPolicy({ ...base, githubActionsOidc: { ...base.githubActionsOidc, eventNames: 'push, issue_comment' } });
  assert.deepEqual(Array.from(csv.allowedEventNames), ['push', 'issue_comment']);
});

test('pull_request events are never accepted even when configured', () => {
  for (const name of ['pull_request', 'pull_request_target', 'pull_request_review_comment']) {
    const trust = oidc.getTrustPolicy({
      app: { publicOrigin: 'https://router.example' },
      githubActionsOidc: {
        enabled: true, userId: 1, eventName: name, audience: 'https://router.example/oauth/github-actions',
        repositories: ['acme/service'], refs: ['refs/heads/main'],
        workflows: ['acme/service/.github/workflows/ci.yml@refs/heads/main'],
        subjects: ['repo:acme/service:ref:refs/heads/main'],
      },
    });
    assert.equal(trust, null);
  }
});

test('cleanList accepts comma/newline separated strings for env-configured lists', () => {
  const trust = oidc.getTrustPolicy({
    app: { publicOrigin: 'https://router.example.com' },
    githubActionsOidc: {
      enabled: true, userId: 1, eventNames: 'push, issue_comment',
      audience: 'https://router.example.com/oauth/github-actions',
      repositories: 'acme/service', refs: 'refs/heads/main',
      workflows: 'acme/service/.github/workflows/ci.yml@refs/heads/main',
      subjects: 'repo:acme/service:ref:refs/heads/main',
    },
  });
  assert.ok(trust);
  assert.deepEqual(trust.allowedRepositories, ['acme/service']);
  assert.deepEqual(trust.allowedEventNames, ['push', 'issue_comment']);
});

test('buildValidatedPolicyConfig validates admin form input and derives audience from publicOrigin', () => {
  const good = oidc.buildValidatedPolicyConfig({
    enabled: true, userId: '7', eventNames: ['issue_comment', 'push'],
    repositories: ['BloretCrew/Blora-Agent', 'BloretCrew/Blora-Agent'], refs: ['refs/heads/main'],
    workflows: ['BloretCrew/Blora-Agent/.github/workflows/blora.yml@refs/heads/main'],
    subjects: ['repo:BloretCrew/Blora-Agent:ref:refs/heads/main'], rateLimit: '40',
  }, 'https://router.example.com/');
  assert.equal(good.error, undefined);
  assert.equal(good.value.userId, 7);
  assert.equal(good.value.audience, 'https://router.example.com/oauth/github-actions');
  assert.equal(good.value.eventName, 'issue_comment');
  assert.deepEqual(good.value.repositories, ['BloretCrew/Blora-Agent']);
  assert.equal(good.value.rateLimit, 40);
  assert.ok(oidc.getTrustPolicy({ app: { publicOrigin: 'https://router.example.com' }, githubActionsOidc: good.value }));
  assert.deepEqual(good.value, JSON.parse(JSON.stringify(good.value)));

  // Disabled config can omit userId and allow-lists, and must not produce a live policy.
  const off = oidc.buildValidatedPolicyConfig({ enabled: false }, 'http://localhost:8080');
  assert.equal(off.error, undefined);
  assert.equal(off.value.enabled, false);
  assert.equal(oidc.getTrustPolicy({ app: { publicOrigin: 'https://router.example.com' }, githubActionsOidc: off.value }), null);

  const cases = [
    [{ enabled: true, userId: 7, eventNames: ['issue_comment'], repositories: ['a/b'], refs: ['refs/heads/main'], workflows: ['a/b/.github/workflows/x.yml@refs/heads/main'], subjects: ['s'] }, 'http://router.example.com', 'publicOrigin'],
    [{ enabled: true, userId: 0, eventNames: ['issue_comment'] }, 'https://router.example.com', '用户 ID'],
    [{ enabled: true, userId: 1, eventNames: ['pull_request'] }, 'https://router.example.com', '不支持的事件'],
    [{ enabled: true, userId: 1, eventNames: ['issue_comment'], repositories: ['a/*'], refs: ['refs/heads/main'], workflows: ['a/b/.github/workflows/x.yml@refs/heads/main'], subjects: ['s'] }, 'https://router.example.com', '*'],
    [{ enabled: true, userId: 1, eventNames: ['issue_comment'], repositories: ['a/b'], refs: ['refs/heads/main'], workflows: ['a/b/.github/workflows/x.yml'], subjects: ['s'] }, 'https://router.example.com', '@ref'],
    [{ enabled: true, userId: 1, eventNames: ['issue_comment'], repositories: ['a/b'], refs: ['refs/heads/main'], workflows: ['a/b/.github/workflows/x.yml@refs/heads/main'], subjects: ['s'], rateLimit: 0 }, 'https://router.example.com', 'rateLimit'],
    [{ enabled: true, userId: 1, eventNames: ['issue_comment'], repositories: ['a/b'], refs: ['refs/heads/main'], workflows: ['a/b/.github/workflows/x.yml@refs/heads/main'], subjects: ['s'], audience: 'https://other.example/oauth/github-actions' }, 'https://router.example.com', 'audience'],
  ];
  for (const [body, origin, keyword] of cases) {
    const result = oidc.buildValidatedPolicyConfig(body, origin);
    assert.ok(result.error && result.error.includes(keyword), `expected ${keyword} error, got: ${JSON.stringify(result)}`);
  }
});

test('getEffectiveTrustPolicy prefers stored override on every call and falls back on null/error', async () => {
  const config = {
    app: { publicOrigin: 'https://router.example.com' },
    githubActionsOidc: {
      enabled: true, userId: 1, eventName: 'push', audience: 'https://router.example.com/oauth/github-actions',
      repositories: ['file/repo'], refs: ['refs/heads/main'], workflows: ['file/repo/.github/workflows/a.yml@refs/heads/main'],
      subjects: ['repo:file/repo:ref:refs/heads/main'],
    },
  };
  let override = null;
  const readOverride = async () => override;
  assert.equal((await oidc.getEffectiveTrustPolicy(config, readOverride)).userId, 1);

  override = { ...config.githubActionsOidc, userId: 99, eventName: undefined, eventNames: ['issue_comment'] };
  assert.equal((await oidc.getEffectiveTrustPolicy(config, readOverride)).userId, 99);

  // Changing override takes effect without cache delay; null reverts to file config.
  override = { ...override, userId: 100 };
  assert.equal((await oidc.getEffectiveTrustPolicy(config, readOverride)).userId, 100);
  override = null;
  assert.equal((await oidc.getEffectiveTrustPolicy(config, readOverride)).userId, 1);
  assert.equal((await oidc.getEffectiveTrustPolicy(config, async () => { throw new Error('db down'); })).userId, 1);
});

test('verifyJwt treats empty allow-lists as unrestricted while still enforcing safe events', () => {
  const f = fixture({ changes: { repository: 'someone/else', ref: 'refs/tags/v1', workflow_ref: 'someone/else/.github/workflows/x.yml@refs/tags/v1', sub: 'repo:someone/else:ref:refs/tags/v1' } });
  const openLists = { ...policy, allowedRepositories: [], allowedRefs: [], allowedWorkflows: [], allowedSubjects: [] };
  assert.equal(oidc.verifyJwt(f.token, f.jwks, openLists).claims.repository, 'someone/else');
  const prToken = fixture({ changes: { event_name: 'pull_request' } });
  assert.equal(oidc.verifyJwt(prToken.token, prToken.jwks, { ...openLists, allowedEventNames: [...oidc.SUPPORTED_EVENT_NAMES] }).error, 'untrusted_event');
});

test('validateKeyBinding accepts optional owner/repo list and rejects wildcards or malformed repos', () => {
  assert.deepEqual(oidc.validateKeyBinding({ enabled: true }).value, { enabled: true, repositories: [] });
  assert.deepEqual(oidc.validateKeyBinding({ enabled: true, repositories: 'octocat/a, octocat/b\n' }).value, { enabled: true, repositories: ['octocat/a', 'octocat/b'] });
  assert.ok(oidc.validateKeyBinding({ enabled: true, repositories: ['*/*'] }).error);
  assert.ok(oidc.validateKeyBinding({ enabled: true, repositories: ['just-owner'] }).error);
  assert.equal(oidc.validateKeyBinding({ enabled: false, repositories: ['bad'] }).error !== undefined, true);
});
