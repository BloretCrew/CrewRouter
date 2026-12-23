# CrewRouter 插件能力参考

## 文档导航（按能力分类）

本文件是插件能力的快速参考；更细的分类文档见 [`plugins/docs/`](./docs/README.md)：

| 分类 | 文档 | 覆盖内容 |
|---|---|---|
| 供应商与模型 | [01-provider-models.md](./docs/01-provider-models.md) | 上游格式、协议转换、密钥模式、模型来源/归一化、价格/额度、健康检查、错误与重试 |
| 路由与高可用 | [02-routing-reliability.md](./docs/02-routing-reliability.md) | `provider:select` 纯排序策略、`proxy:select`、`model:queue`/`model:resolve`、fail-open 与授权边界 |
| 请求与响应加工 | [03-request-response.md](./docs/03-request-response.md) | 网关五类钩子、提示词模板、上下文/RAG 提供者、流式与最终响应改写 |
| 治理、安全与合规 | [04-governance-security.md](./docs/04-governance-security.md) | 策略、限流、脱敏、Key 生命周期、认证属性、通知与安全边界 |
| 计费与额度 | [05-billing-quota.md](./docs/05-billing-quota.md) | 计费钩子、额度查询方式、用量统计与导出、余额/额度事件 |
| 可观测与运维 | [06-observability-operations.md](./docs/06-observability-operations.md) | 只读观察者 `gateway:observe`、hook 统计、事件、任务、Webhook、诊断 |
| Agent / MCP / 工具 | [07-agent-mcp-tools.md](./docs/07-agent-mcp-tools.md) | 工具注册、超时/取消/可见性、MCP resources/prompts、文档解析、命令 |
| 前端与生命周期 | [08-frontend-lifecycle.md](./docs/08-frontend-lifecycle.md) | 插槽、菜单/命令、`CrewPluginRuntime`、配置 schema、生命周期与隔离模式 |
| 开发与测试 | [09-development-testing.md](./docs/09-development-testing.md) | 本地开发、权限清单维护、测试脚本与验收清单 |

本文档描述插件系统（`server/plugins/`）开放的权限与 `ctx` 能力。权限在 `plugin.json` 的 `permissions` 数组声明，由 `server/plugins/host.js` 按权限门控挂载到 `ctx`。

## 权限总表

