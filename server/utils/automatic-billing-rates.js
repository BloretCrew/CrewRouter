'use strict';

const Logger = require('../logger');
const proxyPool = require('../proxy-pool');
const { pool } = require('../models/database');
const { fetchProvidersIndex, resolveModelMetadata } = require('../provider-lookup');
const { validateUrl, providerPrivateOrigins } = require('./url-validator');
const { normalizeProviderKeyEntries } = require('./provider-keys');
const { normalizeCacheMultiplier } = require('./billing');
const { ensureBillingRatesSchema } = require('../db/migrations/billing-rates');
const { buildSeriesIndex, resolveModelSeriesIcon } = require('./model-series');
const CURRENCY_CODES = new Set('AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD GBP GEL GHS GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL'.split(' '));

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const LITELLM_PRICING_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const VERCEL_GATEWAY_MODELS_URL = 'https://ai-gateway.vercel.sh/v1/models';
// 报价优先级即数组顺序（selectQuote 在供应商自有目录之后按此顺序选源）：
// OpenRouter / models_dev 在前，LiteLLM / Vercel AI Gateway 作为后续兜底。
const PRICE_SOURCES = [
  { id: 'alias', label: '价格映射' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'models_dev', label: 'models.dev' },
  { id: 'litellm', label: 'LiteLLM' },
  { id: 'vercel', label: 'Vercel AI Gateway' },
];
const ALIAS_SOURCE = PRICE_SOURCES[0];
const ALIAS_SOURCE_ID = 'alias';
const FIXED_UNIT_ALIASES = new Map([
  ['call', 'call'],
  ['calls', 'call'],
  ['request', 'call'],
  ['requests', 'call'],
  ['per_call', 'call'],
  ['second', 'second'],
  ['seconds', 'second'],
  ['sec', 'second'],
  ['per_second', 'second'],
  ['10k_chars', '10k_chars'],
  ['10k_characters', '10k_chars'],
  ['per_10k_chars', '10k_chars'],
  ['image', 'image'],
  ['images', 'image'],
  ['per_image', 'image'],
]);
const FIXED_UNITS = new Set(['call', 'second', '10k_chars', 'image']);
const DEFAULTS = { billing_rates_enabled: false, billing_rates_interval_days: 7, billing_rates_max_change_percent: 10, billing_rates_window_days: 30 };
const SCHEDULER_TICK_MS = 60_000;
const PRICE_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PRICE_SYNC_RETRY_MS = 15 * 60 * 1000;
const APPLY_LOCK_ID = 721046321;
const SCHEDULER_LOCK_ID = 721046322;
const PRICE_SYNC_LOCK_ID = 721046323;
let timer = null;
let running = false;

function requiredCurrenciesFromQuotes(quotes) {
  return [...new Set((quotes || []).map(quote => String(quote.currency || '').toUpperCase())
    .filter(currency => currency && currency !== 'CNY'))];
}

function nonNegativeNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function roundCacheMultiplier(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.round(Math.min(number, 1) * 10000) / 10000;
}

function calculateCacheMultiplier(quote) {
  const inputPrice = Number(quote?.input_price);
  const cachedInputPrice = quote?.cached_input_price == null ? null : Number(quote.cached_input_price);
  if (!Number.isFinite(inputPrice) || inputPrice <= 0 || !Number.isFinite(cachedInputPrice) || cachedInputPrice < 0) return null;
  return roundCacheMultiplier(cachedInputPrice / inputPrice);
}

function jsonValue(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function redactUrlSecrets(value) {
  return String(value || '').replace(/https?:\/\/[^\s'"]+/g, input => {
    try {
      const url = new URL(input);
      url.username = '';
      url.password = '';
      url.search = '';
      return url.toString();
    } catch {
      return '[URL]';
    }
  });
}

async function isAutomaticBillingRatesEnabled(db = pool) {
  const result = await db.query("SELECT value FROM settings WHERE key='billing_rates_enabled'");
  return result.rows.length > 0 && jsonValue(result.rows[0].value) === true;
}

async function readSettings(db = pool) {
  const keys = ['billing_rates_enabled', 'billing_rates_pending_preview'];
  const result = await db.query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [keys]);
  const settings = { ...DEFAULTS };
  for (const row of result.rows) settings[row.key] = jsonValue(row.value);
  settings.billing_rates_enabled = settings.billing_rates_enabled === true;
  settings.billing_rates_interval_days = 7;
  settings.billing_rates_max_change_percent = 10;
  settings.billing_rates_window_days = 30;
  return settings;
}

async function writeSetting(db, key, value) {
  await db.query('INSERT INTO settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()', [key, JSON.stringify(value)]);
}

async function getPreviewInputFingerprint(db, settings) {
  const quotes = await db.query(`SELECT q.model_id,q.source,q.provider_id,q.upstream_model_id,q.currency,q.unit,q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at
      FROM billing_rate_quotes q LEFT JOIN providers p ON p.id=q.provider_id
      WHERE q.fetched_at >= NOW()-INTERVAL '14 days'
        AND (q.provider_id IS NULL OR (p.enabled=TRUE AND (COALESCE(p.billing_rates_url,'') <> '' OR COALESCE(p.billing_rates_parser,'') <> '')))
      ORDER BY q.model_id,q.source,q.fetched_at DESC,q.id DESC`);
  const sourceStatuses = await db.query('SELECT source,status,error,last_checked_at,quote_count FROM billing_rate_source_status ORDER BY source');
  const exchangeRates = await db.query(`SELECT DISTINCT ON(currency) currency,cny_per_unit,source,fetched_at FROM billing_rate_exchange_rates
      WHERE fetched_at > NOW()-INTERVAL '48 hours' ORDER BY currency,fetched_at DESC`);
  const models = await db.query(`SELECT id,provider,model_multiplier,cache_multiplier,image_ratio,billing_mode,model_price,fixed_billing_unit,automatic_billing_rates_enabled,automatic_billing_rates_managed
      FROM models WHERE enabled=TRUE ORDER BY id`);
  const aliases = await db.query(`SELECT model_id,mode,reference_source,reference_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,pricing_mode,fixed_unit,fixed_price,enabled
      FROM billing_rate_model_aliases ORDER BY model_id`);
  // 线上请求会持续写入 usage_records；用量变化不应让待确认预览失效，
  // 只有价格、汇率、模型倍率或配置变化才需要重新生成预览。
  const input = {
    settings: { window_days: settings.billing_rates_window_days, max_change_percent: settings.billing_rates_max_change_percent },
    quotes: quotes.rows,
    source_statuses: sourceStatuses.rows,
    exchange_rates: exchangeRates.rows,
    models: models.rows,
    aliases: aliases.rows,
  };
  return require('node:crypto').createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function parseJsonPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.models)) return payload.models;
  return [];
}

function createPreviewId() {
  return Date.now() + '-' + require('crypto').randomUUID();
}

const MODEL_VENDOR_ALIASES = new Map([
  ['minimaxai', 'minimax'],
  ['moonshotai', 'moonshot'],
]);

function canonicalModelName(name) {
  return String(name || '').trim().toLowerCase()
    .replace(/(?<=\d)[_-](?=\d)/g, '.');
}

function parseModelIdentifier(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const isAlias = raw.startsWith('~');
  const normalized = raw.toLowerCase().replace(/^~/, '');
  const colon = normalized.indexOf(':');
  const core = colon >= 0 ? normalized.slice(0, colon) : normalized;
  const variant = colon >= 0 ? normalized.slice(colon + 1) : '';
  const slash = core.lastIndexOf('/');
  const vendor = slash >= 0 ? core.slice(0, slash) : '';
  const name = slash >= 0 ? core.slice(slash + 1) : core;
  return { vendor, name: canonicalModelName(name), variant, isAlias };
}

function normalizedVendor(vendor) {
  const key = String(vendor || '').toLowerCase();
  return MODEL_VENDOR_ALIASES.get(key) || key;
}

function quoteVendorsByName(entries, source) {
  const vendors = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.model_id || entry.id || entry.model || '').trim();
    const parsed = parseModelIdentifier(id);
    if (!parsed || parsed.isAlias || parsed.variant || !parsed.name) continue;
    const set = vendors.get(parsed.name) || new Set();
    set.add(normalizedVendor(parsed.vendor));
    vendors.set(parsed.name, set);
  }
  return vendors;
}

function quoteMatchesModel(quoteModelId, model, vendorsByName = null) {
  const exactIds = [model.upstream_model_id, model.id].filter(Boolean).map(String);
  const quoteId = String(quoteModelId);
  if (exactIds.includes(quoteId)) return true;
  if (exactIds.some(id => id.toLowerCase() === quoteId.toLowerCase())) return true;
  const quote = parseModelIdentifier(quoteId);
  if (!quote || !quote.name || quote.isAlias || quote.variant) return false;
  return exactIds.some(id => {
    const local = parseModelIdentifier(id);
    if (!local || !local.name || local.isAlias || local.variant) return false;
    if (local.name !== quote.name) return false;
    if (local.vendor && quote.vendor) {
      return normalizedVendor(local.vendor) === normalizedVendor(quote.vendor);
    }
    if (local.vendor) return true;
    if (vendorsByName) {
      const vendors = vendorsByName.get(quote.name);
      return !vendors || vendors.size <= 1;
    }
    return true;
  });
}

function normalizePerMillion(value, unit) {
  const amount = nonNegativeNumber(value);
  if (amount == null) return null;
  if (unit === 'per_token') return Number.isFinite(amount * 1_000_000) ? amount * 1_000_000 : null;
  if (unit === 'per_1k_tokens') return Number.isFinite(amount * 1_000) ? amount * 1_000 : null;
  if (unit === 'per_million_tokens') return amount;
  return null;
}

const UNIT_ALIASES = new Map([
  ['per_1m_tokens', 'per_million_tokens'],
  ['per_million', 'per_million_tokens'],
  ['per_million_tokens', 'per_million_tokens'],
  ['per_1k', 'per_1k_tokens'],
  ['per_1k_tokens', 'per_1k_tokens'],
  ['per_token', 'per_token'],
  ['per_tokens', 'per_token'],
]);

function normalizeUnit(value) {
  if (value == null || value === '') return 'per_million_tokens';
  const key = String(value).trim().toLowerCase();
  return UNIT_ALIASES.get(key) || key;
}

function normalizeFixedUnit(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return FIXED_UNIT_ALIASES.get(key) || '';
}

function buildFixedQuote(source, modelId, fixedUnit, fixedPrice, { currency = 'USD', upstreamModelId = modelId } = {}) {
  if (!FIXED_UNITS.has(fixedUnit) || !Number.isFinite(fixedPrice) || fixedPrice < 0) return null;
  return {
    source,
    model_id: modelId,
    upstream_model_id: upstreamModelId,
    currency,
    unit: 'per_' + fixedUnit,
    pricing_mode: 'fixed',
    fixed_unit: fixedUnit,
    fixed_price: fixedPrice,
    input: 0,
    output: 0,
    cached_input: null,
    image_input: null,
  };
}

