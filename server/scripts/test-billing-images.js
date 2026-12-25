'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { calculateCost, fixedBillingQuantity, countImageBlocks, estimateImageTokens, DEFAULT_IMAGE_TOKEN_ESTIMATE } = require('../utils/billing');
const { normalizeUsageTokens } = require('../utils/token-normalize');
const { decodeResponse } = require('../protocol/bridge');
const { normalizeQuote, normalizePerMillion, mapModelsDevModels, quoteRowsFromPayload, removeStaleQuoteRows, shouldRetryPriceSource, requiredCurrenciesFromQuotes, selectQuote, calculateTargetMultiplier } = require('../utils/automatic-billing-rates');

test('automatic price quotes normalize OpenRouter unit prices and accept explicit zero prices', () => {
  const quote = normalizeQuote('openrouter', {
    id: 'provider/model',
    pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' }
  });
  assert.equal(quote.input, 3);
  assert.equal(quote.output, 15);
  assert.equal(quote.cached_input, 0.3);
  assert.equal(quote.currency, 'USD');
  assert.equal(normalizeQuote('openrouter', { id: 'free/model', pricing: { prompt: '0', completion: '0' } }).currency, 'USD');
  assert.equal(normalizePerMillion(0, 'per_million_tokens'), 0);
  assert.equal(normalizePerMillion('bad', 'per_million_tokens'), null);
});

test('models.dev quotes match provider upstream model ids and skip ambiguous matches', () => {
  const models = [
    { id: 'local-a', upstream_model_id: 'upstream-a', models_dev_provider_id: 'provider-a' },
    { id: 'local-b', upstream_model_id: 'ambiguous', models_dev_provider_id: '' },
  ];
  const index = {
    'provider-a': { models: { 'upstream-a': { cost: { input: 1, output: 2 } } } },
    'provider-b': { models: { ambiguous: { cost: { input: 3, output: 4 } } } },
    'provider-c': { models: { ambiguous: { cost: { input: 5, output: 6 } } } },
  };
  const entries = mapModelsDevModels(models, index);
  assert.deepEqual(entries.map(({ model }) => model.id), ['local-a']);
});

test('models.dev pricing metadata normalizes the published USD-per-million cost fields', () => {
  const { normalizeModelsDevQuote } = require('../utils/automatic-billing-rates');
  const quote = normalizeModelsDevQuote({
    model: { cost: { input: 2, output: 8, cache_read: 0.5 } },
  }, 'gpt-4.1');
  assert.deepEqual(quote, {
    source: 'models_dev',
    model_id: 'gpt-4.1',
    upstream_model_id: 'gpt-4.1',
    currency: 'USD',
    unit: 'per_million_tokens',
    input: 2,
    output: 8,
    cached_input: 0.5,
    image_input: null,
  });
  assert.equal(normalizeModelsDevQuote({ model: { cost: { input: 2, output: 8 } } }, 'model').input, 2);
  assert.equal(normalizeModelsDevQuote({ model: { cost: { input: -1, output: 8 } } }, 'model'), null);
});

test('configured quote payloads accept array, data, and models envelopes with exact model ids', () => {
  const models = [{ id: 'local', upstream_model_id: 'vendor/model' }];
  for (const payload of [
    [{ id: 'vendor/model', currency: 'CNY', input: 1, output: 2 }],
    { data: [{ id: 'vendor/model', currency: 'CNY', input: 1, output: 2 }] },
    { models: [{ id: 'vendor/model', currency: 'CNY', input: 1, output: 2 }] },
  ]) {
    assert.equal(quoteRowsFromPayload('official', payload, models)[0].model_id, 'local');
  }
  assert.equal(quoteRowsFromPayload('official', { items: [{ id: 'vendor/model', currency: 'CNY', input: 1, output: 2 }] }, models).length, 0);
});

test('configured quote payloads ignore duplicate aliases for the same local model', () => {
  const models = [{ id: 'local', upstream_model_id: 'vendor/model' }];
  const quotes = quoteRowsFromPayload('channel', [
    { id: 'vendor/model', currency: 'CNY', input: 2, output: 4 },
    { id: 'local', currency: 'CNY', input: 3, output: 6 },
  ], models);
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].input, 2);
});

test('configured price sources require an explicit currency', () => {
  assert.equal(normalizeQuote('official', { id: 'vendor/model', input: 1, output: 2 }), null);
  assert.equal(normalizeQuote('official', { id: 'vendor/model', currency: 'CNY', input: 1, output: 2 }).currency, 'CNY');
  assert.equal(normalizeQuote('channel', { id: 'vendor/model', currency: 'USD', input: 1, output: 2 }).currency, 'USD');
  assert.equal(normalizeQuote('provider', { id: 'vendor/model', currency: 'SGD', input: 1, output: 2 }).currency, 'SGD');
  assert.equal(normalizeQuote('provider', { id: 'vendor/model', currency: 'XXX', input: 1, output: 2 }), null);
  assert.equal(normalizeQuote('provider', { id: 'vendor/model', currency: 'ZZZ', input: 1, output: 2 }), null);
});

test('New API pricing ratios convert to USD per million tokens', () => {
  const quote = normalizeQuote('p:tokenrouter', {
    model_name: 'anthropic/claude-sonnet-5-5-max', quota_type: 0, model_ratio: 1,
    model_price: 0, completion_ratio: 5, cache_ratio: 0.05,
  });
  assert.deepEqual(quote, {
    source: 'p:tokenrouter',
    model_id: 'anthropic/claude-sonnet-5-5-max',
    upstream_model_id: 'anthropic/claude-sonnet-5-5-max',
    currency: 'USD',
    unit: 'per_million_tokens',
    input: 2,
    output: 10,
    cached_input: 0.1,
    image_input: null,
  });
  const unitPriced = normalizeQuote('p:openlux', {
    model_name: 'gpt-image-2.6-flare', quota_type: 0, model_ratio: 2.5,
    completion_ratio: 6, cache_ratio: 0.4, billing_unit: '1M_tokens', unit_price: 5,
  });
  assert.equal(unitPriced.input, 5);
  assert.equal(unitPriced.output, 30);
  assert.equal(unitPriced.cached_input, 2);
  // 固定按次/按秒/按字符计费的 New API 条目生成固定单价报价
  const perCall = normalizeQuote('p:tokenrouter', { model_name: 'kling-v3', quota_type: 1, model_ratio: 0, model_price: 1.68 });
  assert.equal(perCall.pricing_mode, 'fixed');
  assert.equal(perCall.fixed_unit, 'call');
  assert.equal(perCall.fixed_price, 1.68);
  assert.equal(perCall.unit, 'per_call');
  const perChar = normalizeQuote('p:openlux', { model_name: 'eleven_v3', quota_type: 0, model_ratio: 40, completion_ratio: 1, billing_unit: '10k_chars', unit_price: 0.4 });
  assert.equal(perChar.pricing_mode, 'fixed');
  assert.equal(perChar.fixed_unit, '10k_chars');
  assert.equal(perChar.fixed_price, 0.4);
  // quota_type=1 但带有效 model_ratio 的 1M_tokens 实时模型仍按 token 价解析
  const realtime = normalizeQuote('p:openlux', { model_name: 'qwen3.8-omni-flash-realtime', quota_type: 1, model_ratio: 0.115, completion_ratio: 3.04347826087, billing_unit: '1M_tokens', unit_price: 0.23 });
  assert.equal(realtime.input, 0.23);
  assert.ok(Math.abs(realtime.output - 0.7) < 1e-9);
  // billing_unit=1M_tokens 与 quota_type=1 且 model_ratio=0 冲突，无法判断计费单位时不自动套用
  assert.equal(normalizeQuote('p:openlux', { model_name: 'doubao-seedance', quota_type: 1, model_ratio: 0, model_price: 0.01, billing_unit: '1M_tokens', unit_price: 7 }), null);
  assert.equal(normalizeQuote('p:openlux', { model_name: 'free-less', quota_type: 0, model_ratio: 0, completion_ratio: 1 }), null);
});

