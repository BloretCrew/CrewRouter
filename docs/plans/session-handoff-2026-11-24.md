# Blora Agent 本机 daemon 多终端迁移交接摘要

生成日期：2026-11-24
工作目录：`/root/work/Blora-Agent`
当前分支：`feat/local-daemon-multiclient`
起始 HEAD：`4308c52f7ddaed07677690e2e963e8cd05c946d2`

## 用户目标

用户明确要求完成原计划所有任务，并连续要求继续。不要把有限 viewer 或 loopback 子集冒充整体交付。完整计划仍在 `/root/.claude/plans/pasted-content-id-d43e-blora-agent-magical-cosmos.md`。

项目指令要求所有回复简体中文，每次完成对话后 Git 提交。原工作树已有大量未提交改动，与新改动有同文件交叠，不能整树提交；应只提交能确认归属的新文件/独立更改。`/root/work/Blora-Agent/.subagent-migration/` 是嵌套 Git 仓库，不能把那里的文件当作主仓库文件提交。

## 工作树保护

当前分支 `feat/local-daemon-multiclient`。起始 HEAD `4308c52f7ddaed07677690e2e963e8cd05c946d2`。原来的 TUI editor/dialog/right-panel/Web/Runtime 等未提交改动持续保留；`.main-review/`、`.subagent-migration/`、`crates/blora-tui/src/right_panel/quick_open.rs`、`crates/blora-tui/tests/` 等也为既有未跟踪材料。不要 reset、覆盖、清理或无差别格式化它们。

磁盘曾满；用户授权删除的仅是本轮 `target/debug/incremental`，之后可用空间恢复。若再次需清理，必须先看磁盘状态并征求用户许可；不要删除 `target/debug/deps`、源码或原工作区缓存。

## 当前已实现

### 1. daemon 与单 Runtime/SQLite 所有权

- `crates/blora-cli/src/daemon.rs`：loopback discovery、protocol version、权限检查、control token、跨进程 fs4 exclusive lock；lock/discovery/token 均拒绝 symlink；Unix home 0700/token 0600；Windows ACL未实现时 fail closed。
- `blora daemon start/status/stop/attach` 已加。start 以前台 listener 方式运行，先 bind socket，再取得 exclusive home lock，避免端口检查/重绑 TOCTOU；状态查询做协议版本核对；Ctrl-C 进入 Axum graceful shutdown。
- daemon 专用 control token 是 UUID v4，放 `daemon.control`，不放普通 discovery JSON、日志或 canonical events。
- server daemon mode 的一般 `/api/*` 和 `/ws` 要求 `Authorization: Bearer <token>`；`/daemon/status`、`/daemon/stop` 另外要求 `X-Blora-Daemon-Control`；只允许 loopback bind。已有 web/gateway 非 daemon 模式保留自己的认证行为。
- `blora-storage::SqliteStore::open_shared(path, lock_path)` 持 shared lock 到 store drop；CLI普通 Runtime 使用 shared lock，daemon持同一 `daemon.lock` exclusive。普通 CLI runtime、web/gateway、backup、restore 与 daemon owner 互斥；备份/恢复通过临时 exclusive `HomeLockGuard`保护。lock路径 symlink拒绝。
- 普通 Runtime 命令在daemon占有 home时提示用 `blora daemon attach`；daemon专用 open绕过shared lock，因为已持exclusive owner lock。
- `blora daemon stop` 通过单一原子请求体 `{stop_running:boolean}`；run admission lock下复核活动任务，默认有活动run返回409；true时cancel并锁存stopping，拒绝新sync/async run；最多等30秒active map清空，超时恢复可接收状态并409；成功才graceful shutdown/pump join。
- `blora`默认入口发现运行daemon时附着有限viewer；没有daemon时仍用旧本地完整TUI（尚无自动后台启动）。

### 2. run ledger / restart 标记

