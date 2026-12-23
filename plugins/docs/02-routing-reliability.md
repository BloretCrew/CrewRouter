# 02 路由、容灾与代理选择

> 权限：`provider:register`（`provider:select` / `proxy:select` / `model:queue` / `model:resolve`）

插件路由策略只负责 **排序/裁剪候选**，不直接执行上游请求，也不能扩大用户或 Key 已获授权的范围。宿主对插件结果做归一化，任何异常、越权或格式错误都会 fail-open 回退原顺序。

## `provider:select`：供应商候选排序

触发位置：网关主链路、Playground、Agent、Fusion 在加权轮询前。

Payload：

```json
{
  "candidates": [{ "id": "p1", "name": "A", "weight": 1, "enabled": true }],
  "capabilities": [
    { "id": "p1", "name": "A", "format": "openai", "healthy": true, "enabled": true, "weight": 1, "cooldownRemainingMs": 0, "group": "g1" }
  ],
  "peek": false
}
```

Meta：`providerId`、`group`、`peek`、`requestType`、`model`、`userId`、`teamId`。

可返回：

- 数组：`['p2', 'p1']` 或候选对象数组；
- `{ order: ['p2', 'p1'] }`；
- `{ candidates: [...] }`。

规则与安全：

- 只能重排或裁剪原候选；未知 ID、重复项、越界项被丢弃，缺失候选按原顺序补到末尾。
- 传给插件的 `candidates` 已剔除 `api_key`、`token`、`secret`、代理凭据等敏感字段。
- 返回无效或抛错时使用原候选顺序；策略不能阻断请求。
- `peek: true` 可供预览/诊断路径做无副作用排序（宿主当前在正式选择时传 `false`，插件可据此避免消费游标）。

```js
ctx.on('provider:select', async ({ candidates, capabilities, peek }) => {
  if (peek) return { order: candidates.map(c => c.id) };
  const healthy = capabilities.filter(c => c.healthy && c.enabled);
  const ids = healthy.sort((a, b) => a.cooldownRemainingMs - b.cooldownRemainingMs).map(c => c.id);
  return { order: [...ids, ...candidates.map(c => c.id).filter(id => !ids.includes(id))] };
}, 10);
```

## `proxy:select`：代理候选排序

触发位置：供应商启用代理池且候选数大于 1 时，在已有 affinity 与 429 冷却逻辑之前重排代理列表。

Payload：`{ candidates: [{ id, name, enabled, weight, index }], capabilities: [{ id, enabled, weight }] }`；Meta：`providerId`、`requestType`、`model`。

返回数组、`{ order }` 或 `{ candidates }`，按代理 `id` 归一化。插件异常或无效结果回退原代理顺序，随后仍由宿主执行亲和性与 429 冷却选择。

## `model:queue` / `model:resolve`：模型队列

调用顺序：

1. Key 的 `modelQueue` / `currentModelId`、请求名映射、Harness 绑定解析；
2. `model:queue` 钩子（路由组展开前）；
3. 路由组 `group/<id>` 展开；
4. `model:resolve` 钩子（展开后）。

Payload：`{ queue, requestedModel, requestSource, harnessOverride, requestModelOverride }`；Meta：`userId`、`teamId`、`keyId`、`requestType`、`model`。

可返回数组、`{ queue }` 或 `{ order }`。宿主只允许 **原队列元素的重排或子集**：新模型、重复项、非字符串项一律丢弃；结果为空或异常时回退原队列。因此策略可以在已授权模型之间做成本优先、延迟优先、灰度分流或粘性选择，但不能绕过 Key 授权。

```js
ctx.on('model:resolve', async ({ queue }) => {
  // 只把已授权的模型排到前面；不会新增模型
  return { queue: [...queue].sort((a, b) => Number(b.endsWith('-fast')) - Number(a.endsWith('-fast'))) };
});
```

## 典型策略示例

- **成本优先**：按供应商/模型单价与缓存折扣排序 `provider:select` 和 `model:resolve`。
- **健康优先**：优先 `capabilities[].healthy === true` 且冷却时间短者。
- **粘性会话**：插件按 `meta.userId`/请求头/会话键维护映射，将同一会话固定到某供应商或代理；卸载时在清理逻辑中释放状态。
- **灰度/A-B**：按用户、Key 或请求比例排序；只返回原候选集合，不引入新候选。
- **重试/降级**：结合 `registerRetryPolicy` / `registerErrorClassifier` 决定是否重试；路由排序本身不负责重试。

## 失败语义

| 情况 | 结果 |
|---|---|
| 无订阅者 | 直接使用原候选/原队列，零开销 |
| 插件抛错/超时 | 记录日志，回退原顺序/原队列 |
| 返回未知供应商/模型 | 非法项被丢弃，其他合法项仍可生效 |
| 返回空结果 | 回退原顺序/原队列 |
| 仅返回部分候选 | 裁剪为子集（允许主动跳过部分候选） |

## 自测建议

- 覆盖排序成功、返回非法 ID、抛错、空返回四种情况。
- 断言插件收到的 payload 不含 `api_key`。
- 断言 `model:resolve` 无法把未授权模型加入队列。
- 断言 `proxy:select` 仍服从已有 affinity 与 429 冷却逻辑。
