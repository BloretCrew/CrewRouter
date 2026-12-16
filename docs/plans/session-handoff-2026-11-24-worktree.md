> 历史交接快照。当前行为请参见本目录的迁移文档和本机 API 协议。

# Blora Agent 本机 daemon 多终端迁移交接摘要

生成日期：2026-11-24
工作目录：`/root/work/Blora-Agent`
当前分支：`feat/local-daemon-multiclient`
起始 HEAD：`4308c52f7ddaed07677690e2e963e8cd05c946d2`

## 用户目标

完成前一轮计划中的全部本机 daemon、多终端 TUI、安全生命周期、事件补放、崩溃恢复、远程安全档位及跨平台验收。用户明确说过“完成计划中指示的所有任务”并连续要求“请继续”。因此新会话不能把现有有限 viewer 或 loopback daemon 子集冒充整体交付，也不要再把“还没全做完”当作停止理由；应从下面精确状态继续实现。

全部调整后计划保存在 `/root/.claude/plans/pasted-content-id-d43e-blora-agent-magical-cosmos.md`。本项目 `/root/work/Blora-Agent/.claude/CLAUDE.md` 要求回复使用简体中文，并要求每次完成对话后进行 Git 提交；但原工作树最初已有约 31 个文件/目录的未提交改动，很多与本次修改同文件。此前正确选择是**不做混合提交、不 reset、不覆盖原改动**。若提交前无法可靠拆分，先保留并如实解释；不要把 `.main-review/`、`.subagent-migration/` 等初始未跟踪材料擅自纳入提交。

## 工作树保护/已有改动

分支已经建立，不要重新切分或切回 main。原工作树中的 TUI editor/dialog/right-panel/Web/Runtime 等未提交变更一直保留，当前状态可用 `git status --short` 查看。`cargo fmt --all --check` 多次通过；格式化只应针对本任务改过文件，不能用 workspace `cargo fmt --all` 覆盖既有未提交文件。

最近一条旧系统提醒记录：机器根分区曾 100% 用尽，之后用户明确批准只删除本轮生成的 `/root/work/Blora-Agent/target/debug/incremental`（约 12GB）后恢复出空间。绝不能继续删除 `target/`、其他缓存或原工作区数据，除非重新获得明确许可。当前此前最后看到有数 GB 可用，但新会话要先 `df -h` 检查。

## 当前已实现

### 服务端异步运行与持久状态

主要文件：
- `crates/blora-server/src/lib.rs`
- `crates/blora-runtime/src/coordinator.rs`
- `crates/blora-runtime/src/skills.rs`
- `crates/blora-storage/src/schema.sql`
- `crates/blora-storage/src/sqlite.rs`
- `crates/blora-storage/src/search.rs`

实现点：
- `POST /api/sessions/:id/runs` 有 admission mutex，幂等 reserve 与 active-run 登记在单 AppState 中串行化，冲突使用 409。
- durable SQLite schema v14 `run_requests`，按 session/request ID 主键；保存 prompt SHA-256、status、accepted/updated timestamps 和可选 canonical RunId，不保存 prompt 明文。
- server Runtime `subscribe()` monitor 在规范 `run.created` 事件落盘时立即把真实 RunId 关联到 request ledger；终态写 succeeded/failed/cancelled。
- daemon 启动显式把残留 `running` ledger 项置为 `interrupted`，不自动重放；失败前如果未观测到 run.created，run_id 保持 null。daemon session DTO 将与 interrupted ledger 关联的旧投影 run 显示为 `interrupted`，事件日志不篡改。
- 同 prompt request ID 重试返回 accepted receipt；不同 prompt冲突；interrupted请求重试 409拒绝，避免副作用盲重放。成功/失败/取消终态条目在新 reservation 时清理 24h 以上记录；interrupted 保留以避免旧副作用被误重跑。
- `GET /api/sessions/:id/runs/:request_id` 查询 durable 状态及 RunId。
- daemon mode 禁用同步 `/run`，要求异步 `/runs`，避免绕过 durable ledger。

