<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# MCP 与 Agent 协作能力实施计划

本文把当前 MCP、自定义服务器和 Agent harness 协作能力纳入一个可验收路线。参考代码只用于比较行为，Blora 的实现保持独立，session canonical events 仍是运行状态的事实来源。

## 当前基线

| 能力 | 当前状态 | 需要补齐 |
|---|---|---|
| 自定义 MCP 服务 | 多来源逐服务优先级、配置诊断/schema 校验、stdio 与 Streamable HTTP、工具/resources/prompts、配置 fingerprint 变化时原子替换连接集、404/410 session expiry reinitialize 与一次 RPC retry；GET SSE reader 可取消并退避重连，status API 与 run 共用 workspace manager/连接集；新增 initialize timeout recovery、SSE GET expiry 到 pending RPC 单次重发、503/JSON-RPC 错误脱敏分类、HTTP tool timeout/断连不重放及后续 initialize、stdio crash/timeout/超大行恢复、SSE invalid/oversized/drop 分项计数 |
| MCP 权限 | server 默认与单工具 override 的 allow/ask/deny、通用 permission rules、Plan/read-only 限制；策略在 dispatch 前执行，工具目录隐藏 deny 项；本地 `effects` 为单工具声明 read/write/external，未声明默认 write，声明 read 的工具可进入 Plan/read-only 工具目录 | 连接前服务身份审批记忆、审批与 SSE session expiry 后通知丢失观察 |
| MCP 运维入口 | CLI 配置、server 状态 API、脱敏状态错误、配置下一 run/status 请求 reload；状态查询复用运行时按 workspace 缓存的有效配置和连接集；`/api/mcp/metrics?session=` 聚合 MCP 调用数/失败数/总耗时、SSE 连接次数/通知数/缓冲区丢弃数/session expiry/transport failure，以及 Agent 消息 queued/delivered/pending/failed/投递耗时与 delivery retries、终态 Agent run 时长 | 更细错误分类、指标长期保留与导出格式 |
| 持久 Agent 消息 | 幂等点对点 inbox、queue/wake、versioned canonical payload、queued/delivered/read/responded/rejected/failed 状态、read/response 事务事件、team 广播与 owner 隔离；owner-scoped `/api/sessions/:id/agent-activity` 从 canonical events 实时投影 harness lifecycle，支持复合游标并跳过未知事件；metrics API 按 workspace 输出消息生命周期汇总与已消费投递耗时 | 多 Agent 并行、team dispatch 撤权后的 sibling 可见性与 sender/recipient terminal 行为验收 |
| Harness 操作 | spawn/list/wait/steer/cancel/resume/follow-up、Agent roster、安全消息 API、team task CAS dispatch/stale recovery 与事件；worker terminal Agent/team task 投影和两个 canonical event 同 SQLite 事务提交；follow-up task ledger、owner-session request-key 幂等与创建事件；task terminal projection 与 Agent/team completion 同事务提交，启动时按 canonical run terminal event reconciliation；新增跨会话 owner-scoped event-backed activity API；CLI 增加 message/list/follow-up，Web 增加 Agent inbox、read receipt、unread count、activity 摘要和 team-task move/cancel/retry，TUI 增加 roster 校验的 `/agent-inbox` list/read/respond 命令与 `/team-board`（别名 `/teams`）任务操作；新增 follow-up 独立终态 event | 多 Agent 并行下完整跨界面端到端 task 操作验收 |

参考实现的可取行为包括 Claude Code 的具名收件箱、广播、结构化 shutdown/plan/permission 消息和消息触发后台 Agent 唤醒，以及 Codex 的类型化 inter-agent message、follow-up task 与活动记录。Blora 先完成有持久化语义、可重放的最小协议，再扩展任务和审批种类。

## P0：收敛当前 Agent 消息基础链路

