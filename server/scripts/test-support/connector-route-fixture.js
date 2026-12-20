'use strict';

// Shared fixture for connector route tests: real router handlers, real MySQL
// style PostgreSQL schema, and the shipped sudo middleware backed by the
// caller's isolated pool.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');
const { ensureAgentConnectorSchema } = require('../../utils/agent-connector-schema');
const { ensureSudoSecuritySchema } = require('../../db/migrations/security');

const routesDir = path.resolve(__dirname, '../../routes');
const connectorSource = fs.readFileSync(path.join(routesDir, 'connectors.js'), 'utf8');

function stubAuditLog() {
  const auditPath = require.resolve('../../utils/audit-log');
  require.cache[auditPath] = {
    id: auditPath,
    filename: auditPath,
    loaded: true,
    exports: {
      ACTIONS: new Proxy({}, { get: (_target, key) => String(key) }),
      logAction: async () => {},
      auditMiddleware: () => (_req, _res, next) => next(),
    },
  };
}

function loadRouter({ pool, hub, requireAuth = (_req, _res, next) => next() }) {
  stubAuditLog();
  let router;
  const module = { exports: {} };
  vm.runInNewContext(connectorSource, {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'express') {
        const express = () => {
          const routes = [];
          const api = { routes };
          for (const method of ['get', 'post', 'put', 'patch']) api[method] = (route, ...handlers) => routes.push({ method, route, handlers });
          router = api;
          return api;
        };
        express.Router = express;
        return express;
      }
      const replacements = {
        '../models/database': { pool },
        '../logger': { info() {}, warn() {}, error() {} },
        '../config-loader': { app: {} },
        '../middleware/auth': { requireAuth },
        '../utils/audit-log': { ACTIONS: new Proxy({}, { get: (_target, key) => String(key) }), logAction: async () => {} },
        '../utils/agent-connector-hub': { hub },
      };
      if (Object.hasOwn(replacements, name)) return replacements[name];
      // Relative paths inside connectors.js resolve from the routes directory,
      // while this require() lives in the test-support directory.
      if (name.startsWith('.')) return require(path.resolve(routesDir, name));
      return require(name);
    },
    Buffer,
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }, {
    filename: path.resolve(__dirname, '../../routes/connectors.js'),
  });
  assert(router);
  return router;
}

async function createFixture(cluster) {
  const pool = cluster.connection ? new Pool({ ...cluster.connection, max: 4 }) : cluster;
  await pool.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY, username TEXT, two_factor_enabled BOOLEAN DEFAULT TRUE,
      totp_secret JSONB, passkeys JSONB DEFAULT '[]', security_epoch INTEGER NOT NULL DEFAULT 0,
      suspended_until TIMESTAMPTZ, suspended_scope VARCHAR(16)
    );
    INSERT INTO users (username, two_factor_enabled, totp_secret) VALUES
      ('one', TRUE, '{"base32":"JBSWY3DPEHPK3PXP"}'),
      ('two', TRUE, '{"base32":"KRSXG5DSN5XGK6BX"}');
    CREATE TABLE agent_threads (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mode VARCHAR(16) NOT NULL DEFAULT 'manage', title VARCHAR(200) NOT NULL DEFAULT '新对话',
      model_id VARCHAR(100) NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now(), connector_id TEXT, daemon_session_id VARCHAR(100),
      connector_sequence INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_messages (
      id SERIAL PRIMARY KEY, thread_id INTEGER NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
      role VARCHAR(16) NOT NULL, content TEXT, tool_calls JSONB, attachments JSONB, tool_call_id VARCHAR(100),
      tool_name VARCHAR(80), created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await ensureAgentConnectorSchema(pool);
  await ensureSudoSecuritySchema(pool);
  return pool;
}

function request(pool, overrides = {}) {
  const user = overrides.user || { id: 1, username: 'one' };
  return {
    authUser: { ...user },
    authActor: { type: 'session', user: { ...user } },
    session: { user: { ...user }, save(callback) { callback(); } },
    app: { locals: { db: pool } },
    body: {}, query: {}, params: {}, ip: '127.0.0.1', protocol: 'http',
    get(name) { return name === 'host' ? 'localhost:3000' : (name === 'user-agent' ? 'connector-test' : ''); },
    ...overrides,
  };
}

function response() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
    setHeader(name, value) { this.headers[name] = value; },
  };
}

function handler(router, method, route) {
  const record = router.routes.find(item => item.method === method && item.route === route);
  assert(record, `missing ${method} ${route}`);
  return record.handlers;
}

async function runRoute(router, method, route, req, res) {
  const handlers = handler(router, method, route);
  for (const fn of handlers) {
    let advanced = false;
    await fn(req, res, (error) => {
      if (error) throw error;
      advanced = true;
    });
    if (!advanced) return res;
  }
  return res;
}

module.exports = { loadRouter, createFixture, request, response, handler, runRoute };
