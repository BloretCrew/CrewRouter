# 05 计费、额度与用量

> 权限：`billing:modify`、`quota:register`、`stats:record`、`usage:read`、`export:usage`、`events:subscribe`

计费与额度是 AI 网关的核心可售能力：插件可调整单次计费、定义额度查询方式与阈值、附加统计维度、导出当前用户用量，以及发布/订阅余额与额度事件。

## 计费调整（`billing:modify`）

```js
ctx.on('billing:calculate', async (payload, meta) => {
  // payload: { cost, ratio, weightedTokens }
  // meta: { userId, teamId, model, provider, requestType }
  return { ratio: 0.8 }; // 或 { cost: 固定金额 }
});
```

- `ratio` 必须≥0；`cost` 非负有限数。非法结果回退原价。
- 异常/超时记录日志并保持原扣费，不阻断请求。
- 实际扣费仍由宿主用量落库链路执行，插件不直接改余额。

## 统计维度（`stats:record`）

```js
ctx.on('stats:record', async ({ meta }) => ({
  meta: { ...meta, cost_center: 'infra', team_tag: 'ai-platform' },
}));
```

返回对象会写入 `usage_records.plugin_meta`，用于后台统计按维度聚合；建议控制键数量与长度，不要写入正文/凭证。

## 额度查询方式（`quota:register`）

```js
ctx.registerQuotaMode({
  mode: 'vendor_quota',
  label: '供应商订阅额度',
  description: '查询订阅剩余额度与重置窗口',
  perKey: true,
  configFields: [
    { key: 'endpoint', type: 'string', required: true, label: '查询地址' },
    { key: 'timeout', type: 'integer', default: 10, min: 1, max: 60 },
    { key: 'enabled', type: 'boolean', default: true },
  ],
  defaultThreshold: { remaining: 5, percent: 10 },
  scheduleInterval: 900,
  normalize: (raw) => ({
    remaining: Number(raw.remaining),
    windows: Array.isArray(raw.windows) ? raw.windows : [],
    error: raw.error,
  }),
  fetch: async (provider, { signal }) => {
    const res = await fetch(provider.quota_config?.endpoint, { signal });
    return await res.json();
  },
});
```

要点：

- `mode` 是供应商编辑页可选名称；`configFields` 驱动后台自动表单与配置校验。
- 默认阈值 `defaultThreshold` 支持数值或 `{ remaining, percent }`；`scheduleInterval`（秒）用于调度建议。
- `normalize` 统一输出 `{ remaining?, windows?, error? }`；查询结果进入现有额度历史与事件。
- 额度查询运行在宿主链路，仅支持 `trusted-in-process`；卸载自动注销。
- 管理端供应商编辑页会渲染插件额度配置字段。

## 用量读取与导出

```js
// 当前已认证用户的聚合（不含正文/凭证）
const summary = await ctx.usage.summary(req, { days: 7, groupBy: 'model_id' });
const byProvider = await ctx.usage.providers(req, { days: 30 });
const byKey = await ctx.usage.apiKeys(req, { days: 30 });

const json = await ctx.exportUsage.json(req, { days: 7 });
const csv = await ctx.exportUsage.csv(req, { days: 7 });
const ndjson = await ctx.exportUsage.ndjson(req, { days: 7 });
```

- 始终以 `req.authUser.id` 强制用户作用域；插件传入的 userId/apiKeyId 不用于授权。
- 分组支持 `model_id`、`provider_id`、`request_type`、`api_key_id`。
- 支持分页 `limit`/`offset` 与时间范围；输出字段为白名单聚合值。

## 余额/额度事件

通过 `ctx.events.on(...)` 订阅：

- `balance.low.v1`：`userId`、`remaining`、`threshold`、`observedAt`。
- `quota.updated.v1`：`providerId`、`ok`、`source`、`observedAt`。
- `quota.threshold.v1`：`scope`、`remaining`、`threshold`、`observedAt`（不含用户/Key/provider 标识）。
- `usage.recorded.v1`：`recordId`、`userId`、`model`、`providerId`、`requestType`、`tokensUsed`、`points`、`observedAt`。
- `gateway.request.completed.v1` / `gateway.request.failed.v1`：模型、供应商、状态、耗时等白名单字段。

可配合 `notifications:send` 渠道将余额/额度预警推送到飞书、钉钉、Slack 或 Webhook。

## 典型场景

| 场景 | 实现 |
|---|---|
| 团队成本中心归因 | `stats:record` 注入成本中心/团队标签，后台按维度聚合 |
| 套餐折扣 | `billing:calculate` 返回倍率，或 `registerPriceOverride` 提供单价覆盖 |
| 订阅额度 | `registerQuotaMode` 抓取额度 + `defaultThreshold` + 通知渠道 |
| 月度对账 | `export:usage` 导出 CSV/NDJSON，由插件路由或外部任务处理 |
| 余额预警 | 订阅 `balance.low.v1` / `quota.threshold.v1`，调用 `ctx.notify` |

## 自测建议

- 额度 `configFields` 必填/默认值/范围校验；`normalize` 输出结构统一。
- `billing:calculate` 返回非法倍率/负数时保持原扣费。
- `usage` / `exportUsage` 不返回正文与密钥字段。
- 卸载后额度方式与计费钩子全部清理。