| 权限 | ctx 能力 | 说明 |
|---|---|---|
| `storage` | `ctx.storage` | 插件私有 KV（`plugin_data` 表） |
| `network` | `ctx.fetch` | 受限网络（SSRF 校验 + 10s 超时） |
| `gateway:modify` | `ctx.on` 网关钩子 | 改请求/改写响应 chunk/加响应头/最终状态与响应体（受控） |
| `billing:modify` | `ctx.on` 计费钩子 | 改积分/加权 |
| `apikey:modify` | `ctx.on` API Key 钩子 | `apikey:validate`、`apikey:authenticated`、`apikey:created/updated/deleted/revoked/rotated` 生命周期钩子 |
| `provider:register` | `ctx.registerProviderFormat/registerTransform/registerKeyMode/registerModelSource/registerBillingRateParser/registerProxyResolver/registerCredentialImporter/registerHealthCheck/registerKeyCheck/registerModelNormalizer/registerErrorClassifier/registerRetryPolicy/registerPriceOverride/registerCredentialExporter` + `ctx.on('provider:select'/'proxy:select'/'model:queue'/'model:resolve')` | 注册上游格式/协议转换、密钥获取方式、模型列表来源、价格目录解析、代理策略、凭据导入、健康检查、Key 校验、模型元数据归一化、错误分类、重试策略、价格覆盖、凭据导出；以及路由策略与模型队列/解析钩子；运行于宿主链路，仅支持 `trusted-in-process` |
| **`quota:register`** | `ctx.registerQuotaMode` | 注册供应商额度查询方式，支持 `configFields`（配置字段 schema，管理端自动渲染）、`normalize`（结果归一化）、`defaultThreshold`、`scheduleInterval`；在后台供应商编辑「额度查询方式」中可选；查询运行于宿主链路，仅支持 `trusted-in-process` |
| `stats:record` | `ctx.on` 统计钩子 | 加 plugin_meta 维度 |
| `pages:register` | manifest.pages | 前端页面 |
| `slots:register` | manifest.slots | 前端插槽；`slots[].entry` 可指定插件目录内的前端脚本，渲染前自动加载 |
| `routes:register` | `ctx.expose` | 插件自有 HTTP API |
| `cron:register` | `ctx.cronHandler`/`ctx.scheduleCron` | 进程内轻量定时任务（非持久化队列） |
| `themes:register` | manifest.themes | 主题 |
| **`usage:read`** | `ctx.usage` | 当前已认证用户的用量/成本聚合（不含正文；必须传入已认证请求上下文，插件提供的 userId/apiKeyId 不用于授权） |
| **`models:read`** | `ctx.models` | 模型目录 + 健康度（只读） |
| **`preferences:read`** | `ctx.preferences` | 用户偏好（授权门控） |
| **`audit:write`** | `ctx.audit` | 插件自有审计日志（只读自己的） |
| **`export:usage`** | `ctx.exportUsage` | 当前已认证用户用量安全子集导出；`json(req, opts)` 必须传入经宿主鉴权的请求上下文 |
| **`meta:read`** | `ctx.pluginMeta` | 当前插件注册信息（只读，不可查询其他插件） |
| **`webhook:register`** | `ctx.registerWebhook`/`ctx.webhook` | 出站 Webhook（域白名单） |
| **`admin:view`** | `ctx.adminView` | 管理面板只读视图 |
| **`tasks:register`** | `ctx.tasks` | 注册受限任务处理器；提交 JSON payload（≤64 KiB）、幂等键，查询/取消自己的任务；worker 用租约和指数退避重试。默认 trusted-in-process；`executionMode: isolated-task` 时仅允许运行 Linux/bwrap 纯计算 `task-entry.js`，不提供 storage/network/hooks/routes/cron 等 host API |
| **`events:subscribe`** | `ctx.events.on` | 订阅版本化模型健康、配额阈值和插件生命周期事件；进程内异步 best-effort，不保证跨重启投递 |
| **`policy:modify`** | `ctx.on` | `policy:preCheck`、`policy:ruleProvider`、`policy:action` 策略扩展 |
| **`ratelimit:modify`** | `ctx.on` | `rateLimit:check` 自定义限流检查 |
| **`masking:modify`** | `ctx.registerMaskingRule` / `ctx.on('masking:rules')` | 注册脱敏规则（只新增规则，不能接触原始 Key/凭证） |
| **`notifications:send`** | `ctx.registerNotificationChannel` / `ctx.notify` | 注册通知渠道与发送通知 |
| **`tools:register`** | `ctx.registerTool` | 注册 Agent/MCP 工具（按权限和用户上下文暴露） |
| **`documents:register`** | `ctx.registerDocumentExtractor` / `ctx.registerInstructionParser` | 注册文档文本提取器与声明式指令解析器 |
| **`commands:register`** | `ctx.registerCommand` | 注册 `/crewrouter` 扩展命令 |
| **`prompts:modify`** | `ctx.registerPromptTemplate` / `ctx.registerContextProvider` / `ctx.promptTemplates` | 注册自动匹配的提示词模板与请求上下文提供者（只追加 system/instructions 文本，fail-open） |
| **`observer:register`** | `ctx.on('gateway:observe')` | 注册只读观察者，接收请求完成/钩子摘要白名单事件；不可修改请求、失败不影响主流程 |
| **`mcp:register`** | `ctx.registerMcpResource` / `ctx.registerMcpPrompt` | 注册 MCP resources / prompts 提供者（固定插件命名空间） |
| **`auth:modify`** | `ctx.on('auth:login'/'auth:session')` / `ctx.registerAuthProvider` | 登录/会话扩展：可拒绝/附加只读属性；注册登录方式元数据（/auth/status 展示） |

