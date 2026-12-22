/**
 * 插件宿主
 *
 * 插件 main.js 在 CrewRouter 主进程中运行。Node vm 不是安全边界，ctx 也包含宿主函数；
 * 因此默认拒绝加载后端插件代码，仅允许管理员审查代码后用环境变量显式信任。
 * VM realm 和权限清单用于隔离全局命名空间及限制 API，不代表能抵御恶意插件代码。
 *
 * 启用后端插件代码：CR_TRUST_IN_PROCESS_PLUGINS=1
 *
 * 权限模型（plugin.json 的 permissions 数组）：
 *  - storage        允许读写 plugin_data KV 存储
 *  - network        允许通过 ctx.fetch 访问外部地址（过 SSRF 校验）
 *  - gateway:modify 允许注册网关钩子（beforeUpstream / upstreamResponse 等）
 *  - pages:register / slots:register 分别控制清单中声明的页面和插槽
 *  - routes:register 允许挂载自有 HTTP API
 *  - provider:register 允许注册新的上游格式/协议转换器（provider:registerFormats），以及密钥获取方式、模型列表来源、价格目录解析、代理解析、凭据导入等供应商编辑扩展
 *  - quota:register   允许注册供应商额度查询方式（ctx.registerQuotaMode）
 *  - apikey:modify    允许注册 apikey:validate / apikey:created 钩子
 *  - billing:modify   允许注册 billing:calculate 钩子（调整计费/配额）
 *  - cron:register    允许在清单中声明 cron 定时任务（由 host 调度）
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pool } = require('../models/database');
const Logger = require('../logger');
const proxyPool = require('../proxy-pool');
const { validateConfigSchema } = require('./config-schema');

// 网关类钩子统一要求 gateway:modify 权限
const GATEWAY_HOOKS = new Set([
  'gateway:requestReceived',
  'gateway:beforeUpstream',
  'gateway:upstreamResponse',
  'gateway:responseChunk',
  'gateway:finalResponse',
  'models:list',
  'stats:record',
]);

// 各钩子所需权限
const HOOK_PERMISSIONS = {
  ...Object.fromEntries([...GATEWAY_HOOKS].map(name => [name, 'gateway:modify'])),
  'apikey:validate': 'apikey:modify',
  'apikey:created': 'apikey:modify',
  'billing:calculate': 'billing:modify',
  'provider:select': 'provider:register',
  'provider:registerFormats': 'provider:register',
};

// 钩子执行超时（毫秒）
const HOOK_TIMEOUT_MS = 2000;
// ctx.fetch 单次请求超时（毫秒）
const PLUGIN_FETCH_TIMEOUT_MS = 10000;

// 已知权限集合：未知权限在 validateManifest 时仅 warning，不阻断加载（向后兼容）
const KNOWN_PERMISSIONS = new Set([
  // 既有权限
  'storage', 'network', 'gateway:modify', 'pages:register', 'slots:register',
  'routes:register', 'provider:register', 'quota:register', 'apikey:modify', 'billing:modify',
  'cron:register', 'themes:register',
  // 三期新增能力（数据只读/受控出口）
  'usage:read', 'models:read', 'preferences:read', 'audit:write',
  'export:usage', 'meta:read', 'webhook:register', 'admin:view', 'tasks:register', 'events:subscribe',
]);

/**
 * 校验清单结构，返回错误信息或 null
 */
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return 'plugin.json 缺失或不是对象';
  if (!manifest.id || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(manifest.id)) {
    return 'plugin.json 缺少合法 id（小写字母数字与连字符）';
  }
  if (!manifest.name) return 'plugin.json 缺少 name';
  const configSchemaError = require('./config-schema').validateConfigSchema(manifest.configSchema);
  if (configSchemaError) return configSchemaError;
  const perms = manifest.permissions || [];
  if (!Array.isArray(perms)) return 'permissions 必须是数组';
  // 未知权限只警告不阻断，保证旧插件（或超前版本插件）仍可加载
  for (const p of perms) {
    if (typeof p === 'string' && !KNOWN_PERMISSIONS.has(p)) {
      Logger.warn(`[plugins] 插件 ${manifest.id} 声明了未知权限 "${p}"（将被忽略但不阻断加载）`);
    }
  }
  // 出站 Webhook 声明（webhook:register 权限配套）
  if (manifest.webhooks !== undefined) {
    if (!Array.isArray(manifest.webhooks)) return 'webhooks 必须是数组';
    for (const w of manifest.webhooks) {
      if (!w || typeof w.url !== 'string' || !w.url.startsWith('https://')) return 'webhooks[].url 必须是 https URL';
    }
  }
  if (manifest.allowedHosts !== undefined) {
    if (!Array.isArray(manifest.allowedHosts)) return 'allowedHosts 必须是数组';
    for (const h of manifest.allowedHosts) {
      if (typeof h !== 'string' || !/^[a-z0-9.-]+$/i.test(h)) return 'allowedHosts[] 必须是合法域名';
    }
  }
  if (manifest.executionMode !== undefined && !['trusted-in-process', 'isolated-task', 'isolated-hooks', 'isolated-routes'].includes(manifest.executionMode)) return 'executionMode 无效';
  if (manifest.executionMode === 'isolated-task') {
    const { assertModeSupported } = require('./task-sandbox');
    try { assertModeSupported(manifest); } catch (error) { return error.message; }
    if (!Array.isArray(manifest.taskHandlers) || !manifest.taskHandlers.length || manifest.taskHandlers.some(name => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(String(name)))) {
      return 'isolated-task 需要有效的 taskHandlers 名称数组';
    }
  }
  if (manifest.pages && !Array.isArray(manifest.pages)) return 'pages 必须是数组';
  if (manifest.slots && !Array.isArray(manifest.slots)) return 'slots 必须是数组';
  if (Array.isArray(manifest.slots)) {
    for (const slot of manifest.slots) {
      if (slot && slot.entry !== undefined && (typeof slot.entry !== 'string' || slot.entry.includes('..') || slot.entry.startsWith('/'))) {
        return 'slots[].entry 必须是插件目录内的相对路径';
      }
    }
  }
  if (manifest.routes && !Array.isArray(manifest.routes)) return 'routes 必须是数组';
  if (manifest.cron !== undefined) {
    if (!Array.isArray(manifest.cron)) return 'cron 必须是数组';
    for (const c of manifest.cron) {
      if (!c || typeof c.expr !== 'string' || !c.expr.trim()) return 'cron[].expr 缺失';
      if (!c.handler || typeof c.handler !== 'string') return 'cron[].handler 缺失';
    }
  }
  if (manifest.themes !== undefined) {
    if (!Array.isArray(manifest.themes)) return 'themes 必须是数组';
    for (const th of manifest.themes) {
      if (!th || !th.id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(th.id)) return 'themes[].id 缺失或不合法';
      if (!th.entry || typeof th.entry !== 'string' || th.entry.includes('..')) return `主题 ${th.id} 的 entry 必须是插件目录内的相对路径`;
      if (th.js !== undefined && (typeof th.js !== 'string' || th.js.includes('..') || th.js.startsWith('/'))) {
        return `主题 ${th.id} 的 js 必须是插件目录内的相对路径`;
      }
    }
  }
  return null;
}

