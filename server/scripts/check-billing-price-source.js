'use strict';

const assert = require('node:assert/strict');
const proxyPool = require('../proxy-pool');
const { pool } = require('../models/database');
const { validateUrl } = require('../utils/url-validator');
const { normalizeProviderKeyEntries } = require('../utils/provider-keys');
const { normalizeQuote, quoteRowsFromPayload } = require('../utils/automatic-billing-rates');

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function requestHeaders(provider = null) {
  const headers = { Accept: 'application/json' };
  const providerKey = normalizeProviderKeyEntries(provider).find(entry => entry.enabled !== false)?.key || '';
  if (providerKey) {
    headers.Authorization = `Bearer ${providerKey}`;
    headers['X-API-Key'] = providerKey;
    return headers;
  }
  if (process.env.BILLING_PRICE_SOURCE_BEARER_TOKEN) {
    headers.Authorization = `Bearer ${process.env.BILLING_PRICE_SOURCE_BEARER_TOKEN}`;
  }
  if (process.env.BILLING_PRICE_SOURCE_API_KEY) {
    headers['X-API-Key'] = process.env.BILLING_PRICE_SOURCE_API_KEY;
  }
  return headers;
}

async function readPriceFeed(url, provider = null) {
  const checked = await validateUrl(url, { allowPrivate: false });
  assert.equal(checked.ok, true, checked.error || 'URL 安全校验失败');
  assert.equal(checked.url.username, '', 'URL 不得包含用户凭据');
  assert.equal(checked.url.password, '', 'URL 不得包含用户凭据');
  assert.equal(checked.url.search, '', 'URL 不得包含查询参数，请使用认证请求头');
  const response = await proxyPool.pinnedFetchValidated(checked, {
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
    headers: requestHeaders(provider),
  });
  assert.equal(response.ok, true, `HTTP ${response.status}`);
  const declaredLength = Number(response.headers.get('content-length'));
  assert.ok(!Number.isFinite(declaredLength) || declaredLength <= MAX_RESPONSE_BYTES, '价格响应超过 5 MiB 限制');
  const reader = response.body?.getReader();
  assert.ok(reader, '价格源响应没有可读取的 body');
  const chunks = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      assert.ok(byteLength <= MAX_RESPONSE_BYTES, '价格响应超过 5 MiB 限制');
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function main() {
  const [, , source, url] = process.argv;
  assert.ok(['provider', 'openrouter'].includes(source), '用法: node server/scripts/check-billing-price-source.js provider <供应商ID> | node server/scripts/check-billing-price-source.js openrouter <json-url>。供应商模式从供应商配置读取价格目录 URL 与 API Key');
  let provider = null;
  let effectiveUrl = url;
  if (source === 'provider') {
    const providerId = process.argv[3];
    assert.ok(providerId, '供应商模式必须提供供应商 ID');
    const providerResult = await pool.query(`SELECT id,name,enabled,billing_rates_url,api_key,api_keys,api_key_select_mode FROM providers WHERE id=$1`, [providerId]);
    provider = providerResult.rows[0];
    assert.ok(provider, `未找到供应商: ${providerId}`);
    assert.notEqual(provider.enabled, false, '该供应商已停用，旧价格报价不会参与倍率拟合');
    assert.ok(String(provider.billing_rates_url || '').trim(), '该供应商尚未配置价格目录 URL');
    effectiveUrl = String(provider.billing_rates_url).trim();
  } else {
    assert.ok(effectiveUrl, '必须提供价格源 JSON URL');
  }
  const modelsResult = source === 'provider'
    ? await pool.query(`SELECT id,upstream_model_id FROM models WHERE enabled=TRUE AND provider=$1 ORDER BY id`, [provider.id])
    : await pool.query(`SELECT id,upstream_model_id FROM models WHERE enabled=TRUE ORDER BY id`);
  const models = modelsResult.rows;
  assert.ok(models.length, '数据库中没有已启用模型');
  const payload = await readPriceFeed(effectiveUrl, provider);
  const feedSource = provider ? `p:${provider.id}` : source;
  const entries = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
  assert.ok(entries, '响应必须是 JSON 数组或包含 data/models 数组的对象');
  const normalizedEntries = entries.map(item => ({
    id: String(item?.model_id || item?.id || item?.model || '').trim(),
    valid_quote: normalizeQuote(feedSource, item) !== null,
  }));
  const quotes = quoteRowsFromPayload(feedSource, payload, models);
  const matchedModels = new Set(quotes.map(quote => quote.model_id));
  const unmatchedIds = [...new Set(normalizedEntries.map(item => item.id).filter(Boolean))]
    .filter(id => !models.some(model => id === String(model.id) || id === String(model.upstream_model_id)));
  const invalidQuoteIds = [...new Set(normalizedEntries.filter(item => !item.valid_quote).map(item => item.id).filter(Boolean))];

  console.log(JSON.stringify({
    source,
    provider_id: provider?.id || null,
    provider_name: provider?.name || null,
    enabled_models: models.length,
    feed_entries: entries.length,
    valid_quotes: quotes.length,
    matched_models: matchedModels.size,
    unmatched_model_id_count: unmatchedIds.length,
    unmatched_model_ids_sample: unmatchedIds.slice(0, 20),
    invalid_quote_count: invalidQuoteIds.length,
    invalid_quote_ids_sample: invalidQuoteIds.slice(0, 20),
    sample_quotes: quotes.slice(0, 10).map(({ model_id, upstream_model_id, currency, unit, input, output }) => ({
      model_id, upstream_model_id, currency, unit, input, output,
    })),
  }, null, 2));
  assert.ok(quotes.length, '没有报价通过字段校验并匹配已启用模型');
}

main().catch(error => {
  const safeMessage = String(error.message || error).replace(/https?:\/\/[^\s'"]+/g, input => {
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
  console.error(safeMessage);
  process.exitCode = 1;
}).finally(() => pool.end());