- `executionMode: "isolated-hooks"` 是独立运行模式而非权限；目前只允许运行 JSON-safe `billing:calculate`、`stats:record`、`gateway:finalResponse`、`models:list`、`provider:select`，宿主每次调用启动 bwrap worker；finalResponse 只可写 `X-Plugin-<pluginId>-*` header；models:list 只能过滤原列表；provider:select 只收到候选 ID/name，只能重排/过滤原候选，由宿主映射回含凭据对象。Secrets、请求正文、用户 ID 不会传给 handler；其它 hook 均在 trusted-in-process 中运行。
- `executionMode: "isolated-routes"` 只支持精确静态路径及 `user/admin` 鉴权，handler 获取 ≤64 KiB JSON body/query 和 `authRole`，返回 JSON object；不传 Cookie、headers、session、user ID 或 Express 对象。

## 安全约束（所有能力）

- **绝不暴露**裸 `fs` / `child_process` / `net` / 裸数据库连接。
- 所有数据访问走字段白名单：`usage:read` / `export:usage` 返回聚合（request_count/tokens_used/cached_tokens/weighted_tokens/cost/group_key），**不含** `messages`/`response`/`request_params`/provider 凭证/API Key 明文。
- `preferences:read` 受用户授权门控：用户未在设置页开启「允许插件读取我的偏好」时，`ctx.preferences.get()` 返回 `{ granted: false, reason: 'not_opted_in' }`。
- 未知权限在加载时仅 warning，不阻断（向后兼容旧插件），但未知 hook 名会被拒绝。
- `events:subscribe` 目前提供 best-effort 进程内通知，事件版本名以 `.v1` 结尾；需要跨重启保证的工作请用 `tasks:register`，而非把事件订阅当作消息队列。
- 后端 `main.js` 默认/在 `trusted-in-process` 模式下于 CR 主进程执行；Node VM 不是恶意代码安全边界。Linux/bwrap隔离支持 `isolated-task` 纯计算任务（`cron:register` tick 只幂等入队，不在 scheduler 进程执行插件代码）、`isolated-hooks` 的受限 JSON hooks，以及 `isolated-routes` 的静态 user/admin JSON routes；隔离 worker 是单次短命进程，不提供 storage/network/provider 等通用 ctx API。隔离模式使用 host/namespace UID/GID 65534、无网、最小只读 runtime、无 capabilities、JSON frame 上限、CPU 25 秒、虚拟地址空间 4 GiB、64 文件描述符；启用需 `CR_ENABLE_PLUGIN_BWRAP=1` 与 live preflight，否则拒绝加载、不降级。当前无 cgroup/seccomp，仍共享宿主内核，不防内核/运行时漏洞。
- `tasks:register` 示例：`ctx.tasks.register('refresh', async (payload, meta) => ({ done: true })); const task = await ctx.tasks.enqueue('refresh', { scope: 'self' }, { idempotencyKey: 'refresh-v1', maxAttempts: 5 });`。`enqueue` 的幂等键在同一插件内唯一，重复提交返回已有任务；handler 可用 `meta.signal` 配合取消；结果必须为 JSON 对象且最大 64 KiB。用户插件路由默认可访问该插件自己的任务状态，但取消只对尚未领取的任务有效。

## 事件（events:subscribe）

事件 API 是进程内 best-effort 通知；它不保证跨进程、跨重启或断网期间投递。需要持久化工作的请使用 `tasks:register`。

```js
ctx.events.on('model.health.changed.v1', async event => {
  ctx.log.info(event.payload.modelId, event.payload.health);
});
```

当前 schema：

