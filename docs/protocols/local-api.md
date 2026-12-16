# Local API

`blora web` 提供本地 HTTP API。Web UI 只通过这些接口访问 Runtime。

## Daemon 所有权与迁移台账

`blora` / `blora tui` 按需启动同一 home 的 daemon 并打开主界面；`daemon attach` 是精简 viewer 的兼容入口。`tui --backend daemon` 仍要求已运行的 daemon。`--backend local` 已弃用且拒绝打开 daemon 占用的 home。旧 Web、headless、ACP、SDK gateway 等仍有独立生命周期，不能复用 daemon 正占用的 SQLite；SDK-only gateway 和受限 worker 的认证与部署边界不变。

| 功能 | 实际入口 → 服务端或客户端设施 | 版本、刷新与验收边界 |
| --- | --- | --- |
| 会话 | 主 TUI picker、`/new`、`/fork` → `/api/sessions`、`fork`、`search`、`previews`；归档和恢复已有 HTTP 路由，viewer 有恢复入口 | session snapshot / canonical sequence；主 TUI 归档与恢复交互待迁移 |
| 运行 | 主 TUI composer → `POST …/runs`、`GET …/runs/:request_id`、`steer`；viewer 还调用 `cancel` | 以请求账本核对不确定回执；`runs/:request_id/cancel` 按 request 定位，旧 cancel 仍未绑定预期 RunId |
| 审批、回答 | 主 TUI 对话框、viewer、旧 Web → `/api/approvals`、`resolve`、`…/input` | 审批 ID / 问题 ID；旧请求未显式携带预期 RunId，文件型回答的 daemon 上传验收未完成 |
| 模式、路由、权限 | 主 TUI `/mode`、`/harness`、`/route` 及 Web settings → 会话 `mode`、`harness`、`routing`、`permission`；运行权限也可随提交传入 | canonical mode/harness/routing/permission 事件；旧写入未要求 `expected_sequence` |
| 偏好、引导 | UI preferences → `/api/tui/preferences`；终端主题及显示是客户端设施 | 引导版本单调递增；其他持久偏好没有 CAS，跨端同步未验收 |
| 文件 | 主 TUI `/files`、`/edit`、编辑器保存；viewer 文件面板 → session workspace directory / file API | 内容摘要 `expected_revision`，僵旧保存拒绝并保留草稿；没有跨端失效通知或完整草稿恢复 |
| Git | 主 TUI `/git`、viewer Git 面板、Web workbench → session `git/{action}` | 写操作有确认和 workspace 边界；服务端尚未要求选中文件、HEAD 和索引版本 |
| 任务 | 旧 TUI Runtime、Web tasks → `/api/tasks`、`pause`、`resume`、`cancel`；Team task board → `/api/teams/:id/board`、`move`、`cancel`、`retry` | Team task mutation 与 canonical event 在 SQLite transaction 内提交；主 daemon TUI 未完成任务管理迁移 |
| 插件、记忆 | 旧 TUI Runtime、Web workbench → `extensions`、`actions`、`memory`、`marketplace` | 受 workspace 与现有角色规则约束；主 daemon TUI 未迁移完整编辑，非 canonical 状态需显式重读 |
| 账户、Provider | 旧 TUI 设置/引导、Web 设置 → `/api/auth/*`、`/api/providers` 等 | 现有账号与 provider 接口不返回密钥；不代表已存在有范围限制的浏览器管理授权 |
| 工具、PTY、剪贴板 | 工具详情来自 `context` / `tool-details`；剪贴板和呈现本地处理 | daemon workspace 的交互终端不能退回到客户端执行；未授权的服务端 PTY 不开放 |

**现有认证边界。** 原生本机客户端读取 owner 私有的 `daemon.control`；同一 OS 用户内不提供进程隔离。`/daemon/*` 检查控制头，普通 API 检查 bearer。目前两者仍在同一个 loopback listener 并复用同一私有凭据；浏览器引导和具有独立作用域的浏览器/配对设备主体尚未交付。租约为瞬态 session presence，不是授权凭据；目前同一授权范围内以 session ID 和随机 lease ID 查找。不能把现有租约视为独立主体认证。

**后续协议约束。** 新能力应新增协商能力或版本，不替换旧字段语义：独立追踪 ID、幂等键与 canonical `RunId`；变更冲突应返回 `{code, session_id, current_sequence, current_state, run_id?}`，文件追加当前 revision。写入校验与变更必须位于同一协调边界；当现有路径需要嵌套锁，先拿 run-admission，再拿 lease 或 active-run 锁，文件写入在其后获取 write lock。不得在全局锁内等待模型或网络。客户端收到冲突时保留草稿、刷新快照、由用户重新确认；收到提交超时时先用原请求 ID 查账，不能以新键自动重发。

## 远程 SDK 网关 v1

`blora gateway --sdk-only` 使用独占的状态目录和单独的工作区，仅监听 loopback HTTP。部署者应在同机使用受信任的 HTTPS 反向代理，仅转发 `/api/sdk/v1/`、关闭 SSE 缓冲，并限制私网/VPN 访问。所有 SDK 路由（含握手）使用独立网关账号的 `blt_` Bearer token；不接受本地 daemon 控制令牌。TLS 验证服务端并加密链路，令牌认证调用方；会话仍按所有者授权。该部署面不是公网或多租户文件系统隔离方案。

相对于 `/api/sdk/v1` 的路由：

```text
GET       /health                          service=blora-sdk-gateway, protocol_version=1
GET, POST /sessions                        列举、创建
GET       /sessions/:id                    会话快照
POST      /sessions/:id/runs                {prompt, request_id?}
GET       /sessions/:id/runs/:request_id    持久状态
POST      /sessions/:id/cancel              取消当前活跃运行，不定位历史 Run
GET       /sessions/:id/events?after=N      带游标 SSE
GET       /sessions/:id/events/history      分页事件历史
```

