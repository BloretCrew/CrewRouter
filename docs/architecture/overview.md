# Blora Agent 架构总览

Blora Agent 是从零实现的本地优先 harness。第一阶段是单用户模块化单体：Rust Core 可嵌入 TUI，也可作为本地 daemon 提供 Web API。

## 分层

1. **Domain**：Workspace、Session、Run、Event、Task、Agent、Policy。不依赖 IO。
2. **Runtime**：Agent Loop 状态机，每一步产生可持久化事件。
3. **Infrastructure**：SQLite、文件系统、进程、HTTP、Provider adapter。
4. **Interface**：CLI、TUI、Web API、后续 SDK/ACP。

## 已确定决策

- 从零开发，不 Fork 参考项目。
- Rust Core + 未来 TypeScript Web。
- Canonical Event Log 为 Session 真相。
- SQLite 本地存储，事件表追加写。
- Code / Work / Agent 共用一个 Runtime，用模式区分。

## 当前实现

工程文件位于仓库根目录。已实现：

- Canonical Event Log、SQLite 追加写、Session/Run projection
- 本地工具 `read_file` / `view_image` / `write_file` / `list_dir` / `search` / `shell`
- 工作区路径沙箱；写入和 shell 默认需审批
- OpenAI / Responses / Anthropic 兼容流式 adapter
- CLI、TUI、本地 Web UI（Blora Design）
- Work：后台任务表、延迟调度、失败重试、session wakeup
- Agent：`delegate` 子代理，深度 2 / 并发 3 / 子代理 6 turn 预算
- 交互审批（TUI y/n，Web 允许/拒绝）
- Git 只读工具、apply_patch、上下文压缩、checkpoint、provider 重试与工具死循环检测
- Provider：Chat Completions、Responses、Anthropic；`BLORA_PROVIDER` 可用逗号做回退链
- Work cron（含列表/范围）、session fork/export/archive、MCP stdio（`BLORA_MCP_COMMAND`）、`blora acp`
- Git worktree 执行、后台 process 工具、`BLORA_HOOKS_DIR` 钩子、Web 任务/审批/工作区/设置页
- 项目规则/技能进上下文、显式记忆、插件 JSON、自动压缩、token 预算
- `BLORA_EXEC=sandbox|container` 隔离执行、`blora backup`/`restore`/`usage`、运行取消 API
- 会话搜索、事件时间线、artifact 列表、工作区只读文件、TUI `/search`/`/tools`
- 权限能力（网络默认拒绝、密钥路径、Git 破坏性操作）、墙钟超时、tool.started/completed、workspaces 表
- 文档：OpenAPI、TUI 快捷键、Provider 矩阵
- Gemini provider、PTY（`script` / `pty: true`）、SSH 远程执行（`BLORA_EXEC=remote` + `BLORA_REMOTE`）
- 多用户 Gateway（`blora gateway` + `blora user add`）、WebSocket 控制、插件市场、自动记忆蒸馏
- 请求层：稳定/上下文/易失三层提示与缓存断点、模型驱动压缩（85% 阈值、逐字尾部、三次熔断）、指数退避重试与流空闲看门狗、cached token 计量
- 工具层：唯一匹配的 apply_patch、只读工具批次并发、工具结果截断与 microcompact、三态 hooks（allow/block/ask）
- Work/Agent：cron 至多一次语义与失活恢复、任务退避重试与 180s 硬上限、子代理深度与用量回写、运行中 steer
- 权限：五档 `PermissionMode`（auto / acceptEdits / default / plan / bypassPermissions），shell 命令按段分级（只读 / 改动 / 危险），`run.created.permission_mode` 与 `<environment_context>` 告知模型；`update_plan` 清单工具与 `plan.updated` 事件
- 工具与上下文：`glob` 工具、`search` 的 include/max_results、超长结果落盘到 `.blora/tool-output/`、规则文件从仓库根逐级发现并叠加全局 `~/.blora/rules.md`
- 多模态：工具结果和用户输入可携带 `AttachmentRef`，图片字节存 `.blora/attachments/`，支持视觉的模型收到内容块，其他模型收到文本占位
- 工具发现与后台进程：MCP/插件工具默认延迟到 `tool_search` 后声明；后台 shell 输出落盘到 `.blora/processes/`，`process output/wait/stdin` 可增量读取和交互
- MCP：多服务器配置文件、`mcp__{server}__{tool}` 命名空间、stdio/HTTP 传输，以及 resources/prompts 工具
- LSP：`lsp` 工具提供 diagnostics/hover/definition/references/symbols，按语言与项目根惰性启动服务器
- 子代理：`subagent` 工具支持后台 spawn、list、send、wait、close、status；`Runtime` 共享状态可克隆，后台线程独立运行
- 目标、团队与工作流：`goal`、`team`、`team_task`、`workflow` 工具提供目标跟踪、工作区 Kanban 和显式多步流程
- 程序化工具调用：`execute_code` 运行 Python/JavaScript，通过 loopback 桥回调 Blora 工具
- 浏览器：`browser` 工具通过原生 CDP 驱动 headless Chrome，支持导航、快照、点击、输入、滚动与截图
- 桌面控制：`computer` 工具通过 xdotool/scrot 等系统命令截图与操作桌面，默认关闭并加审批
- 媒体：`edit_image`、`generate_video`、`text_to_speech`、`vision_analyze` 通过 OpenAI 兼容端点工作
- 会话 shell 工作目录（`cwd` 参数或单独的 `cd`，记在 `session.cwd.changed`，不离开工作区）、技能只在上下文里列名字、用 `skill` 按需加载全文、非 UTF-8 文件（含 PNG/JPEG/GIF/WEBP）以类型和尺寸描述返回
- GitHub Actions：`blora github install` 写入工作流，评论里的 `/blora`、`/ba` 或 `@blora` 在 runner 上启动代理；是否改代码、推送或开 PR 由评论决定
- 完成度复核（recap）：`run.completed` 之前由内部只读会话检查任务是否真正完成，四态驱动继续/结束/暂停/无法完成；暂停的 run 由下一条用户消息以同一 run_id 恢复；结论通过 `recap.*` 事件同步到 CrewRouter 通知

```text
cargo run -p blora-cli --         # TUI
cargo run -p blora-cli -- --web   # Web
cargo run -p blora-cli -- web     # Web（子命令写法）
```
