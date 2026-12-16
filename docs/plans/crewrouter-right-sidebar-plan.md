# CrewRouter Blora Agent 页右侧边栏（文件 / 终端 / 侧边对话）实施方案

> 调研日期：2026-12-12。范围：Blora Agent（`/root/work/Blora-Agent`，下称 BA）与 CrewRouter（`/root/work/CrewRouter`，下称 CR）。
> 目标：当 CR 的 Blora Agent 页处于**本机模式**且连接器在线时，页面右侧出现与 BA 右栏一致的可折叠侧栏，含**文件**、**终端**、**侧边对话**三个面板。

---

## 实施记录（A–D）

CR 实现见 `ba99d2c2`。下文保留原始设计供对照，以 `docs/protocols/connector.md` 和实际实现为准：

- CR 文件与进程路由使用 `/api/connectors/threads/:threadId/` 前缀，服务端从用户所属线程解析连接器和会话，不采信浏览器传来的 daemon 会话 ID。
- 后台进程严格按启动会话隔离，即使工作区相同也不共享；停止进程需要独立的 `processes.kill` 能力。阶段 E 的交互式 PTY 不在本期范围内。
- Node 发布副本使用 `node npm/blora-agent/scripts/sync-connector.mjs --check` 检查。缺少必填文件字段与版本冲突不同，只有版本不一致按 `revision_conflict` 处理。

## 1. 结论速览

- BA 侧**已有**全套底层能力（工作区文件 API、后台进程 API、侧聊会话机制），但**连接器协议没有暴露**给远端。
- BA 自己的 Web 工作台**已经实现了同款右栏**（`web/right-panel.js`，TUI parity），外壳可直接移植到 CR。
- ⚠️ 但 **`web/right-panel.js` 的数据层已经过期**：它用的是旧参数名（`session_id` / `content`）、旧端点（`POST /api/sessions/:id/run`）、旧事件形状（`ev.kind`），与当前 daemon API 有 7 处不匹配，现状侧聊历史恒为空。⇒ **能抄的是外壳（DOM、tab 切换、宽度拖拽、localStorage），数据层必须按 daemon 当前契约重写。**
- **侧边对话不需要新增任何协议方法**：它等价于"第二个本机会话 + 第二个 run + 第二条事件流"，CR 这三样都已经有了。
- **文件**需要新增 3 个连接器方法（list / read / write），复用 daemon 现成的路径边界与 revision 校验。
- **终端**是本方案唯一的范围分叉：BA *TUI* 里是**客户端本地 PTY**（在 TUI 进程内 `openpty`），BA *Web* 里是**后台进程查看器**。daemon 侧目前**没有**任何 PTY 服务。建议本期先做进程查看器，交互式 PTY 单列一阶段。

---

## 2. 现状代码地图

### 2.1 BA：TUI 右栏

`crates/blora-tui/src/right_panel.rs` + `crates/blora-tui/src/right_panel/`（`tabs.rs` / `files.rs` / `chat.rs` / `daemon_files.rs` / `daemon_chat.rs` / `quick_open.rs` / `document_picker.rs` / `layout.rs` / `panel_selection.rs` …）。

| Tab | 实现位置 | 后端 | 说明 |
| --- | --- | --- | --- |
| 文件 Files | `right_panel/daemon_files.rs`、`right_panel/files.rs` | **daemon HTTP** | `crates/blora-tui/src/daemon_client/workspace_api.rs`：列目录 `GET /api/sessions/{id}/workspace/directory?path=`；读 `GET /api/workspace/file?session=&path=&editable=true`；写 `PUT /api/workspace/file`（带 `expected_revision`） |
| 终端 Terminal | `crates/blora-tui/src/right_terminal.rs` | **客户端本地 PTY** | `portable_pty` 在 TUI 进程内 `openpty()` + `spawn_command()`（`right_terminal.rs:50-75`）；`portable-pty` 只在 `crates/blora-tui/Cargo.toml:27` |
| 侧边对话 Chat | `right_panel/daemon_chat.rs:28-56` | **daemon 会话** | `create_session_with_options(None, workspace, "code")` 建**独立会话**，独立 run 与事件流 |
| 信息 Info / 子代理 Agents | `right_panel/info.rs`、`right_panel/agents.rs` | daemon | 本期不做，留后续 |

TUI 的编辑器保存走 `expected_revision`（内容 SHA-256），不一致则拒绝写入并保留草稿。

### 2.2 BA：Web 右栏（**本方案的移植来源**）

`web/right-panel.js`（786 行，文件头注释即写明 `TUI RightPanel parity: Info, Files+Editor, Terminal/Processes, Side Chat, Subagents`）。