创建会话使用网关配置的工作区和 Code 模式；运行使用原生内核和服务端模型配置。SDK 网关拒绝客户端请求提升权限、选择外部内核或切换工作区。不提供 daemon 管理、审批、租约或工作台 API。运行重启后可变为 `interrupted`，服务端不会自动重放。只读工具策略不等同于操作系统隔离，Runtime 状态和工具输出仍可能落盘。部署细节与客户端示例见 [Node SDK](../../sdks/node/README.md)。

## 本地路由

```text
GET    /api/sessions          session summaries: id, title, workspace_path, mode, status, updated_at, last_sequence
GET    /api/sessions?q=       same summary shape; full transcript stays on GET /api/sessions/:id
GET    /api/sessions/search?q=&limit=&cursor=  paginated transcript hits with opaque query-bound cursor
POST   /api/sessions/previews {"ids":["ses_…"]} batch latest-message previews and sequence numbers
POST   /api/sessions
GET    /api/sessions/:id
POST   /api/sessions/:id/run         {"prompt", "permission_mode": "auto|acceptEdits|default|plan|bypassPermissions", "attachments": [AttachmentRef], "output_schema": {...}, ...} (permission_mode is optional and defaults to auto)
POST   /api/sessions/:id/runs        asynchronous submission with stable request_id and nullable run_id
GET    /api/sessions/:id/runs/:request_id
POST   /api/sessions/:id/runs/:request_id/cancel  cancel only this request's active run
POST   /api/sessions/:id/permission  {"permission_mode": "..."} — persist session-level mode; emits permission.changed/plan.mode.changed
GET    /api/sessions/:id/goals       goals for the session
GET    /api/sessions/:id/workflows   workflows for the session
GET    /api/sessions/:id/teams       teams for the session workspace
GET    /api/teams/:id/board          columns + tasks
POST   /api/teams/:id/tasks/:task/move   {"column_id":"..."}; requires team owner session
POST   /api/teams/:id/tasks/:task/cancel
POST   /api/teams/:id/tasks/:task/retry
GET    /api/processes                legacy global local UI; not for connector use
GET    /api/sessions/:id/processes   {processes:[{id,command,status}]} for this exact session
GET    /api/sessions/:id/processes/:processId/output  {output,truncated,status}, first 64 KiB
POST   /api/sessions/:id/processes/:processId/kill    {message}, running jobs only; no PID aliases
GET    /api/mcp/servers?session=     configured MCP servers and tool count
POST   /api/teams/:id/messages       bounded broadcast to active team dispatches
POST   /api/agents/:id/messages      durable message, optional kind/correlation_id
GET    /api/agents/:id/messages     visible durable mailbox, supports after/limit/status
GET    /api/sessions/:id/agent-activity?after_session_id=&after_sequence=&after_timestamp=&limit=  owner-scoped Agent/team lifecycle feed; supply all three cursor fields together
POST   /api/agents/:id/messages/:message_id/read
POST   /api/agents/:id/messages/:message_id/respond  correlated response with response_key and message or reason
GET    /api/sessions/:id/events
POST   /api/sessions/:id/attachments {"kind":"image|file","mime","name","data":"base64"} → AttachmentRef
GET    /api/sessions/:id/attachments/:name   stored attachment bytes (path-checked)
POST   /api/sessions/:id/fork
GET    /api/sessions/:id/export
POST   /api/sessions/:id/archive
POST   /api/sessions/:id/resume
POST   /api/sessions/:id/compact
POST   /api/sessions/:id/cancel       legacy: cancels the currently active run; it cannot locate a historical run
POST   /api/sessions/:id/steer        {"message": "..."} — delivered at the next turn boundary
POST   /api/sessions/:id/input        {"request_id": "...", "answer": "..." | null} — answer or dismiss the open ask_user question; answer is at most 16000 characters
`present_ui` 工具发出的 `ui.presented` 是只读展示：transcript 中该条目 `kind` 为 `ui`，`details` 携带完整 `document`。回答问题仍走本条 `/input`；组件展示不引入第二套提交通道。
GET    /api/workspace/list?path=&session=  one directory inside the session workspace: {"path", "entries"}; directory names end with /
PUT    /api/workspace/file             bearer-authenticated session-scoped atomic UTF-8 write with expected_revision (max 2 MiB)
GET    /api/tasks
POST   /api/tasks
POST   /api/tasks/:id/cancel
POST   /api/tasks/:id/pause
POST   /api/tasks/:id/resume
POST   /api/tasks/pump
GET    /api/approvals
POST   /api/approvals/:id/resolve
GET    /api/workspace
GET    /api/sessions/:id/workspace/directory?path=     session directory; empty path means root
GET    /api/workspace/file?session=:id&path=...&editable=true   bounded UTF-8 editor read and revision
GET    /api/workspace/file?path=
GET    /api/artifacts
GET    /api/settings
GET    /api/tui/preferences          daemon TUI preferences: reduce_motion, message_roles, onboarding_version
POST   /api/tui/preferences         partial update of those fields; onboarding_version is monotonic
GET    /api/usage
GET    /api/plugins
GET    /api/marketplace
POST   /api/marketplace
GET    /api/auth/me
GET    /api/auth/device
POST   /api/auth/device/poll        {"attempt_id": "…"}
POST   /api/auth/device/cancel      {"attempt_id": "…"}
POST   /api/auth/logout
GET    /ws
```

`GET /api/tui/preferences` 返回当前 daemon Runtime 的 UI 持久偏好：`{"reduce_motion":bool,"message_roles":bool,"onboarding_version":u32}`。默认值分别为 false、true、0。daemon mode 下该接口与 POST 均要求有效 bearer。`POST /api/tui/preferences` 接受任意子集字段并只更新提供的项；`onboarding_version` 通过现有单调递增存储写入，较旧版本不能覆盖较新版本。该状态归 daemon home 所有，不应由附着 viewer 在本地另开 SQLite Runtime 读写。

`POST /api/sessions/:id/clients/:client_id/exit` 请求 `{"decision":"stop|continue|cancel"}`。服务端在 run-admission 锁与 client lease 锁下原子检查、释放/保留 lease 并裁定是否取消当前 session 的 run：若 decision=stop 且没有其他有效 lease，则请求 cancel；若有其他客户端则不取消；continue 离开而保留后台工作；cancel 保留并续租当前 lease。最后客户端 UX 必须先询问再调用此端点，禁止以先查询计数再 DELETE/cancel 的两步流程替代。

