'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildUsageScript } = require('../tui/client-usage-script');

test('cc-switch usage script embeds credentials and extracts quota, usage and balance', () => {
  const script = buildUsageScript('https://router.example', 'cr_live_test');
  assert.match(script, /url: "https:\/\/router\.example\/api\/user\/usage"/);
  assert.match(script, /Bearer cr_live_test/);
  const value = new Function(`return (\n${script}\n);`)();
  assert.equal(value.request.method, 'POST');
  assert.equal(value.request.headers.Authorization, 'Bearer cr_live_test');
  const result = value.extractor({
    username: 'alice', total_requests: 10, total_tokens: 20, balance: 1.5,
    group: { rules: [{ type: 'requests', limit: 100, used: 10, remaining: 90 }, { type: 'tokens', limit: 50, used: 5, remaining: 45 }] },
  });
  assert.equal(result.isValid, true);
  assert.equal(result.planName, 'alice');
  assert.equal(result.remaining, 90);
  assert.match(result.extra, /T 45\/50/);
  assert.match(result.extra, /Req 10 Tok 20/);
  assert.match(result.extra, /\$1\.50/);
  assert.deepEqual(value.extractor({ error: 'invalid key' }), { isValid: false, invalidMessage: 'invalid key' });
});