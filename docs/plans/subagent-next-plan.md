# Blora Subagent 下一阶段计划

- 状态：P0/P1/P2 基础链路已联调。桌面与移动端浏览器专项、Unix 窄屏 TUI 通过；Windows 前台与后台 Job Object 进程树测试已加入平台 CI，交叉编译通过，待 Windows runner 实测。Worktree、durable worker 和 team orchestration 分别立项。
- 研究报告：`docs/research/subagent-landscape.html`
- 研究日期：2026-12-01
- 基线：当前工作树（存在预先未提交改动）；下列代码现状须在实际开工前对目标分支复核。

## 0. 已有能力（不重复做）

当前实现已经有独立 child session 与 parent lineage、canonical `subagent.*` 事件、内置/自定义角色、只读角色权限、depth=2、每个父会话直接 child 上限 3、同步 delegate、后台 spawn、list/wait/steer/cancel/resume、owner PID 与 stale reconciliation、跨进程 cancel request、父事件/终态事务写入、可取消 shell/PTY、父侧进度/摘要、session root filtering、服务端/API/CLI/TUI/Web 控制入口。逐项见研究报告和现行 `crates/blora-runtime/src/agents.rs`、`agents/lifecycle.rs`、`agents/roles.rs`。

## 1. 先裁决产品契约（不改代码）

### 1.1 已裁决契约

- 后台 child 在父 run 正常完成后继续运行。父 run 取消通过 child token 向下传播。
- 单 child cancel 只登记/传递取消请求，终态以 canonical event 为准；daemon shutdown 取消其执行的 child。
- owner crash 后按当前 child run 的 canonical 终态恢复。缺少终态事件的运行收敛为 `interrupted`。
- 同步、后台、嵌套和 resume 共用 parent-local 与 Runtime/Store-global admission。默认 global cap 为 8，每 parent cap 为 3。
- 同一 SQLite Store 中，同一工作区最多运行一个可写子代理。只读子代理可以并行，嵌套写入冲突直接拒绝。TUI、Web 和结果输出会标明工作区共享。
- role tool allowlist、nested delegation 与细粒度 token/tool-time budget 放到 P1。
- crash 后不自动把 child 当作 durable job 重放。保留 interrupted 收敛；durable worker 需单独 ADR。
- team/mailbox/task graph 不进入基础 subagent 范围。

1. 并发额度：建议先增加 Runtime 级总活跃额度，保留每父会话额度；明确同步/后台、嵌套是否共用额度。
2. 生命周期：明确父 run 完成、父 run cancel、用户 cancel、服务 shutdown、owner crash 时 child 的不同结果；特别定义后台 child 是否脱离父 run继续运行。
3. 能力模型：角色是否支持硬性 tool allowlist/denylist、递归 delegation 能力、最大 turn/token/tool-time budget；prompt 不作为安全边界。
4. 写隔离：短期推荐共享 workspace 的 code agent 默认串行/明确警告；worktree 作为 opt-in 后续能力。
5. 恢复：保留 crash 后 interrupted 的当前语义，还是将 child 作为 durable job 恢复。若选择恢复，明确 at-least-once 与工具副作用不能 exactly-once。
6. Team：只有出现多轮双向协作需求时，才定义 mailbox/task graph；基础 subagent 不扩张为 team 系统。

## 2. P0 — 核验生命周期与额度边界

### 2.1 全局并发闸门

- 调研现有 `try_insert_running_agent` 的事务边界和活跃数统计。
- 增加可配置的 Runtime/Store 级总量上限，并保留 parent-local 上限；使用原子 admission，拒绝路径必须对 child session 做 canonical archive/cleanup。
- 设计启动失败回滚：child session 创建后、agent row 插入后、spawn event 后、thread 启动后分别故障注入；不遗留 running agent 或不可见 child session。
- 测试：多个 parent 同时 delegate，超过全局额度时只允许额度内成功；并发竞争不超卖；depth=2 计算额度符合定义。

### 2.2 终态与取消状态机

- 已实现的状态转换为 `running → completed | failed | cancelled | interrupted`。准入成功即为 `running`。`subagent.resumed` 将终态重新置为 `running`，事件序号界定新一轮执行。
- 审计 `finish_subagent`、`cancel_subagent`、`reconcile_stale_agents` 的 CAS/事务行为，确认不会由晚到的 completion 覆盖 cancel，或重复发终态事件。
- 对 spawn panic、DB 写失败、owner 退出、父取消与 child 完成同时发生做故障注入测试；验证事件与 `agents` 查询副本重放一致。
- 现有历史记录提及 `finish_agent_with_event`，开工时复核实际 storage 实现与所有分支是否统一使用。