test('OpenCode Go nested cost.text and FreeAI free flags normalize to quotes', () => {
  const opencode = normalizeQuote('p:opencode-go', {
    id: 'deepseek-v4.1-flash', type: 'chat',
    cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
  });
  assert.equal(opencode.currency, 'USD');
  assert.equal(opencode.input, 0.15);
  assert.equal(opencode.output, 0.6);
  assert.equal(opencode.cached_input, 0.003);
  assert.equal(normalizeQuote('p:opencode-go', { id: 'zero-output', cost: { text: { input: { price: 0.1 }, output: { price: 0 } } } }).output, 0);
  const free = normalizeQuote('p:freeai', { id: 'auto/chat:free', free: true });
  assert.equal(free.input, 0);
  assert.equal(free.output, 0);
  // 明确带 price 的免费模型仍按原价格解析
  assert.equal(normalizeQuote('p:freeai', { id: 'paid', free: true, pricing: { prompt: '0.000001', completion: '0.000002' } }).input, 1);
  assert.equal(normalizeQuote('p:freeai', { id: 'no-price' }), null);
});

test('provider billing price source uses provider credentials and rejects URL secrets', async () => {
  const source = fs.readFileSync(require.resolve('../utils/automatic-billing-rates'), 'utf8');
  const start = source.indexOf('async function fetchSourceQuotes(');
  const end = source.indexOf('\nasync function getExchangeRates(', start);
  assert.ok(start >= 0 && end > start);
  const capturedHeaders = [];
  const headerReferences = [];
  const fetchSourceQuotes = vm.runInNewContext(`(${source.slice(start, end).replace(/^async function fetchSourceQuotes/, 'async function')})`, {
    URL,
    normalizeProviderKeyEntries: provider => [{ key: provider.api_key, enabled: true }],
    redactUrlSecrets: value => String(value),
    parseJsonPayload: payload => Array.isArray(payload) ? payload : payload.data || payload.models || [],
    fetchJson: async (_url, options) => {
      capturedHeaders.push({ ...options.headers });
      headerReferences.push(options.headers);
      return [{ id: 'upstream', currency: 'CNY', input: 1, output: 2 }];
    },
    quoteRowsFromPayload: (feed, payload, models) => payload
      .filter(item => models.some(model => item.id === model.upstream_model_id))
      .map(item => ({ source: feed, model_id: models[0].id, upstream_model_id: item.id })),
    PRICE_SOURCES: [], OPENROUTER_MODELS_URL: '', fetchProvidersIndex: async () => ({}),
    mapModelsDevModels: () => [], normalizeModelsDevQuote: () => null,
  });
  const sourceConfig = { id: 'p:provider-one', provider_id: 'provider-one', provider: { billing_rates_url: 'https://prices.example/quotes.json', api_key: 'provider-secret' } };
  const matched = await fetchSourceQuotes(sourceConfig, {}, [{ id: 'local', provider_id: 'provider-one', upstream_model_id: 'upstream' }]);
  assert.equal(matched.status, 'ok');
  assert.deepEqual(capturedHeaders[0], { Authorization: 'Bearer provider-secret', 'X-API-Key': 'provider-secret' });
  assert.deepEqual({ ...headerReferences[0] }, { Authorization: '', 'X-API-Key': '' }, 'credential header references are cleared after the request');

  const rejected = await fetchSourceQuotes({ ...sourceConfig, provider: { ...sourceConfig.provider, billing_rates_url: 'https://prices.example/quotes.json?key=secret' } }, {}, []);
  assert.equal(rejected.status, 'error');
  assert.match(rejected.error, /URL 不得包含用户信息或查询参数/);
});

test('billing price catalogs are configured per provider', () => {
  const route = fs.readFileSync(require.resolve('../routes/admin/settings'), 'utf8');
  const page = fs.readFileSync(require.resolve('../../public/pages/admin.html'), 'utf8');
  const ui = fs.readFileSync(require.resolve('../../public/js/admin/settings'), 'utf8');
  assert.ok(page.includes('id=\"providerBillingRatesUrl\"'));
  assert.match(route, /refreshConfiguredPriceSources/);
  assert.doesNotMatch(page, /automaticBillingRatesOfficialUrl|automaticBillingRatesChannelUrl/);
});

test('automatic billing strategy stays fixed at weekly, ten percent, and thirty days', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const settings = await rates.readSettings({
    async query() {
      return { rows: [
        { key: 'billing_rates_enabled', value: true },
        { key: 'billing_rates_interval_days', value: 1 },
        { key: 'billing_rates_max_change_percent', value: 50 },
        { key: 'billing_rates_window_days', value: 90 },
      ] };
    },
  });
  assert.equal(settings.billing_rates_interval_days, 7);
  assert.equal(settings.billing_rates_max_change_percent, 10);
  assert.equal(settings.billing_rates_window_days, 30);
});

test('empty price source responses only expire saved quotes after two weeks', () => {
  const now = Date.now();
  assert.equal(removeStaleQuoteRows(0, new Date(now - 15 * 86400000), now), true);
  assert.equal(removeStaleQuoteRows(0, new Date(now - 2 * 86400000), now), false);
  assert.equal(removeStaleQuoteRows(2, new Date(now - 30 * 86400000), now), false);
});

