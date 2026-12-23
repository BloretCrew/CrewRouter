# CrewRouter 插件文档中心

本目录按 **AI 网关能力域** 拆分插件文档。每篇只讲一类能力：能做什么、声明什么权限、用哪个 `ctx` API / 钩子、安全与失败语义、可运行示例和测试建议。

| 编号 | 能力域 | 文档 |
|---|---|---|
| 01 | 供应商与模型接入 | [01-provider-models.md](./01-provider-models.md) |
| 02 | 路由、容灾与代理选择 | [02-routing-reliability.md](./02-routing-reliability.md) |
| 03 | 请求/响应加工与提示词上下文 | [03-request-response.md](./03-request-response.md) |
| 04 | 治理、安全与合规 | [04-governance-security.md](./04-governance-security.md) |
| 05 | 计费、额度与用量 | [05-billing-quota.md](./05-billing-quota.md) |
| 06 | 可观测、任务与运维 | [06-observability-operations.md](./06-observability-operations.md) |
| 07 | Agent、MCP 与工具生态 | [07-agent-mcp-tools.md](./07-agent-mcp-tools.md) |
| 08 | 前端、配置与生命周期 | [08-frontend-lifecycle.md](./08-frontend-lifecycle.md) |
| 09 | 开发、测试与发布检查 | [09-development-testing.md](./09-development-testing.md) |

快速参考（权限总表、完整事件列表、Webhook 等）仍在 [plugins/README.md](../README.md)。类型定义见 [plugins/plugin-api.d.ts](../plugin-api.d.ts)，清单 schema 见 [plugins/plugin-manifest.schema.json](../plugin-manifest.schema.json)。

## 通用约定

- **权限最小化**：所有 `ctx` 能力和钩子都按 `plugin.json` 的 `permissions` 数组门控；未声明权限时对应 API 不存在，注册钩子直接抛错。
- **失败隔离**：除明确 fail-closed 的安全能力（如隐私脱敏）外，插件钩子/注册表异常会被记录并跳过，主请求继续；路由策略、请求扩展、观察者均为 fail-open。
- **无订阅零开销**：热路径通过 `hasSubscribers()` / 空注册表快速旁路。
- **运行模式**：供应商扩展、路由策略、提示词上下文、观察者、工具、MCP 提供者均运行在 `trusted-in-process` 插件；`isolated-hooks` 仅开放白名单 JSON 钩子，`isolated-task` 仅做纯计算任务，`isolated-routes` 仅提供静态 JSON 路由。
- **卸载清理**：插件卸载/禁用时宿主自动注销其钩子、供应商扩展、提示词模板、上下文提供者、工具、MCP 资源/Prompt、通知渠道、命令等注册项。
