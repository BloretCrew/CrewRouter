'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { pool } = require('../models/database');

function startOAuthTestServer() {
  const app = express();
  app.use(express.json());
  app.use('/', require('../routes/oauth'));
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('RFC 9728 protected-resource metadata & RFC 8414 registration_endpoint', async (t) => {
  const { server, baseUrl } = await startOAuthTestServer();
  const prevIssuer = process.env.OAUTH_ISSUER;
  process.env.OAUTH_ISSUER = baseUrl;
  t.after(() => {
    if (prevIssuer === undefined) delete process.env.OAUTH_ISSUER;
    else process.env.OAUTH_ISSUER = prevIssuer;
    server.close();
  });

  const pr1 = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(pr1.status, 200);
  const pr1Json = await pr1.json();
  assert.equal(pr1Json.resource, `${baseUrl}/mcp`);
  assert.deepEqual(pr1Json.authorization_servers, [baseUrl]);

  const pr2 = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(pr2.status, 200);

  const asMeta = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asMeta.status, 200);
  const asJson = await asMeta.json();
  assert.equal(asJson.registration_endpoint, `${baseUrl}/oauth/register`);
});

test('RFC 7591 POST /oauth/register validates redirect_uris and inserts client', async (t) => {
  const originalQuery = pool.query;
  const queries = [];
  pool.query = async (sql, params) => {
    queries.push({ sql: String(sql), params });
    return { rows: [], rowCount: 1 };
  };
  t.after(() => { pool.query = originalQuery; });

  const { server, baseUrl } = await startOAuthTestServer();
  t.after(() => server.close());

  // Missing redirect_uris -> 400
  const bad = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Bad Client', redirect_uris: [] }),
  });
  assert.equal(bad.status, 400);

  // Valid public client registration -> 201
  const good = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude Code MCP',
      redirect_uris: ['http://127.0.0.1:43210/callback'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(good.status, 201);
  const reg = await good.json();
  assert.match(reg.client_id, /^mcp-[a-f0-9]{24}$/);
  assert.equal(reg.client_secret, undefined);
  assert.ok(queries.some((q) => q.sql.includes('INSERT INTO oauth_clients')));
});