test('failed sources retry after fifteen minutes and successful sources refresh after six hours', () => {
  const now = Date.now();
  assert.equal(shouldRetryPriceSource('error', new Date(now - 10 * 60 * 1000), now), false);
  assert.equal(shouldRetryPriceSource('error', new Date(now - 16 * 60 * 1000), now), true);
  assert.equal(shouldRetryPriceSource('not_configured', null, now), true);
  assert.equal(shouldRetryPriceSource('ok', new Date(now), now), false);
  assert.equal(shouldRetryPriceSource('ok', new Date(now - 6 * 60 * 60 * 1000), now), true);
  assert.equal(shouldRetryPriceSource('no_matches', new Date(now), now), false);
  assert.equal(shouldRetryPriceSource('error', new Date(now - 2 * 60 * 1000), now), false, 'retry delay starts from the latest failed attempt');
});

test('an unconfigured source does not bypass the six-hour scheduler gate after its first check', () => {
  const source = require('node:fs').readFileSync(require.resolve('../utils/automatic-billing-rates'), 'utf8');
  assert.match(source, /previous.status !== 'not_configured'[\s\S]*!shouldRetryPriceSource/);
  assert.match(source, /if (sourceFailures.rows.length || dueSources.rows.length || !Number.isFinite(lastSync) || Date.now()-lastSync >= PRICE_SYNC_INTERVAL_MS)/);
});

test('price source status stores the six-hour quote refresh schedule and short error retry', () => {
  const source = require('node:fs').readFileSync(require.resolve('../utils/automatic-billing-rates'), 'utf8');
  assert.ok(source.includes("status IN ('ok','no_matches')") && source.includes("INTERVAL '6 hours'"));
  assert.match(source, /status='error'.*last_attempt_at.*INTERVAL '15 minutes'/);
  assert.match(source, /previous.last_attempt_at || previous.last_checked_at/);
});

test('price source HTTP fetches pin validated public DNS addresses', async () => {
  const source = fs.readFileSync(require.resolve('../utils/automatic-billing-rates'), 'utf8');
  const start = source.indexOf('async function fetchJson(');
  const end = source.indexOf('\nfunction normalizePluginQuotes(', start);
  assert.ok(start >= 0 && end > start, 'fetchJson must remain discoverable');
  const calls = [];
  const fetchJson = vm.runInNewContext(`(${source.slice(start, end)})`, {
    validateUrl: async (url, options) => {
      calls.push({ kind: 'validate', url, options });
      return { ok: true, url: new URL(url), addresses: [{ address: '93.184.216.34', family: 4 }] };
    },
    proxyPool: {
      pinnedFetchValidated: async (checked, options) => {
        calls.push({ kind: 'fetch', checked, options });
        return { ok: true, status: 200, json: async () => ({ models: [{ id: 'demo' }] }) };
      },
    },
    AbortSignal,
  });
  const result = await fetchJson('https://prices.example/catalog.json', { headers: { 'X-Test': '1' } });
  assert.deepEqual(result, { models: [{ id: 'demo' }] });
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
    kind: 'validate',
    url: 'https://prices.example/catalog.json',
    options: { allowPrivate: false, resolveDNS: true },
  });
  assert.equal(calls[1].checked.addresses[0].address, '93.184.216.34');
  assert.equal(calls[1].options.headers.Accept, 'application/json');
  assert.equal(calls[1].options.headers['X-Test'], '1');
});

test('preview snapshot verification does not depend on continuously changing usage totals', () => {
  const source = fs.readFileSync(require.resolve('../utils/automatic-billing-rates'), 'utf8');
  const start = source.indexOf('async function getPreviewInputFingerprint(');
  const end = source.indexOf('\nfunction parseJsonPayload(', start);
  assert.ok(start >= 0 && end > start, 'preview fingerprint must remain discoverable');
  assert.doesNotMatch(source.slice(start, end), /FROM usage_records/);
  assert.match(source, /预览计算期间价格、汇率或倍率配置持续变化/);
});

test('exchange-rate fetch requirements follow currencies in available quotes', () => {
  assert.deepEqual(requiredCurrenciesFromQuotes([{ currency: 'USD' }, { currency: 'CNY' }, { currency: 'USD' }]), ['USD']);
  assert.deepEqual(requiredCurrenciesFromQuotes([]), []);
});

test('quote selection prefers a provider quote and falls back to public prices', () => {
  const quotes = [
    { source: 'models_dev', currency: 'USD', input_price: 1, output_price: 2, fetched_at: new Date().toISOString() },
    { source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 3, output_price: 4, fetched_at: new Date().toISOString() },
  ];
  const selected = selectQuote(quotes, new Map([['CNY', { rate: 1 }]]));
  assert.equal(selected.source.id, 'p:provider-one');
  assert.equal(selected.rate, 1);
  const usdSelected = selectQuote(quotes, new Map([['CNY', { rate: 1 }], ['USD', { rate: 7.2 }]]));
  assert.equal(usdSelected.source.id, 'p:provider-one');
  const failedProviderFallback = selectQuote(quotes, new Map([['USD', { rate: 7.2 }], ['CNY', { rate: 1 }]]), new Map([['p:provider-one', 'error']]));
  assert.equal(failedProviderFallback.source.id, 'models_dev');
  const noHealthySources = selectQuote(quotes, new Map([['USD', { rate: 7.2 }], ['CNY', { rate: 1 }]]), new Map([['p:provider-one', 'error'], ['models_dev', 'error']]));
  assert.equal(noHealthySources, null);
});

test('target multipliers use upstream cost per million weighted tokens', () => {
  assert.equal(calculateTargetMultiplier(3, 1500000), 2);
  assert.equal(calculateTargetMultiplier(0, 1000000), 0);
  assert.equal(calculateTargetMultiplier(3, 0), null);
});

test('cost-fit input query excludes free and zero-weight usage', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const queries = [];
  const db = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{ id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 1, automatic_billing_rates_managed: false }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{ source: 'p:provider-one', provider_id: 'provider-one', upstream_model_id: 'model-1', currency: 'CNY', input_price: 1, output_price: 2, fetched_at: new Date().toISOString() }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 100, completion_tokens: 50, cached_tokens: 0, image_tokens: 0, weighted_tokens: 0 }] };
      return { rows: [] };
    },
  };
  await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  const usageQuery = queries.find(sql => sql.includes('FROM usage_records'));
  assert.match(usageQuery, /COALESCE\(weighted_tokens,0\) > 0/);
});

