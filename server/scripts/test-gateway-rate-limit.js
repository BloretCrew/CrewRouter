'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createModelRateLimitCheck } = require('../routes/gateway/rate-limit');

test('combines the strictest positive model, user and policy limit per metric', () => {
  const req = { apiUser: { userId: 'strictest', userRateLimitRpm: 2, userRateLimitTpm: 12 }, policyRateLimits: { rpm: 3, tpm: 4 } };
  const check = createModelRateLimitCheck(req, () => 1.1);
  const model = { rate_limit_rpm: 1, rate_limit_tpm: '8' };
  assert.equal(check(model, 'rpm'), null);
  assert.equal(check(model, 'rpm'), 'Rate limit exceeded: 1 requests per minute');

  const tpmModel = { rate_limit_rpm: -1, rate_limit_tpm: '3' };
  assert.equal(check(tpmModel, 'tpm'), null);
  assert.equal(check(tpmModel, 'tpm'), 'Token limit exceeded: 3 tokens per minute');

  const policyModel = { rate_limit_tpm: '0' };
  assert.equal(check(policyModel, 'policy'), null);
  assert.equal(check(policyModel, 'policy'), null);
  assert.equal(check(policyModel, 'policy'), 'Rate limit exceeded: 2 requests per minute');

  const policyOnly = createModelRateLimitCheck({ apiUser: { userId: 'policy', userRateLimitTpm: -1 }, policyRateLimits: { tpm: 1 } }, () => 2);
  assert.equal(policyOnly({ rate_limit_tpm: '0' }, 'model'), 'Token limit exceeded: 1 tokens per minute');
});

test('estimates tokens only after RPM allows a TPM-limited attempt and at most once per request', () => {
  let estimateCalls = 0;
  const req = { apiUser: { userId: 'estimate' } };
  const check = createModelRateLimitCheck(req, () => ++estimateCalls);
  assert.equal(check({}, 'disabled'), null);
  assert.equal(check({ rate_limit_rpm: 1 }, 'rpm'), null);
  assert.equal(check({ rate_limit_rpm: 1, rate_limit_tpm: 1 }, 'rpm'), 'Rate limit exceeded: 1 requests per minute');
  assert.equal(estimateCalls, 0);

  assert.equal(check({ rate_limit_tpm: 1 }, 'first'), null);
  assert.equal(check({ rate_limit_tpm: 1 }, 'second'), null);
  assert.equal(check({ rate_limit_tpm: 1 }, 'first'), 'Token limit exceeded: 1 tokens per minute');
  assert.equal(estimateCalls, 1);
});

test('shares fixed windows by user and upstream model without tracking disabled metrics', context => {
  let now = 1_000;
  context.mock.method(Date, 'now', () => now);
  const model = { rate_limit_rpm: 1, rate_limit_tpm: 2 };
  const forUser = userId => createModelRateLimitCheck({ apiUser: { userId } }, () => 2);
  const check = forUser('window');
  assert.equal(check({ rate_limit_rpm: 1 }, 'model'), null);
  assert.equal(check({ rate_limit_tpm: 2 }, 'model'), null);
  assert.equal(forUser('window')(model, 'model'), 'Rate limit exceeded: 1 requests per minute');
  assert.equal(check(model, 'other'), null);
  assert.equal(forUser('other')(model, 'model'), null);

  now += 60_000;
  assert.equal(check(model, 'model'), 'Rate limit exceeded: 1 requests per minute');
  now += 1;
  assert.equal(check(model, 'model'), null);
});
