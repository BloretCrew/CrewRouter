'use strict';

// 供应商额度查询方式注册表：内置方式 + 插件动态注册的方式。
// 插件经 ctx.registerQuotaMode 注册，仅在 trusted-in-process 模式可用，宿主卸载插件时注销。

const MODE_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const MAX_MODES_PER_PLUGIN = 20;

const BUILTIN_QUOTA_MODES = new Set([
  'script',
  'opencode_go',
  'codex_wham',
  'grok_billing',
  'ark_inference',
  'ark_afp',
  'commandcode',
  'newapi',
  'deepseek',
  'openrouter',
  'moonshot',
  'siliconflow',
  'cursor',
  'cpa',
  'magpie',
]);

// 按 Key / 账户独立计费的内置额度方式：多 Key 供应商应逐 Key 查询额度。
const BUILTIN_PER_KEY_QUOTA_MODES = new Set(['script', 'opencode_go', 'commandcode', 'newapi', 'cursor', 'deepseek']);

const pluginModes = new Map();

function isBuiltinQuotaMode(mode) {
  return BUILTIN_QUOTA_MODES.has(String(mode || '').toLowerCase());
}

function normalizePluginMode(mode) {
  return String(mode || '').trim().toLowerCase();
}

const CONFIG_FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'secret', 'textarea', 'json', 'array']);
const CONFIG_FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const MAX_CONFIG_FIELDS = 30;