### 单 Runtime/SQLite owner、daemon CLI 和 stop

主要文件：
- `crates/blora-cli/src/daemon.rs`
- `crates/blora-cli/src/main.rs`
- `crates/blora-storage/src/sqlite.rs`
- `crates/blora-server/src/lib.rs`

实现点：
- `blora daemon start --bind 127.0.0.1:8787` 前台运行；绑定 listener 后拿 home 排他 advisory lock，发现文件原子写 `{pid, endpoint, protocol_version}`；control token 用 UUID v4、独立私有 `daemon.control` 文件。discovery/token/lock 文件拒绝 symlink；Unix home 0700/token 0600；Windows ACL 未实现，fail closed 拒绝 daemon start。
- `daemon status/stop/attach` 命令已加入。status校验 discovery endpoint 为 loopback并访问 `/health` 校验协议版本。
- `serve_with_listener_and_control` 使用已经 bind 好的 listener，避免重绑端口失败/TOCTOU；axum graceful shutdown 结束后 abort/join Runtime pump task；Ctrl-C 也触发 graceful shutdown。
- 普通 CLI Runtime 用 `SqliteStore::open_shared(path, home/daemon.lock)` 持共享锁到 store drop；daemon hold exclusive lock；普通 CLI Runtime、Web/Gateway、backup、restore 与 daemon owner互斥。`daemon.lock` symlink拒绝。普通 `open_store` 在已有 daemon 时给可操作提示；daemon 专用 open 绕过共享锁，因为已持排他锁。
- `POST /daemon/status`、`/daemon/stop` 用独立 control header，daemon mode `/api/*`、`/ws` 用 bearer token。普通 web/gateway模式保持原鉴权语义。
- `/daemon/stop` body `{stop_running:boolean}`：在 admission lock 内检查 active map，默认活动 run 时 409；显式 true 则 cancel tokens、锁存 stopping、阻止后续 sync/async run；等待 active-run cleanup 最多 30 秒，若未清完则取消关机锁存并 409；成功则 watch channel触发 Axum graceful shutdown。
- CLI `--print`参数为修复 Clap trailing prompt 吞 subcommand 的回归，已改成 optional `-p/--print [PROMPT]`；`blora --home PATH daemon start` 已有 parser test通过。
- server 共享 owner lock测试验证：现有共享 Runtime 阻止 daemon exclusive lock，daemon exclusive lock阻止第二个 CLI Runtime、backup/restore；Storage lock和CLI lock路径均拒绝 symlink。

### Client leases / atomic exit

`POST /api/sessions/:id/clients` 注册、POST heartbeat续租、旧 DELETE leave保留兼容；新增 `POST /api/sessions/:id/clients/:client_id/exit` body `{decision:"stop|continue|cancel"}`。
- 按 run-admission lock→client mutex顺序，原子清理过期 leases、识别/移除/续租当前 lease、计数、并按决策取消当前 run。
- decision=stop仅当没有其他有效 lease时 cancel；有其他 client则不取消。
- continue移除lease保留后台工作。
- cancel保留并续租lease。
- PTY viewer确认最后客户端运行/等待时展示三选项；确认阶段保持lease heartbeat；lease过期后不提交exit动作。
- 已有集成测试覆盖两个client、退出 race、cancel意图和最后client stop。

### Event SSE cursor/live handoff

`GET /api/sessions/:id/events?after=N` 支持 cursor：实时订阅先注册，再有限批从 SQLite canonical event log补 cursor之后事件，追到latest后消费buffered live stream并按 sequence去重；初连无after时仍发送 snapshot。Runtime live subscription bounded/lossy；1秒检查 latest sequence，漏尾事件时发送 `resync_required`，无缺口时发 heartbeat。cursor超前latest会 reset到latest并在 snapshot payload说明。`events/history?after&limit`仍可单独分页。