- `gateway.request.completed.v1`：`model`、`providerId`、`requestType`、`statusCode`、`latencyMs`、`observedAt`（不含正文/密钥）。
- `gateway.request.failed.v1`：`model`、`providerId`、`requestType`、`statusCode`、`errorType`、`latencyMs`、`observedAt`。
- `usage.recorded.v1`：`recordId`、`userId`、`model`、`providerId`、`requestType`、`tokensUsed`、`points`、`observedAt`。
- `apikey.created.v1` / `apikey.updated.v1` / `apikey.revoked.v1` / `apikey.deleted.v1` / `apikey.rotated.v1`：`keyId`、`keyPrefix`、`userId`（`updated` 另含 `field`）、`observedAt`。
- `provider.health.changed.v1`：`providerId`、`health`、`statusCode`、`observedAt`。
- `quota.updated.v1`：`providerId`、`ok`、`source`、`observedAt`。
- `policy.hit.v1`：`policyId`、`policyName`、`action`、`userId`、`username`、`observedAt`。
- `balance.low.v1`：`userId`、`remaining`、`threshold`、`observedAt`。
- `task.failed.v1`：`pluginId`、`taskId`、`taskName`、`attempts`、`observedAt`。
- `model.health.changed.v1`：`modelId`、`health`、`statusCode`、`observedAt`。
- `quota.threshold.v1`：`scope`、`remaining`、`threshold`、`observedAt`。OpenCode Go 已在用户显式开启 Key 额度预警且签名构建读取上游 quota 时发布该事件；只包含 `opencode_go:<window>` scope、remaining 与 10% threshold，不含用户、Key 或 provider 标识。Team 限额检查仍运行于计费热路径，不从该路径广播；事件阈值状态为内存 best-effort，服务重启后先重新建立 baseline。
- `plugin.lifecycle.v1`：`pluginId`、`action`（`loaded`/`unloaded`/`install`/`enable`/`disable`/`upgrade`/`uninstall`）、`version`。

仅返回字段白名单；schema 版本变更用新的事件名，不静默扩展现有 payload。

## 前端插槽、菜单与命令

- 插槽 `slots[]`：`{ name, page, position, render, entry?, priority?, when? }`（`name` 为 `page:position` 的别名；新旧写法均兼容）。渲染函数收到 `(container, helpers)`，`helpers.context` 含 `pluginId/page/position/area/isAdmin`；`when` 支持 `area === 'admin'`、`isAdmin` 或对象字段匹配；`priority` 越小越靠前。
- 声明的菜单 `menus[]`（`admin`/`console`/`both`）会自动注入侧边导航并创建页面容器；`commands[]` 会进入插件命令面板（`Ctrl/Cmd+Alt+K`）。
- `window.CrewPluginRuntime` 提供 `toast/confirm/modal/api(pluginId, path)/registerCommand/registerI18n/permissionLabel/refreshSlots`；渲染函数内可用 `helpers.onCleanup(fn)` 注册卸载清理。
- 已内置命名插槽：后台 `admin-stats:top`、`admin-stats:header`、`admin-models:top`、`admin-models:header`、`admin-providers:form`、`admin-providers:header`、`admin-providers:list-footer`、`admin-usage:top`、`admin-plugins:top`；控制台 `stats:top`、`stats:header`、`models:top`、`settings:top`。

## 生命周期与诊断

- `ctx.onLifecycle(action, handler)`：`install` / `enable` / `disable` / `upgrade` / `uninstall`（`trusted-in-process` 插件加载后由宿主触发；事件同步发布为 `plugin.lifecycle.v1`）。
- 以上动作均会发布 `plugin.lifecycle.v1` 事件（插件仍需声明 `events:subscribe` 才能订阅）。
- 管理端诊断：`GET /api/admin/plugins/:id/diagnostics` 返回已注册钩子与耗时统计、供应商扩展、任务队列、Webhook 投递状态。
- 插件配置 `configSchema` 额外支持 `textarea`、`array`（`items`）、`json` 类型，以及 `optionsFrom` 动态选项声明。

## 登录/SSO、内容审核与预算预占