`POST /daemon/stop` 的 `stop_running:true` 会在 admission 锁内锁存 stopping、取消活动 token、阻止新 run，最多等待 30 秒让活动执行线程清理；仍有 active run 时返回 HTTP 409 并恢复接收新 run，不关闭 daemon。普通 stop 不等待活动 run；CLI `daemon stop` 在服务端接受后最多等待 35 秒，直到 discovery endpoint 不可达且 home lock 可重新获取才报告完成。`blora daemon start` 默认前台运行；Unix 和 Windows 实现了显式 `blora daemon start --background`；Windows 原生验收待执行。`blora daemon supervise` 可选地以前台监督器托管 daemon，异常非零退出且 lock 释放后按 250 ms 起始、上限 10 秒的指数退避重启，默认最多重启五次（0 表示无限）；每次重启前、即使重启预算已耗尽，也会在获取 exclusive home lock 后清理陈旧 discovery/control 文件；正常 stop 后监督器退出。这不是系统服务，不保证监督器本身死亡后的重启或开机自启。陈旧 discovery 记录只在 loopback TCP endpoint 不可达时视为 daemon 未运行，不自动删除。取消请求不保证能中断所有外部 provider 或工具副作用，调用方应检查服务端返回并保留可诊断现场。

`GET /api/sessions/search` 限制 `q`≤4096 字节、`limit` 1–50；cursor 为绑定 query 的 opaque base64url token，非法/跨 query cursor 返回 400。搜索结果按当前用户和 session/workspace 可见性再次过滤。`POST /api/sessions/previews` 最多接受 50 个、每个≤200字节的 session id；不存在或不可见的会话不返回预览。

事件流使用 SSE。密钥不会出现在 `/api/settings` 中。

异步 run 请求接受后返回 HTTP 202 和 `{session_id,request_id,status:"accepted"}`；request_id 是 session 范围的持久提交幂等键，不是 canonical RunId。相同 session/key/prompt 重试返回同一 accepted receipt；key 已用于不同 prompt 或该 session 正在执行其他 run 时返回 HTTP 409。请求 ledger 保存在 SQLite，prompt 只存 SHA-256 指纹；成功/失败/取消的终态幂等记录至少保留 24 小时（新提交时清理过期终态）；interrupted 记录保留至人工处置/清理；`GET /api/sessions/:id/runs/:request_id` 返回 `running|succeeded|failed|cancelled|interrupted`。daemon 启动时将此前遗留的 `running` 请求转为 `interrupted`，不自动重放。状态与 canonical RunId（若 `run.created` 已落盘）可跨重启查询；请求登记与 canonical `run.created` 之间崩溃时 RunId 为空，不能推断模型/工具是否已开始。daemon mode 的 session DTO 会将关联的历史 run 状态映射为 `interrupted`；若请求登记后、`run.created` 写入前发生崩溃而不存在对应 canonical RunRecord，则最近一条 run request ledger 为 `interrupted` 且 RunId 为空时，session `run_status` 显示 `interrupted`，即使 transcript 中仍有更早的已完成 run；其 canonical projection/history 不改写、RunId 仍未知且不会合成 canonical event。`/daemon/status` 不把 interrupted 项列为仍活动工作；canonical event history 不改写。与 interrupted run 关联的 pending approval/input 保留为待处置状态，不自动批准、回答或继续执行；由于 daemon 重启后没有对应 active run，审批 resolve 和 input answer 返回 HTTP 409，原 pending approval/input 仍保留。canonical event log 中未完成的 `tool.requested` 只供检查，不代表可安全重放；daemon 不会自动重新调用工具，用户须检查外部副作用后自行决定是否发起新 run。当前没有 exactly-once 或工具副作用自动恢复保证。客户端遇到 interrupted 必须展示未知/需用户处置，不得盲目重试有副作用请求。

`POST …/runs` 的旧 `request_id` 仍兼作幂等键，不是独立的 HTTP 追踪 ID。接受回执增加可空 `run_id`；首次接受通常为 `null`，后续可查询。新本地账本指纹包含操作、认证主体及有效提交字段（例如模型覆盖、权限、模拟模式、worktree、附件与输出 schema），而不是只比较 prompt。旧 prompt-only 账本不能证明其余字段等价，重复提交此类旧键会拒绝，但仍可查状态。SDK-only gateway 保留独立的 v1 重试契约。启动恢复只在账本已绑定相同 session/RunId 且存在持久化 canonical 终态时修正为 `succeeded`、`failed` 或 `cancelled`；无法绑定或缺终态则保持结果不确定，不自动执行。

`POST /api/sessions/:id/runs/:request_id/cancel` 在 run-admission 锁内同时检查请求 ledger 与该 session 的活动 cancel token：request 必须属于该 session；只有 ledger 状态为 `running` 且存在活动 run 时才取消。客户端不需要传 `run_id`，服务端从 ledger 解析。响应 `{cancelled:true,session_id,request_id,run_id}`，其中 `run_id` 可能为 `null`（登记后、`run.created` 落盘前）。活动期间重复取消同一 request 幂等；请求已终态时返回 HTTP 409 `conflict: run_not_active`；未知 request 返回 HTTP 404 `not_found: run_request_not_found`，不会静默成功。ledger 为 `interrupted`（包括登记后、RunId 尚未落盘的情况）时按未知/中断语义返回 409，不猜测、不改写历史。取消是协作式的：已经开始的 provider 请求或外部工具副作用不保证被撤销，调用方应检查响应与 canonical history。`POST /api/sessions/:id/cancel` 保留兼容，但它只取消当前活跃 run，不能定位历史 run；需要定位时使用 request-scoped 接口。

