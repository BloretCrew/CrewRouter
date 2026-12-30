'use strict';

const {
  searchOperations,
  invokeContractOperation,
  callSelfHttp,
  sanitizePayload,
} = require('./contract-engine');

const pluginToolRegistry = require('../utils/plugin-tool-registry');

function textResult(data, isError = false) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function encodeId(id) {
  return encodeURIComponent(String(id));
}

function hasScope(authContext, requiredScope) {
  if (!requiredScope) return true;
  if (authContext.authType === 'oauth_app') {
    const scopes = Array.isArray(authContext.scopes) ? authContext.scopes : [];
    return scopes.includes(requiredScope);
  }
  return true;
}

function canUseTool(toolDef, authContext) {
  if (toolDef.adminOnly && !authContext.isAdmin) return false;
  if (toolDef.requiredScope && !hasScope(authContext, toolDef.requiredScope)) return false;
  return true;
}

async function forwardApi({ req, method = 'GET', path, query, body, allowCreatedKey = false, timeoutMs = 30000 }) {
  const res = await callSelfHttp({ req, method, targetPath: path, query, body, timeoutMs });
  const payload = sanitizePayload(res.data, { allowCreatedKey });
  if (!res.ok) {
    return textResult({ ok: false, status: res.status, error: payload }, true);
  }
  return textResult({ ok: true, status: res.status, data: payload });
}