/**
 * 构建插件存储 API（plugin_data 表 KV）
 */
function buildStorage(pluginId, enabled) {
  return {
    async get(key) {
      const r = await pool.query('SELECT value FROM plugin_data WHERE plugin_id = $1 AND key = $2', [pluginId, String(key)]);
      return r.rows.length ? r.rows[0].value : null;
    },
    async set(key, value) {
      await pool.query(
        `INSERT INTO plugin_data (plugin_id, key, value) VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (plugin_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
        [pluginId, String(key), JSON.stringify(value === undefined ? null : value)]
      );
    },
    async del(key) {
      await pool.query('DELETE FROM plugin_data WHERE plugin_id = $1 AND key = $2', [pluginId, String(key)]);
    },
  };
}

/**
 * 受控网络访问：声明 network 权限 + SSRF 校验 + 超时
 */
function buildFetch(pluginId) {
  return async function pluginFetch(url, options = {}) {
    const { validateUrl } = require('../utils/url-validator');
    const check = await validateUrl(String(url), { allowPrivate: false });
    if (!check.ok) {
      throw new Error(`[plugins:${pluginId}] fetch 目标被 SSRF 校验拒绝: ${check.error}`);
    }
    const opts = { ...options, redirect: 'manual', signal: AbortSignal.timeout(PLUGIN_FETCH_TIMEOUT_MS) };
    return proxyPool.pinnedFetchValidated(check, opts);
  };
}

/**
 * 构建插件上下文
 */
function buildContext(plugin, hooksBus, logPrefix) {
  const { id, manifest, config } = plugin;
  const perms = new Set(manifest.permissions || []);
  const isolatedTasks = manifest.executionMode === 'isolated-task';
  if (isolatedTasks) {
    return {
      pluginId: id,
      version: manifest.version || '',
      config: Object.freeze(JSON.parse(JSON.stringify(config || {}))),
      log: {
        info: (...args) => Logger.info(`[${logPrefix}]`, ...args),
        warn: (...args) => Logger.warn(`[${logPrefix}]`, ...args),
        error: (...args) => Logger.error(`[${logPrefix}]`, ...args),
      },
      tasks: {
        register(name) { require('./registry').registerIsolatedTaskHandler(id, name); },
        enqueue(name, payload, options) { return require('./registry').enqueueTask(id, name, payload, options); },
        get(taskId) { return require('./registry').getTask(id, taskId); },
        cancel(taskId) { return require('./registry').cancelTask(id, taskId); },
      },
    };
  }
  const ctx = {
    pluginId: id,
    version: manifest.version || '',
    config: Object.freeze(JSON.parse(JSON.stringify(config || {}))),
    manifest: manifest,
    log: {
      info: (...a) => Logger.info(`[${logPrefix}]`, ...a),
      warn: (...a) => Logger.warn(`[${logPrefix}]`, ...a),
      error: (...a) => Logger.error(`[${logPrefix}]`, ...a),
    },
    // 钩子注册：按权限收口
    on(hookName, handler, priority) {
      const need = HOOK_PERMISSIONS[hookName];
      if (!need) throw new Error(`[plugins:${id}] 未知或不允许的钩子: ${String(hookName)}`);
      if (!perms.has(need)) {
        throw new Error(`[plugins:${id}] 注册 ${hookName} 需要 ${need} 权限`);
      }
      hooksBus.subscribe(id, hookName, handler, priority);
    },
  };

  // 供应商扩展注册：声明 provider:register 权限后，插件可新增上游格式/协议转换/密钥获取/模型列表来源/价格目录解析/代理解析/凭据导入
  if (perms.has('provider:register')) {
    const providerRegistry = require('../providers');
    const extensionRegistry = require('../utils/provider-extension-registry');
    ctx.registerProviderFormat = (format, definitionOrClass) => {
      if (!format || typeof format !== 'string') throw new Error(`[plugins:${id}] registerProviderFormat 需要格式名`);
      if (typeof definitionOrClass === 'function') {
        providerRegistry.registerAdapter(format, definitionOrClass);
        Logger.info(`[plugins] ${id} 注册了上游格式 ${format}`);
        return;
      }
      if (!definitionOrClass || typeof definitionOrClass !== 'object' || Array.isArray(definitionOrClass)) {
        throw new Error(`[plugins:${id}] registerProviderFormat 需要适配器类或格式定义对象`);
      }
      if (typeof definitionOrClass.buildUrl !== 'function' || typeof definitionOrClass.encodeRequest !== 'function' || typeof definitionOrClass.decodeResponse !== 'function') {
        throw new Error(`[plugins:${id}] registerProviderFormat 格式定义需要 buildUrl / encodeRequest / decodeResponse 函数`);
      }
      const registered = extensionRegistry.registerFormat({ pluginId: id, name: format, ...definitionOrClass });
      Logger.info(`[plugins] ${id} 注册了上游格式 ${registered.name}`);
      return registered;
    };
    ctx.registerTransform = (sourceFormat, targetFormat, transform) => {
      if (!sourceFormat || !targetFormat) throw new Error(`[plugins:${id}] registerTransform 需要源/目标格式`);
      if (!transform || typeof transform.request !== 'function' || typeof transform.response !== 'function') {
        throw new Error(`[plugins:${id}] registerTransform 需要 { request, response } 转换函数`);
      }
      providerRegistry.registerTransform(sourceFormat, targetFormat, transform);
      Logger.info(`[plugins] ${id} 注册了协议转换 ${sourceFormat}->${targetFormat}`);
    };
    ctx.registerKeyMode = (definition = {}) => extensionRegistry.registerKeyMode({ pluginId: id, ...definition });
    ctx.registerModelSource = (definition = {}) => extensionRegistry.registerModelSource({ pluginId: id, ...definition });
    ctx.registerBillingRateParser = (definition = {}) => extensionRegistry.registerBillingRateParser({ pluginId: id, ...definition });
    ctx.registerProxyResolver = (definition = {}) => extensionRegistry.registerProxyResolver({ pluginId: id, ...definition });
    ctx.registerCredentialImporter = (definition = {}) => extensionRegistry.registerCredentialImporter({ pluginId: id, ...definition });
  }

  // 供应商额度查询方式注册：声明 quota:register 权限后可注册自定义额度查询方式。
  // 额度查询运行在宿主请求链路中，只支持 trusted-in-process。
  if (perms.has('quota:register')) {
    const quotaModeRegistry = require('../utils/quota-mode-registry');
    ctx.registerQuotaMode = (definition) => {
      if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
        throw new Error(`[plugins:${id}] registerQuotaMode 需要配置对象`);
      }
      if (typeof definition.fetch !== 'function') {
        throw new Error(`[plugins:${id}] registerQuotaMode 需要 fetch 函数`);
      }
      const registered = quotaModeRegistry.register({
        pluginId: id,
        mode: definition.mode,
        label: definition.label,
        description: definition.description,
        perKey: definition.perKey,
        fetch: definition.fetch,
      });
      Logger.info(`[plugins] ${id} 注册了额度查询方式 ${registered.mode}`);
      return registered;
    };
  }

  // 插件自有 HTTP API：声明 routes:register 权限后可登记处理器
  if (perms.has('routes:register')) {
    const registry = require('./registry');
    ctx.expose = (method, routePath, fn) => {
      if (typeof fn !== 'function') throw new Error(`[plugins:${id}] expose 需要 async (req, res) 处理器`);
      registry.exposeHandler(id, method, routePath, async (req, res) => {
        // 沙箱外执行但限时，防插件挂死连接
        return await Promise.race([
          Promise.resolve(fn(req, res)),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`[plugins:${id}] 路由 ${routePath} 执行超时`)), HOOK_TIMEOUT_MS * 5)
          ),
        ]);
      });
    };
  }

  if (perms.has('storage')) ctx.storage = buildStorage(id);
  if (perms.has('network')) ctx.fetch = buildFetch(id);

  // —— 三期开放能力（只读/受控）——
  const dataRead = require('../utils/plugin-data-read');

  // usage:read requires a verified request principal; plugin-supplied IDs are never authorization inputs.
  if (perms.has('usage:read')) {
    const scopedUsage = async (req, opts = {}, groupBy) => {
      const userId = Number(req?.authUser?.id);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error(`[plugins:${id}] 用量查询需要已认证的用户请求上下文`);
      }
      return dataRead.usageSummary({ ...opts, userId, apiKeyId: null, groupBy: groupBy || opts.groupBy });
    };
    ctx.usage = {
      summary: (req, opts = {}) => scopedUsage(req, opts),
      models: (req, opts = {}) => scopedUsage(req, opts, 'model_id'),
    };
  }

  // models:read — 模型目录 + 健康度（只读）
  if (perms.has('models:read')) {
    ctx.models = {
      list: () => dataRead.modelList(),
      health: async (modelId) => {
        const list = await dataRead.modelList();
        return list.find(m => String(m.id) === String(modelId)) || null;
      },
    };
  }

  // preferences:read — 用户偏好（授权门控）
  if (perms.has('preferences:read')) {
    ctx.preferences = {
      get: (req) => dataRead.getPreferences(req),
      granted: async (req) => {
        const r = await dataRead.getPreferences(req);
        return r.granted;
      },
    };
  }

  // audit:write — 插件自有审计日志（只读自己的）
  if (perms.has('audit:write')) {
    const { logAction, ACTIONS } = require('../utils/audit-log');
    ctx.audit = {
      write: async (entry = {}) => {
        await logAction({
          userId: null,
          username: `plugin:${id}`,
          action: entry.action || ACTIONS.PLUGIN_ACTION || 'PLUGIN_ACTION',
          resourceType: `plugin:${id}`,
          description: String(entry.description || ''),
          details: entry.details || {},
          ip: null,
          userAgent: null,
          status: 200,
        });
      },
      list: async (opts = {}) => {
        const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 20, 1), 100);
        const r = await pool.query(
          `SELECT id, action, description, details, created_at FROM operation_logs
           WHERE resource_type = $1 ORDER BY id DESC LIMIT $2`,
          [`plugin:${id}`, limit]
        );
        return r.rows;
      },
    };
  }

  // export:usage requires a verified request principal; plugin-supplied IDs never widen scope.
  if (perms.has('export:usage')) {
    ctx.exportUsage = {
      json: async (req, opts = {}) => {
        const userId = Number(req?.authUser?.id);
        if (!Number.isSafeInteger(userId) || userId <= 0) {
          throw new Error(`[plugins:${id}] 用量导出需要已认证的用户请求上下文`);
        }
        const out = await dataRead.usageSummary({ ...opts, userId, apiKeyId: null });
        return { exportedAt: new Date().toISOString(), ...out };
      },
    };
  }

  // meta:read — 插件注册信息（只读）
  if (perms.has('meta:read')) {
    ctx.pluginMeta = dataRead.pluginMetaView(require('./registry'), id);
  }

  // admin:view — 管理面板只读视图
  if (perms.has('admin:view')) {
    ctx.adminView = {
      plugins: async () => {
        const registry = require('./registry');
        const rows = await pool.query(
          `SELECT id, name, version, enabled, error_count, last_error FROM plugins ORDER BY id`
        );
        return rows.rows.map(r => ({ ...r, configHidden: true }));
      },
    };
  }

  // webhook:register — 出站 Webhook（域白名单 + HTTPS + 复用 SSRF 校验）
  if (perms.has('webhook:register')) {
    const { createWebhookApi } = require('./webhook');
    const { validateUrl } = require('../utils/url-validator');
    const webhookApi = createWebhookApi({
      pluginId: id,
      pool,
      validateUrl,
      fetchValidated: (check, options) => proxyPool.pinnedFetchValidated(check, options),
      allowedHosts: manifest.allowedHosts || [],
      logFailure: (webhookId, message) => Logger.warn(`[plugins] ${id} webhook ${webhookId} 投递失败: ${message}`),
    });
    ctx.registerWebhook = webhookApi.register;
    ctx.webhook = { emit: webhookApi.emit, deliveries: webhookApi.deliveries };
  }

  // 定时任务：清单 cron 字段 + cron:register 权限时，由 registry 调度（见 registry.schedulePluginCron）
  const registry = require('./registry');
  if (!plugin.cronHandlers) plugin.cronHandlers = {};
  ctx.cronHandler = (name, fn) => {
    if (!perms.has('cron:register')) {
      throw new Error(`[plugins:${id}] 声明 cron 定时任务需要 cron:register 权限`);
    }
    if (typeof fn !== 'function') throw new Error(`[plugins:${id}] cronHandler 需要回调函数`);
    plugin.cronHandlers[name] = fn;
  };
  ctx.scheduleCron = (expr, handler) => {
    if (!perms.has('cron:register')) {
      throw new Error(`[plugins:${id}] 声明 cron 定时任务需要 cron:register 权限`);
    }
    if (typeof handler !== 'function') throw new Error(`[plugins:${id}] scheduleCron 需要回调函数`);
    registry.schedulePluginCron(id, expr, handler);
  };

  if (perms.has('events:subscribe')) {
    const { subscribePluginEvents } = require('./events');
    ctx.events = {
      on(eventName, handler) {
        if (typeof handler !== 'function') throw new Error(`[plugins:${id}] 事件处理器必须是函数`);
        subscribePluginEvents(id, eventName, handler, [...perms]);
      },
    };
  }

  if (perms.has('tasks:register')) {
    ctx.tasks = {
      register(name, handler) { registry.registerTaskHandler(id, name, handler); },
      enqueue(name, payload, options) { return registry.enqueueTask(id, name, payload, options); },
      get(taskId) { return registry.getTask(id, taskId); },
      cancel(taskId) { return registry.cancelTask(id, taskId); },
    };
  }

  return ctx;
}

/**
 * 在 vm 沙箱中编译并初始化插件入口
 * main.js 约定：整个文件是一个 JS 表达式，求值为 async (ctx) => {...}
 */
async function loadPluginMain(plugin) {
  const mainPath = path.join(plugin.dir, 'main.js');
  if (!fs.existsSync(mainPath)) {
    return null; // 纯前端插件允许没有后端入口
  }
  if (process.env.CR_TRUST_IN_PROCESS_PLUGINS !== '1') {
    throw new Error('后端插件代码默认禁用：main.js 将在 CrewRouter 主进程运行，VM 不是安全边界。审查插件源码后可设置 CR_TRUST_IN_PROCESS_PLUGINS=1 显式信任并启用。');
  }
  const source = fs.readFileSync(mainPath, 'utf8');
  const safeGlobals = {};
  for (const name of ['Object', 'Array', 'String', 'Number', 'Boolean', 'Map', 'Set', 'Promise', 'Symbol',
    'JSON', 'Math', 'Date', 'RegExp', 'Error', 'TypeError', 'parseInt', 'parseFloat', 'isNaN',
    'encodeURIComponent', 'decodeURIComponent', 'structuredClone']) {
    if (global[name] !== undefined) safeGlobals[name] = global[name];
  }
  const context = vm.createContext(safeGlobals);
  const script = new vm.Script(`(${source})`, { filename: `plugin:${plugin.id}/main.js` });
  const factory = script.runInContext(context, { timeout: HOOK_TIMEOUT_MS });
  if (typeof factory !== 'function') {
    throw new Error('main.js 必须求值为函数（约定：async (ctx) => { ... }）');
  }
  return factory; // 由调用方传入 ctx 后执行
}

module.exports = {
  validateManifest,
  buildContext,
  loadPluginMain,
  GATEWAY_HOOKS,
  HOOK_PERMISSIONS,
  HOOK_TIMEOUT_MS,
  validateConfigSchema,
};