`GET /api/approvals`（可带 `?session=`）每项返回 `{id,summary,status,session_id,run_id,capability}`；`run_id` 指向登记该审批的 canonical Run，父会话级审批可能为 `null`。自动权限审查的结构化说明以 canonical `permission.reviewed` 事件发布在会话事件历史中，包含脱敏目标、规则来源/效果、判定来源、执行后端、回退原因、耗时和策略版本。可通过 `GET /api/sessions/:id/events/history?after=&limit=` 或 SSE `GET /api/sessions/:id/events` 按序号读取；字段缺省的旧事件继续兼容。session snapshot 的 `pending_input` 返回 `{request_id,question,options,questions,run_id}`，旧事件省略 `run_id`。审批 resolve 与 input answer 仍要求该 session 存在活动 run；run 已结束时返回 409。

### Interrupted run 的人工核对流程

viewer 的 `POST /api/sessions/:id/runs/:request_id/recovery-ack` body 为 `{"client_id":"…","replacement_request_id":"…","history_reviewed":true,"tool_evidence_reviewed":true,"workspace_reviewed":true,"external_systems_reviewed":true}`。四项必须显式为 true；viewer 在完整回放 history 后展示检查清单，用户按 `y` 声明已检查工具证据、workspace 与相关外部系统后才提交。服务端要求该 session 存在有效的 client lease、原 request 状态为 `interrupted`、replacement request ID 与原 ID 不同且尚未出现在该 session ledger；确认写为 `run.recovery.acknowledged` canonical event，持久化四项用户声明并固定 `side_effects_verified:false`，不记录短期 client ID。相同 ID pair 和完全相同 checklist 的重试幂等并返回原 event sequence；不同 replacement ID 或 checklist 会冲突拒绝。该事件仅持久记录用户声明，不是安全批准、外部系统验证或副作用可逆性证明。

本流程仅用于调查，不会恢复或重放原 run：

1. 用 `GET /api/sessions/:id/runs/:request_id` 确认 ledger 状态；若非 `interrupted`，按实际状态处理，不要重复提交。
2. 用 `GET /api/sessions/:id` 检查 `run_status`、`last_sequence`、transcript、pending input/approval 和已有摘要。若响应提供 canonical `run_id`，用 `GET /api/sessions/:id/events/history?after=&limit=` 分页检查该 RunId 的事件；用 `GET /api/sessions/:id/tool-details` 查看已记录的工具请求、完成/失败状态及摘要。工具请求事件只代表请求曾被记录，不证明外部副作用是否完成。
3. 人工检查会话 workspace 的文件/Git diff，以及工具涉及的外部系统（例如远端服务、数据库或发布平台）；逐项记录哪些副作用已完成、未发生或仍无法确定。没有 canonical RunId，或 ledger 登记与 `run.created` 之间崩溃时，无法仅凭 Blora 状态判断模型/工具是否已经开始；此时必须按“结果未知”处理。
4. 只有完成上述检查并决定继续后，才由用户显式发起一个新的 run 和新的 `request_id`。不得重用 interrupted 的 request_id 来尝试恢复，也不得把新 run 描述成原 run 的 exactly-once 续跑。pending approval/input 不在重启后自动恢复；对它们的旧回答或批准返回 409，应通过人工处置后重新开始新的 run。

给 Agent/自动化调用方的固定建议：检测到 `interrupted` 时停止后续工具调用和自动重试；明确告知用户结果未知。先按 RunId 检查 canonical history 与 tool-details 的 requested/started/output/completed/failed 状态，再核对 workspace diff 和对应外部系统。若请求登记后没有 RunId，必须说明是否开始执行无法确定。只有用户在看到检查结果后明确选择继续，才生成全新的 request ID 提交新 run；不得复用旧 ID，也不得声称 exactly-once、已安全恢复或副作用已自动回滚。

这套流程是操作指引，不是自动恢复机制，也不保证所有外部副作用都可观测或可逆。CLI 可用 `blora session run-status --session ses_… --request <request_id>` 只读查询状态：若 discovery 指向运行中的 daemon，则先验证 daemon health 后通过带 bearer 的 HTTP status API 查询，不打开第二个 SQLite owner；daemon 不在线时才从本地 ledger 查询。interrupted 的 status 响应额外包含 `recovery_guidance`：`outcome:"unknown"`、`automatic_replay:false`、检查 canonical history/tool details/workspace/external systems 的步骤，以及必须由用户明确决定后再用新 `request_id` 启动的建议。若 ledger 有 RunId，还会列出该 RunId 下最多 40 个按 canonical sequence 排序的 `recorded_tools` 事件记录（工具名、单个 lifecycle 事件、allowlisted `verification_focus` 检查方向）；它们只说明哪些 canonical 事件已记录，不含参数、输出或错误，也不能证明外部副作用是否发生。未知工具使用通用核查提示。无 RunId 时不把早先 run 的工具误归属给该 request。daemon 在线时 CLI 直接呈现 status 响应中的结构化检查项和 next_step；daemon 离线时本地 ledger formatter 提供保守的通用建议。CLI 不输出 prompt hash，也不尝试恢复或重放。viewer 附着 session 后按 `u` 可在线查询当前 session 的 request 状态并呈现这些结构化建议；已确认的 replacement request ID 会由 session snapshot/status API 保留，viewer 重启后可恢复同一 request ID。