function normalizeNewApiQuote(source, item) {
  const modelId = String(item.model_name || '').trim();
  if (!modelId) return null;
  const hasRatio = item.model_ratio != null;
  if (!hasRatio && item.quota_type == null) return null;
  const quotaType = item.quota_type == null ? null : Number(item.quota_type);
  const billingUnit = String(item.billing_unit || '').trim().toLowerCase();
  const fixedUnit = normalizeFixedUnit(billingUnit);
  const unitPrice = nonNegativeNumber(item.unit_price);
  const modelPrice = nonNegativeNumber(item.model_price);
  const fixedPrice = unitPrice != null && unitPrice > 0
    ? unitPrice
    : (modelPrice != null && modelPrice > 0 ? modelPrice : null);
  // 按次/按秒/按 10k 字符/按图片的固定单价条目。
  if (fixedUnit) {
    if (fixedPrice == null) return null;
    return buildFixedQuote(source, modelId, fixedUnit, fixedPrice);
  }
  if (quotaType === 1) {
    if (billingUnit === '1m_tokens') {
      // 部分实时音视频模型同时标记 quota_type=1 与 1M_tokens，但带有效
      // model_ratio；按 token 倍率规则解析，model_ratio 为 0 时才视为语义冲突跳过。
      const ratio = nonNegativeNumber(item.model_ratio);
      if (!hasRatio || ratio == null || ratio <= 0) return null;
    } else {
      if (billingUnit) return null;
      if (fixedPrice == null) return null;
      return buildFixedQuote(source, modelId, 'call', fixedPrice);
    }
  }
  if (!hasRatio || item.quota_type == null) return null;
  if (billingUnit && billingUnit !== '1m_tokens') return null;
  const ratio = nonNegativeNumber(item.model_ratio);
  if (ratio == null || ratio <= 0) return null;
  // New API 的 model_ratio 以「1 = 每百万输入 token 2 美元」计价，
  // completion_ratio / cache_ratio 是相对输入价的倍率。
  const input = ratio * 2;
  const completionRatio = nonNegativeNumber(item.completion_ratio);
  const output = completionRatio == null ? 0 : input * completionRatio;
  const cacheRatio = nonNegativeNumber(item.cache_ratio);
  const cachedInput = cacheRatio == null ? null : input * cacheRatio;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return {
    source,
    model_id: modelId,
    upstream_model_id: modelId,
    currency: 'USD',
    unit: 'per_million_tokens',
    input,
    output,
    cached_input: cachedInput,
    image_input: null,
  };
}

function normalizeCostTextQuote(source, item) {
  const text = item.cost && typeof item.cost === 'object' ? item.cost.text : null;
  if (!text || typeof text !== 'object') return null;
  const modelId = String(item.model_id || item.id || item.model || '').trim();
  if (!modelId) return null;
  const inputEntry = text.input && typeof text.input === 'object' ? text.input : null;
  const outputEntry = text.output && typeof text.output === 'object' ? text.output : null;
  const inputRaw = inputEntry ? (inputEntry.price ?? inputEntry.input_price) : text.input;
  const outputRaw = outputEntry ? (outputEntry.price ?? outputEntry.output_price) : text.output;
  const cachedRaw = inputEntry ? (inputEntry.cache?.read ?? inputEntry.cache_read ?? inputEntry.cached_input) : null;
  const input = normalizePerMillion(inputRaw, 'per_million_tokens');
  const output = normalizePerMillion(outputRaw, 'per_million_tokens');
  const cachedInput = cachedRaw == null ? null : normalizePerMillion(cachedRaw, 'per_million_tokens');
  if (input == null || output == null || (cachedRaw != null && cachedInput == null)) return null;
  return {
    source,
    model_id: modelId,
    upstream_model_id: modelId,
    currency: 'USD',
    unit: 'per_million_tokens',
    input,
    output,
    cached_input: cachedInput,
    image_input: null,
  };
}

function normalizeFreeModelQuote(source, item) {
  if (item.free !== true) return null;
  if (item.pricing != null || item.prices != null || item.model_ratio != null
    || item.input_price != null || item.input != null || item.prompt != null) return null;
  const modelId = String(item.model_id || item.id || item.model || '').trim();
  if (!modelId) return null;
  return {
    source,
    model_id: modelId,
    upstream_model_id: modelId,
    currency: 'USD',
    unit: 'per_million_tokens',
    input: 0,
    output: 0,
    cached_input: null,
    image_input: null,
  };
}

function normalizeQuote(source, item) {
  if (!item || typeof item !== 'object') return null;
  const newApiQuote = normalizeNewApiQuote(source, item);
  if (newApiQuote) return newApiQuote;
  const costTextQuote = normalizeCostTextQuote(source, item);
  if (costTextQuote) return costTextQuote;
  const freeQuote = normalizeFreeModelQuote(source, item);
  if (freeQuote) return freeQuote;
  const modelId = String(item.model_id || item.id || item.model || '').trim();
  const raw = item.prices || item.pricing || item;
  const pricingShape = raw !== item && (raw.prompt != null || raw.completion != null)
    && raw.input == null && raw.input_price == null && raw.output == null && raw.output_price == null;
  const declaredUnit = item.unit ?? item.price_unit ?? raw.unit;
  const declaredCurrency = item.currency ?? raw.currency;
  // prompt/completion 字段是 OpenAI 兼容价格目录的常见写法：OpenRouter 与
  // Magpie 等网关按美元/Token 计价；价格对象自带 currency/unit 时以声明为准。
  const promptPriced = source === 'openrouter'
    || (pricingShape && declaredUnit == null && declaredCurrency == null);
  const unit = promptPriced ? 'per_million_tokens' : normalizeUnit(declaredUnit);
  const priceUnit = promptPriced ? 'per_token' : unit;
  const currency = String(declaredCurrency || (promptPriced ? 'USD' : '')).toUpperCase();
  const inputRaw = promptPriced ? raw.prompt : raw.input ?? raw.input_price ?? raw.prompt;
  const outputRaw = promptPriced ? raw.completion : raw.output ?? raw.output_price ?? raw.completion;
  const cachedRaw = promptPriced
    ? raw.input_cache_read ?? raw.cache_read ?? raw.cached_input ?? raw.cached_input_price
    : raw.cache_read ?? raw.cached_input ?? raw.cached_input_price ?? raw.input_cache_read;
  const imageRaw = raw.image_input ?? raw.image ?? raw.image_input_price;
  const input = normalizePerMillion(inputRaw, priceUnit);
  const output = normalizePerMillion(outputRaw, priceUnit);
  const cachedInput = cachedRaw == null ? null : normalizePerMillion(cachedRaw, priceUnit);
  const imageInput = imageRaw == null ? null : normalizePerMillion(imageRaw, priceUnit);
  if ((cachedRaw != null && cachedInput == null) || (imageRaw != null && imageInput == null)) return null;
  if (!modelId || input == null || output == null || !CURRENCY_CODES.has(currency)) return null;
  return { source, model_id: modelId, upstream_model_id: String(item.model_id || item.id || item.model || '').trim(), currency, unit, input, output, cached_input: cachedInput, image_input: imageInput };
}

function normalizeModelsDevQuote(metadata, modelId) {
  const cost = metadata?.model?.cost;
  if (!cost) return null;
  const input = normalizePerMillion(cost.input, 'per_million_tokens');
  const output = normalizePerMillion(cost.output, 'per_million_tokens');
  const cachedInput = cost.cache_read == null ? null : normalizePerMillion(cost.cache_read, 'per_million_tokens');
  if (input == null || output == null || (cost.cache_read != null && cachedInput == null)) return null;
  return {
    source: 'models_dev',
    model_id: String(modelId),
    upstream_model_id: String(modelId),
    currency: 'USD',
    unit: 'per_million_tokens',
    input,
    output,
    cached_input: cachedInput,
    image_input: null,
  };
}

function usdPerTokenToPerMillion(value) {
  const amount = nonNegativeNumber(value);
  if (amount == null) return null;
  const scaled = amount * 1_000_000;
  return Number.isFinite(scaled) ? Number(scaled.toFixed(10)) : null;
}

// 输出可直接交给 quoteRowsFromPayload 的标准化条目数组（单位：USD / 百万 Token）。
function normalizeLitellmPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  // 顶层裸键（如 gpt-image-2.6-flare）排在 azure/xxx 等供应商前缀键之前；
  // 同名跨厂商价格有分歧时 quoteMatchesModel 会拒绝兜底匹配。
  const keys = Object.keys(payload).sort((a, b) => (Number(a.includes('/')) - Number(b.includes('/'))) || a.localeCompare(b));
  const entries = [];
  for (const key of keys) {
    if (key === 'sample_spec') continue;
    const item = payload[key];
    if (!item || typeof item !== 'object') continue;
    const input = usdPerTokenToPerMillion(item.input_cost_per_token);
    // 图像生成模型常只有 output_cost_per_image_token（每图像 Token 成本），同样按百万 Token 折算。
    const output = usdPerTokenToPerMillion(item.output_cost_per_token ?? item.output_cost_per_image_token);
    if (input == null || output == null) continue;
    const cachedInput = item.cache_read_input_token_cost == null ? undefined : usdPerTokenToPerMillion(item.cache_read_input_token_cost);
    if (cachedInput === null) continue;
    entries.push({ id: key, currency: 'USD', unit: 'per_million_tokens', input, output, cached_input: cachedInput });
  }
  return entries;
}

function normalizeVercelGatewayPayload(payload) {
  const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.data) ? payload.data : null);
  if (!list) return [];
  const entries = [];
  for (const item of list) {
    const id = String(item?.id || '').trim();
    const pricing = item?.pricing;
    if (!id || !pricing || typeof pricing !== 'object') continue;
    const input = usdPerTokenToPerMillion(pricing.input);
    const output = usdPerTokenToPerMillion(pricing.output);
    if (input == null || output == null) continue;
    const cachedRaw = pricing.input_cache_read ?? pricing.cache_read ?? pricing.cached_input;
    const cachedInput = cachedRaw == null ? undefined : usdPerTokenToPerMillion(cachedRaw);
    if (cachedInput === null) continue;
    entries.push({ id, currency: 'USD', unit: 'per_million_tokens', input, output, cached_input: cachedInput });
  }
  return entries;
}

function mapModelsDevModels(models, index, resolveMetadata = resolveModelMetadata) {
  return models.map(model => ({
    model,
    metadata: resolveMetadata(index, { models_dev_provider_id: model.models_dev_provider_id }, model.upstream_model_id || model.id),
  })).filter(item => item.metadata);
}

function sameQuotePrice(left, right) {
  return left.currency === right.currency && left.unit === right.unit
    && left.input === right.input && left.output === right.output
    && left.cached_input === right.cached_input && left.image_input === right.image_input
    && (left.pricing_mode || 'token') === (right.pricing_mode || 'token')
    && (left.fixed_unit || '') === (right.fixed_unit || '')
    && Number(left.fixed_price ?? 0) === Number(right.fixed_price ?? 0);
}

function isFreeModelIdentifier(value) {
  return /(?::|[-_])free$/i.test(String(value || '').trim());
}