const TOOL_DEFINITIONS = [
  // 1. 状态与当前模型
  {
    name: 'cr_status',
    description: '获取当前 CrewRouter 实例信息、版本、Edition、当前用户身份及默认选中模型。',
    requiredScope: null,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req, authContext, callHttp }) {
      const doCall = callHttp || callSelfHttp;
      const [instanceRes, versionRes, currentModelRes] = await Promise.all([
        doCall({ req, method: 'GET', targetPath: '/api/instance' }).catch(() => null),
        doCall({ req, method: 'GET', targetPath: '/api/version' }).catch(() => null),
        doCall({ req, method: 'GET', targetPath: '/api/user/current-model' }).catch(() => null),
      ]);
      return textResult({
        ok: true,
        auth: {
          type: authContext.authType,
          userId: authContext.userId,
          username: authContext.username,
          isAdmin: Boolean(authContext.isAdmin),
          scopes: authContext.scopes || null,
        },
        instance: instanceRes?.ok ? instanceRes.data : null,
        version: versionRes?.ok ? versionRes.data : null,
        currentModel: currentModelRes?.ok ? currentModelRes.data : null,
      });
    },
  },

  // 2. 模型目录与测试
  {
    name: 'cr_list_models',
    description: '列出当前用户可用模型（或管理员全量模型），支持按关键词筛选。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '按模型 ID、名称或别名过滤' },
        scope: { type: 'string', enum: ['user', 'admin'], description: '查询范围（默认 user；管理员可传 admin）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数上限（默认 50）' },
      },
      additionalProperties: false,
    },
    async handler(args, { req, authContext, callHttp }) {
      const doCall = callHttp || callSelfHttp;
      const useAdmin = args.scope === 'admin' && authContext.isAdmin;
      const targetPath = useAdmin ? '/api/admin/models' : '/api/user/models';
      const query = useAdmin ? { limit: args.limit || 50, ...(args.search ? { q: args.search } : {}) } : undefined;
      const res = await doCall({ req, method: 'GET', targetPath, query });
      if (!res.ok) return textResult({ ok: false, status: res.status, error: sanitizePayload(res.data) }, true);
      let items = Array.isArray(res.data) ? res.data : (res.data?.items || res.data?.models || []);
      if (!useAdmin && args.search) {
        const q = String(args.search).toLowerCase();
        items = items.filter((m) =>
          `${m.id || ''} ${m.name || ''} ${m.model_id || ''} ${m.display_name || ''}`.toLowerCase().includes(q)
        );
      }
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      return textResult({
        ok: true,
        total: items.length,
        models: sanitizePayload(items.slice(0, limit)),
      });
    },
  },
  {
    name: 'cr_test_model',
    description: '测试指定模型 ID 的连通性与响应延迟，切换模型前建议先探活。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['modelId'],
      properties: {
        modelId: { type: 'string', description: '模型 ID' },
        scope: { type: 'string', enum: ['user', 'admin'], description: '默认 user，管理员可传 admin' },
      },
      additionalProperties: false,
    },
    async handler(args, { req, authContext }) {
      const useAdmin = args.scope === 'admin' && authContext.isAdmin;
      const prefix = useAdmin ? '/api/admin/models' : '/api/user/models';
      return forwardApi({ req, method: 'POST', path: `${prefix}/${encodeId(args.modelId)}/test`, body: {}, timeoutMs: 60000 });
    },
  },

  // 3. 模型与路由切换（核心场景）
  {
    name: 'cr_set_current_model',
    description: '切换当前用户的默认选中模型（对应控制台/Playground 默认模型）。',
    requiredScope: 'console:write',
    inputSchema: {
      type: 'object',
      required: ['modelId'],
      properties: {
        modelId: { type: 'string', description: '目标模型 ID' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({
        req,
        method: 'PUT',
        path: '/api/user/current-model',
        body: { modelId: args.modelId },
      });
    },
  },
  {
    name: 'cr_switch_model_binding',
    description: '为指定 API Key 配置网关侧模型映射/热切换（无需改本地客户端配置）。支持 request-model-bindings（请求模型改写）与 harness-models（客户端 Harness 模型映射）。',
    requiredScope: 'keys:manage',
    inputSchema: {
      type: 'object',
      required: ['keyId'],
      properties: {
        keyId: { type: 'string', description: 'API Key ID' },
        mode: {
          type: 'string',
          enum: ['request-model-bindings', 'harness-models'],
          description: '映射模式（默认 request-model-bindings）',
        },
        bindings: {
          type: 'object',
          description: '映射对象/配置载荷（例如将请求的源模型映射到目标模型 ID；不传则仅读取当前配置）',
        },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      const mode = args.mode === 'harness-models' ? 'harness-models' : 'request-model-bindings';
      const targetPath = `/api/user/api-keys/${encodeId(args.keyId)}/${mode}`;
      if (!args.bindings) {
        return forwardApi({ req, method: 'GET', path: targetPath });
      }
      return forwardApi({ req, method: 'PUT', path: targetPath, body: args.bindings });
    },
  },
  {
    name: 'cr_set_key_models',
    description: '读取或设置指定 API Key 允许调用的模型列表及队列回退顺序。',
    requiredScope: 'keys:manage',
    inputSchema: {
      type: 'object',
      required: ['keyId'],
      properties: {
        keyId: { type: 'string', description: 'API Key ID' },
        models: {
          type: 'array',
          description: '允许的模型列表/有序配置；不传则仅读取当前绑定',
          items: {},
        },
        payload: {
          type: 'object',
          description: '完整 PUT 请求体（需要精细控制字段时使用，优先于 models）',
        },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      const targetPath = `/api/user/api-keys/${encodeId(args.keyId)}/models`;
      if (!args.payload && !args.models) {
        return forwardApi({ req, method: 'GET', path: targetPath });
      }
      const body = args.payload || { models: args.models };
      return forwardApi({ req, method: 'PUT', path: targetPath, body });
    },
  },
  {
    name: 'cr_set_key_fusion',
    description: '读取或更新指定 API Key 的多模型 Fusion 融合模式配置（并发多模型 + 裁判综合）。',
    requiredScope: 'keys:manage',
    inputSchema: {
      type: 'object',
      required: ['keyId'],
      properties: {
        keyId: { type: 'string', description: 'API Key ID' },
        config: { type: 'object', description: 'Fusion 配置对象；不传则只读查询' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      const targetPath = `/api/user/api-keys/${encodeId(args.keyId)}/fusion-config`;
      if (!args.config) return forwardApi({ req, method: 'GET', path: targetPath });
      return forwardApi({ req, method: 'PUT', path: targetPath, body: args.config });
    },
  },
  {
    name: 'cr_set_key_route_params',
    description: '读取或设置指定 API Key 的路由参数覆盖（如 temperature、reasoning 等）。',
    requiredScope: 'keys:manage',
    inputSchema: {
      type: 'object',
      required: ['keyId'],
      properties: {
        keyId: { type: 'string', description: 'API Key ID' },
        parameters: { type: 'object', description: '路由参数配置；不传则只读查询' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      const targetPath = `/api/user/api-keys/${encodeId(args.keyId)}/route-parameters`;
      if (!args.parameters) return forwardApi({ req, method: 'GET', path: targetPath });
      return forwardApi({ req, method: 'PUT', path: targetPath, body: args.parameters });
    },
  },

  // 4. API Key 管理
  {
    name: 'cr_list_keys',
    description: '列出当前用户的所有 API Key 及其基础状态（已脱敏）。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      return forwardApi({ req, method: 'GET', path: '/api/user/api-keys' });
    },
  },
  {
    name: 'cr_get_key_config',
    description: '获取指定 API Key 的完整路由、模型绑定与注入配置。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['keyId'],
      properties: { keyId: { type: 'string', description: 'API Key ID' } },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'GET', path: `/api/user/api-keys/${encodeId(args.keyId)}/config` });
    },
  },
  {
    name: 'cr_create_key',
    description: '创建一个新的 CrewRouter API Key（仅创建瞬间返回明文密钥）。',
    requiredScope: 'keys:manage',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Key 名称' },
        expiresIn: { type: 'string', description: '过期时间（可选，如 30d）' },
        permissions: { type: 'array', items: { type: 'string' }, description: '权限列表（可选）' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({
        req,
        method: 'POST',
        path: '/api/user/api-keys',
        body: {
          name: args.name,
          ...(args.expiresIn ? { expiresIn: args.expiresIn } : {}),
          ...(args.permissions ? { permissions: args.permissions } : {}),
        },
        allowCreatedKey: true,
      });
    },
  },
  {
    name: 'cr_toggle_key',
    description: '启用或停用指定 API Key（停用属于高危操作，需 confirm: true）。',
    requiredScope: 'keys:manage',
    inputSchema: {
      type: 'object',
      required: ['keyId', 'enabled'],
      properties: {
        keyId: { type: 'string', description: 'API Key ID' },
        enabled: { type: 'boolean', description: 'true 为启用，false 为停用' },
        confirm: { type: 'boolean', description: '停用 Key 时须传 true 确认' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      if (args.enabled === false && args.confirm !== true) {
        return textResult({
          ok: false,
          requiresConfirmation: true,
          message: '停用 API Key 会中断正在使用该密钥的客户端请求。请向用户确认后传 confirm: true。',
          preview: { keyId: args.keyId, enabled: false },
        });
      }
      return forwardApi({
        req,
        method: 'PUT',
        path: `/api/user/api-keys/${encodeId(args.keyId)}/enabled`,
        body: { enabled: Boolean(args.enabled) },
      });
    },
  },

  // 5. 用量、余额与会话
  {
    name: 'cr_get_usage',
    description: '获取当前用户的模型调用统计与近期用量明细。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 365, description: '统计天数（默认 7）' },
      },
      additionalProperties: false,
    },
    async handler(args, { req, callHttp }) {
      const doCall = callHttp || callSelfHttp;
      const days = args.days || 7;
      const [statsRes, usageRes] = await Promise.all([
        doCall({ req, method: 'GET', targetPath: '/api/user/stats', query: { days } }).catch(() => null),
        doCall({ req, method: 'GET', targetPath: '/api/user/usage' }).catch(() => null),
      ]);
      return textResult({
        ok: true,
        days,
        stats: statsRes?.ok ? sanitizePayload(statsRes.data) : null,
        usage: usageRes?.ok ? sanitizePayload(usageRes.data) : null,
      });
    },
  },
  {
    name: 'cr_get_balance',
    description: '获取当前用户账户余额与兑换码余额信息。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      return forwardApi({ req, method: 'GET', path: '/api/user/balance' });
    },
  },
  {
    name: 'cr_list_sessions',
    description: '列出或搜索历史调用会话（Trace Sessions）。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 365, description: '查询天数（默认 7）' },
        page: { type: 'integer', minimum: 1, description: '页码（默认 1）' },
        pageSize: { type: 'integer', minimum: 1, maximum: 100, description: '每页条数（默认 20）' },
        search: { type: 'string', description: '搜索关键词（传入时走会话搜索接口）' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      if (args.search) {
        return forwardApi({
          req,
          method: 'GET',
          path: '/api/user/sessions/search',
          query: { q: args.search, days: args.days || 7 },
        });
      }
      return forwardApi({
        req,
        method: 'GET',
        path: '/api/user/sessions',
        query: {
          days: args.days || 7,
          page: args.page || 1,
          pageSize: args.pageSize || 20,
        },
      });
    },
  },
  {
    name: 'cr_get_session_messages',
    description: '查看指定 Trace 会话的消息内容。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['sessionKey'],
      properties: {
        sessionKey: { type: 'string', description: '会话 Key' },
        page: { type: 'integer', minimum: 1, description: '页码（默认 1）' },
        pageSize: { type: 'integer', minimum: 1, maximum: 100, description: '每页条数（默认 20）' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({
        req,
        method: 'GET',
        path: `/api/user/sessions/${encodeId(args.sessionKey)}/messages`,
        query: { page: args.page || 1, pageSize: args.pageSize || 20 },
      });
    },
  },
  {
    name: 'cr_summarize_session',
    description: '获取或触发生成指定 Trace 会话的 AI 总结。',
    requiredScope: 'console:write',
    inputSchema: {
      type: 'object',
      required: ['sessionKey'],
      properties: {
        sessionKey: { type: 'string', description: '会话 Key' },
        generate: { type: 'boolean', description: 'true 表示触发生成新总结，false 表示读取已有总结' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({
        req,
        method: args.generate ? 'POST' : 'GET',
        path: `/api/user/sessions/${encodeId(args.sessionKey)}/summary`,
        ...(args.generate ? { body: {} } : {}),
      });
    },
  },

  // 6. 多模型推理与 Playground
  {
    name: 'cr_chat',
    description: '通过 CrewRouter 网关向指定模型发起一次对话请求（走正常网关链路，计费并记入用量/会话）。',
    requiredScope: 'gateway:invoke',
    inputSchema: {
      type: 'object',
      required: ['model', 'messages'],
      properties: {
        model: { type: 'string', description: '目标模型 ID' },
        messages: {
          type: 'array',
          description: 'OpenAI 格式消息列表 [{ role, content }]',
          items: {
            type: 'object',
            required: ['role', 'content'],
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant'] },
              content: { type: 'string' },
            },
          },
        },
        temperature: { type: 'number', minimum: 0, maximum: 2 },
        max_tokens: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({
        req,
        method: 'POST',
        path: '/v1/chat/completions',
        body: {
          model: args.model,
          messages: args.messages,
          stream: false,
          ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
          ...(args.max_tokens !== undefined ? { max_tokens: args.max_tokens } : {}),
        },
        timeoutMs: 120000,
      });
    },
  },
  {
    name: 'cr_list_conversations',
    description: '列出 Playground 对话列表。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      return forwardApi({ req, method: 'GET', path: '/api/conversations' });
    },
  },

  // 7. 供应商查看与运维（含 Admin 权限工具）
  {
    name: 'cr_list_providers',
    description: '列出当前可见或管理员全量的模型供应商状态（敏感密钥已脱敏）。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '搜索关键词' },
        scope: { type: 'string', enum: ['user', 'admin'], description: '默认按身份自动选择' },
      },
      additionalProperties: false,
    },
    async handler(args, { req, authContext }) {
      const useAdmin = (args.scope === 'admin' || (!args.scope && authContext.isAdmin)) && authContext.isAdmin;
      const targetPath = useAdmin ? '/api/admin/providers' : '/api/user/providers';
      return forwardApi({
        req,
        method: 'GET',
        path: targetPath,
        ...(useAdmin && args.search ? { query: { q: args.search } } : {}),
      });
    },
  },
  {
    name: 'cr_ping_provider',
    description: '探测指定供应商 ID 的连通性与延迟。',
    requiredScope: 'providers:manage',
    inputSchema: {
      type: 'object',
      required: ['providerId'],
      properties: { providerId: { type: 'string', description: '供应商 ID' } },
      additionalProperties: false,
    },
    async handler(args, { req, authContext }) {
      const prefix = authContext.isAdmin ? '/api/admin/providers' : '/api/user/providers';
      return forwardApi({ req, method: 'GET', path: `${prefix}/${encodeId(args.providerId)}/ping`, timeoutMs: 30000 });
    },
  },
  {
    name: 'cr_toggle_provider',
    description: '【管理员】启用或停用指定模型供应商（停用需 confirm: true）。',
    adminOnly: true,
    requiredScope: 'admin:manage',
    inputSchema: {
      type: 'object',
      required: ['providerId', 'enabled'],
      properties: {
        providerId: { type: 'string', description: '供应商 ID' },
        enabled: { type: 'boolean', description: 'true 为启用，false 为停用' },
        confirm: { type: 'boolean', description: '停用供应商时须传 true 确认' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      if (args.enabled === false && args.confirm !== true) {
        return textResult({
          ok: false,
          requiresConfirmation: true,
          message: '停用供应商会影响所有路由到该上游的请求。请向用户确认后传 confirm: true。',
          preview: { providerId: args.providerId, enabled: false },
        });
      }
      return forwardApi({
        req,
        method: 'POST',
        path: `/api/admin/providers/${encodeId(args.providerId)}/toggle-enabled`,
        body: { enabled: Boolean(args.enabled) },
      });
    },
  },

  // 快捷指令与虚拟模型
  {
    name: 'cr_list_shortcuts',
    description: '列出当前用户的快捷指令（含触发器、虚拟模型引用与最近运行摘要）。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      return forwardApi({ req, method: 'GET', path: '/api/user/shortcuts' });
    },
  },
  {
    name: 'cr_get_shortcut',
    description: '获取单个快捷指令的完整配置、触发器（含 Webhook URL）与虚拟模型引用。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['shortcutId'],
      properties: { shortcutId: { type: 'string', description: '快捷指令 ID' } },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'GET', path: `/api/user/shortcuts/${encodeId(args.shortcutId)}` });
    },
  },
  {
    name: 'cr_preview_shortcut',
    description: '干跑（dry-run）快捷指令：不写运行记录、不移动游标、不执行副作用，返回最终输出与步骤预览。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['draft'],
      properties: {
        draft: { type: 'object', description: '快捷指令草稿（与保存接口同结构）' },
        input: { type: 'object', description: '运行输入，如 { text: "..." }' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: '/api/user/shortcuts/preview', body: { draft: args.draft, input: args.input || {} } });
    },
  },
  {
    name: 'cr_create_shortcut',
    description: '创建快捷指令。可传完整 draft，或传 fromTemplate 使用内置模板创建。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      properties: {
        draft: { type: 'object', description: '快捷指令草稿' },
        fromTemplate: { type: 'string', description: '内置模板标识（如 smart / fast / quality / vision / reasoning / coding）' },
        name: { type: 'string', description: '从模板创建时的名称' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      const body = args.draft && typeof args.draft === 'object' ? { ...args.draft } : {};
      if (args.fromTemplate) body.fromTemplate = args.fromTemplate;
      if (args.name) body.name = args.name;
      return forwardApi({ req, method: 'POST', path: '/api/user/shortcuts', body });
    },
  },
  {
    name: 'cr_update_shortcut',
    description: '更新快捷指令的完整配置、触发器与输出设置。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      required: ['shortcutId', 'draft'],
      properties: {
        shortcutId: { type: 'string', description: '快捷指令 ID' },
        draft: { type: 'object', description: '完整草稿（与保存接口同结构）' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'PUT', path: `/api/user/shortcuts/${encodeId(args.shortcutId)}`, body: args.draft });
    },
  },
  {
    name: 'cr_run_shortcut',
    description: '手动运行快捷指令并返回 run_id、最终输出与步骤结果。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      required: ['shortcutId'],
      properties: {
        shortcutId: { type: 'string', description: '快捷指令 ID' },
        input: { type: 'object', description: '运行输入，如 { text: "..." }' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: `/api/user/shortcuts/${encodeId(args.shortcutId)}/run`, body: { input: args.input || {} } });
    },
  },
  {
    name: 'cr_generate_shortcut',
    description: '由 Blora Agent 根据自然语言需求生成快捷指令草稿（不自动保存），返回 draft 与 warnings。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '用自然语言描述希望的自动化流程' },
        modelId: { type: 'string', description: '可选：指定用于生成草稿的模型 ID' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: '/api/user/shortcuts/generate', body: { prompt: args.prompt, modelId: args.modelId || undefined }, timeoutMs: 120000 });
    },
  },
  {
    name: 'cr_list_virtual_models',
    description: '列出当前用户已发布为虚拟模型的快捷指令（virtual/<id>，仅本人可见）。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      const res = await callSelfHttp({ req, method: 'GET', targetPath: '/api/user/model-library' });
      if (!res.ok) return textResult({ ok: false, status: res.status, error: sanitizePayload(res.data) }, true);
      const teams = Array.isArray(res.data?.teams) ? res.data.teams : [];
      const models = [];
      for (const team of teams) {
        if (!team?.is_personal) continue;
        for (const provider of team.providers || []) {
          if (!provider?.is_virtual_provider && provider?.provider_id !== '__virtual__') continue;
          for (const m of provider.models || []) {
            models.push({ id: m.model_id || m.id, name: m.name, description: m.description, virtual_model: m.virtual_model });
          }
        }
      }
      return textResult({ ok: true, data: { models } });
    },
  },

  {
    name: 'cr_list_shortcut_capabilities',
    description: '列出快捷指令能力注册表（全部触发器/动作的配置 Schema、默认值、分组与干跑元数据）。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      return forwardApi({ req, method: 'GET', path: '/api/user/shortcuts/capabilities' });
    },
  },
  {
    name: 'cr_list_shortcut_templates',
    description: '列出快捷指令模板库（模型路由、自动化、集成、运维），含分类、前置条件、预览与配置。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '模板分类：model-routing / automation / integration / operations' },
        search: { type: 'string', description: '按名称或描述搜索' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      const query = {};
      if (args.category) query.category = args.category;
      if (args.search) query.search = args.search;
      return forwardApi({ req, method: 'GET', path: '/api/user/shortcuts/templates', query });
    },
  },
  {
    name: 'cr_validate_shortcut',
    description: '校验并干跑快捷指令草稿，返回校验错误或预览输出。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['draft'],
      properties: {
        draft: { type: 'object', description: '快捷指令草稿' },
        input: { type: 'object', description: '预览输入' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: '/api/user/shortcuts/preview', body: { draft: args.draft, input: args.input || {} } });
    },
  },
  {
    name: 'cr_export_shortcut',
    description: '导出快捷指令为可移植 JSON（不含密钥）。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['shortcutId'],
      properties: { shortcutId: { type: 'string', description: '快捷指令 ID' } },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'GET', path: `/api/user/shortcuts/${encodeId(args.shortcutId)}/export` });
    },
  },
  {
    name: 'cr_import_shortcut',
    description: '导入快捷指令 JSON 并创建为新快捷指令。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      required: ['shortcut'],
      properties: { shortcut: { type: 'object', description: '导出的 shortcut 对象或完整 JSON' } },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: '/api/user/shortcuts/import', body: args.shortcut });
    },
  },
  {
    name: 'cr_get_run',
    description: '获取快捷指令运行记录、步骤与产物。',
    requiredScope: 'console:read',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: { runId: { type: 'integer', description: '运行 ID' } },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'GET', path: `/api/user/shortcuts/runs/${encodeId(args.runId)}` });
    },
  },
  {
    name: 'cr_cancel_run',
    description: '取消正在运行的快捷指令。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: { runId: { type: 'integer', description: '运行 ID' } },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: `/api/user/shortcuts/runs/${encodeId(args.runId)}/cancel`, body: {} });
    },
  },
  {
    name: 'cr_list_events',
    description: '列出快捷指令可订阅的站内事件类型。',
    requiredScope: 'console:read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { req }) {
      return forwardApi({ req, method: 'GET', path: '/api/user/shortcuts/events/types' });
    },
  },
  {
    name: 'cr_emit_event',
    description: '手动触发一个站内事件（幂等），用于测试事件触发器。',
    requiredScope: 'shortcuts:manage',
    inputSchema: {
      type: 'object',
      required: ['event'],
      properties: {
        event: { type: 'string', description: '事件类型' },
        payload: { type: 'object', description: '事件负载' },
        dedupeKey: { type: 'string', description: '幂等键' },
      },
      additionalProperties: false,
    },
    async handler(args, { req }) {
      return forwardApi({ req, method: 'POST', path: '/api/user/shortcuts/events/emit', body: { event: args.event, payload: args.payload || {}, dedupe_key: args.dedupeKey || '' } });
    },
  },

  // 8. 全量契约兜底引擎（覆盖 475+ CR 操作）
  {
    name: 'cr_list_operations',
    description: '从 CrewRouter 全量 API 契约中搜索可用操作（覆盖 user/admin/gateway/agent/teams 等 400+ 接口）。',
    requiredScope: null,
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '按模块/功能过滤（如 user, admin, management, gateway, tools, oauth）' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        search: { type: 'string', description: '按 operationId 或路径关键词搜索' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数（默认 25）' },
        offset: { type: 'integer', minimum: 0, description: '偏移量（默认 0）' },
      },
      additionalProperties: false,
    },
    async handler(args, { authContext }) {
      const result = searchOperations({
        group: args.group,
        method: args.method,
        search: args.search,
        limit: args.limit,
        offset: args.offset,
        authContext,
      });
      return textResult({ ok: true, ...result });
    },
  },
  {
    name: 'cr_invoke_operation',
    description: '执行任意 CrewRouter 契约操作（需先用 cr_list_operations 查到 operationId）。高危写操作首次调用返回影响预览，需传 confirm: true 二次确认后执行。',
    requiredScope: null,
    inputSchema: {
      type: 'object',
      required: ['operationId'],
      properties: {
        operationId: { type: 'string', description: '契约 operationId' },
        pathParams: { type: 'object', description: '路径参数映射（如 { id: "123" }）' },
        query: { type: 'object', description: 'URL 查询参数' },
        body: { type: 'object', description: 'JSON 请求体' },
        confirm: { type: 'boolean', description: '高危写操作二次确认标记' },
      },
      additionalProperties: false,
    },
    async handler(args, { req, authContext, callHttp }) {
      const result = await invokeContractOperation({
        req,
        authContext,
        operationId: args.operationId,
        pathParams: args.pathParams,
        query: args.query,
        body: args.body,
        confirm: args.confirm === true,
        callHttp: callHttp || callSelfHttp,
      });
      return textResult(result, !result.ok && !result.requiresConfirmation);
    },
  },
];