`GET /health` 返回 `{service:"blora-daemon",protocol_version:1,status:"ready",capabilities:[...]}`，供本机生命周期管理器检查服务版本、就绪状态和能力。当前 viewer/picker 需要 `sessions.read`、`sessions.create`、`sessions.search`、`sessions.previews`、`events.history`、`clients.lease`；中断状态支持标记为 `runs.interrupted`，按 request 取消的能力标记为 `runs.cancel_by_request`（旧 daemon 不返回该标记，客户端应 fail closed）。CrewRouter 连接器能力标记为 `connector.status`、`connector.pair`、`connector.reconnect`、`connector.unpair`；旧 daemon 缺少这些标记时，`/connect` 必须显示“后台服务版本过旧、重启 daemon”的兼容性提示，不能把路由 404 直接当作配对失败。审批和 input endpoint 承载真实 run 的权限交互。缺少必要能力的 client 必须拒绝附着并显示兼容性错误。daemon 控制面使用每次启动随机生成的 token：一般 `/api/*` 与 `/ws` 使用 `Authorization: Bearer <token>`，控制端点使用 `X-Blora-Daemon-Control`。token 仅放在用户私有 `daemon.control` 文件，不进入 discovery JSON、canonical event 或日志。`/daemon/status` 与 `/daemon/stop` 拒绝无效 token。`POST /daemon/stop` 请求 `{stop_running:boolean}`；服务端在 run-admission 锁内核验 active runs，默认有工作时以 409 拒绝，明确 `true` 时取消活动运行、锁存 stopping、随后 Axum graceful shutdown 并停止 Runtime pump；锁存后新的同步/异步 run 均被拒绝。该 check/cancel/stop 是服务端原子决策，不依赖客户端 status 快照。

Loopback 地址不构成本机 API 普通 `/api` 的客户端授权边界；daemon token 只能将访问范围约束到同一 Windows SID/Unix 用户，而非同用户进程，因此 daemon 附着客户端不能开放给任意本机进程，更不能把 API 改绑到非 loopback 地址。Windows home/token 已使用当前用户 SID 的受保护 DACL；ACL 和 detached 后台启动已实现但仍待 Windows runner 实测，不等同于 Windows Service。

## 首次引导与设备授权

`GET /api/auth/device` 由用户主动登录时调用，返回 `attempt_id`、`user_code`、`verification_uri`、`expires_in`、`interval`，并设置绑定授权浏览器的 HttpOnly Cookie。内部设备凭据保留在服务器。一个浏览器的新授权会替换旧尝试，其他浏览器的尝试保持独立。

`POST /api/auth/device/poll` 执行一次令牌查询，返回 `status: pending | slow_down | authenticated`。等待状态包含下一次查询的 `interval` 秒数；成功包含 `authenticated`、`username`、`name` 并设置登录 Cookie。客户端按间隔调度，服务器同时限制查询频率和并发。拒绝、过期及无效尝试返回错误。

`POST /api/auth/device/cancel` 取消当前浏览器拥有的尝试。客户端离开账号步骤、重试或退出时应取消旧尝试，并忽略旧请求的响应。

登录 Cookie 使用随机会话标识，服务器负责映射到用户；退出立即撤销映射。当前映射保存在服务器内存中，重启 Web 服务后需要重新登录，用户令牌与引导完成记录继续保留。

`GET /api/auth/me` 返回账号信息及 `credentials_valid`，区分账号会话与 AI 凭据可用性。临近过期时尝试用已保存的 refresh token 刷新；无可用凭据时引导重新登录。OOBE 完成标记由终端或浏览器分别保存，网关 API 的访问权限继续由服务端认证决定。

设备配对、凭据撤销与 TOTP/2FA 仍未交付；不得据此声称本机 API 或任何远程暴露已经安全。

## 工作台 API（前端接入协议）

以下新增接口都经过网关认证。网关模式必须带 `Authorization: Bearer <token>`；本地模式沿用现有 PassPort Cookie（未登录时是本地操作权限，不是远程多租户）。带 `Origin` 的 API/WS 请求必须与 HTTP Host 同源；不再允许跨源 CORS。成功返回 JSON；失败沿用纯文本错误：401 未认证，403 越权/越界，400 参数、运行状态或 Runtime 错误，Axum JSON 解码错误为 422。

所有 `:id` 接口校验会话归属和工作区：工作区必须是启动 `blora web` 指定目录本身或其子目录，解析真实路径后仍必须在该边界内。网关用户不能访问无归属或其他用户的会话。搜索、任务、审批、产物列表过滤不可访问会话；取消、SSE、派生、归档、恢复、导出、压缩及 WS 操作同样检查归属。派生会话继承当前用户归属。网关 `/api/usage` 必须指定 `?session=...`；全局任务 pump 仅本地模式可调用。

### 内核与会话

- `GET /api/harnesses` → `{harnesses:[{id,name,installed,native,provider_selection,imagine,permissions,authentication}]}`。`permissions` 是可请求的 canonical identifier 数组；外部认证为 `external-cli`，模型/配置/认证属于外部 CLI。
- `GET /api/sessions` 默认仅返回 root sessions；显式 `?include_children=true` 时才含 child。列表项的 `parent_session_id` 仅存在于 child。
- `GET /api/sessions/:id/agents` 返回直接 child 的安全元数据；支持 `status=queued|running|completed|failed|cancelled|interrupted` 与 `include_descendants=true`。控制端点 `/api/agents/:id/steer|cancel|resume` 都经 parent-session ownership 校验。cancel 的 `requested` 与 `already_requested` 只表示请求登记，等待 canonical 终态确认。
- `GET /api/sessions/:id/agent-activity` 提供 session 与 Agent descendants 的 user-visible 生命周期摘要。分页 cursor 由 `next_after` 返回的 `session_id`、`sequence`、`timestamp` 组成，下一页须同时提交 `after_session_id`、`after_sequence`、`after_timestamp`。