- 由 `crates/blora-server/src/assets.rs:21` 以 `include_str!` 嵌入并作为静态资源下发（`RIGHT_PANEL_JS`）。
- 5 个 tab：`info` / `files` / `terminal` / `chat` / `agents`；DOM id：`right-panel`、`right-panel-resizer`、`toggle-right-panel`、`rp-pane-files`、`rp-pane-terminal`、`rp-pane-chat`。
- 数据层直接打 daemon 本地 HTTP：
  - 文件：`/api/workspace/list?session_id=`、`/api/workspace/file`、`PUT /api/workspace/file`
  - 终端：`/api/processes`、`/api/processes/:id/output`（**后台进程查看器，不是交互式 PTY**）
  - 侧聊：`POST /api/sessions` → `POST /api/sessions/:id/run` → `GET /api/sessions/:id/events/history`

⚠️ **重要：BA 的 `web/right-panel.js` 数据层已经过期，与当前 daemon API 不匹配，直接抄会坏。** 实测 7 处不一致：

| # | web 右栏现在写的 | daemon 现在要的 |
| --- | --- | --- |
| 1 | `?session_id=` | `?session=`（`workbench/workspace.rs:13-17`、`workbench/files.rs:167-173`） |
| 2 | 写文件 body `{path, content, session_id}` | `{session, path, contents, expected_revision}`，**版本不匹配返回 409**（`workbench/files.rs:54-60`） |
| 3 | 读响应取 `res.content` | 响应字段是 `contents`（`workbench/files.rs:206-210`） |
| 4 | 侧聊历史匹配 `ev.kind === 'UserMessage' \| 'assistant_text'` | 是 `EventEnvelope`，字段 `type` + `payload`，规范类型名 `user.input` / `assistant.delta` / `assistant.message.completed`（`blora-events/src/payload.rs:773-792`）——**现状侧聊历史永远是空的** |
| 5 | 侧聊发消息 `POST /api/sessions/:id/run` | 是 `POST /api/sessions/:id/runs`（带 `request_id`）；`/run` 与 `/runs` 是两个不同路由（`session_runs.rs:48-49`） |
| 6 | 目录用 `/api/workspace/list`（返回 `Vec<String>`） | TUI 用的是更新的 `GET /api/sessions/{id}/workspace/directory?path=`，返回结构化 `{path, entries:[{name, directory}]}`、目录优先排序、跳过 `.git` 与符号链接（`workbench/workspace_directory.rs:14-91`） |
| 7 | 终端 = `/api/processes` 后台进程日志 | 与 TUI 不同，**没有真 PTY** |

⇒ 结论：**可以抄的是外壳**（DOM 结构、tab 切换、宽度拖拽、localStorage、移动端抽屉）；**必须重写的是数据层**，且应以 daemon 当前的契约为准，不要以 `web/right-panel.js` 为准。

### 2.3 BA：TUI 右栏交互基准（CR 要对齐的行为）

- **Tab 集合是动态的**：`RightPanel.tabs: Vec<Tab>` + `active: Tab`（`right_panel.rs:88-89`），默认只有 `vec![Tab::Info]`（`:129`）；Files/Terminal/Chat 在**首次打开时**才 push 进 `tabs`（`right_panel/lifecycle.rs:215-250`），关掉 tab 会把它移除（`:288-312`）。CR 侧应保持同样语义：**tab 是按需出现、可关闭的**，不是固定三个。
- **快捷键**：`Ctrl+I` 是唯一全局开关（`main_keyboard.rs:48-50` → `lib.rs:1015-1017`），且**总是先跳到 Info 再折叠**（`right_panel.rs:286-315`）。
- **面板内按键**（`right_panel/events.rs:4-94`）：`Ctrl+G` 失焦、`Ctrl+W` 关闭当前 tab（Files 有未保存先确认）、`Ctrl+C` 取消侧聊运行、`Tab`/`Ctrl+Tab` 在已打开 tab 间循环。
- **显示门槛与宽度**（`right_panel/layout.rs:33-47`）：终端宽 ≥124 且高 ≥18 才占位；宽度夹在 `[24, 终端宽-88]`（保证主区 ≥88 列），默认 36 列。窄屏（宽 <100 或高 <18）走全屏抽屉（`layout::mobile_area()`）。
- **侧聊是完全独立的会话**：`SideChat` 持有自己的 `SessionId`、`workspace`、`permission`、`route(model, provider)`、`queue`、`InputHistory`、`SessionMentions`（`right_panel.rs:60-84`、`chat.rs:22`）。建会话时 `parent_session_id: None`（`lifecycle.rs:227-237`）。
- **daemon 模式下侧聊不支持审批**（`daemon_chat.rs:321-322`："等待审批…（daemon 侧聊暂不支持审批）"）——CR 侧同样要如实提示，不能假装能审批。
- **TUI 的侧聊用轮询**（运行中 100ms / 空闲 500ms，`daemon_chat.rs:249-253`），不是 SSE。CR 侧不受此限：连接器的 `events.subscribe` 对任意 sessionId 生效，CR 可以直接推 SSE 给浏览器。

