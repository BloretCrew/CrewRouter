'use strict';

// 插件工具注册表：插件经 ctx.registerTool 注册工具，由 Agent 管理助手与 MCP 工具集共用。
// 工具声明必须包含 name / description / inputSchema / handler；写操作工具沿用 Agent 审批机制。
// 卸载插件时自动注销，每个插件最多注册 MAX_TOOLS_PER_PLUGIN 个工具。

const Logger = require('../logger');

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const MAX_TOOLS_PER_PLUGIN = 20;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 120000;

const tools = new Map();

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('插件工具需要 inputSchema 对象');
  }
  return schema;
}

function validateArgs(schema, args) {
  if (!schema || typeof schema !== 'object') return null;
  const value = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (value[key] === undefined || value[key] === null || value[key] === '') {
        return `缺少必填参数: ${key}`;
      }
    }
  }
  if (properties) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(properties, key) && schema.additionalProperties === false) {
        return `不支持的参数: ${key}`;
      }
    }
    for (const [key, prop] of Object.entries(properties)) {
      const item = value[key];
      if (item === undefined || item === null) continue;
      if (prop && typeof prop === 'object') {
        const type = prop.type;
        if (type === 'string' && typeof item !== 'string') return `参数 ${key} 必须是字符串`;
        if (type === 'number' && (typeof item !== 'number' || !Number.isFinite(item))) return `参数 ${key} 必须是数字`;
        if (type === 'integer' && !Number.isSafeInteger(item)) return `参数 ${key} 必须是整数`;
        if (type === 'boolean' && typeof item !== 'boolean') return `参数 ${key} 必须是布尔值`;
        if (type === 'array' && !Array.isArray(item)) return `参数 ${key} 必须是数组`;
        if (type === 'object' && (typeof item !== 'object' || Array.isArray(item))) return `参数 ${key} 必须是对象`;
        if (Array.isArray(prop.enum) && prop.enum.length && !prop.enum.includes(item)) return `参数 ${key} 必须是允许的选项之一`;
        if (typeof item === 'number' || typeof item === 'string') {
          if (prop.minimum !== undefined && item < prop.minimum) return `参数 ${key} 不能小于 ${prop.minimum}`;
          if (prop.maximum !== undefined && item > prop.maximum) return `参数 ${key} 不能大于 ${prop.maximum}`;
        }
        if (typeof item === 'string' && prop.maxLength !== undefined && item.length > prop.maxLength) {
          return `参数 ${key} 长度不能超过 ${prop.maxLength}`;
        }
        if (Array.isArray(item) && prop.maxItems !== undefined && item.length > prop.maxItems) {
          return `参数 ${key} 最多 ${prop.maxItems} 项`;
        }
      }
    }
  }
  return null;
}