1. 完成 runtime 授权规则。parent-child、同父 sibling 和同团队 active dispatch 三种关系各有测试。parent-child 与 sibling 按 Agent 关系授权；显式 team 通信要求发送者与接收者都仍有该 team 的 `in_progress` 或 `review` dispatch，dispatch 结束后该 team 消息撤权，但不撤销独立的 sibling 关系。API 会话可见性与 Runtime 发送规则采用相同的 workspace、owner、关系判定。
2. 验证 `agent_message` 工具从 schema、目录搜索、dispatcher 到实际 Runtime 处理的调用闭环。schema/目录/dispatch、模型调用入队、模型在同一 run 内重复调用相同 message ID 且仅产生一个持久消息与 queued event、跨 turn delivery、wake 中断当前 turn、空闲 Agent 恢复和重启恢复均有测试。
3. 保持消息 inbox 状态和 canonical event 同事务提交。event projection 支持未知类型继续 replay。分页采用全局排序游标，HTTP 可见范围只由经过 owner 校验的 parent/child session 与 active team 交集决定。
4. 完成目标：runtime、storage、server 定向测试、replay 测试通过，发送、读取与无权访问均有 API 用例。

## P1：自定义 MCP 可运维性与安全契约

1. 给配置定义稳定 schema，支持多服务、stdio、Streamable HTTP URL、headers、env、cwd、enabled、timeout 和显式信任策略。拒绝重复/非法服务名、未知 transport、缺少必要字段和不合理 timeout，并报告配置文件路径与字段，不输出密钥。保持旧 `BLORA_MCP_COMMAND` 兼容。
2. 固定配置覆盖规则并统一 CLI、Runtime、daemon 诊断 API 使用的配置解析器。建议由显式配置覆盖工作区同名服务器，工作区服务器覆盖用户级同名服务器，逐服务合并需明确，不以静默整体覆盖造成不可预期行为。
3. 工具调用前依据服务级 `policy` 和 `tools` 中的 allow/ask/deny 评估，且与通用 permission rules 一起 fail closed。Plan/只读角色只允许显式确认的只读工具。剩余工作是连接前服务身份审批与按服务持久记忆。
4. 生命周期纳入 RunResources 的结束清理。stdio 子进程在连接失败、运行结束、取消及 daemon shutdown 时可靠回收，stderr 可有限缓存供本地脱敏诊断。请求和响应设置字节上限、超时、JSON-RPC 错误分类与有限重试。HTTP 重连处理 session expiry 和 initialize。
5. 工具目录和资源目录暴露服务名、工具名、启用/连接/错误状态，不返回 token、完整命令环境值或 authorization header。配置变更在下一次 run 生效，提供明确重载入口时须原子替换连接集并释放旧进程。
6. 验收：fake stdio/HTTP 服务覆盖 config precedence、多个服务、初始化、工具调用、resource/prompt、超时、服务崩溃、子进程清理、secret redaction、Plan/read-only 拒绝和审批路径。当前覆盖配置优先级、HTTP 初始化与 POST session expiry、HTTP initialize timeout 后重新建立完整 client、HTTP request timeout/断连不重放及下一调用重新初始化、SSE GET 410 后当前 tools/list 只重发一次、SSE EOF 重连和 reader drop、SSE invalid/oversized/drop 分项计数、manager cache reload、stdio crash/timeout/oversized line 后下一调用重连、stdio notification 与 pending response 交错、子进程清理、脱敏、read/write/external effect 和 server allow/ask/deny。连接前服务身份审批与持久记忆遵循独立 permission-memory protocol，尚无批准实现。

## P2：跨会话通信协议

1. 为 Agent 注册表提供稳定身份和状态查询。每个 Agent 关联 parent/session、角色、工作区、team dispatch、运行状态和可用操作。查询结果遵循用户 owner 授权。
2. 在现有点对点消息上增加版本化消息体和 `correlation_id`，至少区分 `text`、`task`、`task_result`、`approval_request`、`approval_response`、`shutdown_request`、`shutdown_response` 和 `status`。消息结构保存在 canonical event payload 或可重建存储投影中，未知种类保留为可忽略数据。
3. 明确 ack 与生命周期。发送成功表示持久入队；queued、delivered、read、responded、failed 是不同状态。Agent 响应引用 correlation ID。重复消息按 message ID 幂等，响应超时可见，取消/终止时 pending 消息按事件收敛。
4. 增加有界广播和 follow-up task API。广播只允许 team leader 面向当前 active team 成员，返回逐收件人的接受/拒绝结果；follow-up task 面向既有 Agent transcript，保留原有默认预算和权限边界。首版不做任意用户间跨工作区通信。HTTP follow-up 已创建持久 task ledger，使用 owner session + request key 唯一约束，同 key 同输入返回同 task/run，不同输入冲突。
5. 用 canonical events 表达消息入队、投递、读取、响应、拒绝、任务创建/认领/完成和 Agent idle/terminal 通知。SQLite inbox、Agent/Team 查询表均为投影，须可由 event 重建或有明确的事务审计边界。Follow-up 创建 event 与 task/Agent admission 同事务提交，task 终态投影与 Agent/team terminal 提交同事务完成。daemon/SDK 启动时按 child run 的 canonical terminal event 修复 ledger，缺少 terminal event 时标记 interrupted，不自动重放 worker。
6. 验收：多 Agent 并行的集成测试覆盖 leader/member 双向消息、广播、structured request-response、重复投递、sender/recipient 结束、权限撤销和 owner 隔离。当前 Server response 路由 fixture 含两个 active sibling Agent，覆盖结构化请求及 response、重复 response 幂等、拒绝状态、反向 task_result 消息和 correlation；broadcast route fixture 覆盖两个 active recipient 与逐收件人结果；Runtime/Storage 覆盖 dispatch 撤权、terminal target、权限可见性和事务拒绝。尚缺多个 worker 同时执行期间发生崩溃/结束与 UI 状态联动的端到端场景。

