# Agent Loop

Run 状态：`queued`、`running`、`waiting_approval`、`waiting_input`、`waiting_task`、`compacting`、`paused`、`completed`、`failed`、`cancelled`。后三者为终态。

每一轮：

1. 检查取消与墙钟预算（`BLORA_MAX_WALL_SECS`，默认 900）。
2. 把排队的 steer 消息写成 `user.input`（`/steer`、`POST /api/sessions/:id/steer`）。
3. 编译消息；估算 token 达阈值则先压缩。
4. 带重试与回退地调用 Provider，流式写入 `assistant.delta`。
5. 无工具调用则 `run.completed`，写 checkpoint，触发 `stop` hook。若 `finish_reason` 是输出上限（`length` / `max_tokens`），先自动续写，最多 2 次；续写提示只出现在请求里，不写入事件日志。
6. 有工具调用则执行整批：只读工具批次、同批 `delegate` 和 Agent 模式下同批显式同步的 `subagent` 启动可并发执行，结果按调用顺序落库；配置工具钩子时按顺序执行；同一批调用连续重复 3 次注入提醒，6 次终止。工具参数不是合法 JSON 对象时不执行，返回解析错误与原始片段，让模型自行纠正。

无工具调用时，若启用了完成度复核且本轮有工具工作，会先运行一次只读 recap 复核（见 [recap.md](recap.md)）：`completed` 或 `impossible` 进入 `run.completed`，`incomplete` 注入继续指令并留在同一 run，`paused` 发出 `run.paused` 等待用户下一条消息恢复。复核失败按完成放行。

默认回合上限为 40（`RunOptions::default()`、CLI `--max-turns`）。用完时内核再发一次不带工具的收尾请求，让模型说明已完成、未完成和下一步，然后记 `run.failed{maximum model turns reached}`。

Provider 的推理流（reasoning）在每次调用结束时汇总为一条 `assistant.reasoning` 事件（单次最多 32k 字符），只用于展示与审计，不会回放给模型。TUI 与 Web 默认折叠显示，`/reasoning` 切换展开。

`ask_user` 写 `input.requested` 并让 Run 进入 `waiting_input`，回答写 `input.provided` 后恢复 `running`。`RunOptions::can_ask` 表示有人在场（TUI、Web）；无人值守的运行直接得到“请自行判断”的工具结果，不会阻塞。模式与工具集的划分见 [modes.md](modes.md)。

事件序列（示例）：

```text
run.created
run.started
user.input
context.snapshot.created
model.requested
assistant.delta*
assistant.message.completed
usage.recorded
model.response.completed
run.completed
checkpoint.created
```

取消在非终态发出 `run.cancel_requested`，然后 `run.cancelled`。重复取消不得破坏已终态 Run。流中断时已输出的文本以 `[stream interrupted]` 结尾落库，不会重复回放。

## Hooks

`BLORA_HOOKS_DIR/<event>` 可执行文件，stdin 收 `{"hook","payload"}` JSON，stdout 返回 JSON，退出码 0 放行、2 阻断。事件：`session-start`、`user-prompt-submit`、`tool-before`、`tool-after`、`pre-compact`、`stop`。`decision` 取 `allow` / `block` / `ask`；`ask` 会走交互审批。`additional_context` 追加到提示或工具结果。超时 10 秒或报错时放行并记录 `hook.completed{degraded:true}`。

## 子代理

取消 API 返回 `requested`、`already_requested` 或 `already_terminal`。前两者只表示请求已登记，UI 必须在 canonical 终态事件到达后才显示停止。

`GET /api/sessions/:id/agents` 默认返回直接 child，可用 `status` 与 `include_descendants=true` 筛选。控制路由先由 agent 定位 parent session，再执行 ownership 校验。session JSON 的 `parent_session_id`、`role_context` 与 `subagents[]` 提供安全导航和可观测元数据，不暴露完整 prompt、secret 或 child transcript。

`delegate` 创建子会话，深度上限 2，每个父会话最多 3 个、整个 Runtime/共享 Store 默认最多 8 个运行中 child。子代理收到按角色生成的任务说明（research / review / plan 只读，code 可写）。自定义角色按工作区、运行时主页的顺序读取 `agents/<角色>.md` 或 `agents/<角色>/AGENT.md`；工作区目录位于 `.blora` 下，禁用运行时主页时仅查工作区。frontmatter 支持 `readonly`、`budget`（1–40）、`tools`/`tool_allowlist` 和 `deny_tools`/`tool_denylist`，列表可写成 `[read_file, grep]` 或逗号分隔。工具策略在声明过滤与 dispatch preflight 中共同执行，未知和越权调用产生明确 tool failure。depth=2 的 child 不能再调用 `subagent`、`delegate`、`team`、`team_task` 或 `workflow`。角色说明写明交付格式：结论在前，附证据路径与命令、改动文件和未决问题。父侧摘要按 Unicode 字符预算保留头尾、截断量及 child session 引用，全文留在 child transcript。`subagent.spawned` 记录 `depth`，`subagent.completed` 回写子会话的 token 与轮数，结果以 `<subagent>` 包裹返回父会话。`steer_subagent` / `cancel_subagent` 可在运行中干预。已结束的子代理可通过 `blora agent resume`、`/resume-agent` 或 `POST /api/agents/{id}/resume` 在原子代理会话中继续工作。

Unix 上，前台 shell、PTY 与后台 shell 使用独立进程组，取消或超时会终止整个组。Windows 实现中，三类命令都通过 Job Object 启动，取消、超时或后台 kill 时应关闭整棵进程树，包括主 shell 已退出后仍持有输出管道的后代。相关代码已通过 `x86_64-pc-windows-gnu` 交叉检查，仍待 Windows runner 执行原生测试。
