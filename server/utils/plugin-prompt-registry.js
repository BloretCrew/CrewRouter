'use strict';

// 插件请求扩展注册表：提示词模板（registerPromptTemplate）与上下文提供者（registerContextProvider）。
// 宿主在请求进入上游前合并模板/上下文，只追加 system/instructions 文本，不改用户消息与工具定义。
// 所有钩子/提供者异常都 fail-open（记录日志并保持原请求），绝不影响主流程。

const Logger = require('../logger');

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const MAX_PER_PLUGIN = 20;
const MAX_CONTEXT_CHARS = 4000;
const MAX_TOTAL_CONTEXT_CHARS = 16000;
const MAX_TEMPLATE_CHARS = 8000;

const templates = new Map();
const contextProviders = new Map();

function normalizeName(value) { return String(value || '').trim().toLowerCase(); }
function countForPlugin(map, pluginId) {
  let count = 0;
  for (const entry of map.values()) if (entry.pluginId === pluginId) count++;
  return count;
}
function normalizeMatch(match) {
  if (match === undefined || match === null) return null;
  if (typeof match === 'function') return match;
  if (typeof match === 'object' && !Array.isArray(match)) return match;
  throw new Error('match 必须是函数或匹配条件对象');
}
function matchRequest(match, ctx) {
  if (!match) return false;
  if (typeof match === 'function') return match(ctx) === true;
  if (Array.isArray(match.requestTypes) && !match.requestTypes.includes(ctx.requestType)) return false;
  if (Array.isArray(match.models) && !match.models.includes(ctx.model)) return false;
  if (Array.isArray(match.modelPrefixes) && !match.modelPrefixes.some(prefix => String(ctx.model || '').startsWith(prefix))) return false;
  return true;
}

function registerTemplate(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerPromptTemplate 需要插件 ID');
  const name = normalizeName(definition.name);
  if (!NAME_PATTERN.test(name)) throw new Error(`提示词模板名称无效: ${definition.name || ''}`);
  if (templates.has(name)) throw new Error(`提示词模板 ${name} 已被注册`);
  if (countForPlugin(templates, pluginId) >= MAX_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_PER_PLUGIN} 个提示词模板`);
  if (typeof definition.build !== 'function' && typeof definition.template !== 'string') {
    throw new Error(`提示词模板 ${name} 需要 build 函数或 template 字符串`);
  }
  const entry = {
    pluginId,
    name,
    description: String(definition.description || '').slice(0, 500),
    build: typeof definition.build === 'function' ? definition.build : null,
    template: typeof definition.template === 'string' ? definition.template : null,
    match: normalizeMatch(definition.match),
    priority: Number.isFinite(Number(definition.priority)) ? Number(definition.priority) : 100,
  };
  templates.set(name, entry);
  Logger.info(`[plugins] ${pluginId} 注册了提示词模板 ${name}`);
  return { name: entry.name, description: entry.description };
}

function registerContextProvider(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerContextProvider 需要插件 ID');
  const name = normalizeName(definition.name);
  if (!NAME_PATTERN.test(name)) throw new Error(`上下文提供者名称无效: ${definition.name || ''}`);
  if (contextProviders.has(name)) throw new Error(`上下文提供者 ${name} 已被注册`);
  if (countForPlugin(contextProviders, pluginId) >= MAX_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_PER_PLUGIN} 个上下文提供者`);
  if (typeof definition.provide !== 'function') throw new Error(`上下文提供者 ${name} 需要 provide 函数`);
  const entry = {
    pluginId,
    name,
    description: String(definition.description || '').slice(0, 500),
    provide: definition.provide,
    match: normalizeMatch(definition.match),
    priority: Number.isFinite(Number(definition.priority)) ? Number(definition.priority) : 100,
  };
  contextProviders.set(name, entry);
  Logger.info(`[plugins] ${pluginId} 注册了上下文提供者 ${name}`);
  return { name: entry.name, description: entry.description };
}

function renderTemplate(entry, ctx) {
  if (entry.build) {
    const value = entry.build(ctx);
    return typeof value === 'string' ? value : '';
  }
  const vars = (ctx.vars && typeof ctx.vars === 'object') ? ctx.vars : {};
  return entry.template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, key) => {
    if (key === 'model') return String(ctx.model || '');
    if (key === 'requestType') return String(ctx.requestType || '');
    if (key === 'user' && ctx.user) return String(ctx.user.username || ctx.user.id || '');
    const path = key.startsWith('vars.') ? key.slice(5) : key;
    const value = path.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), vars);
    return value === undefined || value === null ? '' : String(value);
  });
}

