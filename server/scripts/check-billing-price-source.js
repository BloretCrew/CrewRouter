'use strict';

const assert = require('node:assert/strict');
const proxyPool = require('../proxy-pool');
const { pool } = require('../models/database');
const { validateUrl } = require('../utils/url-validator');
const { normalizeQuote, quoteRowsFromPayload } = require('../utils/automatic-billing-rates');

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function requestHeaders() {
  const headers = { Accept: 'application/json' };
  if (process.env.BILLING_PRICE_SOURCE_BEARER_TOKEN) {
    headers.Authorization = `Bearer ${process.env.BILLING_PRICE_SOURCE_BEARER_TOKEN}`;
  }
  if (process.env.BILLING_PRICE_SOURCE_API_KEY) {
    headers['X-API-Key'] = process.env.BILLING_PRICE_SOURCE_API_KEY;
  }
  return headers;
}

async function readPriceFeed(url) {
  const checked = await validateUrl(url, { allowPrivate: false });
  assert.equal(checked.ok, true, checked.error || 'URL 安全校验失败');
  assert.equal(checked.url.username, '', 'URL 不得包含用户凭据');
  assert.equal(checked.url.password, '', 'URL 不得包含用户凭据');
  assert.equal(checked.url.search, '', 'URL 不得包含查询参数，请使用认证请求头');
  const response = await proxyPool.pinnedFetchValidated(checked, {
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
    headers: requestHeaders(),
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
  assert.ok(['official', 'channel', 'openrouter'].includes(source), '用法: node server/scripts/check-billing-price-source.js <official|channel|openrouter> <json-url>。可通过 BILLING_PRICE_SOURCE_BEARER_TOKEN 或 BILLING_PRICE_SOURCE_API_KEY 环境变量提供认证');
  assert.ok(url, '必须提供价格源 JSON URL');
  const modelsResult = await pool.query(`SELECT id,upstream_model_id FROM models WHERE enabled=TRUE ORDER BY id`);
  const models = modelsResult.rows;
  assert.ok(models.length, '数据库中没有已启用模型');
  const payload = await readPriceFeed(url);
  const entries = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
  assert.ok(entries, '响应必须是 JSON 数组或包含 data/models 数组的对象');
  const normalizedEntries = entries.map(item => ({
    id: String(item?.model_id || item?.id || item?.model || '').trim(),
    valid_quote: normalizeQuote(source, item) !== null,
  }));
  const quotes = quoteRowsFromPayload(source, payload, models);
  const matchedModels = new Set(quotes.map(quote => quote.model_id));
  const unmatchedIds = [...new Set(normalizedEntries.map(item => item.id).filter(Boolean))]
    .filter(id => !models.some(model => id === String(model.id) || id === String(model.upstream_model_id)));
  const invalidQuoteIds = [...new Set(normalizedEntries.filter(item => !item.valid_quote).map(item => item.id).filter(Boolean))];

  console.log(JSON.stringify({
    source,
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