- `crates/blora-storage/src/schema.sql`、`sqlite.rs` schema v14增加 durable `run_requests` ledger，按(session_id,request_id)主键保存SHA-256 prompt hash、status、timestamps、可选canonical RunId，不保存prompt明文。
- server run admission串行化、请求幂等、不同prompt key返回409、request状态GET跨重启。
-后台worker订阅 canonical runtime events，在 `run.created` 时立即把真实RunId写回 ledger，终态写 succeeded/failed/cancelled。request replay区分 request ID和RunId。
- daemon启动显式将遗留running ledger行设为interrupted，不自动重放；成功/失败/取消终态行在新reserve时清理24小时以上记录；interrupted保留。重启后关联的旧projection状态显示interrupted，历史事件不改写。
- interrupted请求重复提交409；审批/input若daemon没有对应active run，则409拒绝，不会假装恢复等待者。

### 3. 原子客户端退出与事件协议

- 新 `POST /api/sessions/:id/clients/:client_id/exit`，decision stop/continue/cancel，在admission+lease锁下原子判定是否最后客户端。stop只有无其他有效client才取消；若另一个client在退出提示期间接入，则不取消；continue释放lease保留后台工作；cancel保留并续租当前lease。
- SSE `GET /api/sessions/:id/events?after=N`：先订阅live，再snapshot/history bounded page补放，去重追latest再转live；`?after`超前cursor reset metadata；Runtime订阅是有损 bounded channel，1秒latest sequence fallback发`resync_required` / `heartbeat`，可发现末尾事件丢失。viewer目前采用500ms history polling，没有直接消费SSE。
- Server session projection在daemon mode对关联interrupted run覆盖为`run_status: interrupted`；daemon status不把此旧projection列成还在active work。

### 4. Session picker 搜索/预览 API 与 TUI daemon client

- 新 `GET /api/sessions/search?q=&limit=&cursor=`：limit1-50、q≤4096字节，opaque base64url cursor绑定query hash/at/rowid，user_id由当前认证身份传给storage，逐项 ensure_session/workspace过滤。
- 新 `POST /api/sessions/previews`：最多50个、每个≤200字节session ID；只返回授权可见preview和last_sequence，不泄漏不存在/不可见session。
- `SearchMatch`可反序列化；Runtime增加user-scoped search page API。
- `crates/blora-tui/src/session_picker.rs`新增`SessionPickerBackend` + `SearchCursor` trait，实现Runtime与DaemonClient，picker worker已generic化。server/client contract测试验证分页cursor、previews、query mismatch、用户隔离。
- `crates/blora-tui/src/daemon_client.rs` loopback-only discovery/health/version/capability检查；Bearer token自动加到普通API；包含session list/show/search/previews、mock/real async run、run status、history pages、lease/heartbeat/atomic exit、approval list/resolve、answer_input、steer、cancel和control stop/status APIs。
- health capability声明含sessions.read/search/previews、runs.mock/status、events.history、clients.lease、daemon.atomic_stop、runs.interrupted；缺必需capability拒绝连接。

### 5. 默认 attach viewer

- `blora daemon attach`显式viewer，且裸 `blora`检测到daemon时也附着viewer；无daemon时继续旧本地TUI，尚未按需daemon启动。
- viewer支持session list/search/next page/batch preview、snapshot/transcript、real/mock run、审批approve/deny、user input回答、steer、500ms sequence-based canonical history polling、heartbeat、atomic last-client exit三选项。
- 不支持的主TUI Git/文件/设置/task/plugin/memory等功能未暴露、不fallback本地 Runtime。不是完整主TUI迁移。

## 最近验证结果

