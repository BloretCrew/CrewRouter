const Logger = require('./logger');
const proxyPool = require('./proxy-pool');

const MODELS_DEV_URL = 'https://models.dev/api.json';
let providersCache = null;
let cacheTime = 0;
const CACHE_TTL = 3600000; // 1小时

// 缓存统计
const cacheStats = {
  hits: 0,
  misses: 0,
  lastHitTime: null,
  lastMissTime: null,
  totalRequests: 0
};

function getCacheStatus() {
  const now = Date.now();
  const isValid = providersCache && (now - cacheTime) < CACHE_TTL;
  const remainingTTL = isValid ? Math.max(0, CACHE_TTL - (now - cacheTime)) : 0;
  
  return {
    isValid,
    remainingTTL,
    lastFetchTime: cacheTime ? new Date(cacheTime).toISOString() : null,
    providerCount: providersCache ? Object.keys(providersCache).length : 0,
    stats: {
      hits: cacheStats.hits,
      misses: cacheStats.misses,
      hitRate: cacheStats.totalRequests > 0 
        ? ((cacheStats.hits / cacheStats.totalRequests) * 100).toFixed(2) + '%'
        : '0%',
      totalRequests: cacheStats.totalRequests,
      lastHitTime: cacheStats.lastHitTime ? new Date(cacheStats.lastHitTime).toISOString() : null,
      lastMissTime: cacheStats.lastMissTime ? new Date(cacheStats.lastMissTime).toISOString() : null
    }
  };
}

function resetCacheStats() {
  cacheStats.hits = 0;
  cacheStats.misses = 0;
  cacheStats.lastHitTime = null;
  cacheStats.lastMissTime = null;
  cacheStats.totalRequests = 0;
}

async function fetchProvidersIndex() {
  const now = Date.now();
  cacheStats.totalRequests++;
  
  if (providersCache && (now - cacheTime) < CACHE_TTL) {
    cacheStats.hits++;
    cacheStats.lastHitTime = now;
    return providersCache;
  }

  cacheStats.misses++;
  cacheStats.lastMissTime = now;

  try {
    const res = await proxyPool.pinnedFetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    providersCache = data;
    cacheTime = now;
    Logger.info(`[ProviderLookup] 从 models.dev 加载了 ${Object.keys(data).length} 个供应商`);
    return data;
  } catch (error) {
    Logger.warn(`[ProviderLookup] 获取 models.dev 数据失败: ${error.message}`);
    return providersCache || {};
  }
}

function inferFormat(npm, providerId) {  if (!npm) {
    if (providerId.includes('anthropic')) return 'anthropic';
    return 'openai';
  }
  if (npm.includes('anthropic')) return 'anthropic';
  return 'openai';
}

async function lookupProvider(providerId) {
  const index = await fetchProvidersIndex();
  const entry = index[providerId];
  if (!entry) return null;

  return {
    id: entry.id,
    name: entry.name,
    base_url: entry.api || '',
    format: inferFormat(entry.npm, entry.id),
    npm: entry.npm,
    env: entry.env || [],
    doc: entry.doc || ''
  };
}

async function searchProviders(keyword) {
  const index = await fetchProvidersIndex();
  const results = [];
  const kw = keyword.toLowerCase();

  for (const [id, entry] of Object.entries(index)) {
    if (id.includes(kw) || entry.name.toLowerCase().includes(kw)) {
      results.push({
        id: entry.id,
        name: entry.name,
        base_url: entry.api || '',
        format: inferFormat(entry.npm, entry.id),
        npm: entry.npm
      });
    }
  }

  return results.slice(0, 20);
}

// ========== 模型级元数据匹配（供自动同步使用，纯函数便于离线测试） ==========
// models.dev 的 cost 单位为「每百万 token」，本地价格字段为「每千 token」。

function toPerThousandPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round((n / 1000) * 1e6) / 1e6;
}

function pricesFromModelsDevCost(cost) {
  if (!cost || typeof cost !== 'object') return null;
  const input = toPerThousandPrice(cost.input);
  const output = toPerThousandPrice(cost.output);
  const cachedOutput = toPerThousandPrice(cost.cache_read);
  if (input == null && output == null && cachedOutput == null) return null;
  const prices = {};
  if (input != null) prices.input = input;
  if (output != null) prices.output = output;
  if (cachedOutput != null) prices.cached_output = cachedOutput;
  return prices;
}