`GET /api/mcp/servers?session=...` 会按 `BLORA_MCP_CONFIG`、workspace、user 配置优先级返回 server 状态和工具数。读取 status 会惰性连接已启用服务并可能启动 stdio 子进程。解析失败、文件不可读或不安全 symlink 路径以不包含原始配置片段、凭据和本机路径的错误类别返回。
`GET /api/mcp/metrics?session=...` 返回当前 workspace manager 的内存聚合指标。`mcp` 包含 calls、failures、tool_result_failures、rpc_failures、transport_failures、duration_total_ms、sse_reconnects（GET SSE 请求次数）、sse_messages（收到的 JSON-RPC 消息数）、sse_dropped_messages（客户端有界缓冲区满或关闭时丢弃数）、sse_session_expirations、sse_transport_failures、sse_invalid_messages 和 sse_oversized_messages。`agent_messages` 包含 queued、delivered、pending、failed、delivery_latency_total_ms 与 delivery_latency_samples，耗时从消息 created_at 到 consumed_at 计算。指标不包含正文或凭据。需要认证的 daemon 要求传入当前用户拥有的 session。
- `POST /api/agents/:id/steer` 返回 `queued: true` 和字符串 `message_id`。已请求取消或已结束的子代理返回 HTTP 409。执行结束前未被读取的插话不会进入下一次恢复的执行。
- `POST /api/agents/:id/cancel` 返回 `agent_id`、`outcome` 和 `owner_online`。后者表示登记请求时记录的执行进程通过了存活检测，终态子代理返回 `false`。执行进程离线时，请求仍可写入持久存储。
- `POST /api/agents/:id/resume` 返回 `agent_id`、`resumed: true` 和子会话的 `run_id`。父会话的 `subagent.resumed` 事件以 `child_run_id` 记录相同标识。历史事件可省略该字段。子代理控制接口用 404 表示 ID 不存在、403 表示无权限、409 表示状态或工作区冲突、429 表示并发额度耗尽、503 表示 daemon 正在停机、500 表示持久化故障。
- `POST /api/agents/:id/follow-up` 接受与 resume 相同的 prompt/provider/model 请求，以及可选的稳定 `request_key`。请求键按 owner session 唯一，首个请求原子创建 durable task、设置 Agent running 并写入 `agent.follow_up_task_created` 与 `subagent.resumed` canonical events。task 完成、失败、取消或恢复为 interrupted 时，以 `agent.follow_up_task_completed` 记录独立终态，并与 task ledger 更新、Agent/team terminal projection 同事务提交。响应包含 `task_id`、`run_id`、`follow_up: true` 和 ledger 查询得到的 `task_status`（`running|completed|failed|cancelled|interrupted`）。相同键与相同 prompt 重放返回既有引用及当前 task 状态，不同 prompt 或不同 Agent 复用该键返回 409。未传请求键时服务端生成键，客户端重试应显式复用同一个键。该操作仅对终态 Agent 建立新 run，复用 child session、原角色权限和默认预算，并执行 owner、run admission 和 bypass 确认校验。`task_status` 是响应时的快照，可通过 owner-scoped agent activity endpoint 跟踪后续终态事件。
- `POST /api/agents/:id/messages` 接受 `{message, message_id, sender_session_id?, kind?, correlation_id?, delivery?}`。`kind` 支持 `text|task|task_result|approval_request|approval_response|shutdown_request|shutdown_response|status`，缺省为 `text`。`correlation_id` 用于关联请求和响应。`delivery` 为 `queue|wake`，缺省为 `queue`。`message_id` 为 1–256 字节的发送方幂等键，`message` 为 1–20,000 个字符。发送会话必须是目标 Agent 的 parent session、同 parent 的运行中 sibling Agent，或与目标共享已派发 team 的运行中 Agent。HTTP 调用者必须有权访问目标 parent session，指定的 `sender_session_id` 也必须可访问并满足 Runtime 的关系校验。响应包含 `{agent_id, message}`，同一发送方、目标和 key 的重试返回同一消息；相同 key 携带不同内容会冲突。`queue` 仅接受运行中的目标，`wake` 可请求唤醒空闲或失败目标。
- `GET /api/agents/:id/messages` 支持 `status=pending|delivered|read|rejected|failed`、非负 `after` 和 `limit=1..100`，默认 50，响应为 `{agent_id, messages, next_after, has_more}`。结果会按调用者可访问的关联会话收窄，包括 parent/child、同 parent 的 Agent 会话，以及双方共享 team 的消息。使用 `next_after` 作为下一页的 `after`。消息在接收 Agent 的 turn 边界成为 canonical `user.input` 并标记 delivered。
- `POST /api/agents/:id/messages/:message_id/read` 为已投递消息写入 `agent.message.read` 回执，同一消息重复提交不会重复产生事件。
- `POST /api/teams/:id/messages` 接受 `{sender_session_id, message, message_id, kind?, correlation_id?, delivery?}`，要求发送会话属于 team workspace 的 leader session。响应 `recipients` 按 Agent 返回每个接收人的接受状态、消息 ID 或拒绝原因。
- `POST /api/sessions/:id/harness`，请求 `{harness:"blora|claude-code|codex|grok-build|hermes-agent|openclaw|opencode|qwen-code|deepseek-harness"}` → 完整 SessionJson。运行中或 CLI 未安装拒绝。
- `POST /api/sessions/:id/routing`，请求 `{provider:"供应商ID",model:"模型ID"}` → SessionJson。model 可省略默认空字符串；运行中及外部内核会话拒绝。
- SessionJson 提供 `run_status`（string/null）、`harness`、`provider`（string/null）、`model`（string/null）、`external_model`（string/null）、`external_sessions`（`[{harness,external_session_id}]`）。daemon mode 另在当前 session 有 interrupted request 时提供可选 `interrupted_request_id` 与 `recovery_replacement_request_id`，供只读核对和 viewer 重启恢复已审计的 replacement ID；不存在时省略。外部内核实际模型以 `external_model` 为准，不能把原生 model 显示为实际模型。普通 Web 的 `run_status` 来自 `projection.runs.last().status`；daemon mode 对应 ledger RunRecord 的 interrupted 状态覆盖为 `interrupted`，在 request 登记与 `run.created` 间崩溃、无 RunId 时也会按最新 ledger 状态显示 interrupted。值为 `queued|running|waiting_approval|waiting_input|waiting_task|compacting|paused|completed|failed|cancelled|interrupted`；completed/failed/cancelled 是 canonical terminal run states，interrupted 表示结果未知且不代表仍有活动 run。
- `POST /api/sessions/:id/run` 实际调用 `Runtime::run_foreground`，按会话内核执行；外部 CLI 不走原生 provider factory。既有请求字段保持兼容，新增 `confirmed:boolean`。显式请求 `auto_approve:true` 或 `permission_mode:"bypassPermissions"`（含 yolo 别名）必须同时 `confirmed:true`。同一会话并发 run 拒绝，异常结束释放运行标记。
- `POST /api/sessions` 的 `workspace` 可为根目录内绝对路径或相对根目录的路径；默认 `.`；必须是存在的目录。项目切换通过创建/选择相应 workspace 的会话完成，不修改历史会话路径。