## P3：任务协调与用户可操作性

1. 把 team task 状态机定义为 `backlog → ready → in_progress → review → done`，附带 blocked、failed、cancelled 终态/分支。claim 使用事务 compare-and-set，单任务不可重复派发。支持依赖、重试上限、取消与 stale dispatch 回收。
2. task dispatch 事件记录 task ID、Agent ID、run/session、attempt、时间与结果摘要。Agent 状态转变更新 task 投影且幂等。daemon restart 后依 canonical state 恢复 board，不自动重放有副作用的 worker。Agent terminal 与 team task terminal event 已事务原子提交。
3. CLI/TUI/Web 复用同一 roster、inbox、task API。提供未读数、运行/等待/失败状态、取消与重新派发入口。UI 只使用已发布的 `@bloret-crew/blora-design` 包。当前 CLI 提供 Runtime-backed Agent message/list/follow-up，新增 `blora agent team-board <session> [list|<team-id> move|cancel|retry ...]` 通过 authenticated DaemonClient 使用 owner-scoped Team API；Web 提供 inbox、read receipt、unread count、活动摘要和 Team board task 操作，TUI 提供 `/agent-inbox` list/read/respond（支持显式 response idempotency key）及 `/team-board`（别名 `/teams`）任务操作。
4. 验收：并发 claim 不超卖，worker crash 可标为 interrupted 并人工恢复，所有界面展示一致，API 跨用户隔离测试通过。当前存储层已有 claim CAS、dispatch event 原子提交和 stale recovery。Web message inbox、活动 feed 和 Team board 控件矩阵有定向测试；TUI agent-inbox 与 team-board 有命令及任务状态提示测试；Server Team task API owner isolation 与 cancel/retry 状态矩阵测试通过，矩阵覆盖 in_progress/interrupted cancel、interrupted/failed/cancelled retry、done 拒绝两类操作及 attempt 达上限拒绝 retry，并检查 API 布尔结果和 SQLite 最终状态。该验证尚未覆盖并行 worker crash、恢复后的人工操作及跨界面端到端会话。

## P4：性能与扩展边界

1. 当协议需要跨 workspace、远端节点或可靠的长期 worker 后，再评估单独新增 `blora-orchestration` crate，承载 mailbox、task dispatch 和恢复策略。保持 `blora-types` 不含 IO/provider 类型。
2. 增加脱敏指标，包括 MCP 连接/调用耗时与错误类别、message queue 延迟、delivery retry、Agent task 时长和终态。不得记录工具凭据、完整 prompt 或消息正文作为普通日志。当前 MCP manager 内存 API 提供调用/失败数、工具结果/JSON-RPC/传输失败数、总耗时、SSE 建连次数、接收通知数、缓冲区丢弃数；workspace 消息指标提供 queued/delivered/pending/failed 数、delivered latency 和基于 message-linked canonical resume failure event 的 delivery retry 数，`agent_runs` 汇总终态 run duration。
3. durable worker 单独 ADR 明确 at-least-once 执行、工具副作用的幂等键/补偿方式和停机升级协议，再实现跨重启执行。协议边界见 [durable worker decision](../architecture/durable-workers.md)，尚未批准实现。

## 建议实施顺序与完成定义