function findModelEntry(models, modelId) {
  if (!models || typeof models !== 'object') return null;
  if (models[modelId]) return models[modelId];
  const target = String(modelId);
  for (const model of Object.values(models)) {
    if (!model || typeof model !== 'object') continue;
    const canonical = typeof model.canonical_model_id === 'string' ? model.canonical_model_id : '';
    if (!canonical) continue;
    if (canonical === target || canonical.endsWith(`/${target}`)) return model;
  }
  // 上游目录的大小写与本地不一致时（如 mistralai/Mistral-Large-4-1T-A52B），
  // 在本供应商内仅当大小写不敏感匹配唯一时才采用。
  const lower = target.toLowerCase();
  const caseInsensitive = [];
  for (const [key, model] of Object.entries(models)) {
    if (key.toLowerCase() !== lower) continue;
    if (!model || typeof model !== 'object') continue;
    caseInsensitive.push(model);
  }
  return caseInsensitive.length === 1 ? caseInsensitive[0] : null;
}

function modelBasename(value) {
  const raw = String(value || '').trim().replace(/^~/, '');
  if (!raw) return '';
  const slash = raw.lastIndexOf('/');
  return (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
}

function costSignature(cost) {
  if (!cost || typeof cost !== 'object') return null;
  if (cost.input == null && cost.output == null) return null;
  return JSON.stringify([cost.input ?? null, cost.output ?? null, cost.cache_read ?? null]);
}

// 基名匹配只作为最后兜底：忽略厂商前缀（如 gpt-6.1-sol 与 qwenwork-intl/gpt-6.1-sol），
// 仅当所有带价格的同名候选完全一致时才采用，避免误用不同厂商的报价。
function resolveModelBasenameConsensus(index, modelId) {
  const target = modelBasename(modelId);
  if (!target) return null;
  const candidates = [];
  for (const [providerId, entry] of Object.entries(index)) {
    for (const [key, model] of Object.entries(entry?.models || {})) {
      if (!model || typeof model !== 'object') continue;
      const canonical = typeof model.canonical_model_id === 'string' ? model.canonical_model_id : '';
      if (modelBasename(key) !== target && modelBasename(canonical) !== target) continue;
      candidates.push({ provider_id: providerId, model });
    }
  }
  const priced = candidates.filter(candidate => costSignature(candidate.model.cost));
  if (!priced.length) return null;
  if (new Set(priced.map(candidate => costSignature(candidate.model.cost))).size !== 1) return null;
  return { ...priced[0], confidence: 'global_basename' };
}

function modelFamilyName(value) {
  let name = modelBasename(value);
  if (!name) return '';
  name = name.replace(/:.*$/, '');
  return name.replace(/(?:[-_](?:free|batch|preview|latest|fast|low|medium|high|thinking|reasoning|mini|pro))+$/g, '');
}

// 仅用于向管理员推荐相近模型；不自动写入计费价格。
function findSimilarModelCandidates(index, modelId, limit = 5) {
  const targetBase = modelBasename(modelId).replace(/:.*$/, '');
  const targetFamily = modelFamilyName(modelId);
  if (!targetFamily || !index || typeof index !== 'object') return [];
  const candidates = [];
  for (const [providerId, entry] of Object.entries(index)) {
    for (const [key, model] of Object.entries(entry?.models || {})) {
      if (!model || typeof model !== 'object' || !model.cost) continue;
      if (model.cost.input == null && model.cost.output == null) continue;
      const canonical = typeof model.canonical_model_id === 'string' ? model.canonical_model_id : '';
      const bases = [modelBasename(key), modelBasename(canonical)].filter(Boolean);
      let match = '';
      if (bases.some(base => modelFamilyName(base) === targetFamily)) match = 'family';
      else if (bases.some(base => base.length >= 4 && targetBase.length >= 4 && (base.startsWith(targetBase) || targetBase.startsWith(base)))) match = 'prefix';
      if (!match) continue;
      candidates.push({
        provider_id: providerId,
        model_id: key,
        canonical_model_id: canonical,
        cost: model.cost,
        match,
      });
    }
  }
  return candidates
    .sort((left, right) => (left.match === 'family' ? 0 : 1) - (right.match === 'family' ? 0 : 1)
      || left.provider_id.localeCompare(right.provider_id)
      || left.model_id.localeCompare(right.model_id))
    .slice(0, limit);
}

// 匹配优先级：供应商登记的 models.dev id 精确匹配 → 全局模型 id 唯一匹配。
// 全局匹配到多个供应商视为置信度不足，返回 null（只同步目录、跳过元数据）。
function resolveModelMetadata(index, provider, modelId) {
  if (!index || typeof index !== 'object' || !modelId) return null;
  const registered = String(provider?.models_dev_provider_id || '').trim();
  if (registered && index[registered]) {
    const model = findModelEntry(index[registered].models, modelId);
    if (model) return { provider_id: registered, model, confidence: 'registered' };
  }
  const matches = [];
  for (const [providerId, entry] of Object.entries(index)) {
    const model = findModelEntry(entry?.models, modelId);
    if (model) {
      matches.push({ provider_id: providerId, model, confidence: 'global' });
      if (matches.length > 1) break;
    }
  }
  if (matches.length === 1) return matches[0];
  return resolveModelBasenameConsensus(index, modelId);
}

// 参考价始终刷新；实际价仅在本地为 0/空时回填，管理员已设价格不被覆盖。
function buildModelPriceUpdate(current, modelEntry) {
  const prices = pricesFromModelsDevCost(modelEntry?.cost);
  if (!prices) return null;
  const update = {};
  if (prices.input != null) update.reference_input_price_per_1k_tokens = prices.input;
  if (prices.output != null) update.reference_output_price_per_1k_tokens = prices.output;
  if (prices.cached_output != null) update.reference_cached_output_price_per_1k_tokens = prices.cached_output;
  const actualPairs = [
    ['input', 'input_price_per_1k_tokens'],
    ['output', 'output_price_per_1k_tokens'],
    ['cached_output', 'cached_output_price_per_1k_tokens'],
  ];
  for (const [priceKey, column] of actualPairs) {
    if (prices[priceKey] == null) continue;
    const currentValue = Number(current?.[column]);
    if (!Number.isFinite(currentValue) || currentValue === 0) update[column] = prices[priceKey];
  }
  return Object.keys(update).length ? update : null;
}

// models.dev 条目的目录元数据 → models 表列（发布日期、推理、图片输入）。
// 缺失时返回空对象，由模板引擎回退到价格与命名词法推导。
function buildModelMetadataUpdate(modelEntry) {
  if (!modelEntry || typeof modelEntry !== 'object') return null;
  const update = {};
  const released = modelEntry.release_date || modelEntry.releaseDate || modelEntry.release || modelEntry.knowledge_cutoff;
  if (typeof released === 'string' && /^\d{4}-\d{2}-\d{2}/.test(released)) {
    update.release_date = released.slice(0, 10);
  }
  if (typeof modelEntry.reasoning === 'boolean') update.reasoning = modelEntry.reasoning;
  const modalities = modelEntry.modalities && typeof modelEntry.modalities === 'object' ? modelEntry.modalities : null;
  const input = Array.isArray(modalities?.input) ? modalities.input : (Array.isArray(modelEntry.input_modalities) ? modelEntry.input_modalities : null);
  if (input) update.supports_images = input.some(m => String(m).toLowerCase() === 'image');
  else if (modelEntry.attachment === true) update.supports_images = true;
  return Object.keys(update).length ? update : null;
}

async function lookupModelMetadata(provider, modelId) {
  const index = await fetchProvidersIndex();
  return resolveModelMetadata(index, provider, modelId);
}

module.exports = { lookupProvider, searchProviders, fetchProvidersIndex, getCacheStatus, resetCacheStats, resolveModelMetadata, findSimilarModelCandidates, buildModelPriceUpdate, buildModelMetadataUpdate, pricesFromModelsDevCost, lookupModelMetadata };