### 2.3 平台取消验收

- 保留已实现 PTY/前台 shell cancellation；POSIX 使用独立进程组，Windows 使用 Job Object 清理 shell 与 PTY 后代。前台、后台测试覆盖输出管道及句柄清理。
- 明确 Ctrl-C、单 child cancel、父 run cancel、daemon shutdown 的作用域；跨进程 cancel 的 API 返回值要表达“请求已登记”而非“执行已停止”。

## 3. P1 — 角色能力与资源成本

### 3.1 可验证的 role/tool policy

- 盘点 tool registry 是否允许按 role 限定工具；若当前只依赖 `read_only` / permission mode，则实现 role policy 到 dispatch preflight 的硬约束。
- 自定义角色 frontmatter 若扩充，使用 schema 验证：工具 allowlist、nested delegation、max turns、最大输入/输出预算；未知字段的兼容策略需明确。
- 子 agent 工具集应去除危险/递归工具，拒绝必须产生清晰 tool result，不靠模型 prompt 提醒。
- 测试越权工具、未知工具、角色继承与只读角色对所有执行路径（普通调用、批次、后台、resume）一致。

### 3.2 并发写冲突处理

- 默认不自动给每个 child 建 worktree；先增加 UI/结果中清晰展示共享工作区事实，并对多个可写 child 做 admission 限制。
- 后续若需要并行改代码，独立设计 worktree lifecycle：创建、传递 diff/branch、父侧审阅/合并、冲突、取消清理、用户保留改动；优先新增 crate，不膨胀 `blora-runtime`。

### 3.3 父侧摘要预算

- 为子代理最终摘要设置可配置字节/token ceiling；保留头/尾、明确截断与 child session 引用，全文留 child transcript。
- 对摘要做敏感信息处理与结构约束（结果、证据、文件改动、未决问题）；不要只存最后一条 assistant 消息而丢用量或重要交付。
- 测试极长 summary、多语言字符、敏感字段策略、父上下文预算下多个 child summary 总量。

## 4. P2 — 后台执行协议与可观测性

- 将后台状态/通知当协议审计：spawn 返回 agent/session ID；事件包括 queued/running/progress/terminal；父会话是否有“新结果待读”状态与 acknowledgement。
- 避免轮询式 wait 作为模型主要模式；可保留人类 CLI wait，模型侧用事件唤醒或下一 turn 注入 pending summaries。
- 明确后台 child 是否允许父 run 结束后继续、root session 关闭/切换后的展示与取消方式。
- 指标：spawn latency、运行时长、深度、拒绝原因、取消耗时、恢复数、摘要截断量；不记录完整 prompt/secret。
- 更新 `docs/architecture/agent-loop.md`、权限/协议/CLI/TUI/Web 文档，保证 API/UI 行为一致。

## 5. P3 — 可选的 team / durable worker 方向（单独立项）

仅当产品明确需要多轮双向协作时启动：定义 team id、成员/父子图、mailbox、消息 ack/去重、任务分派与认领、wait semantics、interrupt、权限边界、循环/预算控制、重启恢复和审计事件。评估新 crate（例如 `blora-agents` 或 `blora-orchestration`），不要把 IO/provider 定义放进 `blora-types`，不要复制 Claude/Codex harness。

若要求 child 在 daemon 重启后继续执行，先写 ADR 比较：当前 interrupted-on-crash、同机 durable queue、独立 worker process。明确工具副作用的至少一次执行语义以及幂等/补偿机制，然后再实现。

## 6. 验证矩阵与验收

最终复验（2026-12-04）：Runtime `146`、Server `72`、Storage `39 + store contract 2`、Session `16`、Exec `46`、TUI 库与集成测试通过，Agents 面板定向回归 `16` 项通过。子代理 Web 测试 `16/16`、Web 状态测试 `3/3` 通过；Chromium 在隔离的本地 Web 服务上完成 `1440x900` 与 `390x844` 两种尺寸的委派、子会话导航与刷新恢复、SSE 断线重连去重、403 后恢复、插话和取消终态验收。Unix 上全部 `8` 个 ignored daemon PTY 测试通过，包括子代理导航、403 锁定与授权恢复、自启动、恢复核对和兼容 viewer。`cargo check --locked --workspace --all-targets`、`cargo fmt --all -- --check` 与 `git diff --check` 通过。Windows Job Object 实现与 `x86_64-pc-windows-gnu` 交叉检查通过，仍待 Windows runner 实机执行。

