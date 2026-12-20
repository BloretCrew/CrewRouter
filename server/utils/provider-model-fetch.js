'use strict';

// 上游模型列表拉取（管理端手动同步与自动同步共用）。
// 多端点合并，避免只看主端点而把附加端点上的模型误判为下架。

const Logger = require('../logger');
const proxyPool = require('../proxy-pool');
const { validateProviderUrl, upstreamUrl } = require('./url-validator');
const { getPrimaryApiKey } = require('./provider-keys');
const { normalizeProviderEndpoints } = require('./provider-endpoints');

/**
 * 从上游拉取供应商模型列表（自定义 models_url + 多路径回退）
 * @param {object} provider - providers 表行
 * @returns {Promise<{ ok: true, models: Array<{id,name}>, succeededUrl: string, attempts: any[] }
 *          | { ok: false, error: string, status?: number, attempts?: any[] }>}
 */
async function fetchUpstreamModelsForProvider(provider) {
  const primaryKey = getPrimaryApiKey(provider);
  const endpoints = normalizeProviderEndpoints(provider).filter(e => e.enabled !== false);
  if (!endpoints.length) {
    return { ok: false, error: '供应商未配置 Base URL', status: 400 };
  }
  // 多端点：逐个端点取模型列表并合并。cleanup/sync 会据此删除本地模型，
  // 只看主端点会把仅存在于附加端点上的模型误判为已下架。
  const merged = new Map();
  const attempts = [];
  const succeededUrls = [];
  let firstSucceededUrl = null;
  let lastError = null;

  for (const endpoint of endpoints) {
    const result = await fetchUpstreamModelsFromBase(provider, endpoint.url, primaryKey);
    if (Array.isArray(result.attempts)) {
      attempts.push(...result.attempts.map(a => ({ ...a, endpoint: endpoint.url, endpoint_format: endpoint.format })));
    }
    if (result.ok) {
      succeededUrls.push(result.succeededUrl);
      if (!firstSucceededUrl) firstSucceededUrl = result.succeededUrl;
      for (const model of result.models) {
        if (!merged.has(model.id)) merged.set(model.id, model);
      }
    } else {
      lastError = result.error || lastError;
    }
  }

  if (succeededUrls.length === 0) {
    const errorMsg = attempts.map(a => `${a.url}: ${a.error || a.status}`).join('; ');
    Logger.error(`[获取供应商模型] 所有路径失败: ${errorMsg}`);
    return { ok: false, error: lastError || '所有模型列表路径均失败', status: 502, attempts };
  }
  return { ok: true, models: [...merged.values()], succeededUrl: firstSucceededUrl, succeededUrls, attempts };
}

/** 针对单个 Base URL 尝试模型列表（models_url 覆盖 + /models 推断） */
async function fetchUpstreamModelsFromBase(provider, baseUrlRaw, apiKey) {
  const baseUrl = baseUrlRaw?.replace(/\/+$/, '');
  const customModelsUrl = provider.models_url?.replace(/\/+$/, '') || '';

  if (!baseUrl) {
    return { ok: false, error: '供应商未配置 Base URL', status: 400 };
  }

  const isGemini = ['gemini', 'google'].includes(String(provider.format || '').toLowerCase());
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    if (isGemini) headers['x-goog-api-key'] = apiKey;
    else headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const candidateUrls = [];
  if (customModelsUrl) {
    candidateUrls.push(
      customModelsUrl.startsWith('http')
        ? customModelsUrl
        : `${baseUrl}${customModelsUrl.startsWith('/') ? '' : '/'}${customModelsUrl}`
    );
  }

  const cleanBaseUrl = baseUrl
    .replace(/\/(chat\/completions|completions|messages|responses|embeddings)\/?$/, '')
    .replace(/\/+$/, '');

  candidateUrls.push(upstreamUrl(cleanBaseUrl, '/models', isGemini ? '/v1beta' : '/v1'));
  if (!/\/v\d+(?:[a-z]+\d*)?\/?$/i.test(cleanBaseUrl)) {
    candidateUrls.push(`${cleanBaseUrl}/${isGemini ? 'v1beta/' : ''}models`);
  }
  const uniqueUrls = [...new Set(candidateUrls)];

  const attempts = [];
  for (const modelsUrl of uniqueUrls) {
    const urlCheck = await validateProviderUrl(modelsUrl);
    if (!urlCheck.ok) {
      Logger.warn(`[获取供应商模型] SSRF 拦截: ${modelsUrl} - ${urlCheck.error}`);
      continue;
    }

    Logger.info(`[获取供应商模型] 尝试: ${modelsUrl}`);
    const attempt = { url: modelsUrl };
    try {
      const response = await proxyPool.pinnedFetchValidated(urlCheck, {
        headers,
        signal: AbortSignal.timeout(15000),
        redirect: 'manual'
      });
      attempt.status = response.status;
      attempt.contentType = response.headers.get('content-type') || '';

      const text = await response.text();
      attempt.bodyPreview = text.substring(0, 500);

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        attempt.error = '非 JSON 响应';
        attempts.push(attempt);
        Logger.warn(`[获取供应商模型] ${modelsUrl} 返回非 JSON`);
        continue;
      }

      if (!response.ok) {
        const msg = data.error?.message || data.message || JSON.stringify(data.error || data);
        attempt.error = `HTTP ${response.status}: ${msg}`;
        attempts.push(attempt);
        Logger.warn(`[获取供应商模型] ${modelsUrl} 返回 ${response.status}`);
        continue;
      }

      const models = (data.data || data.models || []).map(m => ({
        id: isGemini ? String(m.name || m.id || '').replace(/^models\//, '') : m.id,
        name: m.displayName || m.name || m.id
      }));

      attempt.success = true;
      attempt.modelCount = models.length;
      attempts.push(attempt);

      Logger.info(`[获取供应商模型] 成功: ${modelsUrl}, ${models.length} 个模型`);
      return { ok: true, models, succeededUrl: modelsUrl, attempts };
    } catch (fetchError) {
      attempt.error = fetchError.message;
      attempts.push(attempt);
      Logger.warn(`[获取供应商模型] ${modelsUrl} 请求失败: ${fetchError.message}`);
    }
  }

  return { ok: false, error: '所有模型列表路径均失败', status: 502, attempts };
}

module.exports = { fetchUpstreamModelsForProvider, fetchUpstreamModelsFromBase };