function buildFreeQuote(source, upstreamModelId, modelId) {
  return {
    source,
    model_id: modelId,
    upstream_model_id: upstreamModelId,
    currency: 'USD',
    unit: 'per_million_tokens',
    input: 0,
    output: 0,
    cached_input: null,
    image_input: null,
  };
}

function quoteRowsFromPayload(source, payload, models, { allowBasenameFallback = false } = {}) {
  const entries = parseJsonPayload(payload);
  const vendorsByName = quoteVendorsByName(entries, source);
  const rows = [];
  const matchedIds = new Set();
  const normalizedQuotes = [];
  for (const entry of entries) {
    const quote = normalizeQuote(source, entry);
    if (!quote) continue;
    normalizedQuotes.push(quote);
    for (const model of models) {
      if (matchedIds.has(model.id)) continue;
      if (!quoteMatchesModel(quote.model_id, model, vendorsByName)) continue;
      matchedIds.add(model.id);
      rows.push({ ...quote, model_id: model.id });
    }
  }
  // 免费变体（:free / -free）与 OpenRouter 批量变体（:batch，按标准价五折）
  // 在目录里通常没有独立条目，可由命名与基础模型报价推导。
  for (const model of models) {
    if (matchedIds.has(model.id)) continue;
    for (const localId of [model.upstream_model_id, model.id].filter(Boolean).map(String)) {
      if (isFreeModelIdentifier(localId)) {
        matchedIds.add(model.id);
        rows.push(buildFreeQuote(source, localId, model.id));
        break;
      }
      if (source === 'openrouter' && /:batch$/i.test(localId)) {
        const baseId = localId.replace(/:batch$/i, '');
        const baseQuote = normalizedQuotes.find(quote => quote.model_id === baseId);
        if (!baseQuote || baseQuote.pricing_mode === 'fixed') continue;
        const discount = value => value == null ? null : Math.round(value * 0.5 * 1e10) / 1e10;
        matchedIds.add(model.id);
        rows.push({
          ...baseQuote,
          model_id: model.id,
          upstream_model_id: localId,
          input: discount(baseQuote.input),
          output: discount(baseQuote.output),
          cached_input: discount(baseQuote.cached_input),
          image_input: discount(baseQuote.image_input),
        });
        break;
      }
    }
  }
  if (allowBasenameFallback) {
    // 供应商自有目录里的路由组别名（如 auto/glm-5.3、qwenwork-intl/glm-5.3）
    // 往往不在目录中，但与同目录已定价模型同名。只有同名候选价格完全一致时才采用。
    const quotesByName = new Map();
    for (const quote of normalizedQuotes) {
      const parsed = parseModelIdentifier(quote.model_id);
      if (!parsed || !parsed.name || parsed.isAlias || parsed.variant) continue;
      const list = quotesByName.get(parsed.name) || [];
      list.push(quote);
      quotesByName.set(parsed.name, list);
    }
    for (const model of models) {
      if (matchedIds.has(model.id)) continue;
      for (const localId of [model.upstream_model_id, model.id].filter(Boolean)) {
        const local = parseModelIdentifier(localId);
        if (!local || !local.name || local.isAlias || local.variant) continue;
        const candidates = quotesByName.get(local.name);
        if (!candidates || !candidates.length) continue;
        if (!candidates.every(candidate => sameQuotePrice(candidate, candidates[0]))) continue;
        matchedIds.add(model.id);
        rows.push({ ...candidates[0], model_id: model.id });
        break;
      }
    }
  }
  return rows;
}

function removeStaleQuoteRows(quoteCount, fetchedAt, now = Date.now(), maximumAgeDays = 14) {
  const checkedAt = new Date(fetchedAt).getTime();
  return quoteCount === 0 && Number.isFinite(checkedAt) && now - checkedAt > maximumAgeDays * 86400000;
}

function shouldRetryPriceSource(status, lastCheckedAt, now = Date.now()) {
  if (status === 'not_configured') return true;
  const checkedAt = new Date(lastCheckedAt).getTime();
  if (!Number.isFinite(checkedAt)) return true;
  if (status === 'error') return now - checkedAt >= PRICE_SYNC_RETRY_MS;
  if (status === 'ok' || status === 'no_matches') return now - checkedAt >= PRICE_SYNC_INTERVAL_MS;
  return true;
}

async function fetchJson(url, { headers = {}, allowProviderPrivateOrigins = false } = {}) {
  const options = { allowPrivate: false, resolveDNS: true };
  if (allowProviderPrivateOrigins && typeof require === 'function' && typeof providerPrivateOrigins === 'function') {
    try { await require('./provider-private-origins-store').getProviderPrivateOrigins(); } catch (_) {}
    const origins = providerPrivateOrigins();
    if (origins.length) options.allowedPrivateOrigins = origins;
  }
  const checked = await validateUrl(url, options);
  if (!checked.ok) throw new Error(checked.error || '价格源 URL 无效');
  const response = await proxyPool.pinnedFetchValidated(checked, { signal: AbortSignal.timeout(20000), redirect: 'error', headers: { Accept: 'application/json', ...headers } });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function normalizePluginQuotes(rawQuotes) {
  const list = Array.isArray(rawQuotes) ? rawQuotes : (Array.isArray(rawQuotes?.quotes) ? rawQuotes.quotes : null);
  if (!list) return null;
  const quotes = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const modelId = String(item.model_id || item.id || item.model || '').trim();
    const currency = String(item.currency || 'USD').trim().toUpperCase();
    const unit = String(item.unit || 'per_million_tokens').trim().toLowerCase();
    const input = normalizePerMillion(item.input ?? item.prompt ?? item.input_price, unit);
    const output = normalizePerMillion(item.output ?? item.completion ?? item.output_price, unit);
    const cachedRaw = item.cached_input ?? item.cache_read ?? item.cached_input_price;
    const cachedInput = cachedRaw == null ? null : normalizePerMillion(cachedRaw, unit);
    const imageRaw = item.image_input ?? item.image_input_price;
    const imageInput = imageRaw == null ? null : normalizePerMillion(imageRaw, unit);
    if ((cachedRaw != null && cachedInput == null) || (imageRaw != null && imageInput == null)) continue;
    if (!modelId || input == null || output == null || !CURRENCY_CODES.has(currency)) continue;
    quotes.push({
      source: 'plugin',
      model_id: modelId,
      upstream_model_id: String(item.upstream_model_id || modelId).trim(),
      currency,
      unit,
      input,
      output,
      cached_input: cachedInput,
      image_input: imageInput,
    });
  }
  return quotes;
}

async function applyPriceOverrides(provider, quote, model) {
  let overrides = [];
  try {
    const ext = require('./provider-extension-registry');
    const selected = ext.getForProvider('priceOverrides', provider);
    overrides = selected ? [selected] : ext.listForProvider('priceOverrides', provider);
  } catch (_) { return quote; }
  if (!overrides.length) return quote;
  let current = { ...quote };
  for (const override of overrides) {
    try {
      const next = await override.apply(current, { provider, model });
      if (next && typeof next === 'object' && !Array.isArray(next)) current = { ...current, ...next };
    } catch (error) {
      Logger.warn(`[价格覆盖] ${override.name} 失败: ${error.message}`);
    }
  }
  return current;
}

async function fetchPluginSourceQuotes(source, parser, models) {
  const provider = { ...source.provider };
  try {
    if (String(provider.key_mode || 'fixed').toLowerCase() !== 'fixed') {
      const fresh = await require('../key-refresher').ensureFreshKey(provider);
      if (fresh) provider.api_key = fresh;
    }
  } catch (_) { /* 动态密钥失败时沿用已存 Key */ }
  let raw;
  try {
    raw = await parser.parse(provider, { signal: AbortSignal.timeout(20000) });
  } catch (err) {
    return { quotes: [], status: 'error', error: redactUrlSecrets(err.message || err).slice(0, 500) };
  }
  const normalized = normalizePluginQuotes(raw);
  if (!normalized) return { quotes: [], status: 'error', error: `插件价格解析方式 ${parser.name} 返回值无效` };
  const quoteModels = models.filter(model => String(model.provider_id) === String(source.provider_id));
  const quotes = [];
  for (const quote of normalized) {
    for (const model of quoteModels) {
      if (!quoteMatchesModel(quote.model_id, model)) continue;
      const overridden = await applyPriceOverrides(provider, quote, model);
      quotes.push({ ...overridden, source: source.id, model_id: model.id });
      break;
    }
  }
  return { quotes, status: quotes.length ? 'ok' : 'no_matches', error: quotes.length ? null : '价格源有数据，但没有报价匹配已启用模型 ID' };
}

function quoteRowToAliasQuote(alias, row) {
  if (!row) return null;
  const currency = String(row.currency || '').trim().toUpperCase();
  if (!CURRENCY_CODES.has(currency)) return null;
  if (row.pricing_mode === 'fixed') {
    return buildFixedQuote(ALIAS_SOURCE_ID, alias.model_id, row.fixed_unit, Number(row.fixed_price), {
      currency,
      upstreamModelId: row.upstream_model_id || alias.reference_model_id || alias.model_id,
    });
  }
  const input = nonNegativeNumber(row.input_price);
  const output = nonNegativeNumber(row.output_price);
  const cachedInput = row.cached_input_price == null ? null : nonNegativeNumber(row.cached_input_price);
  const imageInput = row.image_input_price == null ? null : nonNegativeNumber(row.image_input_price);
  if (input == null || output == null || (row.cached_input_price != null && cachedInput == null)
    || (row.image_input_price != null && imageInput == null)) return null;
  return {
    source: ALIAS_SOURCE_ID,
    model_id: alias.model_id,
    upstream_model_id: row.upstream_model_id || alias.reference_model_id || alias.model_id,
    currency,
    unit: row.unit || 'per_million_tokens',
    input,
    output,
    cached_input: cachedInput,
    image_input: imageInput,
  };
}

async function findAliasReferenceRow(db, alias, modelsById) {
  const referenceId = String(alias.reference_model_id || '').trim();
  const referenceSource = String(alias.reference_source || '').trim();
  if (!referenceId) return null;
  if (!referenceSource && modelsById.has(referenceId)) {
    const result = await db.query(`SELECT q.source,q.provider_id,q.upstream_model_id,q.currency,q.unit,q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at
      FROM billing_rate_quotes q
      LEFT JOIN providers p ON p.id=q.provider_id
      LEFT JOIN billing_rate_source_status s ON s.source=q.source
      WHERE q.model_id=$1 AND q.source <> $2 AND q.fetched_at >= NOW()-INTERVAL '14 days'
        AND (q.provider_id IS NULL OR (p.enabled=TRUE AND (COALESCE(p.billing_rates_url,'') <> '' OR COALESCE(p.billing_rates_parser,'') <> '')))
        AND COALESCE(s.status,'ok') NOT IN ('error','not_configured')
      ORDER BY (q.provider_id IS NULL) ASC,
        CASE q.source WHEN 'openrouter' THEN 1 WHEN 'models_dev' THEN 2 ELSE 0 END ASC,
        q.fetched_at DESC LIMIT 1`, [referenceId, ALIAS_SOURCE_ID]);
    return result.rows[0] || null;
  }
  if (!referenceSource) return null;
  const result = await db.query(`SELECT q.source,q.provider_id,q.upstream_model_id,q.currency,q.unit,q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at
    FROM billing_rate_quotes q
    LEFT JOIN providers p ON p.id=q.provider_id
    LEFT JOIN billing_rate_source_status s ON s.source=q.source
    WHERE q.source=$1 AND q.source <> $2 AND (q.upstream_model_id=$3 OR q.model_id=$3)
      AND q.fetched_at >= NOW()-INTERVAL '14 days'
      AND (q.provider_id IS NULL OR (p.enabled=TRUE AND (COALESCE(p.billing_rates_url,'') <> '' OR COALESCE(p.billing_rates_parser,'') <> '')))
      AND COALESCE(s.status,'ok') NOT IN ('error','not_configured')
    ORDER BY q.fetched_at DESC LIMIT 1`, [referenceSource, ALIAS_SOURCE_ID, referenceId]);
  return result.rows[0] || null;
}