- `auth:login`：会话签发前调用（所有 `issueSession` 登录路径），可返回 `{ reject, status, reason, code, attributes }`；`attributes` 经白名单过滤后写入会话 `pluginAttributes`。
- `auth:session`：受保护会话请求鉴权后调用，可拒绝或附加属性；API Key 请求不走该钩子。
- `ctx.registerAuthProvider({ name, label, type, loginUrl?, description? })`：声明登录方式元数据，`/api/auth/status` 的 `pluginProviders` 返回；实际登录流程可由插件路由 + `auth:login` 配合。
- `policy:contentCheck`：在请求扩展阶段接收 `text`（从 messages/input/instructions/system 等提取，上限 50KB）与模型/用户/团队元数据，可返回 `{ blocked: true, status, reason, code }` 阻断请求。
- `billing:reserve` / `billing:settle`：请求扩展阶段预占预算，可返回 `{ allowed: false, status, code, message, retryAfter }` 并以 `Retry-After` 头拒绝；聊天成功后以同一 `reservationId` 调用结算钩子。
- `executionMode: "host-process"`：JSON-safe `hook-entry.js` 独立 Node 宿主进程（非 bwrap），提供调用超时、崩溃隔离、stderr 诊断、重启与卸载清理；开放钩子沿用 `isolated-hooks` 白名单。

## 路由策略与请求扩展

- `provider:select`：纯排序策略，payload 为 `{ candidates, capabilities, peek }`；可返回数组、`{ order }` 或 `{ candidates }`；只允许原候选的排列/子集，越权/非法结果 fail-open。候选已清洗，不含 `api_key` 等敏感字段。
- `proxy:select`：可重排供应商代理候选，随后仍经过既有 429 冷却与 affinity 逻辑。
- `model:queue` / `model:resolve`：分别在路由组展开前/后重排或裁剪已授权模型队列，不能新增模型，异常回退原队列。
- `ctx.registerPromptTemplate` / `ctx.registerContextProvider`：匹配 `requestTypes`/`models`/`modelPrefixes` 时自动追加 system/instructions；模板支持 `{{model}}`、`{{requestType}}`、`{{vars.xxx}}`。
- `gateway:observe`：只读观察者，自动接收 `request.received`、`request.before_upstream`、`upstream.response`、`response.final` 的白名单摘要，以及请求完成事件；不接收正文和密钥。
- `ctx.registerMcpResource` / `ctx.registerMcpPrompt`：MCP 资源 URI 固定为 `crewrouter://plugins/<pluginId>/<name>`，prompt 名自动加插件前缀。

## 策略、限流、脱敏、通知、工具与解析器

```js
// 策略扩展（policy:modify）
ctx.on('policy:preCheck', async (payload, meta) => ({ blocked: false }));
ctx.on('policy:ruleProvider', async (payload, meta) => ({ rules: [] }));
ctx.on('policy:action', async (action, meta) => ({ handled: false }));

// 限流（ratelimit:modify）
ctx.on('rateLimit:check', async (payload, meta) => ({ reason: '', status: 429, retryAfter: 30 }));

// 脱敏（masking:modify）
ctx.registerMaskingRule({ name: 'my-key', kind: 'custom_secret', prefix: 'SK-MY-' });

// 通知渠道（notifications:send）
ctx.registerNotificationChannel({ name: 'webhook', send: async ({ userId, type, body }) => {} });

// Agent/MCP 工具（tools:register）
ctx.registerTool({ name: 'my_tool', description: '...', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, handler: async args => ({ ok: true }) });

// 文档提取器 / 指令解析器（documents:register）
ctx.registerDocumentExtractor({ name: 'my-doc', extensions: ['txt'], extract: buf => buf.toString('utf8') });
ctx.registerInstructionParser({ name: 'my-rules', patterns: ['^RULE:\\s*(.+)$'] });

// 扩展命令（commands:register）
ctx.registerCommand({ id: 'hello', aliases: ['hi'], description: '...', run: async () => 'hello' });
```

- 所有注册表遵循每插件上限、卸载自动注销、错误隔离；无订阅者时调用点零开销。
- 供应商扩展新增分类通过 `ctx.registerHealthCheck / registerKeyCheck / registerModelNormalizer / registerErrorClassifier / registerRetryPolicy / registerPriceOverride / registerCredentialExporter` 注册，并在供应商编辑页对应字段选择。

## 数据读取与导出（只读，字段白名单）