test('automatic target calculation applies the selected quote currency exchange rate', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const queries = [];
  const db = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{ id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 1, automatic_billing_rates_managed: false }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [
        { source: 'p:provider-one', provider_id: 'provider-one', upstream_model_id: 'model-1', currency: 'USD', input_price: 1, output_price: 2, fetched_at: new Date().toISOString() },
      ] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [{ currency: 'USD', cny_per_unit: '7.2', fetched_at: new Date().toISOString() }] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 50 });
  assert.equal(preview.status, 'ready');
  assert.equal(preview.exchange_rate, 7.2);
  assert.equal(preview.input_price_cny_per_million, 7.2);
  assert.equal(preview.target_multiplier, 7.2);
  assert(queries.some(sql => sql.includes('FROM billing_rate_exchange_rates')));
});

test('failed quote sources cannot drive a multiplier from retained stale quotes', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{ id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 2, automatic_billing_rates_managed: true }] };
      if (sql.includes('FROM billing_rate_source_status')) return { rows: [{ source: 'p:provider-one', provider_id: 'provider-one', status: 'error' }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{ source: 'p:provider-one', provider_id: 'provider-one', upstream_model_id: 'model-1', currency: 'CNY', input_price: 10, output_price: 10, fetched_at: new Date().toISOString() }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.equal(preview.status, 'missing_price');
  assert.equal(preview.current_multiplier, 2);
});

test('first automatic application adopts the full target and later updates honor the configured cap', async () => {
  const rates = require('../utils/automatic-billing-rates');
  async function calculate(automatic) {
    const db = {
      async query(sql) {
        if (sql.includes('SELECT m.id,m.name')) return { rows: [{
          id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 1, automatic_billing_rates_enabled: automatic, automatic_billing_rates_managed: automatic, cache_multiplier: 1,
        }] };
        if (sql.includes('FROM billing_rate_quotes')) return { rows: [{
          source: 'p:provider-one', provider_id: 'provider-one', upstream_model_id: 'model-1', currency: 'CNY', input_price: 3, output_price: 3,
          fetched_at: new Date().toISOString(),
        }] };
        if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
        if (sql.includes('FROM usage_records')) return { rows: [{
          prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000,
        }] };
        return { rows: [] };
      },
    };
    return (await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 }))[0];
  }
  const initial = await calculate(false);
  assert.equal(initial.target_multiplier, 3);
  assert.equal(initial.proposed_multiplier, 3);
  assert.equal(initial.initial_multiplier, true);
  const scheduled = await calculate(true);
  assert.equal(scheduled.target_multiplier, 3);
  assert.equal(scheduled.proposed_multiplier, 1.1);
  assert.equal(scheduled.initial_multiplier, false);
});

test('previously managed models keep gradual updates after the automatic feature is disabled', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{
        id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 1, automatic_billing_rates_enabled: false, automatic_billing_rates_managed: true, cache_multiplier: 1,
      }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{ source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 3, output_price: 3, fetched_at: new Date().toISOString() }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.equal(preview.initial_multiplier, false);
  assert.equal(preview.proposed_multiplier, 1.1);
});

test('cost fit uses persisted weighted-token totals as the historical billing standard', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{ id: 'image-model', name: 'Image model', provider_id: 'provider-one', model_multiplier: 1, image_ratio: 2, cache_multiplier: 1, automatic_billing_rates_enabled: false, automatic_billing_rates_managed: true }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{ source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 2, output_price: 2, fetched_at: new Date().toISOString() }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 500000, weighted_tokens: 1500000 }] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.ok(Math.abs(preview.target_multiplier - 4 / 3) < Number.EPSILON * 2);
});

test('automatic cost fitting classifies image tokens inside cached prompt as cached input', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{
        id: 'overlap-model', name: 'Overlap model', provider_id: 'provider-one', model_multiplier: 1, cache_multiplier: 0.5, automatic_billing_rates_enabled: true, automatic_billing_rates_managed: true,
      }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{
        source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 2, output_price: 2, cached_input_price: 1, image_input_price: 10, fetched_at: new Date().toISOString(),
      }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [{
        prompt_tokens: 1000, completion_tokens: 0, cached_tokens: 800, image_tokens: 500, weighted_tokens: 600,
      }] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.equal(preview.usage.cached_tokens, 800);
  assert.equal(preview.usage.image_tokens, 500);
  assert.equal(preview.upstream_cost_cny, 0.0028, 'all cached input uses the cache price, including image/cache overlap');
  assert.ok(Math.abs(preview.upstream_cost_cny - 0.0028) < 1e-12);
  assert.ok(Math.abs(preview.target_multiplier - (0.0028 / 600 * 1_000_000)) < 1e-9);
});

test('automatic cache multiplier follows cached input price divided by input price', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{
        id: 'cache-model', name: 'Cache model', provider_id: 'provider-one', model_multiplier: 1, cache_multiplier: 1, automatic_billing_rates_enabled: true, automatic_billing_rates_managed: true,
      }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{
        source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 2, output_price: 4, cached_input_price: 1, fetched_at: new Date().toISOString(),
      }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.equal(preview.current_cache_multiplier, 1);
  assert.equal(preview.proposed_cache_multiplier, 0.5);
});

test('automatic cache multiplier clamps above one and stays absent without a cache price', async () => {
  const rates = require('../utils/automatic-billing-rates');
  for (const [cached, expected] of [[3, 1], [undefined, null]]) {
    const db = {
      async query(sql) {
        if (sql.includes('SELECT m.id,m.name')) return { rows: [{
          id: 'cache-model', name: 'Cache model', provider_id: 'provider-one', model_multiplier: 1, cache_multiplier: 0.75, automatic_billing_rates_enabled: true, automatic_billing_rates_managed: true,
        }] };
        if (sql.includes('FROM billing_rate_quotes')) return { rows: [{
          source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 2, output_price: 4,
          cached_input_price: cached, fetched_at: new Date().toISOString(),
        }] };
        if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
        if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }] };
        return { rows: [] };
      },
    };
    const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
    assert.equal(preview.proposed_cache_multiplier, expected);
  }
});

test('automatic target calculation keeps fresh quotes from every source in the preview', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{
        id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 1, automatic_billing_rates_enabled: false, automatic_billing_rates_managed: false, cache_multiplier: 1,
      }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [
        { source: 'p:provider-one', provider_id: 'provider-one', upstream_model_id: 'vendor/model', currency: 'CNY', unit: 'per_million_tokens', input_price: 2, output_price: 4, fetched_at: new Date().toISOString() },
        { source: 'openrouter', upstream_model_id: 'vendor/model', currency: 'USD', unit: 'per_token', input_price: 0.000003, output_price: 0.000012, fetched_at: new Date().toISOString() },
      ] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [{ currency: 'USD', cny_per_unit: '7', fetched_at: new Date().toISOString() }] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 0 }] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.deepEqual(preview.quotes.map(quote => quote.source), ['p:provider-one', 'openrouter']);
  assert.deepEqual(preview.quotes.map(quote => quote.eligible_for_fit), [true, true]);
});

