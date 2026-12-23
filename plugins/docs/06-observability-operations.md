# 06 可观测、任务与运维

> 权限：`observer:register`、`events:subscribe`、`tasks:register`、`webhook:register`、`admin:view`、`audit:write`

可观测类插件只读且不得影响请求；任务、Webhook、事件用于异步运维；诊断接口汇总钩子耗时、错误和注册状态。

## 只读观察者（`observer:register`）

订阅 `gateway:observe` 接收字段白名单摘要：

```js
ctx.on('gateway:observe', async ({ event }) => {
  ctx.log.info(event.event, event.model, event.status, event.latencyMs);
  return { event };
});
```

### 自动镜像的钩子摘要

当 `gateway:requestReceived`、`gateway:beforeUpstream`、`gateway:upstreamResponse`、`gateway:finalResponse` 被插件触发时，宿主自动向观察者发送摘要：

| 事件 | 字段 |
|---|---|
| `request.received` | `model`、`requestType`、`providerId`、`bodyBytes`、`shortCircuit?` |
| `request.before_upstream` | `model`、`requestType`、`providerId`、`bodyBytes`、`changed` |
| `upstream.response` | `status`、`model`、`requestType`、`providerId`、`bodyBytes` |
| `response.final` | `status`、`model`、`requestType`、`providerId`、`headerNames`（仅名称，不含值） |

### 请求完成事件

网关鉴权通过后，宿主在请求结束时发送 `request.completed`：

```json
{
  "event": "request.completed",
  "status": 200,
  "ok": true,
  "method": "POST",
  "path": "/v1/chat/completions",
  "model": "gpt-4o",
  "requestType": "openai",
  "userId": 1,
  "teamId": 2,
  "keyId": 3,
  "latencyMs": 523
}
```

观察者约束：

- ⚠️ 绝不接收请求/响应正文、凭证、Key、Cookie；摘要只含字段白名单。
- 观察者运行在 fire-and-forget 模式，异常/超时绝不影响主请求。
- 无 `gateway:observe` 订阅者时零开销旁路。
- 观察者不能修改请求/响应；如需修改请使用网关钩子与 `gateway:modify`。

## 钩子诊断统计

- `hooks.stats()` 返回每个 hook 的 `calls`、`errors`、`totalMs`、`avgMs`。
- `hooks.snapshot(hookName)` 查看当前订阅者。
- 管理端 `GET /api/admin/plugins/:id/diagnostics` 汇总钩子订阅与耗时、供应商扩展、任务队列、Webhook 最近失败。
- `ctx.adminView.pluginStats()` 返回已加载插件数与钩子统计（管理端只读视图）。

## 事件订阅（`events:subscribe`）

```js
ctx.events.on('gateway.request.failed.v1', async (event) => {
  ctx.log.warn('请求失败', event.payload.model, event.payload.statusCode);
});
```

支持事件包括：网关请求完成/失败、用量落库、API Key 创建/更新/删除/撤销/轮换、供应商健康、额度更新/阈值、策略命中、余额不足、任务失败、模型健康、插件生命周期。完整字段见 [plugins/README.md](../README.md#事件eventssubscribe)。

- 进程内 best-effort，不保证跨重启/断网投递；需要可靠异步工作请用 `tasks:register`。
- 只发布字段白名单；不要在插件自定义 payload 中塞入正文/密钥。

## 持久化任务（`tasks:register`）

```js
ctx.tasks.register('refresh-cache', async (payload, meta) => {
  meta.signal?.throwIfAborted?.();
  return { refreshed: true };
});
const task = await ctx.tasks.enqueue('refresh-cache', { scope: 'team' }, { idempotencyKey: 'refresh-1', maxAttempts: 5 });
const latest = await ctx.tasks.get(task.id);
await ctx.tasks.cancel(task.id);
```

- 每个任务有状态、租约、幂等键、重试退避；结果必须是 JSON 对象。
- `isolated-task` 仅允许纯计算 `task-entry.js`，不提供 storage/network 等宿主 API。

## Webhook（`webhook:register`）

- 仅 HTTPS + `allowedHosts` 域名白名单 + SSRF 复验。
- 支持事件过滤、`secret` 通过 `X-Webhook-Secret` 发送、失败最多 3 次重试。
- `ctx.webhook.deliveries({ status, limit })` 查询本插件最近投递记录（不含 URL/payload/secret）。
- 完整声明和示例见 [plugins/README.md](../README.md#webhookwebhookregister)。

## 审计（`audit:write`）

```js
await ctx.audit.write({ description: '同步完成', details: { count: 12 } });
const rows = await ctx.audit.list({ limit: 20 });
```

只能写/读本插件命名空间下的审计记录，不返回其他用户/插件的日志。

## 运维最佳实践

1. 观察者只做异步上报，不阻塞响应；批量聚合后再发送。
2. 高频 hook 内避免同步 I/O、长循环和远程请求；必要时用任务队列异步处理。
3. 事件订阅处理函数要幂等，宿主可能重试或重复发布。
4. 诊断不要暴露用户数据；需要聚合时使用 `admin:view` / `usage:read` 的白名单视图。