- `ctx.usage.summary/models/providers/requestTypes/apiKeys(req, { days, groupBy, limit, offset })`：始终强制当前认证用户作用域；分组支持模型/供应商/请求类型/API Key。
- `ctx.exportUsage.json/csv/ndjson(req, opts)`：导出当前认证用户聚合数据（不含正文与凭证）。
- `ctx.preferences.get/granted/set(req, patch)`：仅在用户 opt-in 后可读写偏好。
- `ctx.adminView.plugins/providers/pluginStats()`：管理端只读视图（无密钥、无正文）。

## Webhook（webhook:register）

### plugin.json 声明

```json
{
  "permissions": ["webhook:register"],
  "allowedHosts": ["hooks.example.com"]
}
```

- `allowedHosts`：出站 webhook 目标域白名单（必须 HTTPS，逐个校验域名）。
- 不在白名单内的域、内网 IP、非 HTTPS，注册时被拒绝（SSRF 校验）。

### 用法

```js
// 注册：allowedHosts 必须在 plugin.json 的域名白名单中
await ctx.registerWebhook({ url: 'https://hooks.example.com/xx', events: ['order.created'], secret: '从插件配置读取的共享密钥' });

// 触发（在钩子/cron 里）；逐个订阅顺序投递，失败最多重试 3 次
const result = await ctx.webhook.emit('order.created', { id: 123 });
// { matched, delivered, failed, results: [{ webhookId, status, attempts, responseStatus, error }] }

// 最近投递记录仅限本插件，limit 取 1–100，status 可选 delivered / failed
const recentFailures = await ctx.webhook.deliveries({ status: 'failed', limit: 20 });
```

- 触发时 POST JSON `{ event, payload, ts }`，注册的 `secret` 只经 `X-Webhook-Secret` 请求头发送，不进入投递历史。
- 每个目标超时 10 秒；网络错误、非 2xx 响应和 SSRF 复验失败最多尝试 3 次（间隔 250ms、1s）。失败记录日志并继续其他目标，不阻断主流程。
- `matched` 是匹配订阅数；`delivered` 是最终成功数；`failed` 是耗尽重试仍失败数。`responseStatus`/`error` 给出最终结果。
- 历史存于 `plugin_webhook_deliveries`，保存插件 ID、订阅 ID、事件、状态、尝试数、HTTP 状态、错误及时间，不含 URL、payload 或 secret。查询始终按当前插件 ID 限定。
- `deliveries({ limit, status })` 返回最新记录；目前不提供自动清理，运维可按部署的数据保留策略清理旧记录。

### 能力权限与安全说明

- 在 `plugin.json` 的 `permissions` 声明 `webhook:register` 后才会挂载 `ctx.registerWebhook` 与 `ctx.webhook`；未声明时二者不可用。
- `allowedHosts` 白名单按完整主机名精确匹配；每次注册和实际投递前都会执行 SSRF 检查，拒绝非 HTTPS 与内网目标。
- 后端 `main.js` 在 CrewRouter 主进程运行。Node VM 不是安全边界；后端插件代码默认关闭，只有管理员审查源码后显式设置 `CR_TRUST_IN_PROCESS_PLUGINS=1` 才会运行。权限清单用于 API 收口，不应当作不可信代码沙箱。

## 插件声明式配置

插件可选在 `plugin.json` 提供 `configSchema`，管理页会生成字段表单，并在保存时由服务端再次校验。未声明 schema 的旧插件仍使用原有 JSON 编辑方式。

```json
{
  "configSchema": {
    "endpoint": {
      "type": "string",
      "label": "服务地址",
      "description": "插件调用的 HTTPS 服务地址。",
      "required": true,
      "min": 8,
      "max": 200
    },
    "retryCount": { "type": "integer", "label": "重试次数", "default": 2, "min": 0, "max": 5 },
    "mode": { "type": "string", "label": "运行模式", "options": ["safe", "fast"], "default": "safe" },
    "enabled": { "type": "boolean", "label": "启用功能", "default": true },
    "apiToken": { "type": "secret", "label": "API Token", "required": true }
  }
}
```