test('no-usage seed uses price-scaled peer usage median and cache-aware fallback', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const modelRows = [
    { id: 'peer-a', name: 'peer-a', upstream_model_id: 'vendor-a/deepseek-flash', provider_id: 'p1', model_multiplier: 0.5, automatic_billing_rates_managed: true },
    { id: 'peer-b', name: 'peer-b', upstream_model_id: 'vendor-b/deepseek-flash', provider_id: 'p2', model_multiplier: 1, automatic_billing_rates_managed: true },
    { id: 'peer-c', name: 'peer-c', upstream_model_id: 'vendor-c/deepseek-flash', provider_id: 'p3', model_multiplier: 2, automatic_billing_rates_managed: true },
    { id: 'unused-same', name: 'unused-same', upstream_model_id: 'deepseek-flash', provider_id: 'p4', model_multiplier: 1, automatic_billing_rates_managed: false },
    { id: 'unused-fallback', name: 'unused-fallback', upstream_model_id: 'unique-no-peer', provider_id: 'p5', model_multiplier: 1, automatic_billing_rates_managed: false },
    { id: 'unused-free', name: 'unused-free', upstream_model_id: 'free-model-x', provider_id: 'p6', model_multiplier: 1, automatic_billing_rates_managed: false },
  ];
  const quotesByModel = {
    'peer-a': { source: 'p:p1', provider_id: 'p1', currency: 'CNY', input_price: 2, output_price: 4 },
    'peer-b': { source: 'p:p2', provider_id: 'p2', currency: 'CNY', input_price: 4, output_price: 8 },
    'peer-c': { source: 'p:p3', provider_id: 'p3', currency: 'CNY', input_price: 2, output_price: 4 },
    'unused-same': { source: 'p:p4', provider_id: 'p4', currency: 'CNY', input_price: 2, output_price: 4, cached_input_price: 0.1 },
    'unused-fallback': { source: 'p:p5', provider_id: 'p5', currency: 'CNY', input_price: 1, output_price: 4, cached_input_price: 0.2 },
    'unused-free': { source: 'p:p6', provider_id: 'p6', currency: 'CNY', input_price: 0, output_price: 0 },
  };
  const usageByModel = {
    'peer-a': { prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }, // target 2, basis 6 -> scaled 2
    'peer-b': { prompt_tokens: 1000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }, // cost 4 -> target 4, basis 12 -> scaled 2
    'peer-c': { prompt_tokens: 5000000, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 1000000 }, // cost 10 -> target 10 outlier
    'unused-same': { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 0 },
    'unused-fallback': { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 0 },
    'unused-free': { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 0 },
  };
  const db = {
    async query(sql, params) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: modelRows };
      if (sql.includes('FROM billing_rate_quotes')) {
        const q = quotesByModel[params[0]];
        return { rows: [{ ...q, fetched_at: new Date().toISOString() }] };
      }
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [usageByModel[params[0]]] };
      return { rows: [] };
    },
  };
  const previews = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  const byId = Object.fromEntries(previews.map(item => [item.model_id, item]));
  assert.equal(byId['unused-same'].estimate, 'peer_usage_initial');
  assert.equal(byId['unused-same'].target_multiplier, 2, 'peer targets normalize to quote price and median rejects outlier 10');
  assert.equal(byId['unused-same'].proposed_multiplier, 2, 'initial unmanaged seed applies full target without 10% cap');
  assert.equal(byId['unused-same'].seed_peer_count, 3);
  assert.equal(byId['unused-fallback'].estimate, 'cache_mix_initial');
  assert.ok(Math.abs(byId['unused-fallback'].target_multiplier - 0.98) < 1e-12, '0.5*1 + 0.4*0.2 + 0.1*4 = 0.98');
  assert.equal(byId['unused-fallback'].seed_peer_count, 0);
  assert.equal(byId['unused-free'].estimate, 'free_quote_initial');
  assert.equal(byId['unused-free'].proposed_multiplier, 0);

  const filtered = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 }, { modelIds: ['unused-same'] });
  assert.equal(filtered.length, 1, 'modelIds filters returned previews');
  assert.equal(filtered[0].estimate, 'peer_usage_initial', 'peer context is still collected from models outside modelIds filter');
  assert.equal(filtered[0].target_multiplier, 2);
});

test('price preview marks incomplete or unconvertible quotes as ineligible', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{ id: 'model-1', name: 'Model 1', provider_id: 'provider-one', model_multiplier: 1, automatic_billing_rates_managed: false }] };
      if (sql.includes('FROM billing_rate_source_status')) return { rows: [{ source: 'p:provider-one', provider_id: 'provider-one', status: 'error' }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [
        { source: 'p:provider-one', provider_id: 'provider-one', currency: 'CNY', input_price: 1, output_price: 2, fetched_at: new Date().toISOString() },
        { source: 'openrouter', currency: 'EUR', input_price: 1, output_price: 2, fetched_at: new Date().toISOString() },
      ] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      return { rows: [] };
    },
  };
  const [preview] = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.equal(preview.status, 'missing_price');
  assert.deepEqual(preview.quotes.map(quote => quote.eligible_for_fit), [false, false]);
});