function register(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerTool 需要插件 ID');
  const name = String(definition.name || '').trim();
  if (!TOOL_NAME_PATTERN.test(name)) throw new Error(`插件工具名称无效（需为 2-64 位小写字母/数字/下划线）: ${definition.name || ''}`);
  if (tools.has(name)) {
    const existing = tools.get(name);
    if (existing.pluginId === pluginId) throw new Error(`插件工具 ${name} 已被当前插件注册`);
    throw new Error(`插件工具 ${name} 已被其他插件占用`);
  }
  const ownCount = [...tools.values()].filter(item => item.pluginId === pluginId).length;
  if (ownCount >= MAX_TOOLS_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_TOOLS_PER_PLUGIN} 个工具`);
  if (typeof definition.handler !== 'function') throw new Error(`插件工具 ${name} 需要 handler 函数`);
  const description = typeof definition.description === 'string' ? definition.description.trim().slice(0, 1000) : '';
  if (!description) throw new Error(`插件工具 ${name} 需要 description`);
  const inputSchema = normalizeSchema(definition.inputSchema);
  const timeoutMs = definition.timeoutMs === undefined
    ? DEFAULT_TIMEOUT_MS
    : Number(definition.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`插件工具 ${name} 的 timeoutMs 必须在 100-${MAX_TIMEOUT_MS} 之间`);
  }
  const agents = Array.isArray(definition.agents)
    ? definition.agents.map(agent => String(agent || '').trim()).filter(Boolean).slice(0, 50)
    : null;
  const entry = {
    pluginId,
    name,
    description,
    inputSchema,
    handler: definition.handler,
    write: definition.write === true,
    adminOnly: definition.adminOnly === true,
    requiredScope: typeof definition.requiredScope === 'string' ? definition.requiredScope : null,
    timeoutMs,
    agents,
    hiddenForAgents: Array.isArray(definition.hiddenForAgents)
      ? definition.hiddenForAgents.map(agent => String(agent || '').trim()).filter(Boolean).slice(0, 50)
      : [],
  };
  tools.set(name, entry);
  Logger.info(`[plugins] ${pluginId} 注册了工具 ${name}`);
  return {
    name: entry.name,
    description: entry.description,
    inputSchema: entry.inputSchema,
    write: entry.write,
    timeoutMs: entry.timeoutMs,
    agents: entry.agents,
  };
}

function get(name) {
  return tools.get(String(name || '')) || null;
}

function isPluginTool(name) {
  return tools.has(String(name || ''));
}

function isWriteTool(name) {
  const entry = tools.get(String(name || ''));
  return !!(entry && entry.write);
}

function listPluginTools() {
  return [...tools.values()].map(entry => ({
    name: entry.name,
    description: entry.description,
    inputSchema: entry.inputSchema,
    write: entry.write,
    adminOnly: entry.adminOnly,
    requiredScope: entry.requiredScope,
    timeoutMs: entry.timeoutMs,
    agents: entry.agents,
    hiddenForAgents: entry.hiddenForAgents,
    pluginId: entry.pluginId,
  }));
}

function listForContext(ctx = {}) {
  const agent = ctx.agent ? String(ctx.agent) : null;
  return [...tools.values()].filter(entry => {
    if (entry.adminOnly && ctx.isAdmin === false) return false;
    if (entry.requiredScope && Array.isArray(ctx.scopes) && !ctx.scopes.includes(entry.requiredScope)) return false;
    if (agent && entry.hiddenForAgents.includes(agent)) return false;
    if (agent && entry.agents && entry.agents.length && !entry.agents.includes(agent)) return false;
    return true;
  });
}

async function execute(name, args, ctx = {}) {
  const entry = tools.get(String(name || ''));
  if (!entry) return { error: '未知工具' };
  const argError = validateArgs(entry.inputSchema, args);
  if (argError) return { error: argError, code: 'invalid_arguments' };
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('插件工具执行超时'));
        reject(new Error('插件工具执行超时'));
      }, entry.timeoutMs || DEFAULT_TIMEOUT_MS);
      timer.unref?.();
    });
    const callCtx = { ...ctx, signal: controller.signal };
    const result = await Promise.race([
      Promise.resolve().then(() => entry.handler(args && typeof args === 'object' ? args : {}, callCtx)),
      timeout,
    ]);
    if (result === undefined || result === null) return { ok: true };
    if (typeof result === 'object' && !Array.isArray(result)) return result;
    return { result };
  } catch (error) {
    Logger.warn(`[plugins] 工具 ${name} 执行失败: ${error.message}`);
    return { error: error.message || '插件工具执行失败', pluginId: entry.pluginId };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function unregisterPlugin(pluginId) {
  let removed = 0;
  for (const [name, entry] of tools.entries()) {
    if (entry.pluginId !== pluginId) continue;
    tools.delete(name);
    removed++;
  }
  return removed;
}

function reset() {
  tools.clear();
}

module.exports = {
  TOOL_NAME_PATTERN,
  MAX_TOOLS_PER_PLUGIN,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  register,
  get,
  isPluginTool,
  isWriteTool,
  listPluginTools,
  listForContext,
  execute,
  validateArgs,
  unregisterPlugin,
  reset,
};