function normalizeConfigFields(fields, mode) {
  if (fields === undefined) return [];
  if (!Array.isArray(fields)) throw new Error(`registerQuotaMode 方式 ${mode} 的 configFields 必须是数组`);
  if (fields.length > MAX_CONFIG_FIELDS) throw new Error(`registerQuotaMode 方式 ${mode} 的 configFields 最多 ${MAX_CONFIG_FIELDS} 项`);
  const output = [];
  const seen = new Set();
  for (const raw of fields) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`registerQuotaMode 方式 ${mode} 的 configFields 项必须是对象`);
    const key = String(raw.key || '').trim();
    if (!CONFIG_FIELD_NAME.test(key)) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段名无效: ${raw.key}`);
    if (seen.has(key)) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段重复: ${key}`);
    seen.add(key);
    const type = String(raw.type || 'string').toLowerCase();
    if (!CONFIG_FIELD_TYPES.has(type)) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key} 类型不受支持: ${type}`);
    const field = {
      key,
      type,
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 100) : key,
      description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 300) : '',
      required: raw.required === true,
    };
    if (['string', 'textarea', 'secret'].includes(type)) {
      for (const bound of ['min', 'max']) {
        if (raw[bound] !== undefined) {
          if (!Number.isFinite(Number(raw[bound])) || Number(raw[bound]) < 0) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key}.${bound} 必须是非负数字`);
          field[bound] = Number(raw[bound]);
        }
      }
    } else if (['number', 'integer'].includes(type)) {
      for (const bound of ['min', 'max']) {
        if (raw[bound] !== undefined) {
          if (!Number.isFinite(Number(raw[bound]))) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key}.${bound} 必须是数字`);
          field[bound] = Number(raw[bound]);
        }
      }
      if (field.min !== undefined && field.max !== undefined && field.min > field.max) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key}.min 不能大于 max`);
    }
    if (raw.options !== undefined) {
      if (!Array.isArray(raw.options) || !raw.options.length || raw.options.length > 100) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key}.options 必须是 1–100 项数组`);
      field.options = raw.options.map(option => (typeof option === 'object' && option
        ? { value: option.value, label: String(option.label || option.value).slice(0, 100) }
        : { value: option, label: String(option) }));
      if (!['string', 'number', 'integer'].includes(type)) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key} 不支持 options`);
    }
    if (type === 'secret' && raw.default !== undefined) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key} 是 secret，不能设置默认值`);
    if (raw.default !== undefined) {
      const defaultError = validateConfigValue(key, raw.default, field);
      if (defaultError) throw new Error(`registerQuotaMode 方式 ${mode} 的配置字段 ${key}.default 无效: ${defaultError}`);
      field.default = raw.default;
    }
    output.push(field);
  }
  return output;
}

function validateConfigValue(key, value, field) {
  if (value === undefined || value === null) return field.required ? `${key} 为必填项` : null;
  if (field.type === 'boolean') return typeof value === 'boolean' ? null : `${key} 必须是布尔值`;
  if (field.type === 'number') return typeof value === 'number' && Number.isFinite(value) ? null : `${key} 必须是有限数字`;
  if (field.type === 'integer') return Number.isSafeInteger(value) ? null : `${key} 必须是安全整数`;
  if (field.type === 'json') {
    try { JSON.stringify(value); } catch { return `${key} 必须是可序列化的 JSON`; }
    return null;
  }
  if (field.type === 'array') return Array.isArray(value) ? null : `${key} 必须是数组`;
  if (typeof value !== 'string') return `${key} 必须是字符串`;
  if (field.type === 'secret') return null;
  if (field.min !== undefined && value.length < field.min) return `${key} 长度不能小于 ${field.min}`;
  if (field.max !== undefined && value.length > field.max) return `${key} 长度不能大于 ${field.max}`;
  if (field.type === 'textarea' && value.length > 20000) return `${key} 长度不能大于 20000`;
  if (field.options && !field.options.some(option => option.value === value)) return `${key} 必须是允许的选项之一`;
  return null;
}

function validateConfig(config, fields) {
  if (!fields || !fields.length) return null;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return '额度配置必须是 JSON 对象';
  for (const key of Object.keys(config)) {
    if (!fields.some(field => field.key === key)) return `不支持的额度配置项: ${key}`;
  }
  for (const field of fields) {
    const error = validateConfigValue(field.key, config[field.key], field);
    if (error) return error;
  }
  return null;
}

function applyConfigDefaults(config, fields) {
  const output = { ...(config && typeof config === 'object' && !Array.isArray(config) ? config : {}) };
  for (const field of fields || []) {
    if (!Object.prototype.hasOwnProperty.call(output, field.key) && field.default !== undefined) output[field.key] = field.default;
  }
  return output;
}

/**
 * 注册插件额度查询方式。
 * @param {{
 *   pluginId: string, mode: string, label?: string, description?: string, perKey?: boolean, fetch: Function,
 *   normalize?: Function, configFields?: Array<object>, defaultThreshold?: number|object, scheduleInterval?: number
 * }} definition
 */
function register(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerQuotaMode 需要插件 ID');
  const mode = normalizePluginMode(definition.mode);
  if (!MODE_PATTERN.test(mode)) throw new Error(`registerQuotaMode 方式名无效: ${definition.mode}`);
  if (BUILTIN_QUOTA_MODES.has(mode)) throw new Error(`registerQuotaMode 方式名与内置方式冲突: ${mode}`);
  if (typeof definition.fetch !== 'function') throw new Error('registerQuotaMode 需要 fetch 函数');
  if (definition.normalize !== undefined && typeof definition.normalize !== 'function') throw new Error('registerQuotaMode 的 normalize 必须是函数');
  const existing = pluginModes.get(mode);
  if (existing && existing.pluginId !== pluginId) throw new Error(`registerQuotaMode 方式名已被其他插件占用: ${mode}`);
  const ownCount = [...pluginModes.values()].filter(item => item.pluginId === pluginId && item.mode !== mode).length;
  if (!existing && ownCount >= MAX_MODES_PER_PLUGIN) throw new Error(`registerQuotaMode 每个插件最多注册 ${MAX_MODES_PER_PLUGIN} 个方式`);
  if (definition.scheduleInterval !== undefined) {
    const interval = Number(definition.scheduleInterval);
    if (!Number.isFinite(interval) || interval < 600) throw new Error('registerQuotaMode 的 scheduleInterval 必须是不小于 600 的秒数');
  }
  const defaultThreshold = normalizeThreshold(definition.defaultThreshold, mode);
  const label = typeof definition.label === 'string' && definition.label.trim()
    ? definition.label.trim().slice(0, 100)
    : mode;
  const description = typeof definition.description === 'string' ? definition.description.trim().slice(0, 500) : '';
  const configFields = normalizeConfigFields(definition.configFields, mode);
  const entry = {
    mode, pluginId, label, description, perKey: definition.perKey === true,
    fetch: definition.fetch,
    normalize: typeof definition.normalize === 'function' ? definition.normalize : null,
    configFields,
    defaultThreshold,
    scheduleInterval: definition.scheduleInterval !== undefined ? Math.floor(Number(definition.scheduleInterval)) : null,
  };
  pluginModes.set(mode, entry);
  return { mode: entry.mode, label: entry.label, description: entry.description, perKey: entry.perKey };
}

function normalizeThreshold(value, mode) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return { remaining: value };
  if (typeof value === 'object' && !Array.isArray(value)) {
    const remaining = Number(value.remaining);
    const percent = Number(value.percent);
    const out = {};
    if (Number.isFinite(remaining) && remaining >= 0) out.remaining = remaining;
    if (Number.isFinite(percent) && percent >= 0 && percent <= 100) out.percent = percent;
    if (Object.keys(out).length) return out;
  }
  throw new Error(`registerQuotaMode 方式 ${mode} 的 defaultThreshold 无效`);
}

function publicEntry(entry) {
  return {
    mode: entry.mode,
    label: entry.label,
    description: entry.description,
    perKey: entry.perKey,
    configFields: entry.configFields,
    defaultThreshold: entry.defaultThreshold,
    scheduleInterval: entry.scheduleInterval,
  };
}

function unregisterPlugin(pluginId) {
  let removed = 0;
  for (const [mode, entry] of pluginModes.entries()) {
    if (entry.pluginId === pluginId) {
      pluginModes.delete(mode);
      removed++;
    }
  }
  return removed;
}

function getQuotaMode(mode) {
  return pluginModes.get(normalizePluginMode(mode)) || null;
}

function isKnownQuotaMode(mode) {
  const normalized = String(mode || 'script').toLowerCase();
  return isBuiltinQuotaMode(normalized) || pluginModes.has(normalized);
}

function isPerKeyQuotaMode(mode) {
  const normalized = String(mode || 'script').toLowerCase();
  if (BUILTIN_PER_KEY_QUOTA_MODES.has(normalized)) return true;
  const entry = pluginModes.get(normalized);
  return !!(entry && entry.perKey === true);
}

/** 管理端 UI 可用的插件方式元数据（不暴露 fetch 实现） */
function listPluginQuotaModes() {
  return [...pluginModes.values()]
    .map(entry => ({
      value: entry.mode,
      label: entry.label,
      description: entry.description,
      pluginId: entry.pluginId,
      perKey: entry.perKey === true,
      configFields: entry.configFields,
      defaultThreshold: entry.defaultThreshold,
      scheduleInterval: entry.scheduleInterval,
    }))
    .sort((left, right) => left.label.localeCompare(right.label) || left.value.localeCompare(right.value));
}

function resetQuotaModes() {
  pluginModes.clear();
}

module.exports = {
  BUILTIN_QUOTA_MODES,
  BUILTIN_PER_KEY_QUOTA_MODES,
  isBuiltinQuotaMode,
  register,
  unregisterPlugin,
  getQuotaMode,
  isKnownQuotaMode,
  isPerKeyQuotaMode,
  listPluginQuotaModes,
  validateConfig,
  applyConfigDefaults,
  resetQuotaModes,
};
