# 01 供应商与模型接入

> 权限：`provider:register`、`quota:register`、`models:read`、`routes:register`（按需）

插件可以通过注册表接入新协议、新模型来源、新密钥方式和新计费/额度来源；这些能力运行在宿主链路中，**仅支持 `trusted-in-process`**，并且在模型同步、价格计算、模型测试、Playground、Agent、Fusion 等路径复用同一注册表。

## 能力清单

| 能力 | `ctx` API | 注册表分类 | 典型场景 |
|---|---|---|---|
| 新上游协议/格式 | `ctx.registerProviderFormat(name, defOrClass)` | `formats` | 接入自研网关、非 OpenAI 兼容 API |
| 协议转换 | `ctx.registerTransform(src, dst, { request, response })` | `formats` | 把内部 IR 转成上游协议 |
| 动态密钥/登录态刷新 | `ctx.registerKeyMode(def)` | `keyModes` | OAuth 刷新、临时 STS key、Key 池 |
| 模型目录来源 | `ctx.registerModelSource(def)` | `modelSources` | 从供应商 `/models`、订阅接口抓取 |
| 模型元数据归一化 | `ctx.registerModelNormalizer(def)` | `modelNormalizers` | 统一上下文窗口、模态、能力字段 |
| 价格目录解析 | `ctx.registerBillingRateParser(def)` | `billingRateParsers` | 解析官网/订阅价格表 |
| 价格覆盖规则 | `ctx.registerPriceOverride(def)` | `priceOverrides` | 折扣、套餐价、缓存价 |
| 额度查询方式 | `ctx.registerQuotaMode(def)` | 额度方式注册表 | 订阅额度、窗口限额、余额 |
| 代理解析 | `ctx.registerProxyResolver(def)` | `proxyResolvers` | 按供应商返回代理池 |
| 健康检查 | `ctx.registerHealthCheck(def)` | `healthChecks` | 连通性、延迟、状态码探测 |
| Key 校验/余额探测 | `ctx.registerKeyCheck(def)` | `keyChecks` | Key 是否有效、余额是否充足 |
| 错误分类 | `ctx.registerErrorClassifier(def)` | `errorClassifiers` | 区分账号/模型/请求/限流错误 |
| 重试策略 | `ctx.registerRetryPolicy(def)` | `retryPolicies` | 决定是否重试、退避建议 |
| 凭据导入/导出 | `ctx.registerCredentialImporter(def)` / `ctx.registerCredentialExporter(def)` | `credentialImporters` / `credentialExporters` | 从文件/JSON 导入或导出凭据摘要 |

## 上游格式定义

```js
ctx.registerProviderFormat('my_wire', {
  label: 'My Wire',
  description: '自研上游协议',
  buildUrl(provider, model, options) {
    return `${provider.base_url}/wire/${encodeURIComponent(model || '')}${options?.stream ? '/stream' : ''}`;
  },
  authHeaders(provider) {
    return { Authorization: `Bearer ${provider.api_key || ''}` };
  },
  encodeRequest(ir, { stream } = {}) {
    return { model: ir.model, messages: ir.messages || [], stream: !!stream };
  },
  decodeResponse(body) {
    return { choices: [{ message: { role: 'assistant', content: body?.text || '' } }], usage: body?.usage };
  },
  decodeStreamEvent(event) {
    return { delta: event?.delta || '', finishReason: event?.done ? 'stop' : null };
  },
});
```

可选的测试辅助函数：`buildTestUrl`、`buildTestBody`、`parseTestResponse`，供模型测试/供应商连通性页面使用。

## 密钥、模型目录与价格

```js
ctx.registerKeyMode({
  name: 'oauth_refresh',
  label: 'OAuth 刷新',
  fetch: async (provider, { signal }) => ({ key: await refresh(provider, signal), expiresIn: 3600 }),
});

ctx.registerModelSource({
  name: 'vendor_models',
  fetch: async (provider, { apiKey }) => ({ models: await fetchModels(provider.base_url, apiKey) }),
});

ctx.registerBillingRateParser({
  name: 'vendor_prices',
  parse: async (provider) => ({ quotes: await fetchPrices(provider) }),
});
```

模型归一化示例：

```js
ctx.registerModelNormalizer({
  name: 'vendor_norm',
  normalize: (model) => ({
    ...model,
    context_window: Number(model.context_length) || model.context_window,
    capabilities: { ...model.capabilities, tools: !!model.supports_tools },
  }),
});
```

## 健康、Key 校验、错误与重试

```js
ctx.registerHealthCheck({
  name: 'ping',
  check: async (provider, { pingUrl, signal }) => {
    const started = Date.now();
    const res = await fetch(pingUrl, { signal });
    return { ok: res.ok, status_code: res.status, latency_ms: Date.now() - started };
  },
});

ctx.registerKeyCheck({ name: 'balance', check: async (provider, { apiKey }) => ({ ok: true, balance: 100 }) });
ctx.registerErrorClassifier({ name: 'vendor_err', classify: ({ status, code }) => ({ category: status === 429 ? 'rate_limit' : 'upstream', retryable: status >= 500 }) });
ctx.registerRetryPolicy({ name: 'vendor_retry', decide: (error) => ({ retry: error?.status >= 500 }) });
ctx.registerPriceOverride({ name: 'vip', apply: (quote, { provider }) => ({ ...quote, input: quote.input * 0.8 }) });
ctx.registerCredentialExporter({ name: 'summary', export: (provider) => ({ api_key_present: !!provider.api_key }) });
```

供应商编辑页可通过 `health_check`、`key_check`、`model_normalizer`、`error_classifier`、`retry_policy`、`price_override`、`credential_exporter` 等列选择具体扩展；未选择时宿主按分类遍历可用条目。

## 额度查询方式

见 [05-billing-quota.md](./05-billing-quota.md#额度查询方式-quotaregister)。

## 安全与边界

- 供应商扩展注册表每插件上限 20 项，同名条目不能重复注册；卸载时自动注销。
- 凭据导入/导出只能由宿主调用；导出结果默认不含明文 Key，除非管理员在受控路径显式请求。
- `ctx.registerProviderFormat` 不能覆盖内置 `openai` / `anthropic` / `responses` / `gemini`。
- 任何供应商扩展都不能绕过 `beforeUpstream` 的 URL SSRF 校验、模型/供应商授权校验和 body 大小限制。

## 自测建议

1. 在 `test-plugin-provider-extensions.js` 同类测试中注册格式，确认 `isRegisteredFormat`、`getFormat`、卸载清理。
2. 用模型测试入口验证自定义格式的 `buildUrl` / `encodeRequest` / `decodeResponse`。
3. 为价格覆盖和错误分类分别构造命中/未命中样例，确认未命中时保持原有行为。
