'use strict';

const assert = require('node:assert/strict');
const { fetchProvidersIndex, resolveModelMetadata } = require('../provider-lookup');
const { normalizeModelsDevQuote } = require('../utils/automatic-billing-rates');

async function main() {
  const index = await fetchProvidersIndex();
  const examples = [
    { provider: 'openai', model: 'gpt-4.1', input: 2, output: 8, cached: 0.5 },
    { provider: 'google', model: 'gemini-2.5-pro', input: 0.75, output: 3.75, cached: 0.075 },
  ];

  for (const example of examples) {
    const metadata = resolveModelMetadata(index, { models_dev_provider_id: example.provider }, example.model);
    assert.ok(metadata, `${example.provider}/${example.model} must exist in the live models.dev index`);
    assert.equal(metadata.provider_id, example.provider);
    const quote = normalizeModelsDevQuote(metadata, example.model);
    assert.ok(quote, `${example.provider}/${example.model} must expose usable cost fields`);
    assert.equal(quote.currency, 'USD');
    assert.equal(quote.unit, 'per_million_tokens');
    assert.equal(quote.input, example.input);
    assert.equal(quote.output, example.output);
    assert.equal(quote.cached_input, example.cached);
  }

  console.log('LIVE_BILLING_PRICE_CONTRACT_OK');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
