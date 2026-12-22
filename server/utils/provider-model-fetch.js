'use strict';

// 上游模型列表拉取（管理端手动同步与自动同步共用）。
// 多端点合并，避免只看主端点而把附加端点上的模型误判为下架。

const Logger = require('../logger');
const proxyPool = require('../proxy-pool');
const { validateProviderUrl, upstreamUrl } = require('./url-validator');
const { getPrimaryApiKey } = require('./provider-keys');
const { normalizeProviderEndpoints } = require('./provider-endpoints');
const providerExtensionRegistry = require('./provider-extension-registry');

/**
 * 从上游拉取供应商模型列表（自定义 models_url + 多路径回退）
 * @param {object} provider - providers 表行
 * @returns {Promise<{ ok: true, models: Array<{id,name}>, succeededUrl: string, attempts: any[] }
 *          | { ok: false, error: string, status?: number, attempts?: any[] }>}
 */
async function applyModelNormalizers(provider, models) {
  let normalizers = [];
  try {
    const ext = providerExtensionRegistry;
    const selected = ext.getForProvider('modelNormalizers', provider);
    normalizers = selected ? [selected] : ext.listForProvider('modelNormalizers', provider);
  } catch (_) { return models; }
  if (!normalizers.length) return models;
  const out = [];
  for (const model of models) {
    let current = { ...model };
    for (const normalizer of normalizers) {
      try {
        const next = await normalizer.normalize(current, { provider });
        if (next && typeof next === 'object' && !Array.isArray(next)) current = { ...current, ...next };
      } catch (error) {
        Logger.warn(`[模型归一化] ${normalizer.name} 失败: ${error.message}`);
      }
    }
    out.push(current);
  }
  return out;
}

function normalizePluginModelList(result) {
  const list = Array.isArray(result)
    ? result
    : (Array.isArray(result?.models) ? result.models : (Array.isArray(result?.data) ? result.data : null));
  if (!list) return null;
  const models = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id ?? item?.name ?? '').trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item === 'object' && item?.name ? String(item.name).slice(0, 255) : id;
    models.push({ id, name });
  }
  return models;
}

async function fetchUpstreamModelsForProvider(provider) {
  const primaryKey = getPrimaryApiKey(provider);
  const sourceName = String(provider?.model_source || '').trim().toLowerCase();
  const pluginSource = sourceName ? providerExtensionRegistry.getModelSource(sourceName) : null;
  if (pluginSource) {
    try {
      let fetchKey = primaryKey;
      const keyMode = String(provider?.key_mode || 'fixed').toLowerCase();
      if (keyMode !== 'fixed') {
        try {
          const fresh = await require('../key-refresher').ensureFreshKey({ ...provider, id: provider.id });
          if (fresh) fetchKey = fresh;
        } catch (_) { /* 动态密钥失败时回退主 Key */ }
      }
      const result = await pluginSource.fetch(provider, { apiKey: fetchKey, signal: AbortSignal.timeout(20000) });
      const models = normalizePluginModelList(result);
      if (!models) {
        return { ok: false, error: `插件模型列表来源 ${sourceName} 返回值无效`, status: 502, attempts: [] };
      }
      return { ok: true, models: await applyModelNormalizers(provider, models), succeededUrl: `plugin:${sourceName}`, succeededUrls: [`plugin:${sourceName}`], attempts: [] };
    } catch (error) {
      Logger.error(`[获取供应商模型] 插件来源 ${sourceName} 失败: ${error.message}`);
      return { ok: false, error: `插件模型列表来源 ${sourceName} 失败: ${error.message}`, status: 502, attempts: [] };
    }
  }
  if (sourceName && !pluginSource) {
    return { ok: false, error: `模型列表来源 ${sourceName} 未注册（对应插件可能未启用）`, status: 400, attempts: [] };
  }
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
  const pluginFormat = providerExtensionRegistry.isRegisteredFormat(String(provider.format || '').toLowerCase());
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    if (pluginFormat) {
      Object.assign(headers, require('./request-policy').buildAuthHeaders(provider.format, apiKey, { ...provider, api_key: apiKey }));
    } else if (isGemini) headers['x-goog-api-key'] = apiKey;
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

  if (pluginFormat) {
    candidateUrls.push(upstreamUrl(cleanBaseUrl, '/models'));
  } else {
    candidateUrls.push(upstreamUrl(cleanBaseUrl, '/models', isGemini ? '/v1beta' : '/v1'));
    if (!/\/v\d+(?:[a-z]+\d*)?\/?$/i.test(cleanBaseUrl)) {
      candidateUrls.push(`${cleanBaseUrl}/${isGemini ? 'v1beta/' : ''}models`);
    }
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

      const rawModels = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
      const models = rawModels.map(m => ({
        id: typeof m === 'string' ? m : (isGemini ? String(m.name || m.id || '').replace(/^models\//, '') : String(m?.id || '')),
        name: typeof m === 'string' ? m : (m.displayName || m.name || m.id || '')
      })).filter(m => m.id);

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