### 2.4 BA：连接器协议与实现

- 协议文档：`docs/protocols/connector.md`（v1.0，627 行）。白名单方法覆盖 hello/sessions/runs/pending/approval/input/events/workspaces/daemon.status。**没有任何文件、进程、终端方法**。
- 实现：`crates/blora-server/src/connector/rpc.rs`（1727 行），`handle_request()` 是 `&mut self` 同步白名单分发（`rpc.rs:80-148`）；`hello` 的 `capabilities` 数组在 `rpc.rs:101-113`。
- 连接器跑在 **daemon 进程内**，`self.app.runtime` 可直接访问 Runtime 与工作区 API。
- **BA 有两套连接器实现**（见 `docs/plans/crewrouter-connect-consolidation.md` §2.3）：Rust daemon 内置连接器（上面这份）与 **Node connector host**（`sdks/node/connector-host.js`，其 `ALLOWED_METHODS` 在 `:11-26`，方法 switch 在 `:422-462`）。npm 发布物 `npm/blora-agent/connector/connector-host.js` 由 `npm/blora-agent/scripts/sync-connector.mjs` 同步。
  ⚠️ 当前 npm v27.0.0-beta.5 的 Node connector host 只实现 14 个方法，**不含** `workspaces.*` / `events.history` / `daemon.status`——即 CR 白名单里已有一批方法对已发布的 Node 连接器是空转（会回 `unsupported_capability`）。新增方法时**三个实现都要同步**（Rust + `sdks/node/` + `npm/` 副本）。
- daemon 侧文件 HTTP 实现：`crates/blora-server/src/workbench/workspace.rs`、`workbench/files.rs`、`workbench/workspace_directory.rs`；路径边界 `workbench/session_policy.rs:24`（`session_workspace`）与 `workbench/path_policy.rs:34`（`query_workspace`）。
- daemon 侧进程 API：`crates/blora-server/src/process_api.rs`（`/api/processes`、`/api/processes/:id/kill`、`/api/processes/:id/output`），底层是 `blora_exec::process_infos()`，**全局注册表、不按 session 过滤、无 stdin**。
- `blora-exec` 的 `ShellKind::Pty`（`crates/blora-exec/src/shell_api.rs:98-112`）只是"一次性命令在 PTY 下跑完取文本"，**不是交互式终端会话**。
- `docs/protocols/local-api.md:21` 明确写着："daemon workspace 的交互终端不能退回到客户端执行；未授权的服务端 PTY 不开放。" —— 即服务端 PTY 是**尚未交付**的能力，不是被遗漏的实现。

### 2.5 CR：Blora Agent 页

- 页面：`public/pages/console.html:1126` `#bloraAgentPage`；JS `public/js/blora-agent.js`；CSS `public/css/blora-agent.css`。
- DOM 骨架：
  ```
  #bloraAgentPage.blora-agent-page
    .ba-top                    工具条（模式切换 / 会话设置 / 模型库 / 余额 / 历史）
    #baContextPanel            会话设置浮层（运行位置、项目、模式、权限）
    .ba-body                   grid: 240px minmax(0,1fr)      ← blora-agent.css:455-462
      aside#baHistory.ba-history    左侧对话历史
      section.ba-main                主区（状态条 / #baThread / #baComposer）
  ```