test('initial preview proposes and applies the target when current multiplier is zero', async () => {
  const rates = require('../utils/automatic-billing-rates');
  const statements = [];
  let storedPreview;
  const db = {
    async query(sql) {
      if (sql.includes('SELECT m.id,m.name')) return { rows: [{
        id: 'zero-model', name: 'Zero model', provider_id: 'provider-one', model_multiplier: 0, automatic_billing_rates_enabled: false, automatic_billing_rates_managed: false, cache_multiplier: 1,
      }] };
      if (sql.includes('FROM billing_rate_quotes')) return { rows: [{
        source: 'p:provider-one', provider_id: 'provider-one', upstream_model_id: 'zero-model', currency: 'CNY', unit: 'per_million_tokens', input_price: 2, output_price: 4, fetched_at: new Date().toISOString(),
      }] };
      if (sql.includes('FROM billing_rate_exchange_rates')) return { rows: [] };
      if (sql.includes('FROM usage_records')) return { rows: [{ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, image_tokens: 0, weighted_tokens: 0 }] };
      return { rows: [] };
    },
    async connect() {
      return {
        async query(sql, params = []) {
          statements.push(sql);
          if (sql.includes("SELECT value FROM settings WHERE key='billing_rates_enabled'")) return { rows: [{ value: false }] };
          if (sql.includes("SELECT value FROM settings WHERE key='billing_rates_pending_preview'")) return { rows: [{ value: storedPreview }] };
          if (sql.includes('SELECT id,COALESCE(model_multiplier,1)')) return { rows: [{ id: 'zero-model', model_multiplier: 0, automatic_billing_rates_enabled: false }] };
          if (sql.includes('UPDATE models SET model_multiplier=')) {
            assert.equal(params[1], 2.2, '无缓存报价时缓存价回退输入价：0.5*2 + 0.4*2 + 0.1*4 = 2.2');
            assert.equal(params[3], null, 'without a cache price the existing cache multiplier is preserved');
            return { rowCount: 1 };
          }
          if (sql.includes("key='billing_rates_pending_preview'")) storedPreview = JSON.parse(params[1]);
          return { rows: [], rowCount: 1 };
        },
        release() {},
      };
    },
  };
  const models = await rates.calculateModelTargets(db, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
  assert.equal(models[0].proposed_multiplier, 2.2, '当前倍率为 0 的初次预览仍直接采用完整种子目标，不受 10% 上限限制');
  const preview = { generated_at: 'preview-zero', models };
  storedPreview = preview;
  await rates.applyPreview(db, preview, true);
  assert.ok(statements.some(sql => sql.includes('UPDATE models SET model_multiplier=')));
});

test('image_ratio=1 keeps the legacy weighted token formula', () => {
  const result = calculateCost(
    { model_multiplier: 1, image_ratio: 1 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 0, imageTokens: 200 }
  );
  assert.equal(result.weightedTokens, 1100);
  assert.equal(result.breakdown.imageTokens, 200);
});

test('automatic billing rates use upstream image tokens as ordinary input', () => {
  const result = calculateCost(
    { model_multiplier: 1, image_ratio: 2, automatic_billing_rates_enabled: true },
    { promptTokens: 1000, completionTokens: 0, cachedTokens: 0, imageTokens: 200 }
  );
  assert.equal(result.weightedTokens, 1000);
});

test('automatic multiplier application normalizes image ratio to one', async () => {
  const source = require('node:fs').readFileSync(require.resolve('../utils/automatic-billing-rates'), 'utf8');
  assert.match(source, /UPDATE models SET model_multiplier=\$2,cache_multiplier=COALESCE\(\$4,cache_multiplier\),image_ratio=1,billing_mode='ratio',fixed_billing_unit='',automatic_billing_rates_enabled=TRUE/);
  const fs = require('node:fs');
  const modelUpsert = fs.readFileSync(require.resolve('../routes/admin/models'), 'utf8');
  assert.match(modelUpsert, /image_ratio = CASE[\s\S]*WHEN models.automatic_billing_rates_enabled THEN 1.0[\s\S]*ELSE EXCLUDED.image_ratio/);
});

test('automatic billing rates do not estimate image tokens when upstream omits image usage', () => {
  const result = calculateCost(
    { model_multiplier: 1, image_ratio: 2, automatic_billing_rates_enabled: true },
    { promptTokens: 1000, completionTokens: 0, cachedTokens: 0 },
    { messages: [{ content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] }] }
  );
  assert.equal(result.weightedTokens, 1000);
  assert.equal(result.imageTokens, 0);
});

test('image_ratio only amplifies the image portion of prompt tokens', () => {
  const result = calculateCost(
    { model_multiplier: 1, image_ratio: 2 },
    { promptTokens: 1000, completionTokens: 0, cachedTokens: 0, imageTokens: 200 }
  );
  assert.equal(result.weightedTokens, 1200);
  assert.equal(result.breakdown.nonImageInputTokens, 800);
  assert.equal(result.breakdown.imageTokens, 200);
  assert.equal(result.breakdown.imageRatio, 2);
});

test('image token weighting respects cache discount and model multiplier', () => {
  const result = calculateCost(
    { model_multiplier: 1.5, image_ratio: 2, cache_multiplier: 0.1 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 400, imageTokens: 200 }
  );
  // (600 - 200) + 200*2 + 400*0.1 + 100 = 940; ×1.5 = 1410
  assert.equal(result.weightedTokens, 1410);
});

test('model library displays per-token prices using billing image and cache multipliers', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../public/js/app/model-library-04-render-2.js'), 'utf8');
  const pricing = source.slice(source.indexOf('const inputImageRatio'), source.indexOf('return `<span class=\"blora-tooltip ml-mult-wrap'));
  assert.ok(pricing.includes('const inputImageRatio = model.automatic_billing_rates_enabled === true'));
  assert.ok(pricing.includes('Number(model.image_ratio) > 0'));
  assert.ok(pricing.includes("row('普通输入', price.format(rate))"));
  assert.ok(pricing.includes("row('输出', price.format(rate))"));
  assert.ok(pricing.includes("row('缓存读取', price.format(rate * cacheMultiplier))"));
  assert.ok(pricing.includes("row('图片输入', price.format(rate * inputImageRatio))"));
  const automatic = calculateCost({ model_multiplier: 2, cache_multiplier: 0.5, image_ratio: 1, automatic_billing_rates_enabled: true }, { promptTokens: 100, completionTokens: 0, cachedTokens: 0, imageTokens: 100 });
  assert.equal(automatic.weightedTokens, 200);
  const manual = calculateCost({ model_multiplier: 2, cache_multiplier: 0.5, image_ratio: 3 }, { promptTokens: 100, completionTokens: 0, cachedTokens: 0, imageTokens: 100 });
  assert.equal(manual.weightedTokens, 600);
});

test('zero model multiplier means unlimited (no points cost)', () => {
  const result = calculateCost(
    { model_multiplier: 0, image_ratio: 1 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 200, imageTokens: 100 }
  );
  assert.equal(result.weightedTokens, 0);
  assert.equal(result.pointsCost, 0);
  assert.equal(result.breakdown.multiplier, 0);
});

test('equivalent request weight applies model multiplier and cache discount once', () => {
  const result = calculateCost(
    { model_multiplier: 2, cache_multiplier: 0.5 },
    { promptTokens: 1000000, completionTokens: 0, cachedTokens: 500000, imageTokens: 0 }
  );
  assert.equal(result.weightedTokens, 1500000);
  assert.equal(result.pointsCost, 1.5);
  assert.equal(result.equivalentRequests, 1.5);
  assert.equal(result.breakdown.equivalentRequests, 1.5);
});