### 供应商

- `GET /api/providers` → `{providers:[...]}`。首项 PassPort 为 `{id:"blora",name:"Bloret PassPort",available:boolean,models:[{id,name}]}`；保存项为 `{id,name,base_url,format,models:[{id,name}],has_api_key:boolean}`，不含 api_key。
- `GET /api/providers/catalog` → `{providers:[{id,name,api,env,npm,models:[{id,name}]}]}`，复用 models.dev catalog/cache；网络失败返回 400，不伪造空成功。
- `GET /api/providers/:provider/models` → `{models:[{id,name}]}`。优先已保存模型，随后 catalog；PassPort 为内置模型。不会使用密钥对任意 URL 发起浏览器指定的探测请求。
- `POST /api/providers`，请求 `{id,name,api_key,base_url,format,models:[{id,name}]}`。format 为 `openai|anthropic|gemini|responses`；models 可省略。响应 `{provider:{id,name,base_url,format,models,has_api_key}}`。ID 只允许 ASCII 字母/数字/`-`/`_`，长度 1–100，不允许覆盖 blora；name/key 非空，key 最大 16384 字节。base_url 必须 HTTPS 且不能含凭据、query、fragment 或反斜杠。复用 CLI SavedProvider 存储格式，通过唯一临时文件、0600 权限（Unix）、fsync 和原子 rename 保存，不返回/记录 key。由于 CLI 供应商文件是进程用户全局配置，**网关模式禁止新增/覆盖供应商（403）**，防止一个远程用户修改其他用户的全局路由。

### 目录与项目

`GET /api/directories?path=.` 与 `GET /api/projects?path=.` 同协议：
`{root:"绝对根目录",path:"当前绝对目录",parent:"父目录或null",directories:[{name,path,project:boolean}],files:[{name,path,size}]}`。
files 为当前目录下普通文件列表（name 文件名、path 绝对路径、size 字节数），按 name 排序；目录和文件只返回真实路径在根内的项目；不返回外部符号链接目标。`project` 表示存在 `.git` 标记；目录浏览不会自动切换会话。拒绝 `..`、不存在路径、根外绝对路径。

### 会话工作区文件

`GET /api/workspace?session=:id` 和 `GET /api/workspace/file?session=:id&path=相对路径` 在读取前调用 ensure_session 和 session_workspace，以选定会话 workspace 为边界，不再固定读取服务启动目录。snapshot 为 `{path,files,git_status,git_diff,git_log,git_branch,entries}`；file 为 `{path,contents,revision}`，其中 revision 是文件内容的 SHA-256，用于后续并发写入检查。本地模式省略 session 仍读取启动根目录；网关模式省略 session 返回 400。越权会话返回 403；文件相对路径经 Runtime 边界检查。

`PUT /api/workspace/file` 请求 `{session,path,contents,expected_revision}`，session 是必需字段。path 必须是相对 session workspace 的正常路径组件，禁止父目录、绝对路径、符号链接目标和 `.git`；已有目标只允许普通文件。expected_revision 必须等于此前 GET 返回的 SHA-256；创建新文件时使用 `"absent"`。不匹配返回 409，文件未写入。contents 限 2 MiB，服务端写入同目录 0600 唯一临时文件、fsync 后原子 rename；session 运行中拒绝写入。同一 daemon 进程中的此类写入串行执行；revision 不匹配检查可侦测先前完成的外部修改，但不构成跨进程锁，也不阻止在检查后与 rename 前发生的外部写入。

`GET /api/workspace/list?path=相对路径&session=:id` 只列出这一层目录，供提问对话框里的文件夹和文件选择器使用。`path` 为空时按 `.` 处理。响应 `{path, entries}`。目录名以 `/` 结尾。拒绝绝对路径、`..` 和越出工作区的路径。

`GET /api/sessions/:id/tui/editor-workspace` 与 `PUT` 仅通过 bearer-authenticated session 路由读取/保存该 session 的右栏编辑器位置元数据；存储 key 由 session ID 命名，不接受任意 workspace key。PUT body 为 `{state}`；state 必须为 version 1 JSON，≤128 KiB，最多 64 个文档，active/document 路径都必须是相对路径且不含 `..` 或 `.git`。此元数据不保存未写盘草稿或 undo history；本地 `RightPanel` 目前尚未接入这些 endpoint。

### Git

所有 Git 接口以会话 workspace 为上下文，复用 Runtime，序列化服务器内 Git 操作。必须是允许范围内独立 Git 仓库；拒绝根外父仓库、根外 `.git` 符号链接和 `.git` 文件形式的 linked worktree/submodule（避免访问范围外 Git 管理目录）。

| 方法/路径 | 请求 | 返回 |
|---|---|---|
| GET `/api/sessions/:id/git/status` | 无 | `{branch,added,removed,ahead,behind,stashes,clean}` |
| GET `/api/sessions/:id/git/files` | 无 | `{status:"Git status 原始文本",numstat:"原始文本",files:[{path,old_path,status}]}` |
| GET `/api/sessions/:id/git/diff` | 可选 `?file=相对文件路径` | `{diff:"完整 Runtime 差异文本"}` |
| GET `/api/sessions/:id/git/log` | 无 | `{log:"Runtime Git graph/log 原始文本"}` |
| POST `/api/sessions/:id/git/message` | `{provider?:string,model?:string}` | `{message:"生成的提交主题"}` |
| POST `/api/sessions/:id/git/commit` | `{confirmed:true,message:"主题",files:["相对文件路径"]}` | `{output:"Git 完整输出"}` |
| POST `/api/sessions/:id/git/sync` | `{confirmed:true,direction:"pull|push"}` | `{output:"Git 完整输出"}` |