- **本机模式判定**：`runLocation === 'local'` 且 `connector.online`（`public/js/blora-agent.js:1047-1101`）。切到云端时 `baLocalContext` 隐藏。
- **中继**：`server/utils/agent-connector-hub.js` 的 `hub.request(connectorId, method, params)`；白名单常量在 `server/utils/agent-connector-protocol.js`（`CONNECTOR_RELAY_METHODS` / `CONNECTOR_METHODS` / `CONNECTOR_CAPABILITIES`）。
- **"CR 与 BA 已连接"的权威信号**：`hub.isOnline(connectorId)`（`agent-connector-hub.js:970`）= WS 已升级 + `hello` 握手完成 + 未关闭 + socket OPEN。对外通过 `GET /api/connectors` 的 `online` 字段暴露（`connectors.js:372-401`）；客户端 `renderConnectorStatus()` 据此设 `data-tone`（`blora-agent.js:1160`）。运行位置选择器的值形如 `'cloud'` / `'local:<connectorId>'`（`blora-agent.js:1069`）。
- **REST 门面**：`server/routes/connectors.js`。已有
  `GET /threads`、`GET /threads/:id`、`POST /threads/:id/runs`、`GET /threads/:id/events`（SSE）、`GET /threads/:id/pending`、`POST /:id/sessions`、`GET /:id/workspaces`、`GET /:id/workspaces/browse`、`POST /:id/sessions/bind`、`GET /:id/daemon`。
  浏览器 ← CR 之间**没有 WebSocket**，只有 HTTP + SSE；SSE 客户端是手写 `ReadableStream` 读取（`blora-agent.js:2626-2654`），不是 `EventSource`。
- **线程模型**：`agent_threads`（`user_id, mode, title, model_id, connector_id, daemon_session_id, connector_sequence, permission_mode, plan`），迁移在 `server/utils/agent-connector-schema.js:70-76`（幂等 `ADD COLUMN IF NOT EXISTS`）。
- **契约测试**：`server/scripts/test-agent-connector-ui-contract.js`（`npm run test:agent-connector-ui`），逐条断言 console.html / blora-agent.js / CSS / 协议常量中的具体标记——新增右栏必须同步补断言。
- **CR 没有任何现成的右侧栏 / 可拖拽分隔条**：全量搜索 `public/css/*.css` 的 `resize|resizable|splitter` 只命中 `resize: vertical`（textarea），`public/js/` 的 `pointermove` 只命中下拉关闭逻辑。**分隔条要照搬 BA 的实现**（`web/right-panel.js:734-758`：`pointerdown` + `setPointerCapture` + `pointermove`，宽度夹取 280–640，存 localStorage）。
- **CR 可复用的设计词汇**：`<blora-segmented>` / `<blora-select>` / `<blora-option>` / `<blora-search>` / `<blora-button data-variant|data-size>` / `data-fluent-icon="…"`；浮层用 `Dialog.showModal()`（`public/js/blora-dialog.js:202`），转义用 `Dom.escapeHtml`，淡入淡出用 `cr-fade-in` / `cr-fade-out`（`public/css/console-blora.css`）+ `fadeRemove()`。
  ⚠️ `blora-select` **只派发原生 `change`，不派发 `blora-change`**（`test-agent-connector-ui-contract.js:21-26` 专门锁死了这点）；且 `getElementById('baRunLocation')?.addEventListener(...)` 必须**有且仅有 1 处**——右栏不要新增绑定到这两个元素上的监听。
- **CR 没有**任何终端渲染依赖（无 xterm.js）。

---

## 3. 设计决策

### 决策 1（协议）：只新增文件与进程方法；侧聊与终端(阶段一)不新增

| 面板 | 新增连接器方法 | 理由 |
| --- | --- | --- |
| 文件 | `files.list` / `files.read` / `files.write` | daemon 已有全部能力，仅缺协议暴露 |
| 侧边对话 | **无** | 等价于第二个线程，CR 现成接口已覆盖 |
| 终端（阶段一） | `processes.list` / `processes.output` / `processes.kill` | daemon 已有 `/api/processes` |

### 决策 2（侧聊）：复用 CR 的 thread 机制，标记 `kind`

BA 侧聊 = 独立 daemon 会话 + 独立 run + 独立事件流。CR 侧这三样都现成：

| BA 侧聊动作 | CR 现成接口 | 底层 |
| --- | --- | --- |
| 建会话 | `POST /api/connectors/:id/sessions` | `sessions.create` |
| 发消息 | `POST /api/connectors/threads/:threadId/runs` | `runs.start` |
| 收流 | `GET /api/connectors/threads/:threadId/events?after=` | `events.subscribe` |

因此侧聊 = **第二个 `mode='local'` 线程**。为了不污染主对话历史列表：

- `agent_threads` 新增 `kind VARCHAR(16) NOT NULL DEFAULT 'main'` 与 `parent_thread_id INTEGER REFERENCES agent_threads(id) ON DELETE CASCADE`。
- `GET /api/connectors/threads` 默认只返回 `kind='main'`；侧聊用 `?kind=side&parentThreadId=...` 单独取。
- `POST /api/connectors/:id/sessions` 接受 `kind` 与 `parentThreadId`。

两点必须注意：