- 本地通过 Runtime、SQLite、Session replay、服务端、Exec、daemon 集成、Unix 窄屏 PTY 和 Web 状态回归，以及 workspace 全目标编译检查。
- Chromium 1440×900 和 390×844 通过委派完成、共享工作区提示、子会话刷新与返回、默认会话过滤、恢复及其 canonical event 顺序。真实 SSE 请求被断开后，两种尺寸均完成快照刷新、带 cursor 重连及卡片去重。跨用户 API 测试覆盖会话和子代理列表读取，以及 steer、cancel、resume。
- 浏览器专项：启动 mock Web 服务后运行 `BLORA_TEST_URL=http://127.0.0.1:18787 node scripts/web-agents-browser-test.cjs`。需要可解析的 `playwright` 和 Chromium，可用 `CHROME_BIN` 指定路径。验证运行中控制时，将 `scripts/fixtures/subagent-test-hook.sh` 安装为可执行的 `$BLORA_HOOKS_DIR/user-prompt-submit`，并向 Web 服务和测试脚本传入相同的空目录 `BLORA_TEST_AGENT_GATE`。仓库中的 fixture 保留普通源文件权限，安装时显式执行 `chmod +x`，避免 Git 工作树权限差异影响测试。
- TUI 专项：构建 CLI 后运行 `cargo test -p blora-tui --test daemon_attach_pty main_daemon_tui_navigates_subagent_sessions -- --ignored --exact`。覆盖窄屏 Agents、父子导航、键盘恢复、运行中插话和取消。断开 TUI 到 daemon 的连接后，由另一客户端恢复子代理，确认终态在断线期间提交，并验证原 TUI 重连后显示新终态。
- 停机回归覆盖阻塞 provider、超时后保持 running 和工作线程退出后重试。SQLite 故障注入覆盖 spawn、resume 与终态事件写入，另有两连接并发写入及 v21 schema 迁移回归。
- Unix 进程回归覆盖 shell 主进程退出后仍持有管道的后代取消及超时。Windows 前台取消与后台 kill 测试均验证 Job Object 关闭整棵进程树，测试代码通过 `x86_64-pc-windows-gnu` 交叉检查，仍待 Windows runner 实测。
- 新增回归覆盖子会话创建事务回滚、后台线程启动失败与重试，以及父侧交接报告中的已知凭据脱敏。子代理的 token 配置按每个主要模型请求计。
- 两种 Chromium 尺寸和窄屏 TUI 都验证了插话进入子会话 transcript，以及取消请求发出后 UI 收到执行终态。Windows 原生 Job Object 进程树测试仍待 runner 验收。
- SQLite v22 新增 `agents.workspace_read_only`。从没有该字段的旧库升级时，历史 `running` 行按可写保留，避免因缺少新元数据被误判为只读；v21 历史行升级回归固定该兼容契约。v23 将子代理插话与会话级输入分别登记。只有运行中且尚未请求取消的子代理接受插话，终态提交时清理该轮未消费的插话。跨连接回归覆盖取消、恢复及保留会话级输入。
- 父侧待读摘要的确认与 canonical `user.input` 同事务提交。故障注入覆盖写入失败后重试，双连接回归覆盖同一版本只确认一次。恢复返回真实 child run ID，崩溃恢复通过该 ID 查找对应子会话的终态。
- 存储：并发 admission、事务终态事件、replay 投影、旧 schema migration、跨连接取消。
- Runtime：sync/background/nested、角色能力过滤、父/子取消竞态、resume、stale recovery、hook/approval 路由。
- Exec：shell/PTY 子进程取消与 Windows/Unix 平台覆盖。
- API/UI：root sessions 默认过滤、child 可直达、progress/terminal 顺序、pending summary、跨用户隔离。
- 回归：针对改动 crate 先运行单测/集成，再按批准窗口扩到 workspace；只接受本任务相关失败归因，不掩盖已有基线问题。
- DoD：协议有文档；每个状态转换都有测试；event replay 与控制表一致；资源限制并发安全；取消/重启行为对用户可解释；未改变 canonical events 为真相原则。