先合并 P0 并把 MCP 配置/权限差距补齐到 P1，再确定版本化消息 payload 和 ack 事件，实施 P2。P3 等稳定消息协议后推进。每个阶段需同步更新 `docs/architecture/mcp.md`、`docs/architecture/agent-messages.md` 与 `docs/protocols/local-api.md`，运行相应 crate 测试、全 workspace check、格式检查和 diff 检查。

本计划引用本地调研材料中的 Claude Code 与 Codex 行为作对照，代码与状态机均独立实现，不移植其实现。Permission memory 仍受 [permission memory protocol](../architecture/permission-memory-protocol.md) 的单独评审约束，不在本计划中引入跨运行授权记忆。

## 实施进展（2026-12-15）

- Team leader broadcast 只面向当前 active dispatch 成员，生成的 team-tagged inbox 消息在 dispatch 结束后从 API 可见列表撤权，Storage transaction 拒绝撤权后对此类消息的 read/respond。普通单播 API 按 parent-child/sibling 关系授权，不隐式转为 team scope。Runtime 与 SQLite 回归覆盖 sender/recipient dispatch 撤权、terminal target、read 和 correlated response。
- P2 Agent roster API 已补充 workspace、team dispatch/task 状态与可用操作字段。workspace 路径只从已 owner 校验的 agent session 详情返回，旧 TUI DTO 对新增字段使用默认值兼容。
- Follow-up task 新增 `agent.follow_up_task_completed` canonical event。正常 Agent/team terminal、worker 启动失败和启动恢复均在 task ledger 更新事务里记录 event；owner-scoped activity projection 能显示 follow-up 终态，recovery 缺少 run terminal event 时标记 interrupted 并发出终态 event。Runtime 与 Storage recovery 测试通过。
- TUI `RightPanel::open` 已提升为 crate 可见，修复 `traffic_controls.rs` 测试编译阻断；activity cursor mock 正确处理 health 探测和完整 HTTP headers。TUI 全量 879 passed、1 ignored。
- MCP HTTP metrics 将工具结果、JSON-RPC 与 HTTP/transport 错误分开计数；HTTP 503 与 JSON-RPC 错误 fixture 验证不暴露响应正文，404/410 重初始化回归仍通过。
- Agent metrics API 新增同 workspace 的终态 Agent run duration 汇总和基于 canonical `subagent.resume_failed` event 的 delivery retry 计数。仅带 `message_id` 的 resume launch failure 纳入对应消息的重试统计，重复失败按额外尝试数计算。
- 本轮验收通过 `cargo check --workspace`、storage 幂等指标定向测试、server metrics ownership/aggregate 测试、Runtime MCP 模块 21 项测试。
- 本轮新增 HTTP RPC disconnect 不重放且下一调用重新初始化、non-JSON/malformed body 脱敏覆盖；SSE metrics 分别累计 session expiry 与其他 transport failure。Agent run duration 按 workspace 统计终态 run 的总时长与样本数，并有 storage 投影测试。
- 验收通过：Storage 全量（65 项）及 store contract（2 项）、Server 全量（127 项）、Runtime agents 模块（26 项）、Runtime MCP 模块（20 项）、CLI 全量（68 项）、Web 全量（21 项）、`cargo check --workspace`、格式检查和 diff 检查。
- Runtime 全量本轮仍未取得结果，环境中既有 coordinator 测试线程长时间等待。TUI 默认忽略的 9 个 daemon attach PTY 和 1 个 sidebar PTY 未运行。
- MCP 本地配置新增工具级 `effects` 声明 `read`、`write`、`external`，未知工具按 write 处理；声明为 read 的工具按目录与执行策略进入 Plan/read-only run。stdio 超时和超大响应后丢弃 dead client，下一次调用创建新进程；HTTP timeout 后不重放失败请求，下一调用重新 initialize。SSE session expiry 会终止旧 reader，重新初始化后恢复新 reader，并对当前 RPC 只重发一次。stdio server notification 不遮蔽 pending response，SSE 无效 JSON 和过大消息分别聚合计数。
- TUI `/agent-inbox` respond 支持可选 `--key <key>`，用于显式重试同一响应意图或提交新的幂等意图；默认按 message ID 使用稳定 key。
- MCP SSE dropped 指标统计客户端缓冲队列已满或队列接收端已关闭时丢弃的消息，不代表服务端事件丢失或协议级重放能力。新增专门的 HTTP initialize timeout 后客户端重建测试，以及 GET SSE 410 后 pending tools/list 单次重发的集成测试，确认重初始化使用新 session 并恢复新的 GET reader。
- MCP SSE expiry 集成 fixture 由独立 HTTP connection handler 并行服务请求，断言顺序覆盖初次 initialize、SSE GET 410、旧 session RPC 失效、重新 initialize、更新 session 的 GET reader 和原 RPC 一次重发；MCP 模块 32 项测试通过。initialize timeout fixture 验证首次 initialize 超时后不返回半初始化 client，后续连接完成 initialize 与 tools/list。
- TUI slash catalog 提供 /team-board（别名 /teams），可列出当前 session 可见团队、查看任务及 move/cancel/retry。Web Team board move/drop 与状态化 cancel/retry 控件均已覆盖。
- TUI Team board 基线已更新。`traffic_controls.rs` 曾造成的 TUI test crate 编译阻断已修复。当前已有 Web、TUI、Server 对 task 可操作状态的定向覆盖，但跨界面端到端并行任务、worker crash 和人工恢复流程仍未系统验收。
- Agent resume 的 CLI、Web、Server 与 TUI 均落到 Runtime resume 操作。Web/TUI 默认交互权限，CLI `--yes` 显式启用 auto-approve；Server route 对 auto-approve 强制要求 `confirmed: true`，补充未确认 bypass 的拒绝回归。TUI daemon client 增加统一 `resume_agent_with_permission` 参数，默认 resume 仍保持交互权限。
- Team task 存储和 Runtime 已有 CAS claim、dispatch/retry 状态与 Server move/cancel/retry API。Web Team board 支持拖放 move、状态适用时 cancel、failed/interrupted/cancelled 且 attempt 未达上限时 retry；board JSON 和 TUI DTO 暴露 attempt/max_attempts，旧 TUI 响应以三次上限作兼容默认。TUI team-board（别名 teams）支持当前 session 可见团队列表、任务列表、move/cancel/retry，mutation 与 owner-scoped team discovery 有定向测试。
- Server task action 状态矩阵测试现通过 API 调用验证 cancel/retry 返回值及 SQLite 最终状态，覆盖运行中和 interrupted cancel、interrupted/failed/cancelled retry、done 与耗尽重试上限拒绝操作。Web 控件和 TUI 状态提示各有相应状态矩阵定向测试。
- 本轮回归通过 Storage 全量 67 项、Server 全量 128 项、CLI binary 全量 62 项、Web 22 项、Runtime MCP 32 项、TUI Team board 5 项、Server task owner 隔离与状态矩阵定向测试、`cargo check --workspace`、`cargo fmt --all -- --check` 和 `git diff --check`。Runtime 全量 242 项测试在 coordinator `turn_limit_is_reviewed_again_after_each_extension` 等待超过一分钟且无输出，本轮中断，不能据此宣称 Runtime 全量通过。
- Follow-up API 响应增加 ledger `task_status` 快照，重放请求返回同一 task/run 与当前状态；local API 协议同步注明响应可能变化并可通过 agent activity 跟踪终态。durable-worker 决策同步澄清 follow-up admission ledger 已具备 request-key 幂等与终态记录，worker execution 仍是进程本地且恢复时不自动重放。
- CLI 新增 authenticated daemon-only `agent team-board` 命令，通过已有 DaemonClient 复用 owner-scoped session/team/task API。未发现 daemon 时不退回直接本地 SQLite mutation。
- 2026-12-15 验收追踪：Runtime coordinator 的 turn-limit reviewer 挂起根因是 test-only spawn-fault mutex 在持有 subagent worker registry mutex 时获取，形成锁顺序等待。现将 fault 注入状态读取移到 registry 临界区之前，原挂起回归与 spawn-event rollback 测试通过。修正 SSE HTTP 集成 fixture 的连接数量及 EOF 生命周期后，Runtime 全量 242 项单测、6 项 integration tests 通过；`cargo check --workspace`、`cargo fmt --all -- --check` 和 `git diff --check` 通过。workspace check 仍报告 TUI 既有 dead-code warnings，Runtime test 保留一处既有 unused `recorder` warning。
- 本轮验证将 Web、TUI 与 CLI 的 Team task API 操作分别覆盖到现有 route/client 测试，但尚未建立跨界面并行 worker crash、重启后人工恢复与 UI 联动的完整端到端场景。该项继续作为 P3 未完成验收；durable worker 仍按 ADR 延后，permission memory 仍需独立协议评审。