1. **建侧聊会话要传 `workspaceId`，不是路径**：连接器的 `sessions.create` 参数是 `{title?, workspaceId?, mode?}`（`docs/protocols/connector.md` §5.3），`workspaceId` 必须来自 `workspaces.list`/`workspaces.add`。CR 的 `POST /api/connectors/:id/sessions` 已经支持 `workspaceId`（`connectors.js:715-719`）；侧聊应复用**主线程所在的 workspaceId**（主线程的 workspace 来自 `sessions.open` 返回的 `workspaceId`，`connectors.js:579`）。
2. **daemon 侧聊不支持审批**：BA TUI 在 daemon 模式下明说"等待审批…（daemon 侧聊暂不支持审批）"（`daemon_chat.rs:321-322`）。CR 侧同样要如实提示，不要假装能审批。

收益：侧聊自动获得持久化、重连续传、历史回填、运行状态查询——这些在主对话上已经跑通。

### 决策 3（终端）：分两阶段，本期做进程查看器

| | 阶段一（本期） | 阶段二（后续单列） |
| --- | --- | --- |
| 形态 | 后台进程列表 + 输出查看 | 交互式 PTY（可在 BA 主机上跑 shell） |
| 与 BA 对齐 | 对齐 BA **Web** 右栏 | 对齐 BA **TUI** 右栏 |
| BA 改动 | 仅连接器暴露 `processes.*` | 新建 daemon 侧 PTY 会话服务（`portable-pty` 目前只在 `blora-tui`） |
| 协议改动 | 3 个 request/response 方法 | 需要流式帧 + `terminal.output` 事件 |
| CR 改动 | REST 门面 + `<pre>` 输出区 | 需引入 xterm.js（本地 vendor，不引 CDN） |
| 安全面 | 只读本机进程列表 | **远程 shell**，需 sudo/step-up + 显式开关 + 审计日志 |

选阶段一的理由：用户要的"终端"功能阶段一即可用；阶段二需要 daemon 常驻服务 + 协议流式扩展 + 浏览器终端模拟器，且把远程 shell 暴露给浏览器是重大安全面变更，应当独立评审、独立开关。

### 决策 4（UI）：移植 BA `web/right-panel.js` 的**外壳**，数据层按 daemon 当前契约重写

`web/right-panel.js` 已是 TUI parity 的 Web 实现。**可以照搬的是外壳**：

- DOM：`#right-panel-resizer` + `<aside id="right-panel">` + `.ba-right-panel__head`（`#rp-tabs` droplet tablist + 关闭按钮）+ `.ba-right-panel__body`（`#rp-pane-*`）
- tab 切换、宽度拖拽（`pointerdown` + `setPointerCapture`，夹取 280–640）、localStorage（`blora-rp-open` / `blora-rp-tab` / `blora-rp-width`）、移动端抽屉
- 对外 API 形态：`window.BloraRightPanel = { open(tab), close(), toggle(), refresh, openFile(path) }`
- tab 文案与图标：`▤ 文件` / `>_ 终端` / `◉ 侧聊`（BA 另有 `ⓘ 信息`、`子代理`，本期不做）

**必须重写的是数据层**（对照 §2.2 的 7 处不匹配），且以 daemon 当前契约为准：

| 面板 | CR 侧接口 | 对应的 daemon 契约 |
| --- | --- | --- |
| 文件 · 列目录 | `GET /api/connectors/{cid}/files?sessionId=&path=` | `GET /api/sessions/{id}/workspace/directory?path=`（结构化 `{name, directory}`，目录优先、跳过 `.git`/符号链接） |
| 文件 · 读 | `GET /api/connectors/{cid}/files/content?sessionId=&path=` | `GET /api/workspace/file?session=&path=&editable=true` → `{path, contents, revision}` |
| 文件 · 写 | `PUT /api/connectors/{cid}/files/content` | `PUT /api/workspace/file` `{session, path, contents, expected_revision}` → `{path, revision, written}` |
| 终端 | `GET /api/connectors/{cid}/processes`、`.../processes/{pid}/output` | `/api/processes`、`/api/processes/{id}/output` |
| 侧聊 · 建会话 | `POST /api/connectors/{cid}/sessions`（`kind=side` + 主线程 `workspaceId`） | `sessions.create` |
| 侧聊 · 发消息 | `POST /api/connectors/threads/{sideThreadId}/runs` | `runs.start` |
| 侧聊 · 收流 | `GET /api/connectors/threads/{sideThreadId}/events?after=`（SSE） | `events.subscribe`；事件用 canonical `type` + `payload`（`user.input` / `assistant.delta` / `assistant.message.completed`） |