## 7. 推荐顺序

1. 产品裁决与当前分支复核（不改代码）。
2. P0 生命周期/额度测试与必要修复。
3. P1 role capability hardening + 摘要预算。
4. P2 后台协议/可观测性。
5. worktree、durable worker、team orchestration 分别立项，避免一次性合并。

## 8. TUI 交互设计（明确界面与操作）

### 8.1 产品目标与信息架构

TUI 不另建一套 agent 生命周期；围绕当前父会话展示“子代理活动区”，同时保留命令行可访问性。建议右侧面板增加 `Agents` section（与 Tasks/Files/Terminal 并列），聊天区保留简短事件行；窄终端下活动区可折叠，状态栏显示 `agents: running/total`。

列表只显示当前会话的直接 children；若存在孙代理，用缩进树或 `parent role → child role` 路径表示，默认折叠后代。每行固定信息：角色/描述、状态、运行时长、当前阶段或最近 progress、turn/token（已有数据时）、摘要首行、agent ID 短码。终态保留在本次会话视图中，可切换“运行中/全部”。

### 8.2 键盘操作

- `Agents` 面板：上下选中，Enter 打开 child session；`s` steer（输入一条消息，发送前确认目标）；`x` cancel（确认，展示“取消请求已发出”，不谎报已停止）；`r` resume（仅支持状态显示为可恢复的终态）；`y` 展开摘要；`g` 跳转到 child transcript；Esc 返回父会话。
- slash 命令 `/agents [all]` 打开可交互列表，而非只输出纯文本；保留 `/steer-agent`、`/cancel-agent`、`/resume-agent` 作为快捷/脚本接口。
- 打开 child session 时顶部显示 parent breadcrumb 与 agent role；child 内不能误将 `/agents` 当作当前 child 的直属集群以外资源；提供 `parent` 快捷返回。
- cancel/resume/steer 的网络/API 错误要在面板内显示并允许重试；完成、失败、中断必须有不同标签和可读原因。

### 8.3 数据与事件

- 本地 Runtime TUI 直接读取 runtime/store facade，不让 view 直接查 SQLite。
- daemon attach TUI 使用 `DaemonClient` DTO/API，不提供第二个绕过认证/授权的通道。
- 父会话 SSE 收到 `subagent.spawned/resumed/message/completed/failed` 后更新列表；重连先以 session snapshot 补齐，再用 event sequence 去重，避免重复插入或状态倒退。
- reducer 以 canonical event 推进 transient activity；snapshot 的 `subagents[]` 用于初始化和恢复。事件迟到/乱序时不可把 terminal 状态回滚为 running。
- TUI 侧不将 child 的完整 transcript 拼进父 transcript；只显示 progress 和最终摘要，完整内容通过打开 child session 查看。

### 8.4 TUI 验收

- 单测覆盖 empty/running/completed/failed/cancelled/interrupted 状态、窄宽折叠、摘要展开、旧 snapshot + 新事件去重。
- 输入操作测试覆盖 steer/cancel 确认、失败重试、resume 仅终态、跳转 child/返回 parent。
- daemon attach 验证 API 权限失败时无本地绕过，重连后列表与数据库投影一致。
- 不以颜色作为唯一状态提示；所有状态有文字标签及键盘帮助。

## 9. Web 交互设计

### 9.1 会话内 Agent Activity panel

将当前 `#subagents` 简单 div 升级为会话内可折叠的 `Agents` 活动面板，位于 transcript 与 composer 之间或侧栏（移动端置于 transcript 下方折叠）。每个 child card 展示角色、描述、状态、运行耗时、progress、摘要、child session link；运行中显示 steer/cancel，终态显示 resume（若可用）/打开 child。显示 direct-child 数量和额度（例如 `2 running · cap 3`），达到限额时给出解释。

steer 改为应用内 dialog/composer，而非 `window.prompt`；cancel 使用明确确认框；API 返回 `cancel_requested` 时显示“已请求取消，等待执行进程确认”，实际 terminal event 到达后再显示“已取消”。按钮必须有 loading/disabled 状态、错误 toast 与重复请求防护。

### 9.2 实时与路由