function buildAliasFixedQuote(alias) {
  const currency = String(alias.currency || 'USD').trim().toUpperCase();
  if (!CURRENCY_CODES.has(currency)) return null;
  if (alias.pricing_mode === 'fixed') {
    const fixedPrice = nonNegativeNumber(alias.fixed_price);
    if (fixedPrice == null || !FIXED_UNITS.has(String(alias.fixed_unit || ''))) return null;
    return buildFixedQuote(ALIAS_SOURCE_ID, alias.model_id, alias.fixed_unit, fixedPrice, {
      currency,
      upstreamModelId: `alias:${alias.reference_model_id || alias.model_id}`,
    });
  }
  const unit = normalizeUnit(alias.unit);
  const input = normalizePerMillion(alias.input_price, unit);
  const output = normalizePerMillion(alias.output_price, unit);
  const cachedRaw = alias.cached_input_price;
  const cachedInput = cachedRaw == null ? null : normalizePerMillion(cachedRaw, unit);
  const imageRaw = alias.image_input_price;
  const imageInput = imageRaw == null ? null : normalizePerMillion(imageRaw, unit);
  if (input == null || output == null || (cachedRaw != null && cachedInput == null) || (imageRaw != null && imageInput == null)) return null;
  return {
    source: ALIAS_SOURCE_ID,
    model_id: alias.model_id,
    upstream_model_id: `alias:${alias.reference_model_id || alias.model_id}`,
    currency,
    unit,
    input,
    output,
    cached_input: cachedInput,
    image_input: imageInput,
  };
}

async function fetchAliasQuotes(db, models) {
  const aliasesResult = await db.query(`SELECT a.* FROM billing_rate_model_aliases a
    JOIN models m ON m.id=a.model_id
    WHERE a.enabled=TRUE AND m.enabled=TRUE ORDER BY a.model_id`);
  const modelsById = new Map(models.map(model => [String(model.id), model]));
  const quotes = [];
  const unresolved = [];
  for (const alias of aliasesResult.rows) {
    const quote = alias.mode === 'fixed'
      ? buildAliasFixedQuote(alias)
      : quoteRowToAliasQuote(alias, await findAliasReferenceRow(db, alias, modelsById));
    if (quote) quotes.push(quote);
    else unresolved.push(alias.model_id);
  }
  const status = quotes.length ? 'ok' : 'no_matches';
  const error = unresolved.length
    ? `以下价格映射未能解析：${unresolved.slice(0, 8).join('、')}${unresolved.length > 8 ? ' 等 ' + unresolved.length + ' 个' : ''}`
    : null;
  return { quotes, status, error };
}

async function fetchSourceQuotes(source, settings, models) {
  let entries = [];
  let status = 'ok';
  let error = null;
  try {
    if (source.provider_id) {
      const parserName = String(source.provider.billing_rates_parser || '').trim().toLowerCase();
      if (parserName) {
        let parser = null;
        try { parser = require('./provider-extension-registry').getBillingRateParser(parserName); } catch (_) { parser = null; }
        if (!parser) return { quotes: [], status: 'error', error: `价格目录解析方式 ${parserName} 未注册（对应插件可能未启用）` };
        return await fetchPluginSourceQuotes(source, parser, models);
      }
      const url = String(source.provider.billing_rates_url || '').trim();
      if (!url) return { quotes: [], status: 'not_configured', error: null };
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('价格源 URL 协议无效');
      if (parsed.username || parsed.password || parsed.search) throw new Error('价格源凭据必须配置在认证字段中，URL 不得包含用户信息或查询参数');
      const apiKey = normalizeProviderKeyEntries(source.provider).find(entry => entry.enabled !== false)?.key || '';
      const headers = apiKey ? { Authorization: 'Bearer ' + apiKey, 'X-API-Key': apiKey } : {};
      try {
        entries = parseJsonPayload(await fetchJson(parsed.toString(), { headers, allowProviderPrivateOrigins: true }));
      } finally {
        for (const name of Object.keys(headers)) headers[name] = '';
      }
      if (!entries.length) throw new Error('价格源未返回可识别的模型数组');
    } else if (source.id === 'openrouter') {
      entries = parseJsonPayload(await fetchJson(OPENROUTER_MODELS_URL));
      if (!entries.length) throw new Error('OpenRouter 未返回模型列表');
    } else if (source.id === 'litellm') {
      entries = normalizeLitellmPayload(await fetchJson(LITELLM_PRICING_URL));
      if (!entries.length) throw new Error('LiteLLM 未返回可识别的模型价格');
    } else if (source.id === 'vercel') {
      entries = normalizeVercelGatewayPayload(await fetchJson(VERCEL_GATEWAY_MODELS_URL));
      if (!entries.length) throw new Error('Vercel AI Gateway 未返回可识别的模型价格');
    } else {
      const index = await fetchProvidersIndex();
      entries = mapModelsDevModels(models, index);
    }
  } catch (err) {
    status = 'error';
    error = redactUrlSecrets(err.message || err).slice(0, 500);
  }
  if (status !== 'ok') return { quotes: [], status, error };

  const quoteModels = source.provider_id ? models.filter(model => String(model.provider_id) === String(source.provider_id)) : models;
  const quotes = [];
  if (source.id === 'models_dev') {
    for (const entry of entries) {
      const quote = normalizeModelsDevQuote(entry.metadata, entry.model.upstream_model_id || entry.model.id);
      if (quote) quotes.push({ ...quote, model_id: entry.model.id });
    }
  } else quotes.push(...quoteRowsFromPayload(source.id, entries, quoteModels, { allowBasenameFallback: Boolean(source.provider_id) }));
  return { quotes, status: quotes.length ? 'ok' : 'no_matches', error: quotes.length ? null : '价格源有数据，但没有报价匹配已启用模型 ID' };
}

async function getExchangeRates(db = pool, requiredCurrencies = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD']) {
  const latest = await db.query(`SELECT DISTINCT ON (currency) currency,cny_per_unit,fetched_at FROM billing_rate_exchange_rates WHERE fetched_at > NOW()-INTERVAL '48 hours' ORDER BY currency,fetched_at DESC`);
  const rates = new Map([['CNY', { rate: 1, fetchedAt: null }]]);
  for (const row of latest.rows) {
    const rate = Number(row.cny_per_unit);
    if (Number.isFinite(rate) && rate > 0) rates.set(row.currency, { rate, fetchedAt: row.fetched_at });
  }
  if (!requiredCurrencies.length || requiredCurrencies.every(currency => rates.has(currency))) return rates;
  try {
    const data = await fetchJson('https://open.er-api.com/v6/latest/CNY');
    const baseRates = data?.rates || {};
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      if (data?.result !== 'success' || data?.base_code !== 'CNY') throw new Error('汇率源响应无效');
      for (const currency of requiredCurrencies) {
        const cnyPerUnit = Number(baseRates[currency]) > 0 ? 1 / Number(baseRates[currency]) : null;
        if (!cnyPerUnit) continue;
        await client.query(`INSERT INTO billing_rate_exchange_rates(currency,cny_per_unit,source,fetched_at) VALUES($1,$2,'open.er-api.com',NOW())`, [currency, cnyPerUnit]);
        rates.set(currency, { rate: cnyPerUnit, fetchedAt: new Date().toISOString() });
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; }
    finally { client.release(); }
  } catch (err) { Logger.warn('[自动倍率] 汇率同步失败: ' + err.message); }
  return rates;
}

async function saveQuotes(db, source, result) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (result.status === 'ok' || result.status === 'no_matches' || result.status === 'not_configured') {
      await client.query('DELETE FROM billing_rate_quotes WHERE source=$1 AND provider_id IS NOT DISTINCT FROM $2', [source.id, source.provider_id || null]);
    }
    for (const quote of result.quotes) {
      await client.query(`INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,pricing_mode,fixed_unit,fixed_price,fetched_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())`, [quote.model_id, source.id, source.provider_id || null, quote.upstream_model_id || quote.model_id, quote.currency, quote.unit, quote.input, quote.output, quote.cached_input, quote.image_input, quote.pricing_mode || 'token', quote.fixed_unit || null, quote.fixed_price ?? null]);
    }
    await client.query(`INSERT INTO billing_rate_source_status(source,status,error,last_checked_at,last_attempt_at,quote_count)
      VALUES($1::varchar,$2::varchar,$3,CASE WHEN $2::varchar='error' THEN (SELECT last_checked_at FROM billing_rate_source_status WHERE source=$1::varchar) ELSE NOW() END,NOW(),$4)
      ON CONFLICT(source) DO UPDATE SET status=EXCLUDED.status,error=EXCLUDED.error,
        last_checked_at=CASE WHEN EXCLUDED.status='error' THEN billing_rate_source_status.last_checked_at ELSE EXCLUDED.last_checked_at END,
        last_attempt_at=NOW(),quote_count=EXCLUDED.quote_count`, [source.id, result.status, result.error, result.quotes.length]);
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; }
  finally { client.release(); }
}

async function clearProviderPriceSource(db, providerId) {
  const id = String(providerId || '').trim();
  if (!id) return;
  const source = 'p:' + id;
  await db.query('DELETE FROM billing_rate_quotes WHERE source=$1', [source]);
  await db.query('DELETE FROM billing_rate_source_status WHERE source=$1', [source]);
}

async function syncPriceQuotes(db = pool, dependencies = {}) {
  const lockClient = await db.connect();
  let locked = false;
  try {
    const lockResult = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [PRICE_SYNC_LOCK_ID]);
    locked = lockResult.rows[0]?.locked === true;
    if (!locked) return { skipped: 'locked' };
    return await syncPriceQuotesWithLock(db, dependencies);
  } finally {
    if (locked) await lockClient.query('SELECT pg_advisory_unlock($1)', [PRICE_SYNC_LOCK_ID]).catch(() => {});
    lockClient.release();
  }
}

