'use strict';

// CR-1：connector:manage scope、console 路由映射与 blora-agent 内置客户端。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { consoleScope } = require('../utils/oauth-scopes');
const { requiresStepUp, methods } = require('../utils/oauth-step-up');
const clients = require('../utils/oauth-clients');

const noDb = {
  async query() {
    throw Object.assign(new Error('relation "oauth_clients" does not exist'), { code: '42P01' });
  },
};

const account = { id: 1, is_admin: true, two_factor_enabled: true, totp_secret: { base32: 'JBSWY3DPEHPK3PXP' }, passkeys: [] };

test('connector enrollment routes map to connector:manage', () => {
  assert.equal(consoleScope('POST', '/api/user/connectors/enroll'), 'connector:manage');
  assert.equal(consoleScope('GET', '/api/user/connectors'), 'connector:manage');
  assert.equal(consoleScope('DELETE', '/api/user/connectors/conn_abc'), 'connector:manage');
  assert.equal(consoleScope('GET', '/api/user/connectors/'), 'connector:manage');
});

test('connector:manage requires step-up alongside other high-risk scopes', () => {
  assert.equal(requiresStepUp('connector:manage'), true);
  assert.equal(requiresStepUp('gateway:invoke console:read'), true);
  assert.equal(requiresStepUp('gateway:invoke'), false);
  assert.deepEqual(methods(account, 'connector:manage'), ['totp']);
});

test('blora-agent is a builtin first-party public client with connector scope', async () => {
  const client = await clients.resolveClient(noDb, {}, 'blora-agent');
  assert.equal(client.client_id, 'blora-agent');
  assert.equal(client.type, 'public');
  assert.equal(client.first_party, true);
  assert.equal(client.builtin, true);
  assert.equal(client.enabled, true);
  assert.deepEqual([...client.scopes], ['gateway:invoke', 'console:read', 'keys:manage', 'connector:manage', 'shortcuts:manage']);
  assert.equal(
    clients.normalizeScopeRequest('gateway:invoke console:read keys:manage connector:manage shortcuts:manage', client),
    'gateway:invoke console:read keys:manage connector:manage shortcuts:manage'
  );
  assert.equal(clients.normalizeScopeRequest('events:report', client), null);
  assert.equal(clients.SCOPE_DEFINITIONS['connector:manage'].assignable, true);
  assert.equal(clients.SCOPE_DEFINITIONS['shortcuts:manage'].assignable, true);
});

test('enrollment switch removes connector:manage from blora-agent only', async () => {
  const config = { oauth: { bloraConnectorEnrollment: false } };
  const client = await clients.resolveClient(noDb, config, 'blora-agent');
  assert.equal(client.scopes.includes('connector:manage'), false);
  assert.equal(clients.normalizeScopeRequest('gateway:invoke connector:manage', client), null);
  assert.equal(clients.normalizeScopeRequest('gateway:invoke', client), 'gateway:invoke');
  const desktop = await clients.resolveClient(noDb, config, 'crewrouter-desktop');
  assert.deepEqual([...desktop.scopes], ['events:report']);
  const listed = await clients.listClients(noDb, config);
  assert.equal(listed.find(item => item.client_id === 'blora-agent').scopes.includes('connector:manage'), false);
});