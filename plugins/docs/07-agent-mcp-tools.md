# 07 Agent、MCP 与工具生态

> 权限：`tools:register`、`mcp:register`、`documents:register`、`commands:register`、`connector` 相关事件

插件可以把自己的能力注册为 Agent 工具和 MCP 工具，供管理助手、Agent 运行与 MCP 客户端统一调用；同时可扩展文档提取器、指令解析器、`/crewrouter` 命令与 MCP resources/prompts。

## 插件工具（`tools:register`）

```js
ctx.registerTool({
  name: 'infra_query',
  description: '查询服务状态',
  inputSchema: {
    type: 'object',
    properties: { service: { type: 'string' } },
    required: ['service'],
  },
  timeoutMs: 5000,
  agents: ['agent-a'],          // 可选：只对这些 Agent 可见
  hiddenForAgents: ['agent-b'], // 可选：对这些 Agent 隐藏
  write: false,
  adminOnly: false,
  requiredScope: 'tools:read',
  handler: async (args, toolCtx) => {
    toolCtx.signal?.throwIfAborted?.();
    return { service: args.service, ok: true };
  },
});
```

特性：

- 名称需为 2–64 位小写字母/数字/下划线；每插件最多 20 个工具；卸载自动注销。
- JSON Schema 基础校验：必填、类型、枚举、数值范围、字符串长度、数组长度、`additionalProperties: false`。
- 每工具 `timeoutMs` 默认 30000ms，范围 100–120000ms；超时会触发 `toolCtx.signal` 取消并返回超时错误。
- 支持 `write: true`，沿用 Agent 的审批/预览流程；`adminOnly` 与 `requiredScope` 在 MCP/Agent 上下文过滤。
- `ctx.tools.list()` 列出本插件工具；`ctx.registerTool` 返回 `{ name, description, inputSchema, write, timeoutMs, agents }`。
- 建议命名带插件前缀（如 `infra_query` / `myplugin_tool`）避免冲突。

## MCP resources 与 prompts（`mcp:register`）

### Resources

```js
ctx.registerMcpResource({
  name: 'quota-report',
  title: '配额报告',
  description: '当前插件生成的配额摘要',
  mimeType: 'application/json',
  read: async ({ userId, isAdmin }) => ({ ok: true, generatedAt: new Date().toISOString() }),
});
```

- URI 固定为 `crewrouter://plugins/<pluginId>/<name>`；自定义 `uri` 也必须位于此前缀下。
- `read` 仅收到 `{ userId, isAdmin, authType }` 只读上下文；返回值由宿主做 payload 清洗。
- 每插件最多 20 个资源；卸载自动注销。

### Prompts

```js
ctx.registerMcpPrompt({
  name: 'review',
  description: '代码审查提示词',
  arguments: [{ name: 'language', required: false }],
  get: async (args, ctx2) => ({
    description: '代码审查',
    messages: [{ role: 'user', content: { type: 'text', text: `请审查 ${args.language || '代码'}` } }],
  }),
});
```

- Prompt 名自动命名空间化为 `<pluginId 下划线化>_<name>`，避免覆盖内置提示词。
- `get` 可直接返回字符串（宿主包装为文本消息）或完整 MCP prompt 结果。
- 参数 schema 通过 `arguments` 声明，最多 20 个。

## 文档提取器（`documents:register`）

```js
ctx.registerDocumentExtractor({
  name: 'demo-doc',
  label: 'Demo 文档',
  extensions: ['demo'],
  mimeTypes: ['application/x-demo'],
  extract: async (buffer, { fileName, mimeType }) => ({ text: decode(buffer) }),
});
```

Agent 附件与文档解析会按扩展名/MIME 找到插件提取器；输出按宿主限制截断。

## 指令解析器

```js
ctx.registerInstructionParser({
  name: 'rules',
  patterns: ['^RULE:\\s*(.+)$'],
});
```

用于从自定义提示词/文档中提取结构化指令，注册后与内置解析器合并。

## 扩展命令（`commands:register`）

```js
ctx.registerCommand({
  id: 'deploy',
  aliases: ['d'],
  description: '生成部署说明',
  run: async (args) => `部署参数：${args || '无'}`,
});
```

命令进入 `/crewrouter` 命令处理；输出受宿主长度与类型限制。可配合 `menus` / `commands` manifest 在前端命令面板展示。

## Connector 事件

插件可订阅 `connector:synced`（权限 `provider:register` 或按宿主现有权限）获取连接器同步完成通知；由连接器 hub 发布，payload 只含连接器 ID、类型、同步状态与计数，不含凭据。

## 安全与权限边界

- MCP 调用仍先经过 MCP 路由的鉴权；插件工具额外按 `adminOnly`、`requiredScope`、`agents` 过滤。
- 资源 URI/Prompt 名固定命名空间，禁止跨插件覆盖。
- 工具抛错、超时、参数非法都会返回结构化错误，不会让 Agent/MCP 请求崩溃。
- 工具不应访问 `fs`/数据库；通过 `ctx.fetch` 或插件路由完成受控 I/O。

## 自测建议

- 验证参数校验缺必填/类型错误、超时取消、`agents` 可见性、卸载清理。
- MCP `resources/list`、`resources/read`、`prompts/list`、`prompts/get` 都能看到插件条目。
- 确认 Prompt 名带有插件前缀且无法重复注册。