test('missing or zero image_ratio falls back to 1.0', () => {
  for (const ratio of [undefined, 0, -1, Number.NaN]) {
    const result = calculateCost(
      { model_multiplier: 1, image_ratio: ratio },
      { promptTokens: 500, completionTokens: 0, cachedTokens: 0, imageTokens: 100 }
    );
    assert.equal(result.weightedTokens, 500, `ratio=${ratio}`);
    assert.equal(result.breakdown.imageRatio, 1);
  }
});

test('reported image tokens are capped at uncached input tokens', () => {
  const result = calculateCost(
    { model_multiplier: 1, image_ratio: 3 },
    { promptTokens: 100, completionTokens: 0, cachedTokens: 0, imageTokens: 500 }
  );
  assert.equal(result.breakdown.imageTokens, 100);
  assert.equal(result.weightedTokens, 300);
});

test('image token estimate counts protocol-specific image blocks', () => {
  const bodies = [
    { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'AA==' } }] }] },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/a.png' } }] }] },
    { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }] },
    { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] }] }
  ];
  for (const [index, body] of bodies.entries()) {
    assert.equal(countImageBlocks(body), 1, `body ${index}`);
    assert.equal(estimateImageTokens(body), DEFAULT_IMAGE_TOKEN_ESTIMATE, `body ${index}`);
  }
  assert.equal(countImageBlocks({ contents: [{ parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AA==' } }] }] }), 0);
});

test('calculateCost estimates image tokens when the upstream omits them', () => {
  const body = { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'AA==' } }] }] };
  const result = calculateCost(
    { model_multiplier: 1, image_ratio: 2, image_token_estimate: 100 },
    normalizeUsageTokens({ prompt_tokens: 1000 }),
    body
  );
  assert.equal(result.breakdown.imageTokens, 100);
  assert.equal(result.weightedTokens, 1100);
});

test('calculateCost does not estimate when upstream reports zero image tokens', () => {
  const body = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.test/image.png' }] }] };
  const model = { model_multiplier: 1, image_ratio: 2, image_token_estimate: 100 };
  for (const [format, usage] of [
    ['openai', { prompt_tokens: 1000, prompt_tokens_details: { image_tokens: '0' } }],
    ['responses', { input_tokens: 1000, input_tokens_details: { image_tokens: 0 } }],
    ['anthropic', { input_tokens: 1000, imageTokens: 0 }],
    ['gemini', { promptTokenCount: 1000, image_tokens: 0, promptTokensDetails: [{ modality: 'IMAGE', tokenCount: 10 }] }],
    ['gemini', { promptTokenCount: 1000, promptTokensDetails: [{ modality: 'IMAGE', tokenCount: 0 }] }],
  ]) {
    const normalized = normalizeUsageTokens(usage, format);
    const upstream = format === 'gemini' ? { usageMetadata: usage } : { usage };
    assert.equal(decodeResponse(format, upstream).usage.imageTokens, 0, format);
    assert.equal(normalized.imageTokens, 0, format);
    assert.equal(calculateCost(model, normalized, body).weightedTokens, 1000, format);
  }
  for (const invalid of [-1, true, 1.5, Infinity, 'bad']) {
    const normalized = normalizeUsageTokens({ prompt_tokens: 1000, image_tokens: invalid });
    assert.equal(normalized.imageTokens, null);
    assert.equal(calculateCost(model, normalized, body).weightedTokens, 1100);
  }
});

test('normalizeUsageTokens extracts image tokens from provider usage details', () => {
  const openai = normalizeUsageTokens({
    prompt_tokens: 1000,
    completion_tokens: 10,
    prompt_tokens_details: { cached_tokens: 0, image_tokens: 250 }
  }, 'openai');
  assert.equal(openai.imageTokens, 250);

  const gemini = normalizeUsageTokens({
    promptTokenCount: 1000,
    candidatesTokenCount: 10,
    promptTokensDetails: [
      { modality: 'IMAGE', tokenCount: 300 },
      { modality: 'TEXT', tokenCount: 700 }
    ]
  }, 'gemini');
  assert.equal(gemini.imageTokens, 300);

  const anthropic = normalizeUsageTokens({ input_tokens: 100, output_tokens: 10, image_tokens: 40 }, 'anthropic');
  assert.equal(anthropic.imageTokens, 40);
});

test('bridge and native proxy agree on reported image tokens across upstream dialects', () => {
  for (const [format, usage, expected] of [
    ['openai', { prompt_tokens_details: { image_tokens: 250 } }, 250],
    ['responses', { input_tokens_details: { image_tokens: 230 } }, 230],
    ['anthropic', { imageTokens: 40 }, 40],
    ['gemini', { promptTokensDetails: [{ modality: 'IMAGE', tokenCount: 30 }, { modality: 'TEXT', tokenCount: 60 }, { modality: 'IMAGE', tokenCount: 10 }] }, 40],
  ]) {
    const body = format === 'gemini' ? { usageMetadata: usage } : { usage };
    assert.equal(decodeResponse(format, body).usage.imageTokens, expected, format);
    assert.equal(normalizeUsageTokens(usage, format).imageTokens, expected, format);
  }
});

test('normalized quote matching covers prefixed vendor ids while skipping variants and vendor mismatches', () => {
  const models = [
    { id: 'm1', upstream_model_id: 'claude-haiku-5-5' },
    { id: 'm2', upstream_model_id: 'deepseek-v4-pro' },
    { id: 'm3', upstream_model_id: 'minimaxai/minimax-m3.1-flash' },
    { id: 'm4', upstream_model_id: 'cheaperinference/toolcall' },
    { id: 'm5', upstream_model_id: 'toolcall' },
  ];
  const payload = [
    { id: 'anthropic/claude-haiku-5.5', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'deepseek/deepseek-v4-pro', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'minimax/minimax-m3.1-flash', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'scaledown/toolcall:free', pricing: { prompt: '0', completion: '0' } },
  ];
  const quotes = quoteRowsFromPayload('openrouter', payload, models);
  assert.deepEqual(quotes.map(quote => quote.model_id).sort(), ['m1', 'm2', 'm3']);
});

test('one public quote can serve multiple local models sharing the same upstream model', () => {
  const models = [
    { id: 'local-a', upstream_model_id: 'deepseek-v4-pro' },
    { id: 'local-b', upstream_model_id: 'deepseek/deepseek-v4-pro' },
  ];
  const quotes = quoteRowsFromPayload('openrouter', [
    { id: 'deepseek/deepseek-v4-pro', pricing: { prompt: '0.000001', completion: '0.000002' } },
  ], models);
  assert.deepEqual(quotes.map(quote => quote.model_id).sort(), ['local-a', 'local-b']);
});

