# 子代理

Blora 支持同步 `delegate` 和显式的 `subagent` 工具。子代理是独立会话，继承父会话的 workspace 和模式，只把最终报告交回父代理。

## 工具

`subagent { action, agent_id?, role?, prompt?, message?, background?, timeout_seconds? }`
- `spawn`：创建子代理。`role` 为 `research`、`review`、`plan`、`code`、`worker` 或自定义角色。`background=true`（默认）立即返回 `agent_id` 和子会话 ID。同步模式等待完成并返回报告。
- `list`：列出父会话的子代理及其状态、预算和摘要。
- `send`：向运行中的子代理排队一条 steering 消息，在下一个 turn 边界送达。
- `wait`：等待子代理离开 `running`，默认 60 秒，返回最终状态与摘要。
- `resume`：复用已结束子代理的 child session，追加新 prompt 并在后台继续运行。
- `close`：登记取消请求，终态由执行方写入 canonical event。
- `status`：读取单个子代理。

`delegate` 保留为同步兼容入口。

### Agent 间持久消息

`agent_message { target_agent_id, message, message_id, delivery? }` 用于向已关联的同 workspace Agent 单播消息。`queue` 仅接受运行中的目标，`wake` 会恢复空闲目标或提醒运行中的目标在 turn 边界消费消息。消息作为 canonical `user.input` 进入接收会话，并记录 queued/delivered/rejected 状态事件。HTTP API 与权限边界见 [Agent 消息](agent-messages.md)。

## 角色与限制

| 角色 | turn 预算 | 只读 |
|---|---|---|
| research | 6 | 是 |
| review | 6 | 是 |
| plan | 4 | 是 |
| code | 8 | 否 |
| worker | 6 | 否 |

- 最大嵌套深度 2，每个父会话最多 3 个运行中的子代理，Runtime/共享 Store 默认最多 8 个。同步、后台、嵌套和 resume 共用同一额度。
- 只读角色使用 Plan 权限，工具集限定为只读。委派继承父 run 的只读限制、工具拒绝名单和更窄的允许名单。已经以只读方式运行的子会话在恢复时继续只读。
- 自定义角色 frontmatter 支持 `readonly`、`budget` / `turns` / `max_turns`、`tools` / `tool_allowlist`、`deny_tools` / `tool_denylist`、`nested_delegation`、`max_input_tokens` 和 `max_output_tokens`。非法已知字段会阻止启动或恢复，未知字段会被忽略。
- 输入和输出额度按主要模型请求配置。输入在发送前对消息和工具声明做本地 token 估算，输出额度随请求传给 provider。子代理的执行轮次由 turn 额度约束。
- 同一 SQLite Store 中，同一个共享工作区最多运行一个可写子代理。只读子代理可并行。已有可写父代理时，嵌套可写委派立即返回额度错误。
- 越权与未知工具在调度前返回 tool failure。模型只能控制当前会话的直属子代理。
- depth=2 的子代理不能再调用 `subagent`、`delegate`、`team`、`team_task` 或 `workflow`。
- 子代理不能询问用户；需要决策时在最终报告里说明假设。

## 后台运行

