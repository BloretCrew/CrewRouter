'use strict';

// 插件注册的供应商扩展能力：上游格式、密钥获取方式、模型列表来源、价格目录解析、代理解析、凭据导入、
// 健康检查、Key 校验、模型元数据归一化、错误分类、重试策略、价格覆盖、凭据导出。
// 这些能力运行在宿主处理链路中，仅支持 trusted-in-process 插件；卸载插件时自动注销。

const Logger = require('../logger');

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const FORMAT_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;
const BUILTIN_FORMATS = new Set(['openai', 'anthropic', 'responses', 'gemini']);
const MAX_PER_PLUGIN = 20;

const CATEGORIES = {
  formats: {
    label: '上游格式',
    field: 'buildUrl',
    maps: new Map(),
    namePattern: FORMAT_NAME_PATTERN,
  },
  keyModes: {
    label: '密钥获取方式',
    field: 'fetch',
    maps: new Map(),
  },
  modelSources: {
    label: '模型列表来源',
    field: 'fetch',
    maps: new Map(),
  },
  billingRateParsers: {
    label: '价格目录解析方式',
    field: 'parse',
    maps: new Map(),
  },
  proxyResolvers: {
    label: '代理解析方式',
    field: 'resolve',
    maps: new Map(),
  },
  credentialImporters: {
    label: '凭据导入方式',
    field: 'parse',
    maps: new Map(),
  },
  healthChecks: {
    label: '供应商健康检查',
    field: 'check',
    maps: new Map(),
  },
  keyChecks: {
    label: 'Key 校验方式',
    field: 'check',
    maps: new Map(),
  },
  modelNormalizers: {
    label: '模型元数据归一化',
    field: 'normalize',
    maps: new Map(),
  },
  errorClassifiers: {
    label: '上游错误分类',
    field: 'classify',
    maps: new Map(),
  },
  retryPolicies: {
    label: '重试策略',
    field: 'decide',
    maps: new Map(),
  },
  priceOverrides: {
    label: '价格覆盖规则',
    field: 'apply',
    maps: new Map(),
  },
  credentialExporters: {
    label: '凭据导出方式',
    field: 'export',
    maps: new Map(),
  },
};

// 仅 internal 使用的分类（不直接暴露在供应商编辑页字段中，但仍可列出与查询）
const INTERNAL_CATEGORIES = new Set([
  'healthChecks', 'keyChecks', 'modelNormalizers', 'errorClassifiers',
  'retryPolicies', 'priceOverrides', 'credentialExporters',
]);

function normalizeName(value) {
  return String(value || '').trim().toLowerCase();
}

function countPluginEntries(pluginId) {
  let total = 0;
  for (const category of Object.values(CATEGORIES)) {
    for (const entry of category.maps.values()) {
      if (entry.pluginId === pluginId) total++;
    }
  }
  return total;
}

function register(categoryName, { pluginId, name, label, description, [CATEGORIES[categoryName].field]: handler, ...extra } = {}) {
  const category = CATEGORIES[categoryName];
  if (!category) throw new Error(`未知的供应商扩展类型: ${categoryName}`);
  if (!pluginId) throw new Error('注册供应商扩展需要插件 ID');
  const normalized = normalizeName(name);
  const pattern = category.namePattern || NAME_PATTERN;
  if (!pattern.test(normalized)) {
    throw new Error(`${category.label}名称无效（需为 2-32 位小写字母/数字/连字符/下划线）: ${name || ''}`);
  }
  if (typeof handler !== 'function') {
    throw new Error(`${category.label} ${normalized} 需要 ${category.field} 函数`);
  }
  if (categoryName === 'formats' && BUILTIN_FORMATS.has(normalized)) {
    throw new Error(`上游格式 ${normalized} 与内置格式冲突`);
  }
  const existing = category.maps.get(normalized);
  if (existing) {
    if (existing.pluginId === pluginId) {
      throw new Error(`${category.label} ${normalized} 已被当前插件注册`);
    }
    throw new Error(`${category.label} ${normalized} 已被其他插件占用`);
  }
  if (countPluginEntries(pluginId) >= MAX_PER_PLUGIN) {
    throw new Error(`每个插件最多注册 ${MAX_PER_PLUGIN} 项供应商扩展`);
  }
  const entry = {
    pluginId,
    name: normalized,
    value: normalized,
    label: String(label || normalized).slice(0, 100),
    description: String(description || '').slice(0, 500),
    [category.field]: handler,
    ...extra,
  };
  category.maps.set(normalized, entry);
  Logger.info(`[plugins] ${pluginId} 注册了${category.label} ${normalized}`);
  return {
    name: normalized,
    value: normalized,
    label: entry.label,
    description: entry.description,
  };
}

