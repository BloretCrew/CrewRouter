'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const script = fs.readFileSync(path.join(__dirname, 'check-billing-price-source.js'), 'utf8');
const plan = fs.readFileSync(path.join(__dirname, '../../docs/automatic-billing-rates-plan.md'), 'utf8');

assert.match(script, /validateUrl\(url, \{ allowPrivate: false \}\)/);
assert.match(script, /pinnedFetchValidated\(checked/);
assert.match(script, /redirect: 'error'/);
assert.match(script, /MAX_RESPONSE_BYTES = 5 \* 1024 \* 1024/);
assert.match(script, /quoteRowsFromPayload\(source, payload, models\)/);
assert.match(script, /unmatched_model_ids/);
assert.match(script, /sample_quotes/);
assert.match(plan, /check-billing-price-source\.js official/);
assert.ok(plan.includes('check-billing-price-source.js official') && plan.includes('check-billing-price-source.js official') && plan.includes('或把 `official` 换成 `channel`'), 'the plan must document both supported source types');

console.log('BILLING_PRICE_SOURCE_CHECK_SCRIPT_OK');