这样 BA 之后改 Web 右栏时，可以再同步回 CR，两边不会漂移；但**同步的前提是 BA 先把 `web/right-panel.js` 的数据层修好**（否则等于把过期契约复制到 CR）。建议本方案顺带在 BA 侧修掉 `web/right-panel.js` 的这 7 处（低成本、高收益），再由 CR 对齐。

### 决策 5（安全）：路径边界只在 BA 侧强制

文件读写**必须**复用 daemon 已有的 `session_workspace()` + `bounded_path()` + `read_workspace_file()`，**不要在连接器层新写一套路径校验**。CR 侧只透传 `sessionId`，不自行解析路径。写操作沿用 `expected_revision` 语义，不匹配返回 409 并保留草稿。

---

## 4. 分阶段实施

### 阶段 A — BA 连接器扩展

| # | 改动 | 文件 |
| --- | --- | --- |
| A0 | 顺带修 `web/right-panel.js` 的 7 处数据层不匹配（§2.2 表）：参数名 `session`、写文件补 `expected_revision`、读响应取 `contents`、侧聊事件按 canonical `type`+`payload` 解析、发消息改 `POST /api/sessions/:id/runs`、目录改用 `workspace/directory`、终端标注为"后台进程"。**这是 CR 移植的前置**：不修则等于把过期契约复制过去，且 BA 自己的 Web 侧聊历史恒为空 | `web/right-panel.js` |
| A1 | 协议文档补章节：三个 `files.*` 方法、三个 `processes.*` 方法；新增能力标记 `files.read` / `files.write` / `processes.read`；写明"路径只在 session 工作区内""revision 语义""进程列表是本机全局" | `docs/protocols/connector.md` |
| A2 | `handle_request` 白名单加新方法；`hello` 的 `capabilities` 数组加 `files.read`/`files.write`/`processes.read` | `crates/blora-server/src/connector/rpc.rs:93-142`、`:101-113` |
| A3 | 实现 `files.*`：`SessionId::parse` → `session_workspace()` → 目录列举用 `workbench/workspace_directory.rs` 的结构化 entries（`{name, directory}`，目录优先、跳过 `.git`/符号链接）；读用 `runtime.read_workspace_file()` 并返回 `revision`；写复用 `workbench/files.rs` 的原子写 + `expected_revision` | `crates/blora-server/src/connector/rpc.rs`、`workbench/files.rs` |
| A4 | 实现 `processes.*`：把 `process_api.rs` 的 `process_infos()` / 读 log / `kill_process` 抽成可复用函数，HTTP 层与连接器层共用 | `crates/blora-server/src/process_api.rs`、`connector/rpc.rs` |
| A5 | **同步 Node 连接器**：`ALLOWED_METHODS` 加新方法并补实现。`sdks/node/connector-host.js` 与 `npm/blora-agent/connector/connector-host.js`（由 sync-connector.mjs 同步）两处都要改，否则 Windows/无 Rust 二进制的机器上右栏是空壳 | `sdks/node/connector-host.js:11-26`、`:422-462`、`npm/blora-agent/connector/connector-host.js` |
| A6 | 单测：方法白名单、参数校验（非法 sessionId / 越界路径 / revision 不匹配）、错误码 | `crates/blora-server/src/connector/rpc.rs` 的 `#[cfg(test)]` |

**注意**：`processes.list` 目前是**本机全局**的（同机其他项目的进程也会出现）。建议 A4 顺带按 session workspace 过滤，避免向远端泄露无关项目的命令行与输出。

### 阶段 B — CR 中继与 REST 门面

| # | 改动 | 文件 |
| --- | --- | --- |
| B1 | `CONNECTOR_RELAY_METHODS` / `CONNECTOR_METHODS` 加新方法。**`CONNECTOR_CAPABILITIES` 不加**——它是连接准入的必需能力，加了会让老连接器直接连不上 | `server/utils/agent-connector-protocol.js:14-56` |
| B2 | 新增路由：`GET /:id/files`、`GET /:id/files/content`、`PUT /:id/files/content`、`GET /:id/processes`、`GET /:id/processes/:processId/output`、`POST /:id/processes/:processId/kill`。统一 `requireAuth` + `ownedConnector` + 在线检查 + `hub.request` + `connectorErrorResponse` | `server/routes/connectors.js` |
| B3 | `agent_threads` 加 `kind` / `parent_thread_id` 列与索引 | `server/utils/agent-connector-schema.js:70-76` |
| B4 | `GET /threads` 支持 `kind` 过滤；`POST /:id/sessions` 支持 `kind` / `parentThreadId` | `server/routes/connectors.js:491`、`:708` |
| B5 | 能力降级：连接器 `hello` 的 capabilities 里没有 `files.read` 时，右栏文件/终端 tab 显示"连接器版本过旧"而非报错 | `server/routes/connectors.js`、`public/js/blora-agent.js` |