async function syncPriceQuotesWithLock(db, { fetchSource = fetchSourceQuotes, forceSources = [], skipSources = [], onlySources = null } = {}) {
  const settings = await readSettings(db);
  await ensureBillingRatesSchema(db);
  const result = await db.query(`SELECT m.id,m.name,m.provider AS provider_id,m.upstream_model_id,m.model_multiplier,m.cache_multiplier,COALESCE(p.name,'') AS provider_name,COALESCE(p.models_dev_provider_id,'') AS models_dev_provider_id FROM models m LEFT JOIN providers p ON p.id=m.provider WHERE m.enabled=TRUE ORDER BY m.id`);
  const models = result.rows;
  const quotes = [];
  let refreshHadError = false;
  const updatedSources = [];
  const providersResult = await db.query("SELECT id,name,billing_rates_url,api_key,api_keys,api_key_select_mode,billing_rates_parser,key_mode FROM providers WHERE enabled=TRUE AND (billing_rates_url <> '' OR COALESCE(billing_rates_parser,'') <> '') ORDER BY id");
  const providerSources = providersResult.rows.map(provider => ({ id: 'p:' + provider.id, provider_id: provider.id, label: provider.name, provider }));
  const sources = [
    ...providerSources,
    ...PRICE_SOURCES.filter(source => source.id !== ALIAS_SOURCE_ID),
    ALIAS_SOURCE,
  ];
  for (const source of sources) {
    if (onlySources && !onlySources.includes(source.id) && !(source.provider_id && onlySources.includes('provider'))) continue;
    if (skipSources.includes(source.id)) continue;
    const isAlias = source.id === ALIAS_SOURCE_ID;
    if (!isAlias) {
      const sourceState = await db.query('SELECT status,last_checked_at,last_attempt_at FROM billing_rate_source_status WHERE source=$1', [source.id]);
      const previous = sourceState.rows[0];
      if (!forceSources.includes(source.id) && previous && previous.status !== 'not_configured'
          && !shouldRetryPriceSource(previous.status, previous.last_attempt_at || previous.last_checked_at)) continue;
    }
    const sourceModels = source.provider_id ? models.filter(model => String(model.provider_id) === String(source.provider_id)) : models;
    const result = isAlias
      ? await fetchAliasQuotes(db, sourceModels)
      : await fetchSource(source, settings, sourceModels);
    await saveQuotes(db, source, result);
    updatedSources.push(source.id);
    if (result.status === 'error') refreshHadError = true;
    quotes.push(...result.quotes);
  }
  await db.query(`DELETE FROM billing_rate_quotes q USING providers p
      WHERE q.provider_id=p.id AND (p.enabled=FALSE OR (COALESCE(p.billing_rates_url,'')='' AND COALESCE(p.billing_rates_parser,'')=''))`);
  const rates = await getExchangeRates(db, requiredCurrenciesFromQuotes(quotes));
  if (!refreshHadError) await writeSetting(db, 'billing_rates_last_price_sync_at', new Date().toISOString());
  return { modelCount: models.length, updatedSources, rates: Object.fromEntries([...rates].map(([currency, value]) => [currency, value.rate])) };
}

async function refreshConfiguredPriceSources(db = pool, dependencies = {}) {
  await ensureBillingRatesSchema(db);
  const providers = await db.query("SELECT id FROM providers WHERE enabled=TRUE AND (billing_rates_url <> '' OR COALESCE(billing_rates_parser,'') <> '') AND ($1::text IS NULL OR id=$1) ORDER BY id", [dependencies.providerId || null]);
  const forceSources = providers.rows.map(row => 'p:' + row.id);
  if (forceSources.length === 0) return { modelCount: 0, updatedSources: [], rates: {}, multipliersUpdated: false, failedSources: [] };
  const result = await syncPriceQuotes(db, { ...dependencies, forceSources, onlySources: ['provider'] });
  if (result.skipped === 'locked') return result;
  const statuses = await db.query(`SELECT source,status,error FROM billing_rate_source_status
      WHERE source = ANY($1::varchar[]) ORDER BY source`, [forceSources]);
  return {
    ...result,
    multipliersUpdated: false,
    failedSources: statuses.rows.filter(source => source.status === 'error'),
  };
}

async function refreshModelAliases(db = pool) {
  await ensureBillingRatesSchema(db);
  const result = await syncPriceQuotes(db, { forceSources: [ALIAS_SOURCE_ID], onlySources: [ALIAS_SOURCE_ID] });
  if (result.skipped === 'locked') return result;
  const status = await db.query('SELECT source,status,error FROM billing_rate_source_status WHERE source=$1', [ALIAS_SOURCE_ID]);
  return {
    ...result,
    failedSources: status.rows.filter(source => source.status === 'error'),
  };
}

function selectQuote(quotes, rates, sourceStatuses = new Map()) {
  const orderedQuotes = [
    ...quotes.filter(item => item.source === ALIAS_SOURCE_ID),
    ...quotes.filter(item => item.provider_id && item.source !== ALIAS_SOURCE_ID).sort((left, right) => String(left.source).localeCompare(String(right.source))),
    ...PRICE_SOURCES.filter(source => source.id !== ALIAS_SOURCE_ID).flatMap(source => quotes.filter(item => item.source === source.id)),
  ];
  for (const quote of orderedQuotes) {
    const sourceConfig = PRICE_SOURCES.find(item => item.id === quote.source);
    const source = { id: quote.source, label: sourceConfig?.label || quote.source };
    const sourceStatus = sourceStatuses.get(source.id);
    if (sourceStatus === 'error' || sourceStatus === 'not_configured') continue;
    if (!quote.fetched_at || !Number.isFinite(new Date(quote.fetched_at).getTime())
        || Date.now() < new Date(quote.fetched_at).getTime()
        || Date.now() - new Date(quote.fetched_at).getTime() > 14 * 86400000) continue;
    const rate = rates.get(String(quote.currency || '').toUpperCase())?.rate;
    if (!Number.isFinite(rate) || rate <= 0) continue;
    if (quote.pricing_mode === 'fixed') {
      const fixedPrice = Number(quote.fixed_price);
      if (!FIXED_UNITS.has(String(quote.fixed_unit || '')) || !Number.isFinite(fixedPrice) || fixedPrice < 0) continue;
      return { quote, rate, source, pricingMode: 'fixed' };
    }
    if (Number.isFinite(Number(quote.input_price)) && Number(quote.input_price) >= 0
        && Number.isFinite(Number(quote.output_price)) && Number(quote.output_price) >= 0
        && (quote.cached_input_price == null || (Number.isFinite(Number(quote.cached_input_price)) && Number(quote.cached_input_price) >= 0))
        && (quote.image_input_price == null || (Number.isFinite(Number(quote.image_input_price)) && Number(quote.image_input_price) >= 0))) return { quote, rate, source, pricingMode: 'token' };
  }
  return null;
}

function calculateTargetMultiplier(upstreamCostCny, weightedTokens) {
  const cost = Number(upstreamCostCny);
  const tokens = Number(weightedTokens);
  if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(tokens) || tokens <= 0) return null;
  const target = cost / tokens * 1_000_000;
  return Number.isFinite(target) && target <= 10000 ? target : null;
}

function modelSeedBasename(model) {
  return parseModelIdentifier(model.upstream_model_id || model.name || model.id)?.name
    || canonicalModelName(model.name || model.id);
}