- `Runtime` 可克隆，所有共享状态在 `Arc` 内。
- 后台子代理在独立线程运行，取消令牌存入 `subagent_cancels`；`close` 会触发取消。
- 父代理可以继续工作，随后用 `subagent wait` 取结果，或 `subagent list` 查看进度。
- CLI 可用 `blora agent message <agent-id> <text> --from <session-id> [--delivery queue|wake]` 发送持久消息；幂等键可通过 `--message-id` 指定。`blora agent messages <agent-id> --from <session-id>` 按可见关系列出 inbox，缺省隐藏正文，显式 `--show-body` 才打印。`blora agent follow-up <agent-id> <prompt> --request-key <key>` 创建幂等 follow-up，重试同一输入时复用 key。
- daemon TUI 可用 `/agent-inbox <agent-id> [list [status] | read <message-id> | respond <message-id> <text>]` 操作 durable inbox。Agent ID 必须属于当前 session roster。
- 事件：`subagent.spawned`、`subagent.resumed`、`subagent.message`、`subagent.completed`、`subagent.failed`。`subagent.resumed` 与占用并发槽位在同一个事务内提交，重放时以原子会话开启新的执行轮次。`subagent.failed` 的原因区分 `cancelled` 与 `interrupted`。
- owner 进程退出后，stale reconciliation 会先检查本轮 child run 是否已有终态，未写终态的执行收敛为 `interrupted`。daemon shutdown 取消其执行的 child。父 run 正常完成后，后台 child 可继续执行。
- `daemon stop` 遇到正在运行的子代理会返回冲突。`daemon stop --stop-running` 关闭子代理准入并请求取消，最多等待 30 秒。超时会返回冲突，daemon 继续运行并保留工作线程和状态。阻塞操作退出后可重试停机。子代理准入在本次 daemon 进程退出前保持关闭。
- 系统停机信号超时后，daemon 记录错误并进入进程退出流程。下次启动时回收仍在运行的旧子代理记录。
- 子会话继承父会话所有权，并与 `session.created` 一起提交。初次准入将子代理控制记录与 `subagent.spawned` 一起提交。准入和事件写入失败时，Runtime 会归档已创建的子会话。后台线程启动失败时，父会话会记录失败终态并释放名额。
- 取消请求会先写入控制记录，重复请求返回已登记，终态仍由执行方写入。
- 单 child 取消先登记持久取消请求，owner 存活时由 owner 触发本地 token。晚到的完成不能覆盖已登记的终态，事件与 `agents` 行在同一事务提交。

## 结果注入

同步 `delegate` 直接把 `<subagent ...>` 报告作为工具结果返回。后台子代理通过 `wait` 返回报告；父会话的投影同时记录 `subagents` 列表，供 TUI/Web 展示。

后台子代理完成后，父会话下一轮会自动注入一条 `[subagent-result] <role> <id>` 用户消息；`agents.summary_delivered` 防止重复注入。父代理不需要主动轮询也能看到结果。

父侧摘要优先使用子代理提交的交接报告和文件清单，再按 Unicode 字符预算保留头、尾、截断量和 child session 引用。摘要会替换当前请求的 PassPort 令牌和从环境继承的模型供应商密钥。此规则仅匹配已知凭据的原文。批次 pending summary 共用总预算，完整输出保留在 child transcript。

## 会话与控制 API

- `GET /api/sessions/:id/agents` 返回该会话的直接 child。查询支持 `status` 与 `include_descendants=true`；默认不遍历后代。
- `POST /api/agents/:id/steer`、`/cancel`、`/resume` 先由 agent 找到 parent session，再执行 session ownership 校验。
- cancel 返回 `requested`、`already_requested` 或 `already_terminal`。terminal 状态只通过 canonical event 或刷新后的 snapshot 确认。
- Session JSON 控制面包含 `parent_session_id`、`role_context` 和直接 `subagents` 的安全元数据，包括进度、深度、时长、token 与 turn。不返回完整 prompt、secret 或 child transcript。
- 会话列表默认只返回 root sessions。需要诊断或从 session picker 直达 child 时显式传 `include_children=true`。
- SSE 接受 `after` cursor。snapshot 报告 `latest_sequence`、`replaying` 与 `cursor_reset`，断线重连从最后确认序号继续。
# Durable agent messaging

Agents can exchange durable point-to-point messages through the `agent_message` tool. Messages are persisted in the child session inbox and enter the transcript at the next turn boundary with their sender identity. The tool supports `queue` for a running target and `wake` to resume an idle target. See [agent messages](agent-messages.md) for authorization, idempotency, event, and API semantics.

An authorized parent can create a follow-up run for a terminal Agent with `POST /api/agents/{id}/follow-up`. The run reuses its child transcript and the original role restrictions and budget defaults. A running Agent cannot be resumed or followed up.
