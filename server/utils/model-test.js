const crypto = require('crypto');
const { pool } = require('../models/database');
const { calculateCost } = require('./billing');
const { recordUsageAndDeduct } = require('./balance');
const { recordQuotaData } = require('./quota-data');
const Logger = require('../logger');
const { buildKeyAttemptOrder, getPrimaryApiKey } = require('./provider-keys');
const { cleanBaseUrl, upstreamUrl, validateProviderUrl } = require('./url-validator');
const proxyPool = require('../proxy-pool');
const keyRefresher = require('../key-refresher');
const providerExtensionRegistry = require('./provider-extension-registry');
const { buildAuthHeaders } = require('./request-policy');
const { canRetryUpstreamError } = require('./upstream-retry-policy');
const { attachModelSeriesIcons } = require('./model-series');
const pluginHooks = require('../plugins/hooks');

/** 模型测试用 UA：去换行、截断，避免请求头注入 */
function normalizeTestUserAgent(value) {
  if (value == null) return '';
  return String(value).replace(/[\r\n\0]/g, ' ').trim().slice(0, 500);
}

function buildTestUrl(baseUrl, format, upstreamModel) {
  if (format === 'anthropic') return upstreamUrl(baseUrl, '/messages');
  if (format === 'responses') return upstreamUrl(baseUrl, '/responses');
  if (format === 'gemini') {
    const modelPath = String(upstreamModel || '').split('/').map(encodeURIComponent).join('/');
    return upstreamUrl(baseUrl, `/models/${modelPath}:generateContent`, '/v1beta');
  }
  return upstreamUrl(baseUrl, '/chat/completions');
}

function buildTestBody(upstreamModel, format) {
  if (format === 'anthropic') {
    return {
      model: upstreamModel,
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 16,
      stream: false
    };
  }
  if (format === 'responses') {
    return {
      model: upstreamModel,
      input: 'Hi',
      // 部分上游（如 opencode Console Go）要求 max_output_tokens 不小于 16，取 64 作安全的小测试值
      max_output_tokens: 64,
      stream: false
    };
  }
  if (format === 'gemini') {
    return {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      generationConfig: { maxOutputTokens: 16 }
    };
  }
  return {
    model: upstreamModel,
    messages: [{ role: 'user', content: 'Hi' }],
    max_tokens: 16,
    stream: false
  };
}

function extractTestUsage(data, format) {
  const usage = data?.usage || {};
  if (format === 'anthropic') {
    return {
      promptTokens: usage.input_tokens || 0,
      completionTokens: usage.output_tokens || 0,
      cachedTokens: usage.cache_read_input_tokens || 0,
      imageTokens: usage.image_tokens ?? usage.imageTokens ?? null,
      hasUsage: !!data?.usage
    };
  }
  if (format === 'responses') {
    const input = usage.input_tokens || usage.prompt_tokens || 0;
    const output = usage.output_tokens || usage.completion_tokens || 0;
    return {
      promptTokens: input,
      completionTokens: output,
      cachedTokens: usage.input_tokens_details?.cached_tokens || usage.prompt_tokens_details?.cached_tokens || 0,
      imageTokens: usage.input_tokens_details?.image_tokens ?? usage.prompt_tokens_details?.image_tokens ?? null,
      hasUsage: !!data?.usage
    };
  }
  if (format === 'gemini') {
    const gemini = data?.usageMetadata || {};
    return {
      promptTokens: gemini.promptTokenCount || 0,
      completionTokens: (gemini.candidatesTokenCount || 0) + (gemini.thoughtsTokenCount || 0),
      cachedTokens: gemini.cachedContentTokenCount || 0,
      imageTokens: Array.isArray(gemini.promptTokensDetails)
        ? gemini.promptTokensDetails.filter(item => String(item?.modality).toLowerCase() === 'image').reduce((sum, item) => sum + (Number(item.tokenCount) || 0), 0)
        : null,
      hasUsage: !!data?.usageMetadata
    };
  }
  return {
    promptTokens: usage.prompt_tokens || 0,
    completionTokens: usage.completion_tokens || 0,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens || 0,
    imageTokens: usage.prompt_tokens_details?.image_tokens ?? usage.image_tokens ?? null,
    hasUsage: !!data?.usage
  };
}

