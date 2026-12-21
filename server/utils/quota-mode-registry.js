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

/**
 * 注册插件额度查询方式。
 * @param {{ pluginId: string, mode: string, label?: string, description?: string, perKey?: boolean, fetch: Function }} definition
 */
function register(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerQuotaMode 需要插件 ID');
  const mode = normalizePluginMode(definition.mode);
  if (!MODE_PATTERN.test(mode)) throw new Error(`registerQuotaMode 方式名无效: ${definition.mode}`);
  if (BUILTIN_QUOTA_MODES.has(mode)) throw new Error(`registerQuotaMode 方式名与内置方式冲突: ${mode}`);
  if (typeof definition.fetch !== 'function') throw new Error('registerQuotaMode 需要 fetch 函数');
  const existing = pluginModes.get(mode);
  if (existing && existing.pluginId !== pluginId) throw new Error(`registerQuotaMode 方式名已被其他插件占用: ${mode}`);
  const ownCount = [...pluginModes.values()].filter(item => item.pluginId === pluginId && item.mode !== mode).length;
  if (!existing && ownCount >= MAX_MODES_PER_PLUGIN) throw new Error(`registerQuotaMode 每个插件最多注册 ${MAX_MODES_PER_PLUGIN} 个方式`);
  const label = typeof definition.label === 'string' && definition.label.trim()
    ? definition.label.trim().slice(0, 100)
    : mode;
  const description = typeof definition.description === 'string' ? definition.description.trim().slice(0, 500) : '';
  const entry = { mode, pluginId, label, description, perKey: definition.perKey === true, fetch: definition.fetch };
  pluginModes.set(mode, entry);
  return { mode: entry.mode, label: entry.label, description: entry.description, perKey: entry.perKey };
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
  resetQuotaModes,
};
