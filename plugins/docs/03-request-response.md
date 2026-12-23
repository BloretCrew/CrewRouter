# 03 请求/响应加工与提示词上下文

> 权限：`gateway:modify`（网关钩子）、`prompts:modify`（提示词模板/上下文提供者）

网关为不同协议入口提供统一的请求/响应钩子；插件可做协议无关的请求改写、上游前重写、响应体改写、流式分片改写和最终响应头/状态改写。提示词模板与上下文提供者是更高层的请求扩展：只追加 system/instructions 文本，适合统一团队规范、RAG 上下文和提示词模板。

## 网关钩子一览

| 钩子 | 时机 | 可做什么 | 失败语义 |
|---|---|---|---|
| `gateway:requestReceived` | 请求进入网关后、脱敏/转发前 | 改写 `req.body`，或 `shortCircuit` 直接返回 | fail-open，记录日志 |
| `gateway:beforeUpstream` | 最终发出上游请求前 | 改写 URL、headers、bodyText/body | 安全校验失败返回 `plugin_*` 错误；其他异常回退原请求 |
| `gateway:upstreamResponse` | 收到非流式上游响应后 | 改写响应体 | fail-open |
| `gateway:responseChunk` | 流式文本增量 | 返回新 `chunkText`；返回空/null 丢弃该增量 | fail-open，保留原文 |
| `gateway:finalResponse` | 写出最终响应前 | 改写状态码、响应头、非流式 JSON 响应体 | 非法头/超大响应忽略，回退原响应 |

### `gateway:requestReceived`

```js
ctx.on('gateway:requestReceived', async (payload, meta) => {
  // meta: { model, requestType, provider }
  if (meta.requestType === 'openai' && payload.body?.metadata?.team) {
    payload.body.metadata.team = String(payload.body.metadata.team).slice(0, 64);
  }
  return payload; // 或 { shortCircuit: true, status: 200, body: {...} }
});
```

### `gateway:beforeUpstream`

Payload：`{ url, headers, bodyText, model, provider, providerId }`。

宿主会调用 `validateBeforeUpstreamRewrite` 重查：模型/供应商授权、URL SSRF、body 大小与 JSON 合法性、模型一致性。插件不能把请求改到未授权供应商或模型。

```js
ctx.on('gateway:beforeUpstream', async (payload) => {
  const body = JSON.parse(payload.bodyText);
  body.metadata = { ...(body.metadata || {}), trace: 'plugin' };
  payload.bodyText = JSON.stringify(body);
  return payload;
});
```

### 流式与最终响应

```js
ctx.on('gateway:responseChunk', async ({ chunkText }) => ({ chunkText: chunkText.replace(/SECRET-\d+/g, '[redacted]') }));

ctx.on('gateway:finalResponse', async (payload) => {
  payload.headers = { ...(payload.headers || {}), 'X-Processed-By': ctx.pluginId };
  // 非流式场景可返回 payload.body 替换响应体；状态码范围 100-599
  return payload;
});
```

最终响应限制：最多 50 个响应头，头名需合法、头值≤4096 字符且无 CR/LF；JSON 响应体≤10 MiB。流式场景只追加头，不重写已发送的流。

## 提示词模板（`registerPromptTemplate`）

模板按 `priority` 升序执行；`match` 可为函数或 `{ requestTypes?, models?, modelPrefixes? }` 对象。未声明 `match` 的模板不会自动应用，可由插件通过 `ctx.promptTemplates.render(name, vars)` 主动渲染。

```js
ctx.registerPromptTemplate({
  name: 'team-standards',
  description: '团队统一输出规范',
  match: { requestTypes: ['openai', 'anthropic', 'responses'] },
  template: '你是团队助手。当前模型 {{model}}，团队 {{vars.team}}。',
  priority: 10,
});
```

`template` 支持 `{{model}}`、`{{requestType}}`、`{{user}}`、`{{vars.xxx}}`；`build(ctx)` 可获得完整 `{ request, body, model, requestType, user, vars }` 返回字符串。变量来源：`body.metadata.prompt_vars` 或 `body.crewrouter_prompt_vars`。

## 上下文提供者（`registerContextProvider`）

```js
ctx.registerContextProvider({
  name: 'kb-context',
  match: { requestTypes: ['openai'] },
  provide: async ({ body, user }) => {
    if (body?.metadata?.skipRag) return '';
    return await fetchKnowledgeContext(user?.teamId);
  },
  priority: 50,
});
```

限制：

- 每个提供者输出≤4000 字符，单请求总上下文≤16000 字符；单提供者超时 1.5s。
- 只追加到 system/instructions 位置，不修改用户消息、工具定义或模型字段。
- 支持 OpenAI `messages`、Anthropic `system`（字符串或块数组）、Responses `instructions`、Gemini `systemInstruction`/`system_instruction`。
- 所有模板/提供者异常 fail-open；同一请求不会重复应用（防多入口重复注入）。

## 语义与安全

- 提示词模板/上下文提供者运行在主进程，只应处理非敏感元数据；不要将密钥写入 system 文本。
- 隐私脱敏仍在网关入口按原流程执行；插件改写后的内容不会跳过 `beforeUpstream` 的授权/SSRF/大小校验。
- 流式改写只处理文本 delta；推理/工具调用等非文本事件由现有协议桥保持原样。
- `gateway:observe` 可观察请求完成与钩子摘要，但**不会收到正文**（见 [06-observability-operations.md](./06-observability-operations.md)）。

## 自测建议

- Chat / Messages / Responses / Gemini 各构造一个请求，确认模板与上下文追加位置正确且不重复。
- 提供者抛错、超时、超长输出时请求仍成功。
- `beforeUpstream` 尝试改到未授权模型/URL 时应被拒绝。
- `responseChunk` 返回无效值/抛错时原文保持。
