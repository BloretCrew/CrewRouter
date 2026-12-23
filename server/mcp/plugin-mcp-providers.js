'use strict';

// 插件提供的 MCP resources / prompts 注册表。
// 资源 URI 固定落在 crewrouter://plugins/<pluginId>/<name> 命名空间，prompt 名称固定加插件前缀，
// 避免覆盖内置资源/提示词；卸载插件时自动注销。

const Logger = require('../logger');

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const MAX_PER_PLUGIN = 20;
const resources = new Map();
const prompts = new Map();

function countForPlugin(map, pluginId) {
  let count = 0;
  for (const entry of map.values()) if (entry.pluginId === pluginId) count++;
  return count;
}

function registerResource(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerMcpResource 需要插件 ID');
  const name = String(definition.name || '').trim().toLowerCase();
  if (!NAME_PATTERN.test(name)) throw new Error(`MCP 资源名称无效: ${definition.name || ''}`);
  const expectedPrefix = `crewrouter://plugins/${pluginId}/`;
  const uri = String(definition.uri || `${expectedPrefix}${name}`);
  if (!uri.startsWith(expectedPrefix) || uri.length > 300 || /\s/.test(uri)) {
    throw new Error(`MCP 资源 URI 必须位于 ${expectedPrefix} 下`);
  }
  if (resources.has(uri)) throw new Error(`MCP 资源 ${uri} 已被注册`);
  if (countForPlugin(resources, pluginId) >= MAX_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_PER_PLUGIN} 个 MCP 资源`);
  if (typeof definition.read !== 'function') throw new Error(`MCP 资源 ${name} 需要 read 函数`);
  const entry = {
    pluginId,
    uri,
    name: String(definition.title || definition.name || name).slice(0, 100),
    description: String(definition.description || '').slice(0, 500),
    mimeType: String(definition.mimeType || 'application/json').slice(0, 100),
    read: definition.read,
  };
  resources.set(uri, entry);
  Logger.info(`[plugins] ${pluginId} 注册了 MCP 资源 ${uri}`);
  return { uri: entry.uri, name: entry.name, description: entry.description, mimeType: entry.mimeType };
}

function registerPrompt(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerMcpPrompt 需要插件 ID');
  const rawName = String(definition.name || '').trim().toLowerCase();
  if (!NAME_PATTERN.test(rawName)) throw new Error(`MCP Prompt 名称无效: ${definition.name || ''}`);
  const name = `${pluginId.replace(/-/g, '_')}_${rawName}`;
  if (prompts.has(name)) throw new Error(`MCP Prompt ${name} 已被注册`);
  if (countForPlugin(prompts, pluginId) >= MAX_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_PER_PLUGIN} 个 MCP Prompt`);
  if (typeof definition.get !== 'function') throw new Error(`MCP Prompt ${rawName} 需要 get 函数`);
  const args = Array.isArray(definition.arguments) ? definition.arguments.slice(0, 20).map(arg => ({
    name: String(arg?.name || '').slice(0, 64),
    description: String(arg?.description || '').slice(0, 300),
    required: arg?.required === true,
  })).filter(arg => arg.name) : [];
  const entry = {
    pluginId,
    name,
    description: String(definition.description || '').slice(0, 500),
    arguments: args,
    get: definition.get,
  };
  prompts.set(name, entry);
  Logger.info(`[plugins] ${pluginId} 注册了 MCP Prompt ${name}`);
  return { name: entry.name, description: entry.description, arguments: entry.arguments };
}

function listResources() {
  return [...resources.values()].map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType }));
}

async function readResource(uri, context = {}) {
  const entry = resources.get(String(uri || ''));
  if (!entry) return null;
  return entry.read({
    userId: context.authContext?.userId ?? context.req?.authUser?.id ?? null,
    isAdmin: context.authContext?.isAdmin === true,
    authType: context.authContext?.authType || null,
  });
}

function listPrompts() {
  return [...prompts.values()].map(({ name, description, arguments: args }) => ({ name, description, arguments: args }));
}

async function getPrompt(name, args = {}, context = {}) {
  const entry = prompts.get(String(name || ''));
  if (!entry) return null;
  const result = await entry.get(args && typeof args === 'object' ? args : {}, {
    userId: context.authContext?.userId ?? context.req?.authUser?.id ?? null,
    isAdmin: context.authContext?.isAdmin === true,
    authType: context.authContext?.authType || null,
  });
  if (typeof result === 'string') {
    return { description: entry.description, messages: [{ role: 'user', content: { type: 'text', text: result } }] };
  }
  return result;
}

function unregisterPlugin(pluginId) {
  let removed = 0;
  for (const [uri, entry] of resources.entries()) {
    if (entry.pluginId === pluginId) { resources.delete(uri); removed++; }
  }
  for (const [name, entry] of prompts.entries()) {
    if (entry.pluginId === pluginId) { prompts.delete(name); removed++; }
  }
  return removed;
}
function reset() { resources.clear(); prompts.clear(); }

module.exports = {
  registerResource,
  registerPrompt,
  listResources,
  readResource,
  listPrompts,
  getPrompt,
  unregisterPlugin,
  reset,
};