function extractTestContent(data, format) {
  if (format === 'anthropic') {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    return blocks.map(b => b?.text || '').join('');
  }
  if (format === 'responses') {
    if (typeof data?.output_text === 'string') return data.output_text;
    const items = Array.isArray(data?.output) ? data.output : [];
    return items.flatMap(item => Array.isArray(item?.content) ? item.content : [])
      .map(part => part?.text || '').join('');
  }
  if (format === 'gemini') {
    const parts = data?.candidates?.[0]?.content?.parts || [];
    return parts.filter(part => !part.thought).map(part => part.text || '').join('');
  }
  return data?.choices?.[0]?.message?.content || '';
}

function summarizeUpstreamError(status, text, url) {
  const raw = String(text || '').trim();
  if (/^<!DOCTYPE|<html/i.test(raw)) {
    return `HTTP ${status}: 上游返回了 HTML 页面（路径通常不正确） url=${url}`;
  }
  return `HTTP ${status}: ${raw.slice(0, 200)}`;
}

function isOpenCodeZenUrl(url) {
  try {
    const u = new URL(url);
    return /(^|\.)opencode\.ai$/i.test(u.hostname);
  } catch {
    return false;
  }
}

function applyOpenCodeTestHeaders(headers, testUserAgent) {
  if (!headers['x-opencode-client']) headers['x-opencode-client'] = 'cli';
  if (!headers['x-opencode-session']) headers['x-opencode-session'] = `cr-test-${crypto.randomUUID()}`;
  if (!headers['x-opencode-request']) headers['x-opencode-request'] = `cr-test-${crypto.randomUUID()}`;
  if (!headers['User-Agent']) {
    headers['User-Agent'] = testUserAgent || 'opencode/latest/cli';
  }
}

async function saveTestResult(modelId, result, database = pool) {
  try {
    const saved = await database.query(`
      INSERT INTO model_test_results (model_id, ok, latency_ms, tokens_per_second, total_tokens, error, tested_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (model_id) DO UPDATE SET
        ok = EXCLUDED.ok,
        latency_ms = EXCLUDED.latency_ms,
        tokens_per_second = EXCLUDED.tokens_per_second,
        total_tokens = EXCLUDED.total_tokens,
        error = EXCLUDED.error,
        tested_at = NOW()
      RETURNING tested_at
    `, [modelId, result.ok, result.latency_ms ?? null, result.tokens_per_second ?? null, result.total_tokens ?? null, result.error || null]);
    return saved.rows[0]?.tested_at || null;
  } catch (err) {
    Logger.warn(`[模型测试] 保存测试结果失败: ${err.message}`);
    if (database !== pool) throw err;
    return null;
  }
}

/**
 * 将真实代理调用结果计入 model_test_results（与手动「测试」共用同一表）
 * fire-and-forget，不抛错、不阻塞主请求
 * @param {string} modelId
 * @param {{ ok: boolean, latency_ms?: number, promptTokens?: number, completionTokens?: number, totalTokens?: number, error?: string }} opts
 */