集成测试 `sse_cursor_replays_history_then_continues_live_without_gaps` 真实 HTTP SSE验证 seq连续且1秒内接上live。TUI daemon viewer目前仍用500ms cursor history polling，没有消费 SSE。

### Session picker API与 backend抽象

新增：
- `GET /api/sessions/search?q=&limit=&cursor=`：cursor为 query-bound base64url (query SHA256, at,rowid)，limit clamp 1-50、q≤4096、cursor≤2048；利用 `session_search_page_for_user` 对 Gateway/user_id做SQL过滤，并逐项 ensure_session权限过滤。
- `POST /api/sessions/previews` body `{"ids":[...]}` 批量最多50个ID，每ID≤200 byte；返回 `{previews:[{id,last_sequence,preview}]}`，不存在/不可见不返回。
- `SearchMatch` 加 Deserialize；Runtime新增 user-scoped search-page wrapper。
- `blora-tui::session_picker` 新增 `SessionPickerBackend` trait、runtime cursor enum（Runtime tuple vs opaque daemon token），Runtime和DaemonClient均实现；worker generic `B: SessionPickerBackend`，本地 UI调用仍传 Runtime；viewer search通过DaemonClient trait使用远端接口。
- server tests覆盖 search分页、query-bound cursor、不同用户 session search isolation和preview不可见session不泄露；TUI client test覆盖opaque cursor/preview sequence map。

### Daemon client/viewer

主要文件：
- `crates/blora-tui/src/daemon_client.rs`
- `crates/blora-tui/src/daemon_ui.rs`
- `crates/blora-tui/tests/daemon_attach_pty.rs`
- `crates/blora-cli/src/main.rs`

`DaemonClient::connect_discovered(home)`严格验证 daemon.json/token regular non-symlink、loopback、token权限和API协议/能力。Capabilities目前要求 sessions.read/search/previews、events.history、clients.lease。Client有session list/show/search/previews、run submit/status、approval list/resolve、answer_input、steer、cancel、history pagination、leases/heartbeat/atomic exit、daemon status/stop methods；API错误保留HTTP code/body。

默认裸 `blora`：若发现daemon则附着有限 viewer；没daemon暂仍启旧本地完整TUI（**尚未自动后台启动daemon**）。viewer支持session列表、摘要、`/` 搜索+`n`下一页、session transcript snapshot、500ms canonical history polling、Mock和real run (`p`/`r`)、approval approve/deny (`a`,`y/n`)、user input答复 (`i`)、steer (`s`)、原子最后客户端退出选择(q)，以及lease心跳。Git/文件/设置/任务/plugin/memory 等仍不支持；不向本地Runtime fallback。Windows ACL未实现，daemon attach拒绝启动。

PTY e2e `default_blora_attaches_to_running_daemon_without_second_runtime` 启动真实daemon、外部API创建session并submit seed mock run、验证竞争CLI会被owner lock拒绝、启动裸 `blora --home`（非daemon子命令）通过picker搜索唯一token找到session、附着、提交mock run、按snapshot cursor补事件，验证session canonical completed/transcript、退出后lease为0，最终daemon原子停服退出。测试标`#[ignore]`需要先build CLI，然后本会话实际运行通过。

## 最近验证结果（当前代码）

