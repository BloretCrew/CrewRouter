'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const quota = require('../utils/magpie-quota');
const validator = require('../utils/url-validator');

async function main() {
  const normalized = quota.normalizeMagpieQuotas({ data: [
    { provider: 'codex', name: 'Codex', kind: 'subscription', user: 'a@example.com', pin: 'codex/a', windows: [
      { name: '5 hours', used: 42.5, resetsAt: '2026-12-22T00:00:00Z' }, { name: 'Weekly', used: 10 }
    ] },
    { provider: 'deepseek', name: 'DeepSeek', kind: 'balance', balance: '¥12.40', windows: [] },
  ] }, 'Magpie Link');
  assert.equal(normalized.planName, 'Magpie Link');
  assert.equal(normalized.unit, 'balance');
  assert.equal(normalized.remaining, 12.4);
  assert.equal(normalized.periods.length, 2);
  assert.equal(normalized.periods[0].percent, 42.5);
  assert.equal(normalized.periods[0].resetsAt, '2026-12-22T00:00:00.000Z');
  assert.equal(normalized.periods[0].key, 'codex/a:5 hours');
  assert.throws(() => quota.normalizeMagpieQuotas({ data: [] }), /没有可用额度卡片/);
  assert.throws(() => quota.normalizeMagpieQuotas({ data: [{ provider: 'empty', windows: [] }] }), /没有可识别/);
  assert.throws(() => quota.resolveEndpoint({ magpie_gateway_url: 'file:///etc/passwd' }), /HTTP\(S\)/);
  assert.throws(() => quota.resolveEndpoint({ magpie_gateway_url: 'https://u:p@example.com' }), /不带凭据/);

  let requested;
  const server = http.createServer((req, res) => {
    requested = { url: req.url, auth: req.headers.authorization };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ provider: 'codex', kind: 'subscription', windows: [{ name: '5h', used: 12 }] }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  process.env.CR_PROVIDER_PRIVATE_ORIGINS = origin;
  const previousOrigins = process.env.CR_PROVIDER_PRIVATE_ORIGINS;
  validator.setProviderPrivateOrigins(origin);
  const previousProviderOrigins = validator.providerPrivateOrigins;
  const previousValidator = require.cache[require.resolve('../utils/url-validator')].exports.validateProviderUrl;
  const store = require('../utils/provider-private-origins-store');
  const previousLoad = store.getProviderPrivateOrigins;
  try {
    store.getProviderPrivateOrigins = async () => origin;
    validator.providerPrivateOrigins = () => [origin];
    validator.validateProviderUrl = async value => ({ ok: true, url: new URL(value) });
    const fetched = await quota.fetchMagpieQuota({ name: 'Test Magpie', magpie_gateway_url: origin, magpie_gateway_key: 'gateway-secret' });
    assert.equal(fetched.periods[0].percent, 12);
    assert.equal(requested.url, '/v1/magpie/quotas?kept=1&holds=0');
    assert.equal(requested.auth, 'Bearer gateway-secret');
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (previousOrigins === undefined) delete process.env.CR_PROVIDER_PRIVATE_ORIGINS;
    else process.env.CR_PROVIDER_PRIVATE_ORIGINS = previousOrigins;
    validator.setProviderPrivateOrigins(previousOrigins || '');
    store.getProviderPrivateOrigins = previousLoad;
    validator.providerPrivateOrigins = previousProviderOrigins;
    delete require.cache[require.resolve('../utils/quota-http')];
    validator.validateProviderUrl = previousValidator;
  }
  console.log('Magpie quota gateway adapter tests passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