function recordLiveCallTest(modelId, opts = {}) {
  if (!modelId || typeof modelId !== 'string') return;
  const ok = !!opts.ok;
  const latencyMs = opts.latency_ms != null ? Math.max(0, Math.round(opts.latency_ms)) : null;
  const completionTokens = Math.max(0, parseInt(opts.completionTokens, 10) || 0);
  const promptTokens = Math.max(0, parseInt(opts.promptTokens, 10) || 0);
  const totalTokens = opts.totalTokens != null
    ? Math.max(0, parseInt(opts.totalTokens, 10) || 0)
    : (promptTokens + completionTokens) || null;
  let tps = null;
  if (ok && latencyMs != null && latencyMs > 0 && completionTokens > 0) {
    tps = Math.round((completionTokens / (latencyMs / 1000)) * 10) / 10;
  }
  // 不 await
  saveTestResult(modelId, {
    ok,
    latency_ms: latencyMs,
    tokens_per_second: tps,
    total_tokens: totalTokens,
    error: ok ? null : (opts.error || 'upstream_error')
  });
}

function failResult(modelMeta, error) {
  return {
    ok: false,
    error,
    model_id: modelMeta?.id || null,
    model: modelMeta?.name || modelMeta?.id || null,
    provider: modelMeta?.provider_name || null,
    provider_id: modelMeta?.provider_id || null,
    provider_url: modelMeta?.base_url ? String(modelMeta.base_url).replace(/\/+$/, '') : null,
    series_icon_url: modelMeta?.series_icon_url || modelMeta?.icon_url || '',
    icon_url: modelMeta?.icon_url || ''
  };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error('测试已中止');
  error.name = signal.reason?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError';
  throw error;
}