files 使用 Git porcelain v1 `-z --untracked-files=all` 零字节解析，不从人类可读 status 中切割或解析 quoted path。结构化 `path` 是相对会话 workspace 的目标路径；rename/copy 的 `old_path` 是原路径，否则 null；`status` 为两个原始 XY 状态字符（包含空格，如 `"R "`、`" M"`、`"??"`）。中文、空格、引号、换行保留原值；非 UTF-8 文件名返回 400，不有损转码。子目录工作区会去掉仓库根前缀，跨出该工作区的 rename 返回 403。提交重命名时前端应同时选择 path 与 old_path。

message/commit/sync 在会话运行中拒绝。提交必须非空主题和非空文件列表；路径逐项拒绝绝对路径、`.`、`..`、NUL 及 `.git` 组件；Git 使用 literal pathspec 与 `--only`，未选文件不会加入本次提交。生成主题默认使用会话 provider/model，可携带当前用户有效 PassPort token；没有可用真实模型返回错误。同步必须有 upstream；pull 要求干净工作区且使用 `--ff-only`；push 仅推当前 HEAD 到 upstream，不强推。交互 client 应先显示并要求用户选择 push/pull，再单独要求明确确认；取消/未确认不得发送请求。Runtime 错误输出在 400 纯文本 body 中。

### 记忆、上下文、检查点和扩展

- `GET /api/sessions/:id/memory` → `{memories:[{key,value,updated_at}]}`，按会话 workspace 读取 Runtime 记忆。
- `POST /api/sessions/:id/memory`：`{action:"remember",key,value}` → `{saved:true}`；`{action:"forget",key}` → `{forgotten:boolean}`。key 非空、最多 512 字节，value 最多 65536 字节；运行中拒绝。
- `POST /api/sessions/:id/checkpoint`：`{note?:string}` → SessionJson；默认 note 为 manual，复用 canonical checkpoint event，运行中拒绝。
- `GET /api/sessions/:id/context` → `{session_id,workspace_path,last_sequence,input_tokens,output_tokens,permission_mode,harness,provider,model,external_model,transcript,plan,plan_note}`。transcript 为 Runtime 原始 TranscriptItem 序列（包含完整工具记录），而非主会话接口的摘要文本；可用于上下文/搜索/工具详情。
- `GET /api/sessions/:id/extensions` → `{tools:[{name,description,parameters,read_only}],plugins:[{name,description,parameters}],skills:["文件名.md"],mcp_configured:boolean,hooks_configured:boolean}`。tools 为 `ToolRegistry::specs_for(session.mode)` 的真实内置工具目录，Imagine 仅提供 generate_image，其他模式不提供该工具；插件复用 Runtime 加载；不暴露可包含凭据的 command/MCP/Hook 环境值。skills 对齐 CLI 的 `.blora/skills/*.md` 列表。
- `GET /api/sessions/:id/diagnostics` → `{workspace_path,harness,provider,model,external_model,permission_mode,exec,worktree,network,pty,mcp_configured,hooks_configured,gateway}`。诊断不运行 shell，不返回密钥或完整 MCP/Hook 命令。
- 原有 `POST /api/tasks` 新增 `confirmed`；请求 `auto_approve:true` 时必须 `confirmed:true`，独立于会话权限。delay_seconds 验证转换和时间范围，溢出返回 400。

### 会话操作与工具详情

`POST /api/sessions/:id/actions` 请求 `{action:"distill|uninstall|init|users",name?:string,confirmed:true}`。所有动作要求 confirmed:true 和会话访问权限；distill/uninstall/init 为写操作，运行中返回 400。网关模式允许已授权会话的 distill，禁止 uninstall/init/users（403）。

| action | 参数 | 成功返回 |
|---|---|---|
| distill | 无 | `{action:"distill",stored:number,path:"绝对 memory.md 路径"}` |
| uninstall | `name` 必填，1–100 个 ASCII 字母/数字/`-`/`_` | `{action:"uninstall",name,uninstalled:true}`（插件不存在也成功） |
| init | 无 | `{action:"init",path:"绝对 rules.md 路径",created:boolean}`（已存在不覆盖，created:false） |
| users | 无 | `{action:"users",users:[{id,name,created_at}]}` |

写入/卸载前逐组件检查 `.blora/memory.md`、`.blora/plugins/:name.json`、`.blora/rules.md`，拒绝符号链接（包括悬空链接）和越界路径；distill 验证后复用 Runtime，init 使用 CLI 同样的规则初始内容并 create_new 防止覆盖。users 只投影 id/name/created_at，不返回 token/hash、PassPort token、refresh token、邮箱或其他认证字段。

`GET /api/sessions/:id/tool-details` → `{session_id,tools:[TranscriptItem::Tool]}`。tools 按原 transcript 顺序保留完整字段（Serde 默认外部标记格式 `{Tool:{name,status,event_id,arguments,output,call_id}}`，与 context transcript 的 Tool 项完全一致），未有工具时为空数组，不折叠、不截断。不执行任何工具；鉴权/会话/workspace 规则与 context 一致。

静态资源 `/dialogs.js`、`/workbench.js`、`/commands.js` 使用 Rust `include_str!` 嵌入，与原有 app.js 同样返回 JavaScript MIME。

### 当前边界

主要 API 已实现。已提供安全记忆 distill、插件卸载、规则初始化和用户安全列表；尚未新增会话级插件安装、MCP 工具动态枚举/Hook 执行 API。扩展接口提供按 mode 的内置工具、安全插件/技能清单与配置状态。既有 Marketplace 读取保持不变；全局插件安装在网关模式禁止，防止远程用户修改共享配置。外部 CLI 登录、真实模型调用、真实远端同步需单独实测；浏览器 UI 验收由前端任务负责。

### 共享工作区部署边界

网关身份校验隔离会话记录。一个服务实例的工作区是所有获授权用户共享的文件根目录，允许这些用户创建根内项目会话并操作文件和 Git；此部署用于受信任的同项目协作。需要文件系统级用户隔离时，请为每个用户运行独立服务实例并配置独立工作区及凭据。该网关不提供多租户文件系统隔离。

Git message 请求必须提供非空 `files`，生成仅读取所选文件的完整差异；未选文件不会进入模型请求。