### 阶段 C — CR 控制台右栏

| # | 改动 | 文件 |
| --- | --- | --- |
| C1 | `console.html` 加右栏 DOM：`.ba-body` 内插入 `<div id="baRightResizer">` + `<aside id="baRightPanel">`（含 3 个 tabpanel：`baRpFiles` / `baRpTerminal` / `baRpChat`）；`.ba-top` 加切换按钮（BA 用 `◧ 面板` 文案，`web/index.html:181`） | `public/pages/console.html:1162-1214` |
| C2 | CSS：`.ba-body` 栅格改为 `240px minmax(0,1fr) var(--ba-right-width, 360px)`，右栏收起时不占列；移动端断点（现有 `@media` 里 `.ba-body { grid-template-columns: 1fr }`）下右栏改为全屏抽屉；终端输出用等宽字体 + 深色底（对齐 BA 的 `.ba-terminal-surface`） | `public/css/blora-agent.css:455-462` 及移动端断点 |
| C3 | 新增 `public/js/ba-right-panel.js`：移植 BA `web/right-panel.js` 的**外壳**，数据层按决策 4 的对照表重写；分隔条照搬 BA 的 `pointerdown`/`pointermove` + `setPointerCapture`（宽度夹取 280–640，存 localStorage）；对外导出 `window.BaRightPanel = { open(tab), close(), toggle(), refresh, openFile(path) }` | 新文件 |
| C4 | `blora-agent.js`：仅在 `runLocation === 'local'` 且 `connector.online` 时显示右栏（切云端自动收起）；把当前 thread 的 `daemon_session_id` 与 `workspaceId` 传给右栏定位工作区；侧聊线程的新建/恢复与独立 SSE 订阅（复用主线程现成的 `connectLocalEvents()` 手写 SSE 读取） | `public/js/blora-agent.js:1047-1101`、`:2619-2670` |
| C5 | 引入新 JS/CSS 时按现有惯例带版本号（`?v=` ） | `public/pages/console.html:95` |
| C6 | ⚠️ **不要改 `blora-agent.js` 的顶层结构**：`server/scripts/test-agent-local-transcript-sync.js` 用 `vm` 加载该文件并依赖其 IIFE 导出与 `window.BloraAgentPage` / `Dom` / `t` / `fetch` 等全局。右栏逻辑放在**独立的 `ba-right-panel.js`** 里，不要塞进 `blora-agent.js` 的 IIFE | — |
| C7 | **对齐 TUI 的行为语义**（§2.3）：tab 是**按需出现、可关闭**的动态集合（不是固定三个）；提供 `Ctrl+I` 等价的开关；主区宽度下限（BA 保留 ≥88 列）；侧聊审批不可用时如实提示 | `public/js/ba-right-panel.js` |

### 阶段 D — 测试与验收

| # | 内容 |
| --- | --- |
| D1 | 扩展 `server/scripts/test-agent-connector-ui-contract.js`：断言右栏 DOM 存在、三个 tab 齐备、仅本机模式可见、`.ba-body` 栅格列、新方法在协议白名单中 |
| D2 | 新增 `server/scripts/test-agent-connector-files.js`：用假 hub 覆盖鉴权、sessionId 透传、revision 冲突 → 409、连接器离线 → 502/409 的错误映射 |
| D3 | BA 侧 `cargo test -p blora-server connector`：新方法参数校验与错误码 |
| D4 | 手工验收：本机模式连上 BA → 右栏出现且三个 tab 可用；切云端 → 右栏消失；断开连接器 → 右栏消失并提示 |

### 阶段 E（后续单列）：交互式 PTY 终端

1. BA：把 `portable-pty` 提到共享 crate；新建 daemon 侧 `PtySession` 管理（在该 session 工作区 spawn shell、read/write/resize/kill）；daemon HTTP + 连接器方法 `terminal.open` / `terminal.input` / `terminal.resize` / `terminal.close`，输出以 `terminal.output` 事件推送。
2. 协议：`docs/protocols/connector.md` 补流式帧语义（现有协议是纯 request/response + event，SSE 可承载）。
3. CR：本地 vendor 引入 xterm.js；右栏终端面板换成真实终端。
4. 安全：远程 shell 必须走 sudo/step-up 二次验证 + 显式开关 + 审计日志，并默认关闭。