- `cargo fmt --all --check` 通过；`git diff --check` 通过。
- `cargo check -p blora-cli -p blora-server -p blora-storage -p blora-runtime -p blora-tui` 通过（有原有TUI warnings）。
- `cargo test -p blora-storage`: **21 passed**。
- `cargo test -p blora-runtime`: **69 passed**。
- `cargo test -p blora-cli`: **16 passed**。
- `cargo test -p blora-tui daemon_client::tests`: **6 passed**；`session_picker::tests`: **3 passed**。
- `cargo test -p blora-tui --test daemon_attach_pty -- --ignored`: **1 passed**（真实daemon PTY attach/session picker/mock-run/history/lease/owner lock）。
- `cargo test -p blora-server --no-fail-fast`: **33 total, 29 passed, 4 failed**。4个仍是原基线 CSS/vendor 资产缺失：`blora_css_imports_are_on_disk`、`serves_foundation_imports_and_addons`、`serves_nested_component_css`、`http_serves_css_and_sessions`。其他所有server测试通过。
- `cargo clippy -p blora-cli -p blora-server -p blora-storage -p blora-runtime -p blora-tui --all-targets`（非 `-D warnings`）本次新增daemon/picker/PTy代码无clippy诊断；仓库其他既有warnings大量存在；用`-D warnings`会被storage/search.rs既有type-complexity警告阻断。
- 有一次 `cargo test --workspace --no-fail-fast`失败于同样server四个CSS测试；未见其它失败，输出很长。
- 当前工作区有大量起始未提交改动，所有保留；没有提交。当前分支`feat/local-daemon-multiclient`。

## 仍未完成的计划项

1. **完整主 TUI backend迁移**：目前完整TUI仍直接调用 Runtime；只 picker worker抽象、裸入口发现daemon时有限viewer。需分阶段将主TUI所有Runtime调用分类迁移，扩展service DTO/API、preferences/onboarding/account/provider/Git/files/tasks/plugin/memory等，并在daemon mode禁止本地fallback。
2. **按需 detached daemon启动**：当前 `daemon start` 是前台；无daemon时裸blora仍旧本地Runtime。实现跨平台detach/single-instance/健康发现/陈旧状态清理并确保终端退出后持续运行。
3. **client exit完整UX**：viewer有stop/continue/cancel原子session-exit，但完整TUI未迁移lease心跳/退出dialog，也需测试新client attach竞态。
4. **崩溃恢复完整设计**：仅有durable request ledger interrupted标记，无provider/tool action replay建议，无pending approval/input重启恢复语义测试，无副作用前后崩溃注入。不能自动重跑。
5. **网络安全档位**：未实现LAN/Tailscale/0.0.0.0、配对、密码hash/TOTP、限速/lockout、撤销token、HTTP明文警告、安全存储/CORS/CSRF；daemon当前只能loopback，Windows fail closed。
6. **CI/跨平台**：当前仅Linux验证；需macOS/Windows锁、后台生命周期、ACL、服务停止测试。
7. **vendor CSS**：四个基线server测试失败资源尚未修（缺tokens.css、alert.css等），不要因此覆盖/下载/伪造资产；需追查项目设计系统资源打包来源。
8. **Clippy与workspace gate**：Clippy现有warnings需单独分类；补完后运行全workspace完整测试、跨进程daemon和平台CI。
9. **提交**：项目CLAUDE指令要求完成对话时Git提交；原工作树污染且daemon与原有diff有同文件重叠。不能stage整文件把无关原有改动混进提交；先按git diff做安全拆分/另建worktree，否则说明未提交原因。

## 建议下一步

- 继续从**主TUI picker query backend injection** 或完整 session action backend切片开始，不要默认把有限viewer称完整迁移。TUI 主循环的直接调用点可用 `rg 'runtime\.' crates/blora-tui/src/lib.rs`；session picker worker目前已经抽象 `SessionPickerBackend`，两个只读HTTP端点已具备，可以参考其 `Runtime/DaemonClient`实现模式。
- SSE cursor server实现已完成，下一步可将 `DaemonClient`增加可取消SSE reader，viewer以SSE为实时源、history分页为重连/序号gap恢复（避免500ms轮询继续扩大）。
- Default CLI path当前“发现daemon -> limited viewer；没有daemon ->旧TUI”。不要把自动启动伪装成已完成；必须先提供全TUI所需远端API，或明确用户接受能力受限。
- 完成session picker backend接入默认TUI前，先补用户隔离、跨session搜索cursor binding与stale-generation contract tests；不得Remote模式失败时回退创建第二个Runtime。