test('free and batch model variants derive quotes from naming and base pricing', () => {
  const models = [
    { id: 'free-or', upstream_model_id: 'meta/muse-ember-1.1:free' },
    { id: 'batch-or', upstream_model_id: 'morph/morph-v3-fast:batch' },
    { id: 'free-tr', upstream_model_id: 'deepseek/deepseek-v4.1-flash-1017-free' },
  ];
  const openrouter = quoteRowsFromPayload('openrouter', [
    { id: 'morph/morph-v3-fast', pricing: { prompt: '0.0000008', completion: '0.0000012' } },
  ], models);
  assert.deepEqual(openrouter.map(quote => [quote.model_id, quote.input, quote.output]).sort(), [
    ['batch-or', 0.4, 0.6],
    ['free-or', 0, 0],
    ['free-tr', 0, 0],
  ]);
  // 非 OpenRouter 来源只兜底免费命名，不推导 batch 折扣
  const provider = quoteRowsFromPayload('p:tokenrouter', [], [{ id: 'batch-tr', upstream_model_id: 'morph/morph-v3-fast:batch' }]);
  assert.equal(provider.length, 0);
});

test('provider price catalogs fall back to unique same-name pricing for routing aliases', () => {
  const models = [
    { id: 'alias-glm', upstream_model_id: 'auto/glm-5.3' },
    { id: 'intl-glm', upstream_model_id: 'qwenwork-intl/glm-5.3' },
    { id: 'alias-dup', upstream_model_id: 'auto/deepseek-flash' },
  ];
  const payload = [
    { id: 'qwenwork/glm-5.3', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'auto/deepseek-flash', pricing: { prompt: '0.00000015', completion: '0.0000006' } },
    { id: 'qwenwork/deepseek-flash', pricing: { prompt: '0.00000015', completion: '0.0000006' } },
  ];
  // 默认不做基名兜底（公共价格源）
  assert.deepEqual(quoteRowsFromPayload('openrouter', payload, models).map(quote => quote.model_id), ['alias-dup']);
  const providerQuotes = quoteRowsFromPayload('p:magpie', payload, models, { allowBasenameFallback: true });
  assert.deepEqual(providerQuotes.map(quote => quote.model_id).sort(), ['alias-dup', 'alias-glm', 'intl-glm']);

  // 同名候选价格不一致时视为歧义，跳过
  const conflicting = quoteRowsFromPayload('p:magpie', [
    { id: 'qwenwork/glm-5.3', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'qwenwork-intl/glm-5.3', pricing: { prompt: '0.000003', completion: '0.000004' } },
  ], [{ id: 'alias-glm', upstream_model_id: 'auto/glm-5.3' }], { allowBasenameFallback: true });
  assert.equal(conflicting.length, 0);
});

test('fixed billing mode charges per call, second, character block, and image', () => {
  const base = { billing_mode: 'fixed', fixed_billing_unit: 'call', model_price: 2.5, model_multiplier: 1 };
  const call = calculateCost(base, { promptTokens: 999999, completionTokens: 999999 });
  assert.equal(call.pointsCost, 2.5);
  assert.equal(call.weightedTokens, 2500000);
  assert.equal(call.equivalentRequests, 1);
  assert.equal(call.breakdown.pricingMode, 'fixed');

  const second = calculateCost({ billing_mode: 'fixed', fixed_billing_unit: 'second', model_price: 0.1 }, {}, { duration: 5 });
  assert.equal(second.pointsCost, 0.5);
  assert.equal(second.equivalentRequests, 5);

  const chars = calculateCost({ billing_mode: 'fixed', fixed_billing_unit: '10k_chars', model_price: 1.2 }, {}, { input: 'x'.repeat(10001) });
  assert.equal(chars.equivalentRequests, 2);
  assert.equal(chars.pointsCost, 2.4);

  const images = calculateCost({ billing_mode: 'fixed', fixed_billing_unit: 'image', model_price: 0.04 }, {}, { n: 3 });
  assert.equal(images.equivalentRequests, 3);
  assert.equal(images.pointsCost, 0.12);

  assert.equal(fixedBillingQuantity('second', {}, {}), 1);
  assert.equal(fixedBillingQuantity('10k_chars', {}, { prompt: 'hello' }), 1);
  assert.equal(fixedBillingQuantity('call', { billingQuantity: 2 }, {}), 2);
});

test('selectQuote prioritizes alias mapping and accepts fixed-price quotes', () => {
  const now = new Date().toISOString();
  const rates = new Map([['USD', { rate: 7 }]]);
  const fixed = {
    source: 'alias', model_id: 'local', currency: 'USD', unit: 'per_call',
    pricing_mode: 'fixed', fixed_unit: 'call', fixed_price: 0.3,
    input_price: 0, output_price: 0, fetched_at: now,
  };
  const providerToken = {
    source: 'p:provider', provider_id: 'provider', model_id: 'local', currency: 'USD',
    unit: 'per_million_tokens', input_price: 2, output_price: 10, fetched_at: now,
  };
  const selectedFixed = selectQuote([providerToken, fixed], rates);
  assert.equal(selectedFixed.pricingMode, 'fixed');
  assert.equal(selectedFixed.source.id, 'alias');
  assert.equal(Number(selectedFixed.quote.fixed_price), 0.3);
  const selectedToken = selectQuote([providerToken], rates);
  assert.equal(selectedToken.pricingMode, 'token');
  assert.equal(selectedToken.rate, 7);
  // 固定单价缺少有效单位或价格为负时跳过
  assert.equal(selectQuote([{ ...fixed, fixed_unit: 'bogus' }], rates), null);
  assert.equal(selectQuote([{ ...fixed, fixed_price: -1 }], rates), null);
});

test('similar model lookup returns family candidates for admin confirmation only', () => {
  const { findSimilarModelCandidates } = require('../provider-lookup');
  const index = {
    'provider-a': { models: {
      'vendor/gpt-6.3-astra': { cost: { input: 8, output: 40 } },
      'other/unrelated': { cost: { input: 1, output: 2 } },
    } },
    'provider-b': { models: {
      'qwork/gpt-6.3-astra-low': { cost: { input: 8, output: 40 } },
    } },
  };
  const candidates = findSimilarModelCandidates(index, 'vendor/gpt-6.3-astra-low');
  assert.ok(candidates.length >= 2);
  assert.ok(candidates.every(candidate => /astra/.test(candidate.model_id)));
  assert.ok(candidates.some(candidate => candidate.provider_id === 'provider-a' && candidate.model_id === 'vendor/gpt-6.3-astra'));
  assert.equal(findSimilarModelCandidates(index, 'vendor/unknown-model').length, 0);
});