function medianNumber(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function calculateModelTargets(db, settings, { modelIds = null } = {}) {
  const filterByIds = Array.isArray(modelIds);
  const wantedIds = filterByIds ? new Set(modelIds.map(String)) : null;
  // 同类用量样本需要覆盖全部启用模型，modelIds 仅在最后过滤输出目标，避免排除有量的同类参照模型。
  const modelsResult = await db.query("SELECT m.id,m.name,m.alias,m.series,m.icon_url,m.provider AS provider_id,p.name AS provider_name,p.base_url AS provider_base_url,m.upstream_model_id,m.model_multiplier,m.cache_multiplier,m.image_ratio,m.billing_mode,m.model_price,m.fixed_billing_unit,m.automatic_billing_rates_enabled,m.automatic_billing_rates_managed FROM models m LEFT JOIN providers p ON p.id=m.provider WHERE m.enabled=TRUE ORDER BY m.id");
  let seriesIndex = new Map();
  try {
    const seriesResult = await db.query('SELECT name, icon_url FROM series');
    seriesIndex = buildSeriesIndex(seriesResult.rows || []);
  } catch (_) {}
  const sourceStatusResult = await db.query('SELECT source,status,error,last_checked_at FROM billing_rate_source_status');
  const sourceStatuses = new Map(sourceStatusResult.rows.map(row => [row.source, row.status]));
  const previews = [];
  const usagePeers = [];
  const seedItems = [];
  for (const model of modelsResult.rows) {
    const currentMultiplier = model.model_multiplier == null ? 1 : Number(model.model_multiplier);
    const currentCacheMultiplier = normalizeCacheMultiplier(model.cache_multiplier);
    const modelIdentity = {
      id: model.id,
      name: model.name,
      alias: model.alias || '',
      series: model.series || '',
      icon_url: model.icon_url || '',
      upstream_model_id: model.upstream_model_id || '',
      provider_name: model.provider_name || '',
      provider_base_url: model.provider_base_url || ''
    };
    const seriesIconUrl = resolveModelSeriesIcon(modelIdentity, { seriesIndex });
    const quoteRows = await db.query("SELECT DISTINCT ON (q.source) q.source,q.provider_id,q.upstream_model_id,q.currency,q.unit,q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at FROM billing_rate_quotes q LEFT JOIN providers p ON p.id=q.provider_id WHERE q.model_id=$1 AND q.fetched_at >= NOW()-INTERVAL '14 days' AND ((q.provider_id=$2 AND p.enabled=TRUE AND (COALESCE(p.billing_rates_url,'') <> '' OR COALESCE(p.billing_rates_parser,'') <> '')) OR (q.provider_id IS NULL AND q.source = ANY($3::varchar[]))) ORDER BY q.source,q.fetched_at DESC", [model.id, model.provider_id, PRICE_SOURCES.map(source => source.id)]);
    const exchangeRates = await getExchangeRates(db, requiredCurrenciesFromQuotes(quoteRows.rows));
    const selected = selectQuote(quoteRows.rows, exchangeRates, sourceStatuses);
    const availableQuotes = quoteRows.rows.filter(quote => (quote.provider_id || PRICE_SOURCES.some(source => source.id === quote.source))
      && quote.fetched_at && Number.isFinite(new Date(quote.fetched_at).getTime())
      && Date.now() >= new Date(quote.fetched_at).getTime()
      && Date.now() - new Date(quote.fetched_at).getTime() <= 14 * 86400000)
      .map(quote => {
        const sourceStatus = sourceStatuses.get(quote.source) || 'unknown';
        const exchangeRate = exchangeRates.get(String(quote.currency).toUpperCase());
        const fixed = quote.pricing_mode === 'fixed';
        const completePrices = fixed
          ? FIXED_UNITS.has(String(quote.fixed_unit || '')) && Number.isFinite(Number(quote.fixed_price)) && Number(quote.fixed_price) >= 0
          : quote.input_price != null && quote.output_price != null
            && Number.isFinite(Number(quote.input_price)) && Number(quote.input_price) >= 0
            && Number.isFinite(Number(quote.output_price)) && Number(quote.output_price) >= 0
            && (quote.cached_input_price == null || (Number.isFinite(Number(quote.cached_input_price)) && Number(quote.cached_input_price) >= 0))
            && (quote.image_input_price == null || (Number.isFinite(Number(quote.image_input_price)) && Number(quote.image_input_price) >= 0));
        return {
          source: quote.source,
          source_label: quote.provider_id ? (model.provider_name || '供应商价格') : (PRICE_SOURCES.find(source => source.id === quote.source)?.label || quote.source),
          source_status: sourceStatus,
          eligible_for_fit: sourceStatus !== 'error' && sourceStatus !== 'not_configured'
            && Number.isFinite(exchangeRate?.rate) && exchangeRate.rate > 0 && completePrices,
          pricing_mode: fixed ? 'fixed' : 'token',
          fixed_unit: fixed ? quote.fixed_unit : null,
          fixed_price: fixed ? Number(quote.fixed_price) : null,
          upstream_model_id: quote.upstream_model_id,
          currency: quote.currency,
          unit: quote.unit,
          input_price: Number(quote.input_price),
          output_price: Number(quote.output_price),
          cached_input_price: quote.cached_input_price == null ? null : Number(quote.cached_input_price),
          image_input_price: quote.image_input_price == null ? null : Number(quote.image_input_price),
          fetched_at: quote.fetched_at,
          exchange_rate: exchangeRate?.rate ?? null,
        };
      });
    if (!selected) {
      previews.push({ model_id: model.id, name: model.name, ...modelIdentity, series_icon_url: seriesIconUrl, status: 'missing_price', reason: '没有新鲜且可换算的完整报价', current_multiplier: currentMultiplier, current_cache_multiplier: currentCacheMultiplier, proposed_cache_multiplier: null, quotes: availableQuotes });
      continue;
    }
    const selectedRate = selected.rate;
    if (!Number.isFinite(selectedRate) || selectedRate <= 0) {
      previews.push({ model_id: model.id, name: model.name, ...modelIdentity, series_icon_url: seriesIconUrl, status: 'missing_price', reason: '报价币种缺少有效汇率', current_multiplier: currentMultiplier, current_cache_multiplier: currentCacheMultiplier, proposed_cache_multiplier: null, quotes: availableQuotes });
      continue;
    }
    if (selected.pricingMode === 'fixed') {
      const quote = selected.quote;
      const fixedPrice = Number(quote.fixed_price);
      const fixedPriceCny = fixedPrice * selectedRate;
      previews.push({
        model_id: model.id,
        name: model.name,
        ...modelIdentity,
        series_icon_url: seriesIconUrl,
        status: 'ready',
        pricing_mode: 'fixed',
        source: selected.source.id,
        source_label: selected.quote.provider_id ? (model.provider_name || '供应商价格') : selected.source.label,
        quotes: availableQuotes.map(availableQuote => ({
          ...availableQuote,
          exchange_rate: exchangeRates.get(String(availableQuote.currency).toUpperCase())?.rate ?? null,
          exchange_rate_fetched_at: exchangeRates.get(String(availableQuote.currency).toUpperCase())?.fetchedAt ?? null,
        })),
        quote_currency: quote.currency,
        exchange_rate: selectedRate,
        quote_fetched_at: quote.fetched_at,
        fixed_unit: quote.fixed_unit,
        fixed_price: fixedPrice,
        fixed_price_cny: fixedPriceCny,
        window_days: null,
        usage: null,
        current_multiplier: currentMultiplier,
        current_cache_multiplier: currentCacheMultiplier,
        current_billing_mode: model.billing_mode || 'ratio',
        current_model_price: Number(model.model_price) || 0,
        current_fixed_billing_unit: model.fixed_billing_unit || '',
        proposed_multiplier: currentMultiplier,
        proposed_cache_multiplier: currentCacheMultiplier,
        target_multiplier: currentMultiplier,
        initial_multiplier: model.automatic_billing_rates_managed !== true,
        change_percent: 0,
        zero_multiplier_requires_confirmation: false,
      });
      continue;
    }
    const windowDays = settings.billing_rates_window_days;
    const usageResult = await db.query(`SELECT COALESCE(SUM(prompt_tokens),0)::numeric AS prompt_tokens,COALESCE(SUM(completion_tokens),0)::numeric AS completion_tokens,COALESCE(SUM(cached_tokens),0)::numeric AS cached_tokens,COALESCE(SUM(image_tokens),0)::numeric AS image_tokens,COALESCE(SUM(weighted_tokens),0)::numeric AS weighted_tokens FROM usage_records WHERE model_id=$1 AND created_at >= NOW()-($2::int*INTERVAL '1 day') AND COALESCE(request_type,'') <> 'model_test' AND COALESCE(weighted_tokens,0) > 0`, [model.id, windowDays]);
    const usage = usageResult.rows[0];
    const prompt = Number(usage.prompt_tokens) || 0;
    const completion = Number(usage.completion_tokens) || 0;
    const cached = Math.min(Number(usage.cached_tokens) || 0, prompt);
    const images = Math.min(Number(usage.image_tokens) || 0, prompt);
    const uncachedInput = Math.max(prompt - cached, 0);
    const uncachedImages = Math.min(images, uncachedInput);
    const normalInput = Math.max(uncachedInput - uncachedImages, 0);
    const quote = selected.quote;
    const inputPrice = Number(quote.input_price);
    const outputPrice = Number(quote.output_price);
    const inputPriceCny = inputPrice * selectedRate;
    const outputPriceCny = outputPrice * selectedRate;
    const cachedPriceCny = (quote.cached_input_price == null ? inputPrice : Number(quote.cached_input_price)) * selectedRate;
    const imagePriceCny = (quote.image_input_price == null ? inputPrice : Number(quote.image_input_price)) * selectedRate;
    const imagesHavePrice = quote.image_input_price != null;
    const upstreamCostCny = (
      normalInput * inputPriceCny + cached * cachedPriceCny + uncachedImages * imagePriceCny + completion * outputPriceCny
    ) / 1_000_000;
    const weightedTokens = Number(usage.weighted_tokens) || 0;
    const targetFromUsage = calculateTargetMultiplier(upstreamCostCny, weightedTokens);
    if (weightedTokens <= 0 && prompt + completion > 0) {
      previews.push({ model_id: model.id, name: model.name, ...modelIdentity, series_icon_url: seriesIconUrl, status: 'missing_usage', reason: '窗口内没有可用加权用量', current_multiplier: currentMultiplier, current_cache_multiplier: currentCacheMultiplier, proposed_cache_multiplier: null });
      continue;
    }
    const current = currentMultiplier;
    const isInitial = model.automatic_billing_rates_managed !== true;
    const proposedCacheMultiplier = calculateCacheMultiplier(quote);
    const maxChange = settings.billing_rates_max_change_percent / 100;
    const applyChangeCap = value => isInitial ? value : current === 0 ? 0 : (value > current
      ? Math.min(value, current * (1 + maxChange))
      : Math.max(value, current * (1 - maxChange)));
    let target = null;
    let estimate = 'usage';
    if (weightedTokens > 0) {
      target = targetFromUsage;
      if (target != null && inputPriceCny + outputPriceCny > 0) {
        usagePeers.push({ model_id: model.id, basename: modelSeedBasename(model), target, basis: inputPriceCny + outputPriceCny });
      }
    } else {
      estimate = 'seed_pending';
    }
    if (weightedTokens > 0 && (target == null || !Number.isFinite(target) || target < 0 || target > 10000)) { previews.push({ model_id: model.id, name: model.name, ...modelIdentity, series_icon_url: seriesIconUrl, status: 'missing_usage', reason: '窗口内没有可用加权用量', current_multiplier: currentMultiplier, current_cache_multiplier: currentCacheMultiplier, proposed_cache_multiplier: null }); continue; }
    const applied = weightedTokens > 0 ? applyChangeCap(target) : current;
    const item = {
      model_id: model.id,
      name: model.name,
      ...modelIdentity,
      series_icon_url: seriesIconUrl,
      status: 'ready',
      source: selected.source.id,
      source_label: selected.quote.provider_id ? (model.provider_name || '供应商价格') : selected.source.label,
      quotes: availableQuotes.map(availableQuote => ({
        ...availableQuote,
        exchange_rate: exchangeRates.get(availableQuote.currency)?.rate ?? null,
        exchange_rate_fetched_at: exchangeRates.get(availableQuote.currency)?.fetchedAt ?? null,
      })),
      image_price_fallback: !imagesHavePrice,
      quote_currency: quote.currency,
      exchange_rate: selectedRate,
      quote_fetched_at: quote.fetched_at,
      input_price_cny_per_million: inputPriceCny,
      output_price_cny_per_million: outputPriceCny,
      cached_input_price_cny_per_million: cachedPriceCny,
      image_input_price_cny_per_million: imagePriceCny,
      window_days: windowDays,
      usage: { prompt_tokens: prompt, completion_tokens: completion, cached_tokens: cached, image_tokens: images, weighted_tokens: weightedTokens },
      image_tokens_missing: images === 0 && prompt > cached,
      upstream_cost_cny: upstreamCostCny,
      estimate,
      current_multiplier: current,
      current_cache_multiplier: currentCacheMultiplier,
      initial_multiplier: isInitial,
      target_multiplier: target,
      proposed_multiplier: applied,
      proposed_cache_multiplier: proposedCacheMultiplier,
      change_percent: current === 0 ? null : (applied / current - 1) * 100,
      zero_multiplier_requires_confirmation: current === 0,
      seed_peer_count: 0,
    };
    previews.push(item);
    if (weightedTokens <= 0) {
      seedItems.push({ item, basename: modelSeedBasename(model), basis: inputPriceCny + outputPriceCny, inputPriceCny, cachedPriceCny, outputPriceCny, current, applyChangeCap });
    }
  }
  // 无用量种子优先参考同型号有量模型的用量拟合目标（中位数抗离群，按报价水平缩放）；
  // 无同类样本时退回体现缓存折价的默认配比，不再按 50% 全价输出估算。
  for (const seed of seedItems) {
    let target;
    let estimate;
    let peerCount = 0;
    if (seed.basis === 0) {
      target = 0;
      estimate = 'free_quote_initial';
    } else {
      const scaledPeers = usagePeers
        .filter(peer => peer.basename === seed.basename && peer.target > 0)
        .map(peer => peer.target * (seed.basis / peer.basis))
        .filter(value => Number.isFinite(value) && value >= 0);
      const peerMedian = medianNumber(scaledPeers);
      if (peerMedian != null) {
        target = peerMedian;
        estimate = 'peer_usage_initial';
        peerCount = scaledPeers.length;
      } else {
        target = 0.5 * seed.inputPriceCny + 0.4 * seed.cachedPriceCny + 0.1 * seed.outputPriceCny;
        estimate = 'cache_mix_initial';
      }
    }
    const applied = seed.applyChangeCap(target);
    seed.item.estimate = estimate;
    seed.item.target_multiplier = target;
    seed.item.proposed_multiplier = applied;
    seed.item.change_percent = seed.current === 0 ? null : (applied / seed.current - 1) * 100;
    seed.item.seed_peer_count = peerCount;
  }
  return wantedIds ? previews.filter(item => wantedIds.has(String(item.model_id))) : previews;
}

async function calculateStableModelTargets(db, settings) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await getPreviewInputFingerprint(db, settings);
    const models = await calculateModelTargets(db, settings);
    if (await getPreviewInputFingerprint(db, settings) === before) return { models, inputFingerprint: before };
  }
  throw new Error('预览计算期间价格、汇率或倍率配置持续变化，请稍后重试');
}