function appendSystemText(body, text) {
  if (!body || typeof body !== 'object' || !text) return false;
  if (typeof body.system === 'string') {
    body.system = body.system ? `${body.system}\n\n${text}` : text;
    return true;
  }
  if (Array.isArray(body.system)) {
    body.system.push({ type: 'text', text });
    return true;
  }
  if (typeof body.instructions === 'string') {
    body.instructions = body.instructions ? `${body.instructions}\n\n${text}` : text;
    return true;
  }
  if (Array.isArray(body.messages)) {
    const first = body.messages[0];
    if (first && first.role === 'system') {
      if (typeof first.content === 'string') first.content = first.content ? `${first.content}\n\n${text}` : text;
      else if (Array.isArray(first.content)) first.content.push({ type: 'text', text });
      else first.content = text;
    } else {
      body.messages.unshift({ role: 'system', content: text });
    }
    return true;
  }
  const gemini = body.generateContentRequest && typeof body.generateContentRequest === 'object' ? body.generateContentRequest : body;
  const key = gemini.systemInstruction !== undefined ? 'systemInstruction' : (gemini.system_instruction !== undefined ? 'system_instruction' : null);
  if (key) {
    const target = gemini[key];
    if (target && typeof target === 'object') {
      if (!Array.isArray(target.parts)) target.parts = [];
      target.parts.push({ text });
      return true;
    }
    gemini[key] = { parts: [{ text }] };
    return true;
  }
  return false;
}

/**
 * 在请求进入上游前自动应用匹配的提示词模板与上下文提供者。
 * 只追加 system/instructions 文本，不修改 messages/user/tools；无注册时零开销。
 */
async function applyRequestExtensions(req, meta = {}) {
  if (!templates.size && !contextProviders.size) return { appliedTemplates: [], appliedContextProviders: [] };
  if (req && req.__pluginRequestExtensionsApplied) return { appliedTemplates: [], appliedContextProviders: [] };
  if (req) req.__pluginRequestExtensionsApplied = true;
  const body = req?.body;
  if (!body || typeof body !== 'object') return { appliedTemplates: [], appliedContextProviders: [] };
  const ctx = {
    request: req,
    body,
    model: meta.model || body.model || req?._requestedModel || null,
    requestType: meta.requestType || 'gateway',
    user: req?.apiUser?.userId ? { id: req.apiUser.userId, username: req.apiUser.username || '', teamId: req.apiUser.teamId ?? null } : null,
    vars: body?.metadata?.prompt_vars || body?.crewrouter_prompt_vars || {},
  };
  const appliedTemplates = [];
  const sortedTemplates = [...templates.values()].sort((a, b) => a.priority - b.priority);
  for (const entry of sortedTemplates) {
    try {
      if (!entry.match || !matchRequest(entry.match, ctx)) continue;
      const text = String(renderTemplate(entry, ctx) || '').slice(0, MAX_TEMPLATE_CHARS);
      if (!text) continue;
      if (appendSystemText(body, text)) appliedTemplates.push(entry.name);
    } catch (error) {
      Logger.warn(`[plugins] 提示词模板 ${entry.name} 应用失败（已忽略）: ${error.message}`);
    }
  }
  const appliedContextProviders = [];
  let totalChars = 0;
  const sortedProviders = [...contextProviders.values()].sort((a, b) => a.priority - b.priority);
  for (const entry of sortedProviders) {
    try {
      if (entry.match && !matchRequest(entry.match, ctx)) continue;
      const out = await Promise.race([
        Promise.resolve().then(() => entry.provide(ctx)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('上下文提供者超时')), 1500)),
      ]);
      const raw = Array.isArray(out) ? out : (out === undefined || out === null ? [] : [out]);
      const texts = raw
        .map(item => (typeof item === 'string' ? item : (item && typeof item.system === 'string' ? item.system : '')))
        .filter(Boolean)
        .map(text => text.slice(0, MAX_CONTEXT_CHARS));
      if (!texts.length) continue;
      const remaining = MAX_TOTAL_CONTEXT_CHARS - totalChars;
      if (remaining <= 0) break;
      const joined = texts.join('\n\n').slice(0, remaining);
      if (!joined) continue;
      if (appendSystemText(body, joined)) {
        totalChars += joined.length;
        appliedContextProviders.push(entry.name);
      }
    } catch (error) {
      Logger.warn(`[plugins] 上下文提供者 ${entry.name} 失败（已忽略）: ${error.message}`);
    }
  }
  return { appliedTemplates, appliedContextProviders };
}

function renderByName(name, vars = {}, ctx = {}) {
  const entry = templates.get(normalizeName(name));
  if (!entry) throw new Error(`未知提示词模板: ${String(name)}`);
  return renderTemplate(entry, { ...ctx, vars });
}

function listTemplates() {
  return [...templates.values()].map(({ pluginId, name, description }) => ({ pluginId, name, description }));
}
function listContextProviders() {
  return [...contextProviders.values()].map(({ pluginId, name, description }) => ({ pluginId, name, description }));
}
function unregisterPlugin(pluginId) {
  let removed = 0;
  for (const [name, entry] of templates.entries()) {
    if (entry.pluginId === pluginId) { templates.delete(name); removed++; }
  }
  for (const [name, entry] of contextProviders.entries()) {
    if (entry.pluginId === pluginId) { contextProviders.delete(name); removed++; }
  }
  return removed;
}
function reset() { templates.clear(); contextProviders.clear(); }

module.exports = {
  registerTemplate,
  registerContextProvider,
  applyRequestExtensions,
  appendSystemText,
  renderTemplate,
  renderByName,
  listTemplates,
  listContextProviders,
  unregisterPlugin,
  reset,
};
