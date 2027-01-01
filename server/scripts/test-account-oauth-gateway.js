'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, unlinkSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { sha256Hex } = require('../utils/key-hash');
const { moneyToString, subtractMoney } = require('../utils/money');

const fixtureName = /^oauth-gateway-[0-9a-f-]{36}$/;
const socketPath = /^\/tmp\/cr-oauth-clients-[A-Za-z0-9]+\/socket$/;
const registryPath = socketDir => join(socketDir, 'oauth-gateway-fixtures');

// 必须在临时主服务子进程中、加载 server/index 前安装。
function installOAuthGatewayTestUpstream(socketDir) {
  assert.match(socketDir, socketPath, '仅允许临时 OAuth PostgreSQL 夹具');
  assert.equal(process.env.CR_DB_HOST, socketDir);
  const validator = require('../utils/url-validator');
  const validateUrl = validator.validateUrl;
  const allowRegisteredFixture = async (input, options = {}) => {
    let url;
    try { url = new URL(input); } catch { return validateUrl(input, options); }
    const [name, ...path] = url.pathname.slice(1).split('/');
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
        !url.username && !url.password && !url.search && !url.hash &&
        fixtureName.test(name) && path.join('/') === 'v1/chat/completions') {
      let registered;
      try { registered = readFileSync(join(registryPath(socketDir), name), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (registered === url.href) {
        const baseSet = options.allowedPrivateOriginSet instanceof Set
          ? [...options.allowedPrivateOriginSet]
          : [];
        return validateUrl(input, {
          ...options,
          allowedPrivateOriginSet: new Set([...baseSet, url.origin.toLowerCase()]),
        });
      }
    }
    return validateUrl(input, options);
  };
  validator.validateUrl = allowRegisteredFixture;
  // quotaFetch 通过 validateProviderUrl 做 SSRF 校验，需在加载 server/index 前包装该导出。
  validator.validateProviderUrl = (input) => allowRegisteredFixture(input, validator.providerUrlOptions());
}

async function transaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function waitForUsage(pool, modelId) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rows } = await pool.query(`SELECT id, user_id, model_id, provider_id, api_key_id,
      oauth_authorization_id, oauth_client_id, request_source, request_type,
      prompt_tokens, completion_tokens, tokens_used, cost FROM usage_records WHERE model_id = $1`, [modelId]);
    if (rows.length) return rows;
    await sleep(50);
  }
  throw new Error('网关未写入 OAuth chat 用量');
}

