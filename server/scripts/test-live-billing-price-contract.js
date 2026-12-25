'use strict';

const assert = require('node:assert/strict');
const proxyPool = require('../proxy-pool');
const { fetchProvidersIndex, resolveModelMetadata } = require('../provider-lookup');
const { normalizeModelsDevQuote, normalizeQuote, normalizeLitellmPayload, normalizeVercelGatewayPayload, quoteRowsFromPayload } = require('../utils/automatic-billing-rates');

async function fetchJson(url) {
  const response = await proxyPool.pinnedFetch(url, {
    signal: AbortSignal.timeout(15000),
    redirect: 'manual',
    headers: { Accept: 'application/json' },
  });
  assert.equal(response.ok, true, `${url} must be reachable`);
  return response.json();
}

async function main() {
  const index = await fetchProvidersIndex();
  const examples = [
    { provider: 'openai', model: 'gpt-4.1' },
    { provider: 'google', model: 'gemini-2.5-pro' },
  ];

  for (const example of examples) {
    const metadata = resolveModelMetadata(index, { models_dev_provider_id: example.provider }, example.model);
    assert.ok(metadata, `${example.provider}/${example.model} must exist in the live models.dev index`);
    assert.equal(metadata.provider_id, example.provider);
    const quote = normalizeModelsDevQuote(metadata, example.model);
    assert.ok(quote, `${example.provider}/${example.model} must expose usable cost fields`);
    assert.equal(quote.currency, 'USD');
    assert.equal(quote.unit, 'per_million_tokens');
    assert.ok(Number.isFinite(quote.input) && quote.input > 0);
    assert.ok(Number.isFinite(quote.output) && quote.output > 0);
    if (metadata.model.cost.cache_read != null) {
      assert.ok(Number.isFinite(quote.cached_input) && quote.cached_input > 0);
    }
  }

  const openRouterModels = await fetchJson('https://openrouter.ai/api/v1/models');
  const openRouterModel = openRouterModels.data?.find(model => model.id === 'openai/gpt-4.1');
  assert.ok(openRouterModel?.pricing, 'OpenRouter must expose its GPT-4.1 price fields');
  const openRouterQuote = normalizeQuote('openrouter', openRouterModel);
  assert.ok(openRouterQuote, 'OpenRouter GPT-4.1 fields must normalize as a quote');
  assert.equal(openRouterQuote.currency, 'USD');
  assert.equal(openRouterQuote.unit, 'per_million_tokens');
  assert.ok(openRouterQuote.input > 0 && openRouterQuote.output > 0);
  if (openRouterModel.pricing.input_cache_read != null) {
    assert.ok(openRouterQuote.cached_input > 0);
  }

  const litellmPayload = await fetchJson('https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json');
  const litellmRows = quoteRowsFromPayload('litellm', normalizeLitellmPayload(litellmPayload), [
    { id: 'contract-litellm-image', upstream_model_id: 'gpt-image-2.6-flare' },
    { id: 'contract-litellm-kimi', upstream_model_id: 'kimi-k3.2-flash' },
  ]);
  for (const modelId of ['contract-litellm-image', 'contract-litellm-kimi']) {
    const row = litellmRows.find(item => item.model_id === modelId);
    assert.ok(row && row.currency === 'USD' && row.input > 0 && row.output > 0, `LiteLLM must expose ${modelId} per-million USD quote`);
  }

  const vercelPayload = await fetchJson('https://ai-gateway.vercel.sh/v1/models');
  const vercelRows = quoteRowsFromPayload('vercel', normalizeVercelGatewayPayload(vercelPayload), [
    { id: 'contract-vercel-image', upstream_model_id: 'gpt-image-2.6-flare' },
  ]);
  assert.equal(vercelRows.length, 1, 'Vercel AI Gateway must expose gpt-image-2.6-flare quote');
  assert.ok(vercelRows[0].input > 0 && vercelRows[0].output > 0);

  const exchangeData = await fetchJson('https://open.er-api.com/v6/latest/CNY');
  assert.equal(exchangeData.result, 'success');
  assert.equal(exchangeData.base_code, 'CNY');
  for (const currency of ['USD', 'EUR']) {
    const cnyPerUnit = 1 / Number(exchangeData.rates?.[currency]);
    assert.ok(Number.isFinite(cnyPerUnit) && cnyPerUnit > 0, `${currency} must convert to a positive CNY-per-unit rate`);
  }

  console.log('LIVE_BILLING_PRICE_SOURCES_AND_EXCHANGE_CONTRACT_OK');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