- session JSON 提供 child metadata；SSE 的 canonical subagent events 是活动变化主通道，Web 不自行猜状态或用高频 polling。
- 切换父/子路由时订阅目标 session stream；child 页面展示 breadcrumb `父会话 / role` 和返回父会话链接。
- 页面 refresh/reconnect 后先 fetch snapshot，再按 sequence 接 SSE；terminal 事件不可被旧 snapshot 覆盖。
- 浏览器默认 session list 继续隐藏 child，提供“查看子会话”显式筛选；从 Agent card 可直接打开，Deep link 可恢复到 child。
- 未授权用户看不到 session 的 child/summary/controls；每个动作 API 都重新验证 parent-session ownership，不依赖前端隐藏按钮。

### 9.3 访问性与响应式

- `aria-live=polite` 只播报 spawn/terminal 等重要变化，不逐 token/高频 progress 播报。
- 卡片状态文本与颜色双编码；按钮有明确 aria-label；键盘可聚焦、移动端触控目标足够大。
- 长 summary 折叠并安全渲染为 text；不将 agent 输出拼入 HTML。
- 多子代理事件合并/节流 UI 重绘，但不能丢终态；progress 文本沿用服务端长度上限。

### 9.4 Web 验收

- DOM/命令测试覆盖卡片状态更新、授权失败、空列表、超长摘要、取消请求与真实取消分开、打开 child。
- SSE 重连和重复事件测试验证无重复卡片、无 terminal→running 回退。
- 浏览器 E2E 覆盖 desktop/mobile、键盘、dialog、父子导航、session list 默认过滤、refresh 后恢复状态。
- 继续遵守仓库约束：如做新的 Web UI 组件，使用已发布的 `@bloret-crew/blora-design` 包，不从归档设计材料复制组件。

## 10. 后端进程与运行时拓扑

### 10.1 责任划分

```text
TUI / Web / CLI
    │ session-scoped HTTP 或本地 Runtime facade
    ▼
blora-server / daemon（认证、授权、DTO、SSE、控制命令）
    │ Runtime API（不暴露 Store 给 UI）
    ▼
blora-runtime（spawn/admission/cancel/steer/resume/lifecycle）
    ├── blora-storage：SQLite sessions/agents/canonical events
    ├── child Run：由常驻 Web 服务的 owner Runtime 或 daemon Runtime 所在进程执行；Web request 不临时持有执行生命周期
    └── blora-exec：shell/PTY/process cancellation
```

Server 层只做身份校验、parent ownership 校验、请求校验与状态码映射；Runtime 是生命周期唯一入口；Storage 负责原子 admission、终态/事件事务与持久取消请求；执行 owner 负责实际停止线程/子进程。UI/Server 不直接改 agent status。

### 10.2 daemon 模式现状与目标

daemon 在接收请求前运行 `reconcile_stale_agents()`。跨进程取消由控制端写入 `cancel_requested`，child owner 线程发现请求后触发本地 token。取消登记和 canonical 终态分别向客户端呈现。

当前 `blora web`、`blora serve` 和 daemon 都在各自服务的整个生命周期内持有同一个常驻 `Runtime`，HTTP request 只借用该 Runtime，child 不会随单个 request 结束而失去 owner。daemon 是状态、事件和服务控制的统一 owner；TUI/Web attach 客户端只通过 daemon API。本地 standalone TUI 与服务内嵌 Runtime 共用同一 lifecycle contract。不要新增按 request 创建 Runtime 或承载 child 的路径；未来若需要把 Web 的执行责任完全迁给 daemon，应先设计 worker ownership 迁移，不能在一个 API 进程内再建第二套生命周期。

### 10.3 spawn 与执行线程管理

当前后台执行由 owner Runtime 的 `agents/lifecycle.rs` 管理。supervisor 记录线程 `JoinHandle`，取消令牌存入独立的 `subagent_cancels` 索引；SQLite 准入限制运行线程数量。每个后台 agent 当前使用一个 OS 线程。以下是启动、停机和恢复的验收要求。