- 支持 `string`、`number`、`integer`、`boolean`、`secret`；`label`/`description` 为可选展示文本。`secret` 在管理 API 响应中只返回是否已设置，表单不回显原值；保存时留空或省略字段都会保留已保存的密钥，输入新值才会替换。secret 不支持默认值或枚举选项。
- `required`、`default`、`options`、`min`、`max` 可选。字符串/secret 的 min/max 表示长度，数字字段表示数值范围；`options` 按字段类型限定枚举值。
- 默认值在保存时填充；必填缺失、类型/范围/枚举不符、未知字段都会被拒绝，API 返回 HTTP 400，原有配置不会更新。
- schema 本身在插件清单加载时校验。没有 schema 的现有插件配置保持旧版 JSON 编辑行为；增加 schema 后应迁移旧配置使其符合字段约束。
- `ctx.config` 是插件初始化时传入的配置快照；保存会更新数据库和运行中插件对象的 config 引用，但不会自动重新执行插件 `main.js`。需要重新初始化逻辑时，请在管理页保存后显式重载插件。

## 供应商额度查询方式（quota:register）

插件声明 `quota:register` 权限后，可在 `main.js` 注册自定义额度查询方式，管理端供应商编辑页的「额度查询方式」下拉会自动追加该选项；保存供应商后按该方式查询、定时刷新与记录额度历史。

```js
ctx.registerQuotaMode({
  mode: 'my_provider',            // 2-32 位小写字母/数字/连字符/下划线，不能与内置方式重名
  label: 'My Provider',           // 下拉显示名
  description: '查询说明（可选）',  // 选择该方式时展示的提示
  perKey: true,                   // 可选：多 Key 供应商是否逐 Key 查询并汇总
  async fetch(provider, { signal }) {
    // provider 为 providers 表行：base_url、api_key/api_keys、quota_script 等
    // 返回统一 quota 结构；抛错或 isValid:false 时视为查询失败
    return {
      planName: 'My Provider',
      unit: 'percent',            // 'percent' 或 'balance'
      total: 100, used: 30, remaining: 70, currentPercent: 30,
      periods: [{ key: 'weekly', label: '每周窗口', percent: 30, resetsAt: '' }],
      extra: '',
    };
  },
});
```

- 每个插件最多注册 20 个方式；方式名与内置方式冲突或已被其他插件占用时注册失败（仅记录插件错误，不影响加载）。
- 供应商为该方式保存的附加配置以 JSON 文本存于 `quota_script`，可在查询面板中「编辑配置」修改。
- 插件卸载/禁用/重载时自动注销其注册的全部方式；已保存该方式但插件未启用的供应商查询时返回“方式未注册”错误。
- 额度查询会以每次请求触发（手动查询、定时查询、凭证变更采集），请避免在 `fetch` 内执行长时间阻塞操作；宿主已提供 15 秒请求信号。

## 供应商编辑扩展（provider:register）

声明 `provider:register` 权限后，插件可注册供应商编辑页的各类扩展能力。管理端供应商编辑弹窗中的「API 格式」「密钥模式」「模型列表来源」「价格目录解析方式」「代理策略」下拉会通过 `GET /api/plugins/provider-extensions` 自动追加插件注册的选项；插件卸载/禁用/重载时自动注销。