function registerFormat(definition = {}) {
  const result = register('formats', definition);
  const entry = get('formats', result.name);
  if (entry && definition && typeof definition === 'object') {
    for (const fn of ['encodeRequest', 'decodeResponse', 'decodeStreamEvent', 'authHeaders', 'buildTestUrl', 'buildTestBody', 'parseTestResponse']) {
      if (definition[fn] !== undefined && typeof definition[fn] !== 'function') {
        CATEGORIES.formats.maps.delete(result.name);
        throw new Error(`上游格式 ${result.name} 的 ${fn} 必须是函数`);
      }
      if (typeof definition[fn] === 'function') entry[fn] = definition[fn];
    }
  }
  return result;
}

function registerKeyMode(definition = {}) { return register('keyModes', definition); }
function registerModelSource(definition = {}) { return register('modelSources', definition); }
function registerBillingRateParser(definition = {}) { return register('billingRateParsers', definition); }
function registerProxyResolver(definition = {}) { return register('proxyResolvers', definition); }
function registerCredentialImporter(definition = {}) { return register('credentialImporters', definition); }
function registerHealthCheck(definition = {}) { return register('healthChecks', definition); }
function registerKeyCheck(definition = {}) { return register('keyChecks', definition); }
function registerModelNormalizer(definition = {}) { return register('modelNormalizers', definition); }
function registerErrorClassifier(definition = {}) { return register('errorClassifiers', definition); }
function registerRetryPolicy(definition = {}) { return register('retryPolicies', definition); }
function registerPriceOverride(definition = {}) { return register('priceOverrides', definition); }
function registerCredentialExporter(definition = {}) { return register('credentialExporters', definition); }

/**
 * 按类型查找适用于当前 provider 的扩展条目（如 healthChecks / keyChecks / errorClassifiers 等）。
 * 每个 provider 可通过 `provider.<field>` 指定具体名称；未指定时返回该分类全部条目（由宿主遍历）。
 * 名称来自 provider 行数据的列：health_check / key_check / model_normalizer / error_classifier / retry_policy / price_override / credential_exporter
 */
const PROVIDER_COLUMN = {
  healthChecks: 'health_check',
  keyChecks: 'key_check',
  modelNormalizers: 'model_normalizer',
  errorClassifiers: 'error_classifier',
  retryPolicies: 'retry_policy',
  priceOverrides: 'price_override',
  credentialExporters: 'credential_exporter',
};

function getForProvider(categoryName, provider) {
  const column = PROVIDER_COLUMN[categoryName];
  const name = column && provider ? normalizeName(provider[column]) : '';
  if (name) return get(categoryName, name);
  return null;
}

function listForProvider(categoryName, provider) {
  const column = PROVIDER_COLUMN[categoryName];
  const name = column && provider ? normalizeName(provider[column]) : '';
  if (name) {
    const entry = get(categoryName, name);
    return entry ? [entry] : [];
  }
  const category = CATEGORIES[categoryName];
  if (!category) return [];
  return [...category.maps.values()];
}

function get(categoryName, name) {
  const category = CATEGORIES[categoryName];
  if (!category) return null;
  return category.maps.get(normalizeName(name)) || null;
}

