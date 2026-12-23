'use strict';

// 外部插件兼容适配层：把 OpenCode 风格插件 hooks 与 Pi 扩展 API 映射到 CrewRouter 插件能力。
// 仅用于 trusted-in-process 插件（manifest.compatibility = 'opencode' | 'pi'）。
// 外部插件必须通过 manifest 显式声明来源/版本/兼容类型；配置仍来自该插件自己的 plugin.json/config。

const path = require('path');
const Logger = require('../logger');

const SUPPORTED_EVENTS = [
  'gateway.request.completed.v1', 'gateway.request.failed.v1', 'usage.recorded.v1',
  'apikey.created.v1', 'apikey.updated.v1', 'apikey.revoked.v1', 'apikey.deleted.v1', 'apikey.rotated.v1',
  'provider.health.changed.v1', 'quota.updated.v1', 'policy.hit.v1', 'balance.low.v1',
  'task.failed.v1', 'model.health.changed.v1', 'plugin.lifecycle.v1',
];

function cleanName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
}

function toolNamePart(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/^_+|_+$/g, '');
}

function toolSchema(tool) {
  for (const key of ['inputSchema', 'parameters', 'args']) {
    const value = tool?.[key];
    if (value && typeof value === 'object' && (value.type === 'object' || value.properties)) return value;
  }
  return { type: 'object', properties: {} };
}

function normalizeModels(models) {
  if (Array.isArray(models)) {
    return models.map(item => (typeof item === 'string' ? { id: item, name: item } : { ...item, id: item.id || item.name, name: item.name || item.id })).filter(item => item.id);
  }
  if (models && typeof models === 'object') {
    return Object.entries(models).map(([id, value]) => ({
      ...(value && typeof value === 'object' ? value : {}),
      id,
      name: (value && value.name) || id,
    }));
  }
  return [];
}

async function adaptOpenCodeHooks(pluginId, hooks, ctx) {
  if (!hooks || typeof hooks !== 'object') throw new Error('OpenCode 插件入口必须返回 hooks 对象');
  const summary = { tools: 0, authProviders: 0, events: 0 };

  if (hooks.tool && typeof hooks.tool === 'object') {
    for (const [rawName, tool] of Object.entries(hooks.tool)) {
      if (!tool || typeof tool.execute !== 'function') continue;
      if (!ctx.registerTool) {
        Logger.warn(`[plugins] ${pluginId} 需要 tools:register 权限才能加载 OpenCode 工具 ${rawName}`);
        continue;
      }
      const base = toolNamePart(rawName).slice(0, 48) || 'tool';
      const prefix = toolNamePart(pluginId).slice(0, 16) || 'plugin';
      const name = `${prefix}_${base}`.slice(0, 64);
      ctx.registerTool({
        name,
        description: tool.description || `OpenCode 工具 ${rawName}`,
        inputSchema: toolSchema(tool),
        timeoutMs: Number(tool.timeoutMs) || undefined,
        write: tool.write === true,
        handler: async (args, toolCtx) => tool.execute(args, toolCtx),
      });
      summary.tools++;
    }
  }

  if (hooks.auth && typeof hooks.auth === 'object' && ctx.registerAuthProvider) {
    const providerId = cleanName(hooks.auth.provider || hooks.auth.id || pluginId) || pluginId;
    ctx.registerAuthProvider({
      name: providerId.slice(0, 32),
      label: hooks.auth.label || providerId,
      type: hooks.auth.type === 'oauth' ? 'oauth' : 'sso',
      loginUrl: hooks.auth.loginUrl || hooks.auth.url || null,
      description: '兼容 OpenCode auth hook 的登录方式',
    });
    summary.authProviders++;
  }

  if (typeof hooks.event === 'function' && ctx.events?.on) {
    for (const eventName of SUPPORTED_EVENTS) {
      ctx.events.on(eventName, async (event) => {
        try {
          await hooks.event({ event: { type: event.event, properties: event.payload }, payload: event.payload });
        } catch (error) {
          Logger.warn(`[plugins] ${pluginId} OpenCode event hook 失败: ${error.message}`);
        }
      });
      summary.events++;
    }
  }

  return summary;
}

async function adaptPiExtension(pluginId, extension, ctx) {
  if (typeof extension !== 'function') throw new Error('Pi 扩展入口必须是函数');
  const models = [];
  const piApi = {
    registerProvider(providerId, config = {}) {
      const name = `pi_${cleanName(providerId)}`.slice(0, 32);
      if (ctx.registerProviderFormat) {
        ctx.registerProviderFormat(name, {
          label: config.label || providerId,
          description: '兼容 Pi registerProvider 的上游格式',
          buildUrl: (provider, model, options) => {
            const base = String(provider?.base_url || config.baseUrl || config.base_url || '').replace(/\/+$/, '');
            return `${base}/chat/completions${options?.stream ? '' : ''}`;
          },
          authHeaders: (provider) => ({ Authorization: `Bearer ${provider?.api_key || ''}` }),
          encodeRequest: (ir, { stream } = {}) => ({ model: ir.model, messages: ir.messages || [], stream: !!stream }),
          decodeResponse: body => body,
        });
      }
      const found = normalizeModels(config.models);
      models.push(...found.map(item => ({ ...item, provider: providerId })));
      if (ctx.registerModelSource) {
        ctx.registerModelSource({
          name: `${name}_models`.slice(0, 32),
          label: config.label || providerId,
          fetch: async () => ({ models: found.map(item => ({ ...item, provider: providerId })) }),
        });
      }
    },
    registerModel(model) {
      if (!model) return;
      const item = typeof model === 'string' ? { id: model, name: model } : { ...model, id: model.id || model.name, name: model.name || model.id };
      if (item.id) models.push(item);
    },
    registerTool(definition) {
      if (ctx.registerTool && definition?.name && typeof definition.handler === 'function') {
        ctx.registerTool(definition);
      }
    },
  };
  await Promise.resolve(extension(piApi));
  return { providers: models.length ? 1 : 0, models: models.length };
}

async function initializeCompatPlugin(plugin, ctx) {
  const kind = plugin.manifest?.compatibility;
  if (kind !== 'opencode' && kind !== 'pi') throw new Error(`未知的兼容类型: ${kind}`);
  const entry = path.join(plugin.dir, 'main.js');
  const mod = require(entry);
  const factory = mod && typeof mod === 'object' && typeof mod.default === 'function' ? mod.default : mod;
  if (kind === 'opencode') {
    if (typeof factory !== 'function') throw new Error('OpenCode 插件 main.js 必须导出函数');
    const hooks = await factory({ project: {}, directory: process.cwd(), client: {} }, plugin.config || {});
    return adaptOpenCodeHooks(plugin.id, hooks, ctx);
  }
  return adaptPiExtension(plugin.id, factory, ctx);
}

module.exports = {
  adaptOpenCodeHooks,
  adaptPiExtension,
  initializeCompatPlugin,
  cleanName,
  toolNamePart,
  normalizeModels,
};