- supervisor 维护 agent→JoinHandle/CancelToken 的进程内索引；索引不是持久真相，启动恢复仍由 SQLite/events 判定。
- spawn 按顺序完成参数/授权验证、child session 创建、原子 slot reservation + agent row、canonical spawned event、worker launch；每阶段失败都有补偿和可观测错误。
- Runtime shutdown 时停止接收新 spawn，按明确策略等待/取消 children；flush 最终事件，不能静默丢 detached thread。
- 捕获线程 panic 并确保 RAII guard/finish path 终结 agent row；panic 不应留下永久 running。
- 已实现 parent-local cap 与 Runtime/Store-global cap，同步、后台、嵌套和 resume 共用 admission。当前没有独立 worker pool 或 semaphore 调度层；OS 线程数量由准入上限间接约束。若未来并发或排队需求超过该模型，应新增独立 supervisor/pool crate 并保留现有 admission，不在 `blora-runtime` 内扩张成调度器。
- join handle 可用于 shutdown/join 和状态观测，但绝不可作为唯一恢复来源；进程重启后以持久事件和 child run 为准。

### 10.4 daemon 生命周期和恢复

- daemon 启动：取得 home lock、打开存储、执行 schema migration、恢复/核对 agent rows、重建 UI snapshot，然后开始接收请求；不能在接受 spawn 前留下未处理 stale agents。
- daemon 正常 stop：停止 admission；取消或 drain active children（由产品契约选定）；等待限时；记录 canonical terminal/interrupted 事件；清理 supervisor；释放锁。
- daemon crash：下次启动检测 owner process 不存活，结合 agent row、child run 终态和最后 canonical event 幂等收敛；禁止因同机另一活进程共享 DB 而误杀。
- orphan cancel request：定义过期/状态已终态时清理策略；取消 API 应返回结构化 `accepted/requested/already_terminal`，不要只返回裸成功。
- event delivery：SSE 断开不影响 agent 执行；客户端用 cursor 重连，存储事件可重放；terminal event 和 agent row 同事务提交。
- daemon 多客户端：多 TUI/Web client 对同 agent 的 cancel/steer/resume 使用同一授权和状态转换；并发 resume 应 CAS admission，只允许一个成功。

### 10.5 HTTP 控制面建议

保留现有端点，完善统一 DTO 与语义：

- `GET /api/sessions/{session_id}/agents`：当前父会话 children，支持 `status`/`include_descendants`（默认仅直接 children）。
- `POST /api/agents/{id}/steer`：请求接受后返回 queued 状态/消息 id。
- `POST /api/agents/{id}/cancel`：返回 `cancel_requested`、owner 是否在线；终态通过 SSE/snapshot 确认。
- `POST /api/agents/{id}/resume`：原子 claim 并返回新 run/attempt ID；不接受重复并发 resume。
- 错误语义区分 not found、not owned/forbidden、invalid transition、capacity exhausted、owner unavailable、storage failure。
- 所有 route 都由 agent→parent session 再到 user ownership 校验；不能仅凭 agent ID 授权。

### 10.6 后端验收矩阵

- 进程：standalone Runtime、常驻 daemon、daemon attach client、daemon restart、daemon graceful stop、owner crash、多个 API client 共用 SQLite。
- 生命周期：spawn 各阶段注入失败、panic、重复 cancel、cancel 与 completion 竞争、重复 resume、跨进程 steer/cancel。
- 数据：SQLite 原子 slot admission、终态事件事务、replay 投影、schema migration、SSE cursor/replay、重连去重。
- 资源：parent/global cap 同时生效、同步/后台共用额度、shutdown 限时、worker 不泄漏、子进程树完全退出。
- 安全：agent ID 不可越权访问另一用户 child；Web/TUI 无绕过 API 的存储路径；事件和日志不泄露完整 prompt/secret。

## 11. 跨层交付顺序

1. 定义 API/事件/状态契约与 daemon ownership ADR，明确后台 child 的父 run/shutdown/crash 语义。
2. Runtime/Storage：全局 admission、spawn supervisor/线程生命周期、终态与 cancel/resume 原子状态转换。
3. Server：session-scoped list/control DTO、授权和 cancel requested vs stopped 语义、SSE snapshot/cursor。
4. TUI：Agents 活动面板、child breadcrumb、键盘 steer/cancel/resume/open 与 daemon reconnect。
5. Web：responsive Agent Activity panel、dialog/control state、SSE reconcile、parent-child navigation。
6. 端到端验收：server+SQLite+真实 child worker，TUI daemon attach 与 Web browser 分别覆盖；文档与 API schema 同步。

每层完成后按其 crate/脚本跑定向测试；跨层最后验证整个 daemon attach → spawn → progress → cancel/complete → reconnect/replay 流程。