async function buildPreview(db = pool) {
  const lockClient = await db.connect();
  let priceSyncLocked = false;
  try {
    const lockResult = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [PRICE_SYNC_LOCK_ID]);
    priceSyncLocked = lockResult.rows[0]?.locked === true;
    if (!priceSyncLocked) throw new Error('价格同步正在运行，请稍后重新生成预览');
    return await buildPreviewWithPriceSyncLock(db);
  } finally {
    if (priceSyncLocked) await lockClient.query('SELECT pg_advisory_unlock($1)', [PRICE_SYNC_LOCK_ID]).catch(() => {});
    lockClient.release();
  }
}

function previewModelChanged(item, current) {
  if (!current || current.automatic === true) return true;
  if (item.pricing_mode === 'fixed') {
    return (current.billingMode || 'ratio') !== (item.current_billing_mode || 'ratio')
      || Number(current.modelPrice || 0) !== Number(item.current_model_price || 0)
      || (current.fixedBillingUnit || '') !== (item.current_fixed_billing_unit || '');
  }
  return current.multiplier !== Number(item.current_multiplier);
}

async function buildPreviewWithPriceSyncLock(db) {
  const settings = await readSettings(db);
  await syncPriceQuotesWithLock(db);
  const { models, inputFingerprint } = await calculateStableModelTargets(db, settings);
  const preview = {
    generated_at: createPreviewId(),
    settings: { window_days: settings.billing_rates_window_days, max_change_percent: settings.billing_rates_max_change_percent },
    input_fingerprint: inputFingerprint,
    models,
  };
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [APPLY_LOCK_ID]);
    const enabled = await client.query("SELECT value FROM settings WHERE key='billing_rates_enabled' FOR UPDATE");
    if (jsonValue(enabled.rows[0]?.value) === true) throw new Error('自动倍率已启用，不能生成会覆盖定时计划的人工预览');
    const currentModels = await client.query('SELECT id,COALESCE(model_multiplier,1) AS model_multiplier,billing_mode,model_price,fixed_billing_unit,automatic_billing_rates_enabled FROM models WHERE enabled=TRUE ORDER BY id');
    const currentById = new Map(currentModels.rows.map(row => [row.id, {
      multiplier: Number(row.model_multiplier),
      automatic: row.automatic_billing_rates_enabled === true,
      billingMode: row.billing_mode || 'ratio',
      modelPrice: Number(row.model_price) || 0,
      fixedBillingUnit: row.fixed_billing_unit || '',
    }]));
    if (preview.models.some(item => item.status === 'ready'
        && previewModelChanged(item, currentById.get(item.model_id)))) {
      throw new Error('生成预览期间模型倍率已修改，请重新生成预览');
    }
    preview.generated_at = createPreviewId();
    await writeSetting(client, 'billing_rates_pending_preview', preview);
    await client.query('COMMIT');
    return preview;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function applyPreview(db, preview, approved) {
  if (!approved) throw new Error('必须确认倍率预览后才能应用');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [APPLY_LOCK_ID]);
    const enabledSetting = await client.query("SELECT value FROM settings WHERE key='billing_rates_enabled' FOR UPDATE");
    if (preview.scheduled === true && jsonValue(enabledSetting.rows[0]?.value) !== true) {
      throw new Error('自动倍率已关闭，本次定时调整已取消');
    }
    const currentPreview = await client.query("SELECT value FROM settings WHERE key='billing_rates_pending_preview' FOR UPDATE");
    if (!currentPreview.rows.length) throw new Error('倍率预览已失效，请重新生成');
    const storedPreview = jsonValue(currentPreview.rows[0].value);
    if (!storedPreview || !Array.isArray(storedPreview.models)) throw new Error('倍率预览格式无效，请重新生成');
    if (storedPreview.generated_at !== preview.generated_at) throw new Error('倍率预览已更新，请检查最新预览');
    if (preview.scheduled !== true && storedPreview.scheduled === true) {
      throw new Error('预览已更新，请重新检查后确认');
    }
    const isScheduled = storedPreview.scheduled === true;
    if (storedPreview.input_fingerprint) {
      const currentSettings = await readSettings(client);
      const currentFingerprint = await getPreviewInputFingerprint(client, currentSettings);
      if (currentFingerprint !== storedPreview.input_fingerprint) {
        throw new Error('价格、汇率或倍率计算设置已在预览后变化，请重新生成预览');
      }
    }
    if (!isScheduled) {
      const ids = storedPreview.models.filter(item => item.status === 'ready').map(item => item.model_id);
      const currentModels = await client.query('SELECT id,COALESCE(model_multiplier,1) AS model_multiplier,billing_mode,model_price,fixed_billing_unit,automatic_billing_rates_enabled FROM models WHERE id = ANY($1::varchar[]) ORDER BY id FOR UPDATE', [ids]);
      const currentById = new Map(currentModels.rows.map(row => [row.id, {
        multiplier: Number(row.model_multiplier),
        automatic: row.automatic_billing_rates_enabled === true,
        billingMode: row.billing_mode || 'ratio',
        modelPrice: Number(row.model_price) || 0,
        fixedBillingUnit: row.fixed_billing_unit || '',
      }]));
      if (storedPreview.models.some(item => item.status === 'ready'
          && previewModelChanged(item, currentById.get(item.model_id)))) {
        throw new Error('模型倍率已在预览后修改，请重新生成预览');
      }
    }
    const preservedZeroMultiplier = isScheduled
      ? storedPreview.models.some(item => item.status === 'ready' && item.zero_multiplier_requires_confirmation)
      : false;
    const retainedModels = isScheduled
      ? storedPreview.models.filter(item => item.status !== 'ready' || item.zero_multiplier_requires_confirmation)
      : [];
    const modelsToApply = isScheduled
      ? storedPreview.models.filter(item => item.status === 'ready' && !item.zero_multiplier_requires_confirmation)
      : storedPreview.models;
    let appliedCount = 0;
    for (const item of modelsToApply) {
      if (item.status !== 'ready') continue;
      if (item.pricing_mode === 'fixed') {
        const fixedPriceCny = Number(item.fixed_price_cny);
        const fixedUnit = String(item.fixed_unit || '');
        if (!Number.isFinite(fixedPriceCny) || fixedPriceCny < 0 || !FIXED_UNITS.has(fixedUnit)) continue;
        const changed = await client.query("UPDATE models SET billing_mode='fixed',model_price=$2,fixed_billing_unit=$3,image_ratio=1,automatic_billing_rates_enabled=TRUE,automatic_billing_rates_managed=TRUE WHERE id=$1", [item.model_id, fixedPriceCny, fixedUnit]);
        if (!changed.rowCount) continue;
        appliedCount += changed.rowCount;
        item.applied_fixed_price_cny = fixedPriceCny;
        item.applied_fixed_unit = fixedUnit;
        const historyDetails = { ...item, quote_error: null };
        await client.query('INSERT INTO billing_rate_multiplier_history(model_id,old_multiplier,target_multiplier,new_multiplier,source,details,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,NOW())', [item.model_id,item.current_multiplier,item.target_multiplier,item.proposed_multiplier,item.source,JSON.stringify(historyDetails)]);
        continue;
      }
      const proposedCacheMultiplier = roundCacheMultiplier(item.proposed_cache_multiplier);
      const changed = await client.query("UPDATE models SET model_multiplier=$2,cache_multiplier=COALESCE($4,cache_multiplier),image_ratio=1,billing_mode='ratio',fixed_billing_unit='',automatic_billing_rates_enabled=TRUE,automatic_billing_rates_managed=TRUE WHERE id=$1 AND COALESCE(model_multiplier,1)=$3", [item.model_id,item.proposed_multiplier,item.current_multiplier,proposedCacheMultiplier]);
      if (!changed.rowCount) continue;
      appliedCount += changed.rowCount;
      item.applied_multiplier = Number(item.proposed_multiplier);
      if (proposedCacheMultiplier != null) item.applied_cache_multiplier = proposedCacheMultiplier;
      const historyDetails = { ...item, quote_error: item.image_tokens_missing ? 'upstream_image_tokens_missing' : null };
      await client.query('INSERT INTO billing_rate_multiplier_history(model_id,old_multiplier,target_multiplier,new_multiplier,source,details,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,NOW())', [item.model_id,item.current_multiplier,item.target_multiplier,item.proposed_multiplier,item.source,JSON.stringify(historyDetails)]);
    }
    if (!isScheduled) {
      await writeSetting(client,'billing_rates_enabled',true);
      await writeSetting(client, 'billing_rates_pending_preview', null);
    }
    await writeSetting(client,'billing_rates_last_run_at',new Date().toISOString());
    if (isScheduled) {
      await writeSetting(client, 'billing_rates_pending_preview', retainedModels.length
        ? {
          ...storedPreview,
          models: retainedModels,
          zero_multiplier_preserved: preservedZeroMultiplier,
          skipped_model_count: retainedModels.filter(item => item.status !== 'ready').length,
        }
        : null);
    }
    await client.query('COMMIT');
    return { applied: appliedCount };
  } catch(err) { await client.query('ROLLBACK').catch(()=>{}); throw err; }
  finally { client.release(); }
}

async function runScheduledUpdate(db = pool, dependencies = {}) {
  const settings = await readSettings(db);
  if (!settings.billing_rates_enabled) return { skipped:'disabled' };
  const last = await db.query("SELECT value FROM settings WHERE key='billing_rates_last_run_at'");
  const lastAt = last.rows[0] ? new Date(jsonValue(last.rows[0].value)).getTime() : 0;
  if (!dependencies.force && Number.isFinite(lastAt) && Date.now()-lastAt < settings.billing_rates_interval_days*86400000) return { skipped:'not_due' };
  const client = await db.connect();
  try {
    const got = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEDULER_LOCK_ID]);
    if (!got.rows[0]?.locked) return { skipped:'locked' };
    try {
      const syncResult = await syncPriceQuotes(db, dependencies);
      if (syncResult.skipped === 'locked') return { skipped: 'price_sync_locked' };
      const { models, inputFingerprint } = await calculateStableModelTargets(db, settings);
      const preview = { generated_at: createPreviewId(), models, scheduled: true,
        settings: { window_days: settings.billing_rates_window_days, max_change_percent: settings.billing_rates_max_change_percent },
        input_fingerprint: inputFingerprint };
      await writeSetting(db, 'billing_rates_pending_preview', preview);
      const result = await applyPreview(db, preview, true);
      return { updated: result.applied };
    } finally { await client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LOCK_ID]); }
  } finally { client.release(); }
}