---

## 5. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 右栏让浏览器可读本机文件、列进程 | 能力面扩大 | 全部经已认证的连接器通道；路径边界只在 daemon 侧强制；进程列表按 workspace 过滤；仅本机模式可见 |
| CR 与 BA 版本错配 | 路由 404 / 方法不支持 | 用 `hello` 的 capabilities 做能力降级，右栏显示"连接器版本过旧"而非报错；Node 连接器（npm 副本）也要同步，否则 Windows 机器上空壳 |
| 改 `blora-agent.js` 顶层结构 | 打断 `test-agent-local-transcript-sync.js`（`vm` 加载） | 右栏逻辑放独立文件 `ba-right-panel.js`，`blora-agent.js` 只做接线 |
| 破坏 `blora-select` 契约 | 契约测试失败 | 右栏不要新增绑定到 `#baRunLocation` 的监听（必须恰好 1 处），tab 切换用 `blora-segmented` 而非 `blora-select` |
| 工作区错位 | 文件面板列错目录 | 右栏绑定**当前 thread 的 session**（`daemon_session_id`），不用连接器默认工作区 |
| 文件内容进入 CR 日志/消息表 | 内容泄漏 | 文件读走独立的 files 路由，**不**写入 `agent_messages`、不落 CR 日志 |
| 写冲突 | 覆盖他人改动 | 沿用 `expected_revision`；不匹配 409 且保留草稿 |
| 侧聊线程混入主历史列表 | 用户困惑 | `kind` 列 + `GET /threads` 默认过滤 |
| 照抄 `web/right-panel.js` 的数据层 | 直接把过期契约带进 CR，且侧聊历史恒为空 | 阶段 A0 先修 BA 侧 7 处不匹配；CR 按决策 4 的对照表对着 daemon 当前契约写 |
| 侧聊会话建在工作区外 | 侧聊与主对话看不到同一份文件 | `sessions.create` 只接受 `workspaceId`，用主线程的 `workspaceId`，不传路径 |
| 侧聊审批能力被误解 | 用户以为能审批，实际 daemon 侧聊不支持审批 | 照 BA TUI 的措辞如实提示（`daemon_chat.rs:321-322`） |
| 进程列表泄露同机其他项目 | 命令行/输出外泄 | BA 侧按 workspace 过滤 `processes.list`；CR 端点只对连接器属主开放 |

---

## 6. 验收标准

1. CR Blora Agent 页在本机模式且连接器在线时，右侧出现可拖拽调宽、可折叠的侧栏，含 **文件 / 终端 / 侧边对话** 三个 tab；tab 按需出现、可关闭（对齐 TUI 语义）。
2. 文件 tab 能浏览当前会话工作区目录树（结构化 entries、目录优先）、打开文件查看内容、编辑并保存；revision 冲突时提示且不丢草稿。
3. 终端 tab 能列出本机后台进程并查看其输出。
4. 侧边对话 tab 能独立于主对话收发消息，历史可恢复，且不出现在左侧对话历史列表中；与主对话同工作区。
5. 切到云端模式或连接器掉线时，右栏自动隐藏并给出明确提示。
6. 连接器版本过旧（`hello` 的 capabilities 缺 `files.read`）时，右栏显示兼容提示而不是报错。
7. `npm run test:agent-connector-ui` 与 BA 的 `cargo test -p blora-server` 全绿；`docs/protocols/connector.md` 与 Rust / Node / npm 三处实现一致。

---

## 7. 交付物清单

**BA**
- `docs/protocols/connector.md`（协议章节）
- `crates/blora-server/src/connector/rpc.rs`（方法实现 + 单测）
- `crates/blora-server/src/process_api.rs`（进程逻辑抽公共函数）
- `sdks/node/connector-host.js`（Node 连接器同步新方法）
- `npm/blora-agent/connector/connector-host.js`（npm 副本同步）
- `web/right-panel.js`（修 7 处数据层不匹配，CR 移植的前置）

**CR**
- `server/utils/agent-connector-protocol.js`（白名单）
- `server/routes/connectors.js`（新路由 + threads 过滤）
- `server/utils/agent-connector-schema.js`（迁移）
- `public/pages/console.html`（右栏 DOM）
- `public/css/blora-agent.css`（栅格与右栏样式）
- `public/js/ba-right-panel.js`（新面板脚本，独立文件）
- `public/js/blora-agent.js`（接线）
- `server/scripts/test-agent-connector-ui-contract.js`（扩展）
- `server/scripts/test-agent-connector-files.js`（新增）