async function testAccountOAuthGateway({ base, pool, userId, accessToken }) {
  const service = new URL(base);
  assert.ok(service.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(service.hostname) && service.port,
    '仅允许本机临时主服务');
  const socketDir = pool.options.host;
  assert.match(socketDir, socketPath, '仅允许临时 OAuth PostgreSQL 夹具');
  const { rows: [isolation] } = await pool.query('SHOW unix_socket_directories');
  assert.equal(isolation.unix_socket_directories, socketDir);

  const fixture = `oauth-gateway-${randomUUID()}`;
  const allowed = `${fixture}-allowed`;
  const denied = `${fixture}-denied`;
  const upstreamModel = `${fixture}-upstream`;
  const chatPath = `/${fixture}/v1/chat/completions`;
  const content = `hello from ${fixture}`;
  const upstreamRequests = [];
  const usage = { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 };
  const mock = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamRequests.push({ method: req.method, path: req.url, model: body.model,
        credentials: Boolean(req.headers.authorization || req.headers['x-api-key'] || req.headers['x-goog-api-key']) });
      if (req.method !== 'POST' || req.url !== chatPath || body.model !== upstreamModel) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"unexpected mock request"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id: `chatcmpl-${fixture}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: upstreamModel,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage,
      }));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"invalid mock request"}}');
    }
  });
  const assertNoKeys = async () => {
    const { rows: [row] } = await pool.query('SELECT count(*)::int AS count FROM api_keys WHERE user_id = $1', [userId]);
    assert.equal(row.count, 0, '账户应有零个 API Key');
  };
  const request = async (path, expectedStatus, model) => {
    const headers = { Authorization: `Bearer ${accessToken}`, 'X-CrewRouter-Client': 'codex', 'X-Session-Id': fixture };
    const options = { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) };
    if (model) {
      headers['Content-Type'] = 'application/json';
      options.method = 'POST';
      options.body = JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }], stream: false });
    }
    const response = await fetch(new URL(path, service), options);
    const body = await response.json();
    assert.equal(response.status, expectedStatus, `${path} (${model || 'OAuth'}): ${body?.error?.type || body?.code || 'unexpected status'}`);
    return body;
  };
  const readBalance = async () => (await pool.query('SELECT balance FROM users WHERE id = $1', [userId])).rows[0].balance;

  let teamId, account, registration, failure;
  let seeded = false;
  try {
    await assertNoKeys();
    const { rows: [token] } = await pool.query(`SELECT client_id, authorization_id, api_key_id FROM oauth_tokens
      WHERE token_hash = $1 AND user_id = $2 AND kind = 'access'`, [sha256Hex(accessToken), userId]);
    assert.ok(token?.authorization_id != null, '应使用已有 CLI 账户 OAuth 授权');
    assert.equal(token.api_key_id, null);
    account = (await pool.query('SELECT team_id, balance, updated_at::text AS updated_at FROM users WHERE id = $1', [userId])).rows[0];
    assert.ok(account && Number(account.balance) > 0.0002, '测试账户扣费后仍需有正余额');

    await new Promise((resolve, reject) => {
      mock.once('error', reject);
      mock.listen(0, '127.0.0.1', () => { mock.removeListener('error', reject); resolve(); });
    });
    const origin = `http://127.0.0.1:${mock.address().port}`;
    mkdirSync(registryPath(socketDir), { recursive: true, mode: 0o700 });
    const registrationPath = join(registryPath(socketDir), fixture);
    writeFileSync(registrationPath, origin + chatPath, { flag: 'wx', mode: 0o600 });
    registration = registrationPath;

    await transaction(pool, async db => {
      teamId = (await db.query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [fixture])).rows[0].id;
      await db.query(`INSERT INTO user_teams (user_id, team_id) VALUES ($1, $2)
        ON CONFLICT (user_id) DO UPDATE SET team_id = EXCLUDED.team_id`, [userId, teamId]);
      await db.query('UPDATE users SET team_id = $2 WHERE id = $1', [userId, teamId]);
      await db.query(`INSERT INTO providers (id, name, base_url, format, quota_mode, request_quota_capture_enabled)
        VALUES ($1, $1, $2, 'openai', 'script', FALSE)`, [fixture, `${origin}/${fixture}/v1`]);
      await db.query(`INSERT INTO models (id, name, provider, upstream_model_id, model_multiplier, rate_limit_rpm)
        VALUES ($1, $1, $3, $4, 1, 1), ($2, $2, $3, $4, 1, 0)`, [allowed, denied, fixture, upstreamModel]);
      await db.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1, $2, TRUE)', [teamId, allowed]);
    });
    seeded = true;

    const models = await request('/v1/models', 200);
    assert.equal(models.object, 'list');
    assert.equal(models.data.filter(model => model.id === allowed).length, 1);
    assert.ok(!models.data.some(model => model.id === denied), '模型列表不应暴露未获团队授权的模型');
    const chat = '/v1/chat/completions';
    const deniedChat = await request(chat, 404, denied);
    assert.equal(deniedChat.error.type, 'not_found_error');
    assert.equal(upstreamRequests.length, 0);

    const completion = await request(chat, 200, allowed);
    // Chat 先返回响应，再异步提交用量和扣款。
    const records = await waitForUsage(pool, allowed);
    assert.equal(completion.id, `chatcmpl-${fixture}`);
    assert.equal(completion.choices[0].message.content, content);
    assert.deepEqual(upstreamRequests, [{ method: 'POST', path: chatPath, model: upstreamModel, credentials: false }]);
    assert.equal(records.length, 1);
    const [record] = records;
    const { id: usageId, cost, ...attribution } = record;
    assert.ok(usageId > 0);
    assert.equal(moneyToString(cost), '0.000200');
    assert.deepEqual(attribution, {
      user_id: Number(userId), model_id: allowed, provider_id: fixture, api_key_id: null,
      oauth_authorization_id: token.authorization_id, oauth_client_id: token.client_id,
      request_source: 'codex', request_type: 'chat', tokens_used: 200, prompt_tokens: 100, completion_tokens: 100,
    });
    const chargedBalance = subtractMoney(account.balance, cost);
    assert.equal(moneyToString(await readBalance()), chargedBalance);

    const limited = await request(chat, 429, allowed);
    assert.equal(limited.error.type, 'rate_limit_error');
    assert.equal(moneyToString(await readBalance()), chargedBalance);
    await pool.query('UPDATE users SET balance = 0 WHERE id = $1', [userId]);
    const exhausted = await request(chat, 429, allowed);
    assert.equal(exhausted.error.code, 'insufficient_quota');
    assert.equal(upstreamRequests.length, 1, '未授权及受限请求都不应触达上游');
    const { rows: [count] } = await pool.query('SELECT count(*)::int AS count FROM usage_records WHERE model_id = ANY($1)', [[allowed, denied]]);
    assert.equal(count.count, 1, '只有成功请求应产生用量');
    await assertNoKeys();
  } catch (error) {
    failure = error;
  } finally {
    const cleanup = [];
    if (mock.listening) cleanup.push(() => new Promise((resolve, reject) => {
      mock.close(error => error ? reject(error) : resolve());
      mock.closeAllConnections();
    }));
    if (registration) cleanup.push(() => unlinkSync(registration));
    if (seeded) cleanup.push(() => transaction(pool, async db => {
      await db.query('UPDATE users SET team_id = $2, balance = $3, updated_at = $4 WHERE id = $1',
        [userId, account.team_id, account.balance, account.updated_at]);
      await db.query('DELETE FROM quota_logical_requests WHERE session_id = $1', [fixture]);
      await db.query('DELETE FROM request_quota_samples WHERE attempt_id IN (SELECT id FROM request_attempts WHERE provider_id = $1)', [fixture]);
      await db.query('DELETE FROM quota_capture_jobs WHERE attempt_id IN (SELECT id FROM request_attempts WHERE provider_id = $1)', [fixture]);
      await db.query('DELETE FROM request_attempts WHERE provider_id = $1', [fixture]);
      await db.query('DELETE FROM api_error_records WHERE provider_id = $1', [fixture]);
      const ids = [[allowed, denied]];
      await db.query('DELETE FROM quota_data WHERE model_name = ANY($1)', ids);
      await db.query('DELETE FROM model_uptime_hourly WHERE model_id = ANY($1)', ids);
      await db.query('DELETE FROM model_uptime_daily WHERE model_id = ANY($1)', ids);
      await db.query('DELETE FROM model_test_results WHERE model_id = ANY($1)', ids);
      await db.query('DELETE FROM usage_records WHERE model_id = ANY($1)', ids);
      await db.query('DELETE FROM teams WHERE id = $1', [teamId]);
      await db.query('DELETE FROM models WHERE id = ANY($1)', ids);
      await db.query('DELETE FROM providers WHERE id = $1', [fixture]);
    }));
    const errors = failure ? [failure] : [];
    for (const run of cleanup) {
      try { await run(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'OAuth 网关测试或资源清理失败');
  }
}

module.exports = { testAccountOAuthGateway, installOAuthGatewayTestUpstream };
