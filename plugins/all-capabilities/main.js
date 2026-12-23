// 全能力示例插件 后端入口
// 逐项演示插件系统全部权限与钩子；每个能力都在日志中标注「[能力名] 可用/被拒」
async (ctx) => {
  const { log } = ctx;
  log.info('全能力示例插件加载，开始逐项验证能力…');

  // ---- storage：KV 读写 ----
  if (ctx.storage) {
    try {
      await ctx.storage.set('demo_key', { hello: 'all-capabilities', at: new Date().toISOString() });
      const v = await ctx.storage.get('demo_key');
      log.info('[storage] 可用 demo_key =', JSON.stringify(v));
    } catch (e) {
      log.error('[storage] 调用失败:', e.message);
    }
  } else {
    log.warn('[storage] 被拒（未授予 storage 权限）');
  }

  // ---- network：受控外网访问（仅标注，不真发请求） ----
  if (ctx.fetch) {
    log.info('[network] 可用（ctx.fetch 存在；演示不发真实请求）');
  } else {
    log.warn('[network] 被拒（未授予 network 权限）');
  }

  // ---- gateway:modify：responseChunk 原样返回 + finalResponse 加响应头 ----
  if (ctx.on) {
    try {
      ctx.on('gateway:responseChunk', async (payload) => payload);
      ctx.on('gateway:finalResponse', async (payload) => {
        payload.headers['X-Plugin-AllCap'] = 'demo';
        return payload;
      });
      log.info('[gateway:modify] 可用（已注册 responseChunk / finalResponse）');
    } catch (e) {
      log.warn('[gateway:modify] 被拒:', e.message);
    }

    // ---- billing:modify：计费钩子原样返回 ----
    try {
      ctx.on('billing:calculate', async (payload) => payload);
      log.info('[billing:modify] 可用（已注册 billing:calculate）');
    } catch (e) {
      log.warn('[billing:modify] 被拒:', e.message);
    }

    // ---- apikey:modify：Key 校验钩子原样返回 ----
    try {
      ctx.on('apikey:validate', async (payload) => payload);
      log.info('[apikey:modify] 可用（已注册 apikey:validate）');
    } catch (e) {
      log.warn('[apikey:modify] 被拒:', e.message);
    }

    // ---- stats:record：向统计维度注入 allCapDemo ----
    try {
      ctx.on('stats:record', async (payload) => {
        payload.meta = payload.meta || {};
        payload.meta.allCapDemo = 'on';
        return payload;
      });
      log.info('[stats:record] 可用（已注册 stats:record，注入 allCapDemo 维度）');
    } catch (e) {
      log.warn('[stats:record] 被拒:', e.message);
    }
  }

  // ---- provider:register：演示格式定义对象与供应商扩展注册 ----
  if (ctx.registerProviderFormat && ctx.registerTransform) {
    try {
      ctx.registerProviderFormat('allcap_demo_format', {
        label: '全能力示例格式（演示）',
        description: '示例插件提供的上游格式定义对象，仅用于演示，不会实际转发缺口请求。',
        buildUrl: (provider, model) => {
          const base = String(provider?.base_url || '').replace(/\/+$/, '');
          return `${base}/demo/${encodeURIComponent(model || 'default')}`;
        },
        authHeaders: (provider) => ({ Authorization: `Bearer ${provider?.api_key || ''}` }),
        encodeRequest: (ir) => ({ model: ir?.model || '', messages: ir?.messages || [] }),
        decodeResponse: (body) => ({ choices: [{ message: { role: 'assistant', content: String(body?.text || '') } }] }),
        decodeStreamEvent: (event) => ({ delta: String(event?.delta || ''), done: event?.done === true, finishReason: event?.finishReason || null }),
      });
      log.info('[provider:register] 可用（已注册演示格式 allcap_demo_format）');
    } catch (e) {
      log.warn('[provider:register] 格式注册失败:', e.message);
    }
    try {
      ctx.registerKeyMode({
        name: 'allcap_demo_key',
        label: '全能力示例动态密钥（演示）',
        description: '每次返回固定演示密钥，不请求上游。',
        fetch: async () => ({ key: 'allcap-demo-key', expiresIn: 300 }),
      });
      log.info('[provider:register] 可用（已注册密钥方式 allcap_demo_key）');
    } catch (e) {
      log.warn('[provider:register] 密钥方式注册失败:', e.message);
    }
    try {
      ctx.registerModelSource({
        name: 'allcap_demo_models',
        label: '全能力示例模型来源（演示）',
        description: '返回固定演示模型列表。',
        fetch: async () => ({ models: [{ id: 'allcap-demo-model', name: 'allcap-demo-model' }] }),
      });
      log.info('[provider:register] 可用（已注册模型来源 allcap_demo_models）');
    } catch (e) {
      log.warn('[provider:register] 模型来源注册失败:', e.message);
    }
    try {
      ctx.registerBillingRateParser({
        name: 'allcap_demo_prices',
        label: '全能力示例价格解析（演示）',
        description: '返回固定演示报价。',
        parse: async (provider) => ({ quotes: [{ model_id: 'allcap-demo-model', input: 0.001, output: 0.002, currency: 'CNY' }] }),
      });
      log.info('[provider:register] 可用（已注册价格解析 allcap_demo_prices）');
    } catch (e) {
      log.warn('[provider:register] 价格解析注册失败:', e.message);
    }
    try {
      ctx.registerProxyResolver({
        name: 'allcap_demo_proxy',
        label: '全能力示例代理策略（演示）',
        description: '按供应商返回固定代理地址。',
        resolve: async (provider) => (provider?.proxy_url ? [provider.proxy_url] : []),
      });
      log.info('[provider:register] 可用（已注册代理策略 allcap_demo_proxy）');
    } catch (e) {
      log.warn('[provider:register] 代理策略注册失败:', e.message);
    }
    try {
      ctx.registerCredentialImporter({
        name: 'allcap_demo_creds',
        label: '全能力示例凭据导入（演示）',
        description: '解析简单 JSON 凭据。',
        parse: async (input) => {
          const data = typeof input === 'string' ? JSON.parse(input) : (input || {});
          return { apiKey: data.api_key || '', baseUrl: data.base_url || '' };
        },
      });
      log.info('[provider:register] 可用（已注册凭据导入 allcap_demo_creds）');
    } catch (e) {
      log.warn('[provider:register] 凭据导入注册失败:', e.message);
    }
    try {
      ctx.registerTransform('allcap_demo_format', 'openai', {
        request: async (payload) => payload,
        response: async (payload) => payload,
      });
      log.info('[provider:register] 可用（已注册协议转换 allcap_demo_format->openai）');
    } catch (e) {
      log.warn('[provider:register] 协议转换注册失败:', e.message);
    }
  } else {
    log.warn('[provider:register] 被拒（未授予 provider:register 权限）');
  }

  // 用量接口要求已认证路由请求上下文，因此不能在插件初始化或 cron 中调用。
  if (!ctx.usage) log.warn('[usage:read] 被拒（未授予 usage:read 权限）');

  // ---- models:read：模型目录 ----
  if (ctx.models) {
    try {
      const list = await ctx.models.list();
      log.info('[models:read] 可用 models.list() 条数 =', (list || []).length);
    } catch (e) {
      log.error('[models:read] 调用失败:', e.message);
    }
  } else {
    log.warn('[models:read] 被拒（未授予 models:read 权限）');
  }

  // ---- preferences:read：需用户授权，仅标注接口存在 ----
  if (ctx.preferences) {
    log.info('[preferences:read] 可用（ctx.preferences.get/granted 存在；实际读取需用户在设置页授权）');
  } else {
    log.warn('[preferences:read] 被拒（未授予 preferences:read 权限）');
  }

  // ---- audit:write：写一条插件审计日志 ----
  if (ctx.audit) {
    try {
      await ctx.audit.write({
        description: '全能力示例插件加载，写入演示审计记录',
        details: { plugin: ctx.pluginId, at: new Date().toISOString() },
      });
      log.info('[audit:write] 可用（已写入一条演示审计日志）');
    } catch (e) {
      log.error('[audit:write] 调用失败:', e.message);
    }
  } else {
    log.warn('[audit:write] 被拒（未授予 audit:write 权限）');
  }

  // 用量导出要求已认证路由请求上下文，因此不能在插件初始化或 cron 中调用。
  if (!ctx.exportUsage) log.warn('[export:usage] 被拒（未授予 export:usage 权限）');

  // ---- meta:read：读取本插件注册信息 ----
  if (ctx.pluginMeta) {
    try {
      const meta = await ctx.pluginMeta.get('all-capabilities');
      log.info('[meta:read] 可用 pluginMeta.get:', meta ? `id=${meta.id} version=${meta.version || '-'}` : 'null');
    } catch (e) {
      log.error('[meta:read] 调用失败:', e.message);
    }
  } else {
    log.warn('[meta:read] 被拒（未授予 meta:read 权限）');
  }

  // ---- admin:view：管理面板只读视图 ----
  if (ctx.adminView) {
    try {
      const plugins = await ctx.adminView.plugins();
      log.info('[admin:view] 可用 adminView.plugins() 条数 =', (plugins || []).length);
    } catch (e) {
      log.error('[admin:view] 调用失败:', e.message);
    }
  } else {
    log.warn('[admin:view] 被拒（未授予 admin:view 权限）');
  }

  // ---- webhook:register：白名单内注册 + 白名单外被拒演示 ----
  if (ctx.registerWebhook) {
    try {
      const r = await ctx.registerWebhook({
        url: 'https://webhook.bloret.net/hooks/all-capabilities-demo',
        events: ['demo.heartbeat'],
      });
      log.info('[webhook:register] 可用 注册成功 host =', r.host);
    } catch (e) {
      log.error('[webhook:register] 白名单内注册失败:', e.message);
    }
    try {
      await ctx.registerWebhook({ url: 'https://not-allowed.example.org/hook' });
      log.warn('[webhook:register] ⚠️ 白名单外域名居然注册成功（不应发生）');
    } catch (e) {
      log.info('[webhook:register] 白名单外域名被正确拒绝:', e.message);
    }
  } else {
    log.warn('[webhook:register] 被拒（未授予 webhook:register 权限）');
  }

  // ---- routes:register：自有 HTTP API ----
  if (ctx.expose) {
    try {
      ctx.expose('get', '/ping', async (req, res) => {
        res.json({ ok: true, plugin: ctx.pluginId, pong: true, at: new Date().toISOString() });
      });
      ctx.expose('get', '/usage', async (req, res) => {
        const summary = ctx.usage
          ? await ctx.usage.summary(req, { days: 7, groupBy: 'day' })
          : { error: 'usage:read 未授予' };
        const exported = ctx.exportUsage
          ? await ctx.exportUsage.json(req, { days: 7 })
          : { error: 'export:usage 未授予' };
        const prefs = ctx.preferences
          ? await ctx.preferences.get(req)
          : { granted: false, reason: 'preferences:read 未授予' };
        res.json({ ok: true, plugin: ctx.pluginId, summary, exportedAt: exported.exportedAt || null, preferences: prefs });
      });
      log.info('[routes:register] 可用（已登记 GET /ping、GET /usage）');
    } catch (e) {
      log.warn('[routes:register] 被拒:', e.message);
    }
  } else {
    log.warn('[routes:register] 被拒（未授予 routes:register 权限）');
  }

  // ---- cron:register：每 15 分钟心跳，触发 demo.heartbeat webhook ----
  if (ctx.cronHandler) {
    try {
      ctx.cronHandler('heartbeat', async () => {
        const delivered = ctx.webhook
          ? await ctx.webhook.emit('demo.heartbeat', { ok: true })
          : { delivered: 0 };
        log.info('[cron:register] heartbeat 执行，demo.heartbeat 投递', delivered.delivered, '个 webhook');
      });
      log.info('[cron:register] 可用（已登记 heartbeat 处理器，*/15 * * * *）');
    } catch (e) {
      log.warn('[cron:register] 被拒:', e.message);
    }
  } else {
    log.warn('[cron:register] 被拒（未授予 cron:register 权限）');
  }

  // ---- quota:register：注册供应商额度查询方式（演示方式，需在供应商编辑页选择后生效） ----
  if (ctx.registerQuotaMode) {
    try {
      ctx.registerQuotaMode({
        mode: 'allcap_demo',
        label: '全能力示例额度（演示）',
        description: '示例插件提供的额度查询方式：演示用固定剩余额度，不请求上游。',
        perKey: false,
        fetch: async (provider) => ({
          planName: provider.name || '示例供应商',
          unit: 'percent',
          total: 100,
          used: 25,
          remaining: 75,
          currentPercent: 25,
          periods: [{ key: 'demo', label: '示例窗口', percent: 25, resetsAt: '' }],
          extra: '来自全能力示例插件',
        }),
      });
      log.info('[quota:register] 可用（已注册 allcap_demo 额度查询方式）');
    } catch (e) {
      log.warn('[quota:register] 被拒:', e.message);
    }
  } else {
    log.warn('[quota:register] 被拒（未授予 quota:register 权限）');
  }

  // ---- 新增扩展能力：健康检查/Key 校验/模型归一化/错误分类/重试/价格覆盖/凭据导出 ----
  if (ctx.registerHealthCheck) {
    try {
      ctx.registerHealthCheck({ name: 'allcap_demo_health', label: '全能力示例健康检查', check: async () => ({ ok: true, latency_ms: 1 }) });
      ctx.registerKeyCheck({ name: 'allcap_demo_keycheck', label: '全能力示例 Key 校验', check: async () => ({ ok: true }) });
      ctx.registerModelNormalizer({ name: 'allcap_demo_normalize', label: '全能力示例模型归一化', normalize: model => model });
      ctx.registerErrorClassifier({ name: 'allcap_demo_error', label: '全能力示例错误分类', classify: () => null });
      ctx.registerRetryPolicy({ name: 'allcap_demo_retry', label: '全能力示例重试策略', decide: () => null });
      ctx.registerPriceOverride({ name: 'allcap_demo_price', label: '全能力示例价格覆盖', apply: quote => quote });
      ctx.registerCredentialExporter({ name: 'allcap_demo_export', label: '全能力示例凭据导出', export: provider => ({ api_key_present: !!provider.api_key }) });
      log.info('[provider:register] 可用（已注册健康检查/Key 校验/归一化/错误分类/重试/价格覆盖/凭据导出）');
    } catch (e) {
      log.warn('[provider:register] 扩展注册失败:', e.message);
    }
  }

  // ---- 策略/限流钩子 ----
  if (ctx.on) {
    try {
      ctx.on('policy:preCheck', async () => ({ blocked: false }));
      ctx.on('rateLimit:check', async () => null);
      log.info('[policy:modify] / [ratelimit:modify] 可用（已注册 preCheck 与 rateLimit:check）');
    } catch (e) {
      log.warn('[policy:modify] / [ratelimit:modify] 被拒:', e.message);
    }
  }

  // ---- 工具/解析器/命令/脱敏/通知 ----
  if (ctx.registerTool) {
    try {
      ctx.registerTool({
        name: 'allcap_demo_echo',
        description: '全能力示例工具：回显输入文本',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        handler: async args => ({ text: String(args?.text || '') }),
      });
      log.info('[tools:register] 可用（已注册 allcap_demo_echo 工具）');
    } catch (e) {
      log.warn('[tools:register] 注册失败:', e.message);
    }
  }
  if (ctx.registerDocumentExtractor) {
    try {
      ctx.registerDocumentExtractor({ name: 'allcap_demo_text', label: '全能力示例文本提取', extensions: ['demo'], extract: buffer => buffer.toString('utf8') });
      ctx.registerInstructionParser({ name: 'allcap_demo_rule', patterns: ['^ALLOC\\((.+)$'] });
      log.info('[documents:register] 可用（已注册提取器与解析器）');
    } catch (e) {
      log.warn('[documents:register] 注册失败:', e.message);
    }
  }
  if (ctx.registerCommand) {
    try {
      ctx.registerCommand({ id: 'demo', aliases: ['demo-ping'], description: '全能力示例命令', run: async args => `all-capabilities demo: ${args || 'ok'}` });
      log.info('[commands:register] 可用（已注册 /crewrouter demo 命令）');
    } catch (e) {
      log.warn('[commands:register] 注册失败:', e.message);
    }
  }
  if (ctx.registerMaskingRule) {
    try {
      ctx.registerMaskingRule({ name: 'allcap_demo_secret', kind: 'custom_secret', prefix: 'ALLCAP-SECRET-' });
      log.info('[masking:modify] 可用（已注册脱敏规则）');
    } catch (e) {
      log.warn('[masking:modify] 注册失败:', e.message);
    }
  }
  if (ctx.registerNotificationChannel) {
    try {
      ctx.registerNotificationChannel({ name: 'allcap_demo_channel', label: '全能力示例通知渠道', send: async () => {} });
      log.info('[notifications:send] 可用（已注册通知渠道）');
    } catch (e) {
      log.warn('[notifications:send] 注册失败:', e.message);
    }
  }
  if (ctx.events) {
    try {
      ctx.events.on('gateway.request.completed.v1', async event => log.info('[events:subscribe] 收到请求完成事件', event.payload.model || ''));
      log.info('[events:subscribe] 可用（已订阅 gateway.request.completed.v1）');
    } catch (e) {
      log.warn('[events:subscribe] 被拒:', e.message);
    }
  }
  if (ctx.onLifecycle) {
    try {
      ctx.onLifecycle('enable', async event => log.info('[lifecycle] 插件已启用', event.version || ''));
      log.info('[lifecycle] 可用（已注册 enable 生命周期钩子）');
    } catch (e) {
      log.warn('[lifecycle] 注册失败:', e.message);
    }
  }


  // ---- 能力导向新增：提示词模板 / 上下文提供者 / 只读观察者 / 路由策略 / MCP 提供者 ----
  if (ctx.registerPromptTemplate) {
    try {
      ctx.registerPromptTemplate({
        name: 'allcap_demo_prompt',
        description: '全能力示例提示词模板',
        match: { requestTypes: ['openai'] },
        template: 'AllCap demo context for {{model}}',
      });
      log.info('[prompts:modify] 可用（已注册提示词模板 allcap_demo_prompt）');
    } catch (e) {
      log.warn('[prompts:modify] 模板注册失败:', e.message);
    }
  }
  if (ctx.registerContextProvider) {
    try {
      ctx.registerContextProvider({
        name: 'allcap_demo_context',
        description: '全能力示例上下文提供者',
        match: { requestTypes: ['openai'] },
        provide: async () => 'AllCap demo RAG context.',
      });
      log.info('[prompts:modify] 可用（已注册上下文提供者 allcap_demo_context）');
    } catch (e) {
      log.warn('[prompts:modify] 上下文提供者注册失败:', e.message);
    }
  }
  if (ctx.registerMcpResource) {
    try {
      ctx.registerMcpResource({
        name: 'demo',
        description: '全能力示例 MCP 资源',
        read: async () => ({ plugin: ctx.pluginId, ok: true }),
      });
      ctx.registerMcpPrompt({
        name: 'demo',
        description: '全能力示例 MCP Prompt',
        arguments: [{ name: 'topic', required: false }],
        get: async args => `AllCap MCP prompt: ${args.topic || 'demo'}`,
      });
      log.info('[mcp:register] 可用（已注册 MCP 资源与 Prompt）');
    } catch (e) {
      log.warn('[mcp:register] 注册失败:', e.message);
    }
  }
  if (ctx.on) {
    try {
      ctx.on('gateway:observe', async payload => payload);
      ctx.on('provider:select', async payload => payload);
      ctx.on('proxy:select', async payload => payload);
      ctx.on('model:queue', async payload => payload);
      ctx.on('model:resolve', async payload => payload);
      log.info('[routing/observer] 可用（已注册 gateway:observe 与路由策略钩子）');
    } catch (e) {
      log.warn('[routing/observer] 注册失败:', e.message);
    }
  }


  // ---- 登录/SSO 扩展、内容审核、预算预占 ----
  if (ctx.registerAuthProvider) {
    try {
      ctx.registerAuthProvider({ name: 'allcap_sso', label: '全能力示例 SSO', type: 'sso', description: '仅声明元数据，无真实 SSO 跳转' });
      log.info('[auth:modify] 可用（已注册登录方式元数据 allcap_sso）');
    } catch (e) {
      log.warn('[auth:modify] 注册失败:', e.message);
    }
  }
  if (ctx.on) {
    try {
      ctx.on('auth:login', async payload => payload);
      ctx.on('auth:session', async payload => payload);
      ctx.on('policy:contentCheck', async payload => ({ ...payload, blocked: false }));
      ctx.on('billing:reserve', async payload => ({ ...payload, allowed: true }));
      ctx.on('billing:settle', async payload => payload);
      log.info('[auth/content/budget] 可用（已注册登录、内容审核与预算钩子）');
    } catch (e) {
      log.warn('[auth/content/budget] 注册失败:', e.message);
    }
  }

  log.info('全能力示例插件能力验证完毕');
}