const TOOL_BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

function listVisibleTools(authContext) {
  const builtin = TOOL_DEFINITIONS
    .filter((tool) => canUseTool(tool, authContext))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const pluginTools = pluginToolRegistry.listPluginTools()
    .filter((tool) => canUseTool(tool, authContext))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  return [...builtin, ...pluginTools];
}

async function executeTool(name, args, context) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool && pluginToolRegistry.isPluginTool(name)) {
    const entry = pluginToolRegistry.get(name);
    if (!canUseTool(entry, context.authContext)) {
      return textResult({ ok: false, error: `当前账号或令牌权限不足，无法调用 ${name}` }, true);
    }
    const result = await pluginToolRegistry.execute(name, args || {}, {
      userId: context.authContext?.userId ?? null,
      isAdmin: context.authContext?.isAdmin === true,
      authType: context.authContext?.authType || null,
      approved: true,
    });
    const isError = !!(result && (result.error || result.code === 'invalid_arguments'));
    return textResult({ ok: !isError, ...result }, isError);
  }
  if (!tool) {
    return textResult({ ok: false, error: `未知工具: ${name}` }, true);
  }
  if (!canUseTool(tool, context.authContext)) {
    return textResult({ ok: false, error: `当前账号或令牌权限不足，无法调用 ${name}` }, true);
  }
  try {
    return await tool.handler(args || {}, context);
  } catch (error) {
    return textResult({ ok: false, error: error.message || '工具执行失败' }, true);
  }
}

module.exports = {
  TOOL_DEFINITIONS,
  listVisibleTools,
  executeTool,
  canUseTool,
};