async function runNewModelsAutomaticBillingRates(db = pool, modelIds = [], dependencies = {}) {
  const uniqueIds = [...new Set((Array.isArray(modelIds) ? modelIds : [modelIds]).map(id => String(id || '').trim()).filter(Boolean))];
  if (!uniqueIds.length) return { updated: 0, skipped: 'no_models' };
  const settings = await readSettings(db);
  if (!settings.billing_rates_enabled) return { updated: 0, skipped: 'disabled' };

  const candidateResult = await db.query(
    `SELECT id, provider FROM models WHERE id = ANY($1::varchar[]) AND enabled=TRUE
       AND automatic_billing_rates_enabled=FALSE AND automatic_billing_rates_managed=FALSE`,
    [uniqueIds]
  );
  const candidates = candidateResult.rows;
  if (!candidates.length) return { updated: 0, skipped: 'no_unmanaged_models' };
  const candidateIds = candidates.map(row => row.id);

  const client = await db.connect();
  let schedulerLocked = false;
  let inTransaction = false;
  try {
    // 与定时全量更新共用一把会话锁：定时任务持锁时本次跳过，新模型由本轮定时更新覆盖。
    const lockResult = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEDULER_LOCK_ID]);
    schedulerLocked = lockResult.rows[0]?.locked === true;
    if (!schedulerLocked) return { updated: 0, skipped: 'locked' };

    const providerIds = [...new Set(candidates.map(row => String(row.provider || '')).filter(Boolean))];
    const providerSourceIds = providerIds.length ? (await db.query(
      `SELECT id FROM providers WHERE id = ANY($1::varchar[]) AND enabled=TRUE
         AND (billing_rates_url <> '' OR COALESCE(billing_rates_parser,'') <> '') ORDER BY id`,
      [providerIds]
    )).rows.map(row => 'p:' + row.id) : [];
    // 强制刷新公共报价与这些新模型所属供应商的价格目录，确保刚插入的模型有本地报价；
    // 其他无关供应商的价格目录不在本次拉取范围内。
    const sourcesToRefresh = [...new Set([...PRICE_SOURCES.map(source => source.id), ...providerSourceIds])];
    try {
      const syncResult = await syncPriceQuotes(db, {
        ...dependencies,
        forceSources: sourcesToRefresh,
        onlySources: sourcesToRefresh,
      });
      if (syncResult.skipped) Logger.info(`[自动倍率] 新模型价格同步跳过 (${syncResult.skipped})，按现有报价计算`);
    } catch (error) {
      Logger.warn(`[自动倍率] 新模型价格同步失败，按现有报价计算: ${error.message}`);
    }

    // 返回值只包含新模型目标（内部同类样本收集覆盖全量启用模型，后续写入仍只针对 candidateIds）。
    const previews = await calculateModelTargets(db, settings, { modelIds: candidateIds });

    await client.query('BEGIN');
    inTransaction = true;
    await client.query('SELECT pg_advisory_xact_lock($1)', [APPLY_LOCK_ID]);
    if (!await isAutomaticBillingRatesEnabled(client)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return { updated: 0, skipped: 'disabled' };
    }
    const lockedRows = await client.query(
      `SELECT id, COALESCE(model_multiplier,1) AS model_multiplier FROM models
       WHERE id = ANY($1::varchar[]) AND enabled=TRUE
         AND automatic_billing_rates_enabled=FALSE AND automatic_billing_rates_managed=FALSE
       ORDER BY id FOR UPDATE`,
      [candidateIds]
    );
    const lockedCurrent = new Map(lockedRows.rows.map(row => [row.id, Number(row.model_multiplier)]));
    let appliedCount = 0;
    const appliedModelIds = [];
    for (const item of previews) {
      if (item.status !== 'ready' || !lockedCurrent.has(item.model_id)) continue;
      const currentMultiplier = lockedCurrent.get(item.model_id);
      if (item.pricing_mode === 'fixed') {
        const fixedPriceCny = Number(item.fixed_price_cny);
        const fixedUnit = String(item.fixed_unit || '');
        if (!Number.isFinite(fixedPriceCny) || fixedPriceCny < 0 || !FIXED_UNITS.has(fixedUnit)) continue;
        const changed = await client.query(
          "UPDATE models SET billing_mode='fixed',model_price=$2,fixed_billing_unit=$3,image_ratio=1,automatic_billing_rates_enabled=TRUE,automatic_billing_rates_managed=TRUE WHERE id=$1 AND enabled=TRUE AND automatic_billing_rates_enabled=FALSE AND automatic_billing_rates_managed=FALSE AND COALESCE(model_multiplier,1)=$4",
          [item.model_id, fixedPriceCny, fixedUnit, currentMultiplier]
        );
        if (!changed.rowCount) continue;
        appliedCount += changed.rowCount;
        appliedModelIds.push(item.model_id);
        item.applied_fixed_price_cny = fixedPriceCny;
        item.applied_fixed_unit = fixedUnit;
        await client.query('INSERT INTO billing_rate_multiplier_history(model_id,old_multiplier,target_multiplier,new_multiplier,source,details,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,NOW())', [item.model_id, item.current_multiplier, item.target_multiplier, item.proposed_multiplier, item.source, JSON.stringify({ ...item, trigger: 'new_model' })]);
        continue;
      }
      const proposedCacheMultiplier = roundCacheMultiplier(item.proposed_cache_multiplier);
      const changed = await client.query(
        "UPDATE models SET model_multiplier=$2,cache_multiplier=COALESCE($4,cache_multiplier),image_ratio=1,billing_mode='ratio',fixed_billing_unit='',automatic_billing_rates_enabled=TRUE,automatic_billing_rates_managed=TRUE WHERE id=$1 AND enabled=TRUE AND automatic_billing_rates_enabled=FALSE AND automatic_billing_rates_managed=FALSE AND COALESCE(model_multiplier,1)=$3",
        [item.model_id, item.proposed_multiplier, currentMultiplier, proposedCacheMultiplier]
      );
      if (!changed.rowCount) continue;
      appliedCount += changed.rowCount;
      appliedModelIds.push(item.model_id);
      item.applied_multiplier = Number(item.proposed_multiplier);
      if (proposedCacheMultiplier != null) item.applied_cache_multiplier = proposedCacheMultiplier;
      await client.query('INSERT INTO billing_rate_multiplier_history(model_id,old_multiplier,target_multiplier,new_multiplier,source,details,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,NOW())', [item.model_id, item.current_multiplier, item.target_multiplier, item.proposed_multiplier, item.source, JSON.stringify({ ...item, trigger: 'new_model' })]);
    }
    // 不更新 billing_rates_last_run_at，也不覆盖人工待审预览：存量模型的 7 天节奏不受影响。
    await client.query('COMMIT');
    inTransaction = false;
    return { updated: appliedCount, model_ids: appliedModelIds };
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (schedulerLocked) await client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LOCK_ID]).catch(() => {});
    client.release();
  }
}

const newModelQueues = new Map();

function scheduleNewModelsAutomaticBillingRates(modelIds, { db = pool, delayMs = 5000, fetchSource } = {}) {
  const ids = (Array.isArray(modelIds) ? modelIds : [modelIds]).map(id => String(id || '').trim()).filter(Boolean);
  if (!ids.length) return;
  let queue = newModelQueues.get(db);
  if (!queue) {
    queue = { ids: new Set(), timer: null, retries: 0 };
    newModelQueues.set(db, queue);
  }
  for (const id of ids) queue.ids.add(id);
  if (queue.timer) return;
  const timer = setTimeout(() => {
    queue.timer = null;
    const batch = [...queue.ids];
    queue.ids.clear();
    runNewModelsAutomaticBillingRates(db, batch, fetchSource ? { fetchSource } : {})
      .then(result => {
        if (result.skipped === 'locked' && queue.retries < 3) {
          queue.retries += 1;
          scheduleNewModelsAutomaticBillingRates(batch, { db, delayMs: 30_000, fetchSource });
          return;
        }
        queue.retries = 0;
        Logger.info(`[自动倍率] 新模型自动倍率完成: 更新 ${result.updated || 0} 个${result.skipped ? `，跳过原因 ${result.skipped}` : ''}`);
      })
      .catch(error => {
        queue.retries = 0;
        Logger.warn(`[自动倍率] 新模型自动倍率失败: ${error.message}`);
      });
  }, delayMs);
  timer.unref?.();
  queue.timer = timer;
}

async function schedulerTick() {
  if (running) return;
  running = true;
  try {
    const settings = await readSettings();
    const [syncState, dueSources, sourceFailures] = await Promise.all([
      pool.query("SELECT value FROM settings WHERE key='billing_rates_last_price_sync_at'"),
      pool.query("SELECT 1 FROM billing_rate_source_status WHERE status IN ('ok','no_matches') AND (last_attempt_at IS NULL OR last_attempt_at <= NOW()-INTERVAL '6 hours') LIMIT 1"),
      pool.query("SELECT 1 FROM billing_rate_source_status WHERE status='error' AND (last_attempt_at IS NULL OR last_attempt_at <= NOW()-INTERVAL '15 minutes') LIMIT 1"),
    ]);
    const lastSync = syncState.rows[0] ? new Date(jsonValue(syncState.rows[0].value)).getTime() : 0;
    if (sourceFailures.rows.length || dueSources.rows.length || !Number.isFinite(lastSync) || Date.now()-lastSync >= PRICE_SYNC_INTERVAL_MS) {
      const syncResult = await syncPriceQuotes();
      if (syncResult.skipped === 'locked') return;
    }
    const latestSettings = await readSettings();
    if (latestSettings.billing_rates_enabled) await runScheduledUpdate();
  } catch(err) { Logger.error('[自动倍率] 定时任务失败: ' + err.message); }
  finally { running = false; }
}

function startAutomaticBillingRatesScheduler() {
  if (timer) return timer;
  timer = setInterval(() => { void schedulerTick(); }, SCHEDULER_TICK_MS);
  timer.unref?.();
  const kickoff = setTimeout(() => { void schedulerTick(); }, 5000);
  kickoff.unref?.();
  return timer;
}

function stopAutomaticBillingRatesScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  for (const queue of newModelQueues.values()) {
    if (queue.timer) clearTimeout(queue.timer);
  }
  newModelQueues.clear();
}

module.exports = { PRICE_SOURCES, ALIAS_SOURCE_ID, FIXED_UNITS, readSettings, normalizeQuote, normalizeNewApiQuote, normalizePerMillion, normalizeModelsDevQuote, normalizeLitellmPayload, normalizeVercelGatewayPayload, mapModelsDevModels, quoteRowsFromPayload, removeStaleQuoteRows, shouldRetryPriceSource, requiredCurrenciesFromQuotes, selectQuote, buildFixedQuote, fetchAliasQuotes, calculateTargetMultiplier, saveQuotes, clearProviderPriceSource, syncPriceQuotes, refreshConfiguredPriceSources, refreshModelAliases, calculateModelTargets, getPreviewInputFingerprint, buildPreview, applyPreview, runScheduledUpdate, runNewModelsAutomaticBillingRates, scheduleNewModelsAutomaticBillingRates, startAutomaticBillingRatesScheduler, stopAutomaticBillingRatesScheduler, schedulerTick };
