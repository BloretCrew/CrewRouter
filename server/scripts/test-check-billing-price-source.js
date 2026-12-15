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
assert.match(script, /BILLING_PRICE_SOURCE_BEARER_TOKEN/);
assert.match(script, /BILLING_PRICE_SOURCE_API_KEY/);
assert.match(script, /headers: requestHeaders\(provider\)/);
assert.match(script, /quoteRowsFromPayload\(feedSource, payload, models\)/);
assert.match(script, /\['provider', 'openrouter'\]/);
assert.match(script, /provider = providerResult\.rows\[0\]/);
assert.match(script, /WHERE enabled=TRUE AND provider=\$1/);
assert.match(script, /unmatched_model_ids/);
assert.match(script, /invalid_quote_ids_sample/);
assert.match(script, /sample_quotes/);
assert.match(plan, /check-billing-price-source\.js provider '<供应商ID>'/);
assert.ok(plan.includes('check-billing-price-source.js openrouter'), 'the plan must document public reference checks');
assert.doesNotMatch(plan, /check-billing-price-source\.js (official|channel)/);

console.log('BILLING_PRICE_SOURCE_CHECK_SCRIPT_OK');