async function testModel(modelId, userId, options = {}) {
  const signal = options.signal || AbortSignal.timeout(60000);
  throwIfAborted(signal);
  const persistResult = options.persistResult !== false;
  const finish = async result => {
    throwIfAborted(signal);
    if (persistResult) await saveTestResult(modelId, result);
    return result;
  };
  // 先查模型元信息（不限 enabled），失败时也能返回模型名
  const metaResult = await pool.query(
    `SELECT m.id, m.name, m.upstream_model_id, m.enabled AS model_enabled, m.model_multiplier, m.cache_multiplier,
            m.image_ratio, m.automatic_billing_rates_enabled, m.series, m.icon_url,
            p.id AS provider_id, p.name AS provider_name, p.enabled AS provider_enabled,
            p.base_url, p.api_key, p.api_keys, p.api_key_select_mode, p.format, p.key_mode,
            p.test_user_agent, p.proxy_enabled, p.proxy_mode, p.proxy_url, p.proxy_use_system, p.proxy_pool, p.proxy_resolver
     FROM models m
     LEFT JOIN providers p ON m.provider = p.id
     WHERE m.id = $1`,
    [modelId]
  );
  throwIfAborted(signal);

  if (metaResult.rows.length === 0) {
    const r = failResult({ id: modelId, name: modelId }, '模型不存在或已禁用');
    return finish(r);
  }

  const model = metaResult.rows[0];
  const baseUrl = model.base_url?.replace(/\/+$/, '') || '';
  const modelMeta = {
    id: model.id,
    name: model.name || model.id,
    upstream_model_id: model.upstream_model_id || '',
    provider_name: model.provider_name || null,
    provider_id: model.provider_id || null,
    base_url: baseUrl || null,
    series: model.series || '',
    icon_url: model.icon_url || ''
  };
  await attachModelSeriesIcons(pool, [modelMeta]);

  if (!model.model_enabled) {
    const r = failResult(modelMeta, '模型已禁用');
    return finish(r);
  }
  if (!model.provider_id) {
    const r = failResult(modelMeta, '模型未关联供应商');
    return finish(r);
  }
  if (!model.provider_enabled) {
    const r = failResult(modelMeta, '供应商已禁用');
    return finish(r);
  }

  const testUserAgent = normalizeTestUserAgent(model.test_user_agent);
  const rawFormat = String(model.format || 'openai').toLowerCase();
  const format = rawFormat === 'google' ? 'gemini' : rawFormat;
  const pluginFormat = providerExtensionRegistry.getFormat(format);
  const upstreamModel = model.upstream_model_id || model.name || model.id;
  let url = '';
  if (baseUrl) {
    if (pluginFormat && typeof pluginFormat.buildTestUrl === 'function') {
      url = String(pluginFormat.buildTestUrl(model, upstreamModel) || '');
    } else if (pluginFormat && typeof pluginFormat.buildUrl === 'function') {
      try {
        const built = pluginFormat.buildUrl(model, upstreamModel, { stream: false });
        url = String(typeof built === 'string' ? built : built?.url || '');
      } catch (_) { url = ''; }
    } else {
      url = buildTestUrl(baseUrl, format, upstreamModel);
    }
  }
  Logger.info(`[模型测试] modelId=${modelId} name=${model.name} upstream=${upstreamModel} provider=${model.provider_name}(${model.provider_id}) format=${format} url=${url} ua=${testUserAgent ? 'custom' : 'default'} userId=${userId}`);

  if (!baseUrl) {
    const r = failResult(modelMeta, '供应商未配置 Base URL');
    return finish(r);
  }

  const urlCheck = await validateProviderUrl(url);
  if (!urlCheck.ok) {
    const r = failResult(modelMeta, `URL 校验失败: ${urlCheck.error}`);
    return finish(r);
  }

  let testBody;
  if (pluginFormat && typeof pluginFormat.buildTestBody === 'function') {
    testBody = pluginFormat.buildTestBody(upstreamModel, { provider: model });
  } else if (pluginFormat && typeof pluginFormat.encodeRequest === 'function') {
    testBody = pluginFormat.encodeRequest({
      model: upstreamModel,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      maxTokens: 16,
      stream: false,
    }, { stream: false, provider: model });
  } else {
    testBody = buildTestBody(upstreamModel, format);
  }
  let proxyInfo = null;
  try {
    proxyInfo = await proxyPool.getProxyAgent(model);
  } catch (e) {
    Logger.warn(`[模型测试] 获取代理失败，改为直连: ${e.message}`);
  }
  throwIfAborted(signal);
  const requestContext = { upstreamAttempts: 0, requestId: crypto.randomUUID(), purpose: 'model_test' };
  const doFetch = (reqUrl, opts) => proxyPool.proxyFetch(reqUrl, { ...opts, agent: proxyInfo?.agent, requestContext });

  const start = Date.now();
  let keyAttempts = buildKeyAttemptOrder(model);
  const keyMode = String(model.key_mode || 'fixed').toLowerCase();
  if (keyMode !== 'fixed' && (keyMode === 'script' || providerExtensionRegistry.isRegisteredKeyMode(keyMode))) {
    try {
      const dynamicKey = await keyRefresher.ensureFreshKey({ ...model, id: model.provider_id });
      if (dynamicKey) keyAttempts = [dynamicKey];
    } catch (error) {
      Logger.warn(`[模型测试] 获取动态密钥失败，回退固定 Key: ${error.message}`);
    }
  }
  const keys = keyAttempts.length ? keyAttempts : (getPrimaryApiKey(model) ? [getPrimaryApiKey(model)] : ['']);

  let response = null;
  let lastFetchError = null;
  for (let ki = 0; ki < keys.length; ki++) {
    let headers = {
      'Content-Type': 'application/json',
      ...buildAuthHeaders(format, keys[ki], { ...model, api_key: keys[ki] })
    };
    if (testUserAgent) headers['User-Agent'] = testUserAgent;
    if (isOpenCodeZenUrl(url)) applyOpenCodeTestHeaders(headers, testUserAgent);
    let requestUrl = urlCheck.url.toString();
    let requestBodyText = JSON.stringify(testBody);
    if (pluginHooks.hasSubscribers('gateway:beforeUpstream') && typeof pluginHooks.applyBeforeUpstream === 'function') {
      const originalPayload = { url: requestUrl, headers: { ...headers }, bodyText: requestBodyText, model: upstreamModel, provider: model.provider_id || null, providerId: model.provider_id || null };
      try {
        const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
          provider: { id: model.provider_id, name: model.provider_name, format },
          model: upstreamModel, requestType: 'model_test'
        }, { authorizedModel: upstreamModel, authorizedProviderId: model.provider_id || null });
        if (out?.changed && out.override) {
          requestUrl = out.override.url || requestUrl;
          headers = out.override.headers || headers;
          requestBodyText = out.override.bodyText ?? requestBodyText;
        }
      } catch (hookError) {
        if (hookError?.code && String(hookError.code).startsWith('plugin_')) {
          const r = failResult(modelMeta, `插件校验失败: ${hookError.message}`);
          return finish(r);
        }
        Logger.warn(`[模型测试] beforeUpstream 钩子失败: ${hookError.message}`);
      }
    }
    try {
      response = await doFetch(requestUrl, {
        method: 'POST',
        headers,
        body: requestBodyText,
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)])
      });
      lastFetchError = null;
    } catch (e) {
      throwIfAborted(signal);
      lastFetchError = e;
      response = null;
      if (ki < keys.length - 1 && canRetryUpstreamError(e, requestContext)) {
        Logger.warn(`[模型测试] Key ${ki + 1}/${keys.length} 连接失败，切换: ${e.message}`);
        continue;
      }
      break;
    }
    if (response.ok) break;
    break;
  }

  if (!response) {
    const elapsed = Date.now() - start;
    const r = failResult(modelMeta, `连接失败 (${elapsed}ms): ${lastFetchError?.message || 'unknown'}`);
    return finish(r);
  }

  const latency = Date.now() - start;
  throwIfAborted(signal);

  if (!response.ok) {
    let errorText = '';
    try { errorText = await response.text(); } catch (_) {}
    const r = failResult(modelMeta, summarizeUpstreamError(response.status, errorText, url));
    return finish(r);
  }

  let data;
  try {
    data = await response.json();
    if (pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
      const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
        provider: { id: model.provider_id, name: model.provider_name }, model: upstreamModel, requestType: 'model_test'
      });
      if (rewritten !== undefined && rewritten !== null) data = rewritten;
    }
  } catch (e) {
    throwIfAborted(signal);
    const r = failResult(modelMeta, `响应解析失败: ${e.message}`);
    return finish(r);
  }

  let usageInfo;
  let content;
  if (pluginFormat && typeof pluginFormat.parseTestResponse === 'function') {
    try {
      const parsed = pluginFormat.parseTestResponse(data, { format, model, upstreamModel }) || {};
      usageInfo = {
        promptTokens: Number(parsed.promptTokens || 0),
        completionTokens: Number(parsed.completionTokens || 0),
        cachedTokens: Number(parsed.cachedTokens || 0),
        imageTokens: parsed.imageTokens ?? null,
        hasUsage: parsed.hasUsage !== undefined ? !!parsed.hasUsage : (Number(parsed.promptTokens || 0) + Number(parsed.completionTokens || 0) > 0),
      };
      content = String(parsed.content || '');
    } catch (error) {
      const r = failResult(modelMeta, `响应解析失败: ${error.message}`);
      return finish(r);
    }
  } else if (pluginFormat && typeof pluginFormat.decodeResponse === 'function') {
    try {
      const parsed = pluginFormat.decodeResponse(data, { provider: model }) || {};
      const usage = parsed.usage || {};
      const promptTokens = Number(usage.promptTokens ?? usage.prompt_tokens ?? usage.inputTokens ?? usage.input_tokens ?? 0);
      const completionTokens = Number(usage.completionTokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.output_tokens ?? 0);
      const cachedTokens = Number(usage.cachedTokens ?? usage.cached_tokens ?? usage.cacheReadTokens ?? 0);
      const blocks = Array.isArray(parsed.blocks) ? parsed.blocks : [];
      content = parsed.content != null
        ? String(parsed.content)
        : blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('');
      usageInfo = {
        promptTokens,
        completionTokens,
        cachedTokens,
        imageTokens: null,
        hasUsage: promptTokens + completionTokens > 0,
      };
    } catch (error) {
      const r = failResult(modelMeta, `响应解析失败: ${error.message}`);
      return finish(r);
    }
  } else {
    usageInfo = extractTestUsage(data, format);
    content = extractTestContent(data, format);
  }
  if (!usageInfo.hasUsage && !String(content || '').trim()) {
    const r = failResult(modelMeta, '响应缺少 usage 信息，且没有返回内容');
    return finish(r);
  }

  const promptTokens = usageInfo.promptTokens;
  const completionTokens = usageInfo.completionTokens;
  const totalTokens = promptTokens + completionTokens;
  const cachedTokens = usageInfo.cachedTokens;

  const durationSec = latency / 1000;
  const tokensPerSecond = durationSec > 0 ? (completionTokens / durationSec) : 0;

  const modelConfig = {
    model_multiplier: model.model_multiplier,
    cache_multiplier: model.cache_multiplier,
    image_ratio: model.image_ratio,
    automatic_billing_rates_enabled: model.automatic_billing_rates_enabled,
  };
  const tokenUsage = { promptTokens, completionTokens, cachedTokens, imageTokens: usageInfo.imageTokens };
  const costInfo = calculateCost(modelConfig, tokenUsage);
  throwIfAborted(signal);

  let usage;
  try {
    usage = await recordUsageAndDeduct({
      userId, pointsCost: costInfo.pointsCost, weightedTokens: costInfo.weightedTokens,
      equivalentRequests: costInfo.equivalentRequests, imageTokens: costInfo.imageTokens, useTeamQuota: false,
      usageQuery: `INSERT INTO usage_records (user_id, model_id, provider_id, request_type,
        tokens_used, prompt_tokens, completion_tokens, cached_tokens, weighted_tokens, cost, latency_ms)
        VALUES ($1, $2, $3, 'model_test', $4, $5, $6, $7, $8, 0, $9) RETURNING id`,
      usageValues: [userId, model.id, model.provider_id, totalTokens, promptTokens, completionTokens, cachedTokens, costInfo.weightedTokens, latency],
    });
  } catch (error) {
    const r = failResult(modelMeta, error.message || '用量结算失败');
    return finish(r);
  }

  recordQuotaData(userId, model.name, totalTokens, costInfo.weightedTokens, usage.pointsToDeduct);

  const r = {
    ok: true,
    model_id: model.id,
    model: model.name,
    provider: model.provider_name,
    provider_id: model.provider_id,
    provider_url: baseUrl,
    latency_ms: latency,
    tokens_per_second: Math.round(tokensPerSecond * 10) / 10,
    total_tokens: totalTokens,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    content_preview: content.slice(0, 100),
    cost: usage.pointsToDeduct,
    series_icon_url: modelMeta.series_icon_url || '',
    icon_url: modelMeta.icon_url || ''
  };

  return finish(r);
}

async function testModelsBatch(modelIds, userId, options = {}) {
  const results = [];
  const concurrency = 10;

  for (let i = 0; i < modelIds.length; i += concurrency) {
    const batch = modelIds.slice(i, i + concurrency);
    const promises = batch.map(id =>
      testModel(id, userId, options).then(r => ({ modelId: id, ...r }))
    );
    const settled = await Promise.allSettled(promises);
    for (let j = 0; j < settled.length; j++) {
      const s = settled[j];
      const id = batch[j];
      if (s.status === 'fulfilled') {
        results.push(s.value);
      } else {
        results.push({
          modelId: id,
          ok: false,
          model: id,
          error: s.reason?.message || '未知错误'
        });
      }
    }
  }

  return results;
}

module.exports = { testModel, testModelsBatch, saveTestResult, recordLiveCallTest, normalizeTestUserAgent, cleanBaseUrl, buildTestUrl };