```js
// 1) 对象式上游格式定义（完整接入供应商保存、网关转发、模型测试）
ctx.registerProviderFormat('my_wire_format', {
  label: 'My Format',
  description: '自定义上游协议',
  buildUrl(provider, model, options) { return `${provider.base_url}/custom/${model}`; },
  authHeaders(provider) { return { Authorization: `Bearer ${provider.api_key || ''}` }; },
  encodeRequest(ir, { stream, provider }) { return { model: ir.model, input: ir.messages }; },
  decodeResponse(body, { provider }) { return { content: body.text || '', usage: body.usage }; },
  decodeStreamEvent(event, { mergeUsage }) { return { delta: event.delta || '', finishReason: event.finish_reason || null }; },
  isTerminal(event) { return event.done === true; },
  buildTestUrl(provider, model) { return `${provider.base_url}/custom/${model}`; },
  buildTestBody(model) { return { messages: [{ role: 'user', content: 'ping' }] }; },
  parseTestResponse(body) { return { content: body.text || '', promptTokens: 0, completionTokens: 0 }; },
});

// 2) 密钥获取方式（对应供应商「密钥模式」，支持 key_script 之外的动态获取）
ctx.registerKeyMode({
  name: 'my_token',
  label: 'My Token',
  description: '调用上游换票',
  async fetch(provider, { signal }) { return { key: '...', expiresIn: 3600 }; },
});

// 3) 模型列表来源（对应供应商「模型列表来源」，覆盖默认 /models 拉取）
ctx.registerModelSource({
  name: 'my_models',
  label: 'My Models',
  async fetch(provider, { apiKey, signal }) { return { models: [{ id: 'm1' }] }; },
});

// 4) 价格目录解析方式（对应供应商「价格目录解析方式」，可自定义抓取/解析）
ctx.registerBillingRateParser({
  name: 'my_prices',
  label: 'My Prices',
  async parse(provider, { signal }) { return { quotes: [{ model_id: 'm1', input: 0.001, output: 0.002 }] }; },
});

// 5) 代理策略（对应供应商「代理策略」，启用代理时动态返回地址列表）
ctx.registerProxyResolver({
  name: 'my_proxy',
  label: 'My Proxy',
  async resolve(provider, { signal }) { return ['http://127.0.0.1:7890']; },
});

// 6) 凭据导入解析（供自定义凭据导入流程调用）
ctx.registerCredentialImporter({
  name: 'my_creds',
  label: 'My Credentials',
  async parse(input) { return { apiKey: '...', baseUrl: '...' }; },
});
```

- 各类名称统一小写，格式名需以字母开头（`^[a-z][a-z0-9_-]{1,31}$`），不能与内置格式 `openai/anthropic/responses/gemini` 重名；跨插件重名会被拒绝，每个插件最多注册 20 项扩展。
- 插件注册的格式 `decodeStreamEvent` 请返回 `finishReason`/`terminal: true`/`done: true` 以通知流结束；`buildUrl` 必须返回 http/https 地址。
- 保存供应商时仅接受已注册的 `model_source` / `billing_rates_parser` / `proxy_resolver` / 密钥模式，未注册值会被忽略（保存为空）。

## 供应商编辑表单插槽（slots:register）

除页面级插槽外，供应商编辑弹窗底部提供 `admin-providers:form` 插槽。插件可在 `plugin.json` 的 `slots` 中声明并通过 `entry` 提供前端脚本：

```json
{
  "slots": [
    { "page": "admin-providers", "position": "form", "render": "renderProviderFormSlot", "entry": "provider-slot.js" }
  ]
}
```

```js
window.CrewPluginRegistry['my-plugin'].slots.renderProviderFormSlot = function (container, helpers) {
  container.innerHTML = '<div class="my-note">' + helpers.esc('供应商扩展说明') + '</div>';
};
```

打开/编辑供应商弹窗时前端运行时会自动加载 `entry` 并渲染 `[data-cr-slot="admin-providers:form"]`；其他常规页面仍需在页面 `entry` 中注册插槽渲染函数。

## 示例插件

- `plugins/usage-stats/` — 演示 `usage:read` / `models:read` / `meta:read`
- `plugins/webhook-demo/` — 演示 `webhook:register`（白名单校验 + 定时 emit）

## 数据读取（plugin-data-read.js）

`server/utils/plugin-data-read.js` 是唯一的插件只读数据构建器：
- `usageSummary({ userId?, apiKeyId?, days?, groupBy? })` — 用量/成本聚合
- `modelList()` — 模型目录 + 健康列（若存在）
- `pluginMetaView(registry, pluginId)` — 插件注册信息
- `getPreferences(req)` — 用户偏好（授权门控）