- `cargo fmt --all --check`、`git diff --check` 通过。
- `cargo check -p blora-cli -p blora-server -p blora-storage -p blora-runtime -p blora-tui` 通过；既有 TUI dead-code/unused warnings存在。
- `cargo test -p blora-storage`: 21 passed。
- `cargo test -p blora-runtime`: 69 passed。
- `cargo test -p blora-cli`: 16 passed；daemon lock/discovery/owner相关6项中当前包含 5 个daemon::tests + 1个CLI second Runtime测试；`daemon::tests` 子集5项通过。
- `cargo test -p blora-tui daemon_client::tests`: 6 passed（loopback、discovery version/symlink/permissions、bearer、picker cursor/preview、approval/input/steer）。`session_picker::tests`: 3 passed。
- `cargo test -p blora-server --no-fail-fast`: 33 total, 29 passed, 4 failed；失败仅为缺失Blora Design CSS/vendor文件：`blora_css_imports_are_on_disk`、`serves_foundation_imports_and_addons`、`serves_nested_component_css`、`http_serves_css_and_sessions`。
- `cargo test -p blora-tui --test daemon_attach_pty -- --ignored`: 1 passed。真实daemon/default裸blora附着、跨client session search、mock run、history补放、lease释放、普通CLI第二Runtime拒绝、graceful stop均覆盖。
- `cargo clippy`普通模式可跑；以 `-D warnings`会被`blora-storage/src/search.rs`等既有 type-complexity warnings阻断。本轮owned daemon/picker/PTY代码没有专属clippy诊断。
- 存储ledger restart测试、RunId在run.created订阅monitor中即时落库；其余server定向测试通过。

## 尚未完成

1. 主TUI全面backend迁移：`crates/blora-tui/src/lib.rs`约有25个直接Runtime操作、合计30+Runtime methods（session list/create, cached projection refresh, run/steer, approval/input, provider/accounts/preferences, Git/files, tasks/plugins/memory, etc）。viewer能力虽增长，主TUI并未全部切换；不能伪装完整支持或fallback。
2. session picker后端trait已实现但主TUI picker worker尚未使用DaemonClient；当前裸blora有daemon时走独立viewer，而不是主TUI。
3. SSE服务端cursor replay/live与tail gap检测已经完成并有integration test；viewer仍用history polling而非消费SSE；需把client SSE reader接到投影、断线reconnect、bounded channels/slow consumer处理并PTy测两端一致。
4. 无daemon时裸blora仍启动本地Runtime，非“自动daemon start+attach”；目前daemon start是foreground。实现跨平台detached启动/stop时先完善进程生命周期并避免终端关闭导致HUP；不可仅fork/PID文件。
5. Windows ACL setup fail closed；需要明确用户专属DACL、设备凭据恢复、测试后才能宣称Windows daemon。macOS/Windows完整生命周期测试缺。
6. durable run ledger只做interrupted及无自动重放；尚无pending approval/input重启语义实现、tool request/complete crash injection、Agent恢复建议和外部副作用人工确认流程。
7. 网络安全档位LAN/Tailscale/0.0.0.0、配对码、设备token撤销、密码哈希、TOTP、速率限制、明文提示、CORS/CSRF均未实现。当前daemon hard reject non-loopback。
8. Workspace server tests稳定有4个CSS/vendor资源失败，需要查明资源供应链/初始化，不要伪造资源或跳过测试。
9. 主用户原有未提交修改仍与daemon文件有重叠；不要混入无关文件提交。继续在 `feat/local-daemon-multiclient`工作；全部门槛后才拆分提交或明确未提交理由。

## 推荐下一步

优先将主TUI backend按能力矩阵迁一条完整工作流，而非再扩独立viewer。适合第一条主UI工作流：session picker只读查询/预览（已具备Server endpoint和`SessionPickerBackend`），然后cached projection refresh使用canonical event cursor，接着用户run + approval/input/steer；同时后台Runtime创建/登录设置本机设施要明确client-vs-server边界。失败时remote模式显式提示unsupported，不能建本地第二Runtime。

另一个可先做的切片是把DaemonClient SSE subscription worker接入现viewer，再把history polling做reconnect fallback；server的`?after` 已测，但client SSE还无实现。
