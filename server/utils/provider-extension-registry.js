'use strict';

// 插件注册的供应商扩展能力：上游格式、密钥获取方式、模型列表来源、价格目录解析、代理解析、凭据导入。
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
};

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
  registerFormat,
  registerKeyMode,
  registerModelSource,
  registerBillingRateParser,
  registerProxyResolver,
  registerCredentialImporter,
  getFormat: name => get('formats', name),
  listFormats: () => list('formats'),
  isRegisteredFormat: name => !!get('formats', name),
  isSupportedFormat: name => BUILTIN_FORMATS.has(normalizeName(name)) || !!get('formats', name),
  getKeyMode: name => get('keyModes', name),
  getModelSource: name => get('modelSources', name),
  getBillingRateParser: name => get('billingRateParsers', name),
  getProxyResolver: name => get('proxyResolvers', name),
  getCredentialImporter: name => get('credentialImporters', name),
  listKeyModes: () => list('keyModes'),
  listModelSources: () => list('modelSources'),
  listBillingRateParsers: () => list('billingRateParsers'),
  listProxyResolvers: () => list('proxyResolvers'),
  listCredentialImporters: () => list('credentialImporters'),
  isRegisteredKeyMode: name => !!get('keyModes', name),
  isRegisteredModelSource: name => !!get('modelSources', name),
  isRegisteredBillingRateParser: name => !!get('billingRateParsers', name),
  isRegisteredProxyResolver: name => !!get('proxyResolvers', name),
  isRegisteredCredentialImporter: name => !!get('credentialImporters', name),
  unregisterPlugin,
  reset,
};