function list(categoryName) {
  const category = CATEGORIES[categoryName];
  if (!category) return [];
  return [...category.maps.values()]
    .map(entry => ({
      value: entry.value,
      name: entry.name,
      label: entry.label,
      description: entry.description,
      pluginId: entry.pluginId,
    }))
    .sort((a, b) => a.value.localeCompare(b.value));
}

function unregisterPlugin(pluginId) {
  let removed = 0;
  for (const category of Object.values(CATEGORIES)) {
    for (const [name, entry] of category.maps.entries()) {
      if (entry.pluginId !== pluginId) continue;
      category.maps.delete(name);
      removed++;
    }
  }
  return removed;
}

function reset() {
  for (const category of Object.values(CATEGORIES)) category.maps.clear();
}

module.exports = {
  NAME_PATTERN,
  MAX_PER_PLUGIN,
  BUILTIN_FORMATS,
  CATEGORIES,
  INTERNAL_CATEGORIES,
  registerFormat,
  registerKeyMode,
  registerModelSource,
  registerBillingRateParser,
  registerProxyResolver,
  registerCredentialImporter,
  registerHealthCheck,
  registerKeyCheck,
  registerModelNormalizer,
  registerErrorClassifier,
  registerRetryPolicy,
  registerPriceOverride,
  registerCredentialExporter,
  getFormat: name => get('formats', name),
  listFormats: () => list('formats'),
  isRegisteredFormat: name => !!get('formats', name),
  isSupportedFormat: name => BUILTIN_FORMATS.has(normalizeName(name)) || !!get('formats', name),
  getKeyMode: name => get('keyModes', name),
  getModelSource: name => get('modelSources', name),
  getBillingRateParser: name => get('billingRateParsers', name),
  getProxyResolver: name => get('proxyResolvers', name),
  getCredentialImporter: name => get('credentialImporters', name),
  getHealthCheck: name => get('healthChecks', name),
  getKeyCheck: name => get('keyChecks', name),
  getModelNormalizer: name => get('modelNormalizers', name),
  getErrorClassifier: name => get('errorClassifiers', name),
  getRetryPolicy: name => get('retryPolicies', name),
  getPriceOverride: name => get('priceOverrides', name),
  getCredentialExporter: name => get('credentialExporters', name),
  getForProvider,
  listForProvider,
  listKeyModes: () => list('keyModes'),
  listModelSources: () => list('modelSources'),
  listBillingRateParsers: () => list('billingRateParsers'),
  listProxyResolvers: () => list('proxyResolvers'),
  listCredentialImporters: () => list('credentialImporters'),
  listHealthChecks: () => list('healthChecks'),
  listKeyChecks: () => list('keyChecks'),
  listModelNormalizers: () => list('modelNormalizers'),
  listErrorClassifiers: () => list('errorClassifiers'),
  listRetryPolicies: () => list('retryPolicies'),
  listPriceOverrides: () => list('priceOverrides'),
  listCredentialExporters: () => list('credentialExporters'),
  isRegisteredKeyMode: name => !!get('keyModes', name),
  isRegisteredModelSource: name => !!get('modelSources', name),
  isRegisteredBillingRateParser: name => !!get('billingRateParsers', name),
  isRegisteredProxyResolver: name => !!get('proxyResolvers', name),
  isRegisteredCredentialImporter: name => !!get('credentialImporters', name),
  isRegisteredHealthCheck: name => !!get('healthChecks', name),
  isRegisteredKeyCheck: name => !!get('keyChecks', name),
  isRegisteredModelNormalizer: name => !!get('modelNormalizers', name),
  isRegisteredErrorClassifier: name => !!get('errorClassifiers', name),
  isRegisteredRetryPolicy: name => !!get('retryPolicies', name),
  isRegisteredPriceOverride: name => !!get('priceOverrides', name),
  isRegisteredCredentialExporter: name => !!get('credentialExporters', name),
  unregisterPlugin,
  reset,
};
