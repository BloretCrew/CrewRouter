# Event Stream

客户端（TUI / Web / CLI）只消费 envelope，不直接拼 Provider 消息。

- 实时：SSE，首次连接发送 `snapshot`（当前 sequence 与 run 状态）；重连可传 `?after=N`，先注册 live subscription，再发送 sequence > N 的 canonical history pages，随后接续 buffered live stream。cursor 模式 snapshot 的 sequence 保持 N、payload 带 replay 起点和 latest sequence，客户端按序去重后继续实时流。每追加一个事件推送 `{sequence,type,status,payload}`；`tool.output` 不随流发送。推送由 Runtime 订阅驱动，history 补放以 SQLite canonical log 为准。
- Web 客户端按类型增量处理：`assistant.delta` 直接追加到进行中的气泡，`user.input` / `tool.requested` 追加条目，`approval.*` 与 `task.*` 只刷新对应面板，其余事件重新拉取会话。
- `plan.updated` 覆盖 `projection.plan` / `plan_note`；`run.created.permission_mode` 记入 `projection.permission_mode`。
- `ui.presented` 携带一个已校验的生成界面：`document`（`ui_id`、`version`、`revision`、`summary`、`components`）与 `call_id`。同一 `ui_id` 重发或更低 `revision` 不产生新条目；更高 `revision` 原位覆盖。`components` 是只读显示，唯一交互入口仍是待答的 `ask_user`（`input.requested`/`input.provided`），组件内没有可提交控件。未知组件类型按文本降级显示，不能断流。
- `subagent.resumed` 携带 `agent_id` 和新一轮的 `child_run_id`，在同一个子会话中启动执行。父投影清除上一轮的终态、摘要和进度。历史事件可省略 `child_run_id`。普通进度事件不能把终态改为运行中。
- 新写入的 `subagent.failed` 携带 `status`，取值为 `failed`、`cancelled` 或 `interrupted`。旧事件缺少该字段时沿用从 `error` 推断状态的规则。
- 回放：`GET /api/sessions/:id/events/history` 返回 canonical envelope 页。应用游标按 `(session_id, sequence)` 记录，不使用收到的 SSE 心跳或控制帧作为 canonical event。
- 投影：主 daemon TUI 以会话摘要的固定 `last_sequence` 为高水位，连续补放 canonical history；SSE 主要作为更新信号。精简 viewer 使用有界 SSE 队列与 history 补放。忽略已经应用的序号，遇到跳号、队列溢出或序号回退须以 canonical history 重同步，不把跳过的数据标作已应用。实例更换后完整重建是客户端迁移要求，现有主 TUI 尚未自动重新附着。
- 未知 type：推进 canonical cursor，保留已知投影，不能断流。
- 文件与 Git 不属于 canonical 会话投影；客户端用带版本的重读刷新，不合成会话事件。跨端的有界失效机制仍待实施。
- 多客户端连接是服务端瞬态租约，不是规范会话事件；客户端应定期续租，正常退出显式释放。租约过期只代表观察窗口离线，不应取消 Agent。最后窗口退出时的取消选择由客户端正常退出流程触发；新客户端应从 snapshot sequence 开始并按事件日志补齐，不能假定 SSE 永不丢事件。
- Runtime 的有界实时订阅可能丢事件。SSE 先订阅再读取初始高水位；历史补放到该固定序号后进入实时阶段。遇到跳号时，服务端先从 SQLite 按有界页补齐，再发送后续事件；每 1 秒比较持久化尾序号，即使没有新通知也能补齐丢失的尾部。没有新事件时发送 `heartbeat`（payload 含 `latest`）。无法连续补齐时关闭连接，不宣称已同步。客户端仍兼容旧服务端的 `resync_required` 并能重查 canonical history。
