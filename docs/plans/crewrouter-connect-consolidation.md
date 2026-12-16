# CrewRouter 两套连接逻辑合并方案

> 调查日期：2026-12-09。范围：Blora Agent（`/root/work/Blora-Agent`）与 CrewRouter（`/root/work/CrewRouter`，注意本地检出落后 origin/main 1167 个提交，连接器中继只在 origin/main 上）。

## 1. 结论（TL;DR）

“CR 连接”其实是**两个不同平面的功能**，不能当成同一件事直接合：

| | **A. 模型平面（供应商套件）** | **B. 远程平面（连接器套件）** |
|---|---|---|
| 作用 | 让 Blora 通过 CrewRouter 的 OpenAI 兼容网关调用模型 | 把本机 Blora Daemon 反向挂到 CrewRouter，由网页远程驱动本机会话 |
| 凭据 | 本人 `api_key`（或 OAuth `crh_`，见 §4 的硬缺陷） | `crc_` 连接器令牌 + WS 长连接 |
| 配置文件 | `~/.config/blora/crewrouter.json` | `~/.config/blora/connector.json` |
| 入口 | `/provider` → 供应商列表 → CrewRouter 行 | `/connect`、`blora connect …`、npm 包 |
| 服务端 | `/v1/chat/completions`、`/api/user/*` | `/api/connectors/pair`、`/api/connectors/ws` |

**真正重复（可以且应该合并）的是三处实现，而不是这两个功能：**

1. **配对向导有两份**：TUI `/connect`（Rust，走 daemon API）与 Node `blora connect pair/start`（`sdks/node/connector-cli`）。两份都写同一个 `connector.json`、都跑同一 WebSocket 协议。
2. **服务端连接器代码有两份**：Blora Daemon 内置连接器（Rust，`crates/blora-server/src/connector`）与 Node SDK 的 `connector-host.js`，功能完全重合。
3. **配置/校验工具函数三份**：`connect_wizard.rs`、`blora-server/src/connector/config.rs`、`sdks/node/connector-cli/config.js` 各自实现 `validate_server_url` / `resolve_config_path` / `redact_token`，且校验规则已经不一致。

而**模型平面和远程平面应当保持分离**，只做“体验层统一”：一个“连接 CrewRouter”入口同时呈现“用于模型”和“远程连接本机”两个开关，落到两份各自的配置文件。

---

## 2. 现状代码地图

### 2.1 模型平面（A）

- 客户端与持久化：`crates/blora-crewrouter/src/lib.rs`
  - `Connection { base_url, api_key, key_id, oauth }`
  - `config_path()` → `crewrouter.json`（`lib.rs:828`）
  - `load_connection / save_connection / remove_connection`（`lib.rs:834-860`）
  - `Client` 支持 API Key 与 OAuth 双鉴权（`lib.rs:617-621`）
- 模型调用：`crates/blora-model/src/crewrouter.rs:59-61` —— **只**用 `connection.api_key` 作为 `Bearer`。
- 供应商选择 UI：`crates/blora-tui/src/provider_dialog.rs`
  - `provider_options()` 在有 `crewrouter.json` 时插入 CrewRouter 行（`provider_dialog.rs:646-665`）
  - 未连接时点该行进入 `SetupCrew` → `add_provider::open_crewrouter_setup_dialog()`
- 接入向导（AddProvider 复用）：`crates/blora-tui/src/add_provider.rs`
  - OAuth 设备码：`OAuthPoll`（`add_provider.rs:119-275`）
  - API Key 校验：`ConnectPoll`（`add_provider.rs:282-380`）→ `crewrouter::connect()`
  - 三选一认证模式 `CrewAuthMode::{Choose, OAuthDevice, ApiKey}`（`view::AddProviderStep::ApiKey`）
- 模型库/切换路由：`crates/blora-tui/src/crewrouter.rs`、`crates/blora-tui/src/provider_dialog/routing.rs`
  - 切换模型 = 修改本人 Key 的服务端队列 `set_key_models`（≤10）或 harness 绑定
- Web 端对应：`crates/blora-server/src/workbench/crewrouter.rs`、`web/workbench.js:192-205`（纯 API Key 表单）

### 2.2 远程平面（B）

- 服务端连接器：`crates/blora-server/src/connector/`
  - `ConnectorManager` 生命周期、状态机（`mod.rs:84-244`，`spawn_connector_task` 在 `:245`）
  - 配对 HTTP 客户端：`pair_handler`（`mod.rs:440-539`）向 `<server>/api/connectors/pair` POST
  - WS 客户端：`transport.rs`（header 里放 `Authorization: Bearer crc_…`）
  - RPC 方法：`rpc.rs`（hello/sessions/runs/events/pending…）
  - 配置持久化：`config.rs` → `connector.json`
- Daemon 暴露：`/api/connector/{status,pair,reconnect}`（`mod.rs:409-416`）
- TUI 向导：`crates/blora-tui/src/connect_wizard.rs` + `view/connect_dialog.rs`
  - 自己**又实现了一份** `validate_server_url`（`connect_wizard.rs:56`）、`resolve_config_path`（`:46`）、`read_config_file`（`:91`）、`redact_token`（`:31`），供“本地直连无 daemon”时兜底读配置
- Node 连接器：`sdks/node/connector-cli/`（`cli.js`、`config.js`、`ws-client.js`）+ `sdks/node/connector-host.js`
  - `npm/blora-agent/bin/blora.js` 把 `blora connect …` 转发给它
  - 独立实现 `validateServerUrl`、`resolveConfigPath`（`connector-cli/config.js:119`）、配对请求、WS 重连、RPC host
- 协议文档：`docs/protocols/connector.md`
- CrewRouter 侧中继：`server/routes/connectors.js`、`server/utils/agent-connector-hub.js`、`agent-connector-*.js`（**仅 origin/main**）
  - 配对码入口在控制台 UI（`public/js/blora-agent.js`，需 sudo/二次验证）

### 2.3 两份连接器实现对比

| 能力 | Rust（Daemon 内置） | Node（SDK connector-cli） |
|---|---|---|
| 配置文件 | `connector.json`（0600） | 同一 `connector.json`（0600） |
| 配对请求 | `pair_handler` | `cli.js:260-330` |
| WS 鉴权 | `transport.rs` | `ws-client.js` |
| hello/心跳/重连 | `rpc.rs` + `mod.rs` 退避 | `connector-host.js` + `cli.js` 退避 |
| 谁在跑 | daemon 后台任务，TUI 可管 | 独立进程，`blora connect start` |

两者**共享同一配置文件、同一协议、同一目的**，但各自实现。Hub 对同一 `connectorId` 只保留一条连接（`agent-connector-hub.js` 会关掉旧连接），所以同时跑两份会互相踢下线。

---

## 3. 合并方案

### 3.1 服务端连接器：以 Rust Daemon 为唯一实现

- **保留** `crates/blora-server/src/connector/`，它随 `blora daemon` 生命周期管理，TUI `/connect` 已能远程控制（status/pair/reconnect/unpair）。
- **退役** `sdks/node/connector-host.js` + `sdks/node/connector-cli/` 的**运行路径**：`blora connect start/stop/status/pair` 不再启动 Node host，而是转调本机 Daemon 的 `/api/connector/*`（与 TUI 同一套 API）。
  - 优点：单一实现、权限/脱敏/重连策略只维护一处；Node 包仍可作为“不装 Rust 二进制”的兜底，但需明确二选一。
  - 若短期不能删 Node host，则至少让 CLI 检测到 Daemon 时优先走 Daemon，Daemon 不可达时才用内置 host，并在帮助里标注“兜底模式”。
- 把 §2.3 的 `validateServerUrl / resolveConfigPath / redactToken` 统一到一处共享实现（Rust 侧 `blora-crewrouter` 或新的 `blora-connector-core`），Node 通过约定的 JSON schema 对齐；或者干脆让 Node 只做参数解析，规则以 Daemon API 为准。

### 3.2 TUI 向导配置读取去重

- `connect_wizard.rs` 里的 `validate_server_url` / `resolve_config_path` / `read_config_file` / `redact_token` 与 `blora-server/src/connector/config.rs` 完全重复，只是用于“无 daemon 时本地读配置”。
- 方案：把 `blora-server/src/connector/config.rs` 的纯函数抽到 `blora-crewrouter`（或新建 `blora-connector` 轻量 crate，不依赖 axum/tokio），TUI 与服务端都引用同一份；`ConnectorConfigFile` 类型也只留一份。
- 这样 `/connect` 的本地兜底与服务端状态不会再出现规则漂移（`connect_wizard.rs` 手写字符串拆分，`config.rs` 用 `url::Url` 解析；两者在 userinfo、IPv6、端口归一化上的行为已经不完全一致）。

### 3.3 体验层统一入口（两平面共存）

在供应商列表的 CrewRouter 行（`provider_dialog.rs:646-665`）和 `/connect` 之间加统一入口，而不是合并数据结构：

```
连接 CrewRouter
├─ [x] 用于模型调用（保存 API Key / OAuth → crewrouter.json）
└─ [ ] 远程连接本机（配对码 → connector.json）
    状态：未配对 / 已连接 / 需重启 daemon
```

- `/connect` 保留为“远程连接”快捷入口，但首屏增加“同时配置模型调用”的跳转。
- 供应商对话框保持现状（管模型库与路由队列），只在未连接时提供“去配对远程”链接。
- 所有加载状态继续用 `view/text_helpers.rs` 的 `spinner(tick)` / `SPINNER`，不引入新符号。

---

## 4. 必须先修复的问题（合并前）

### 4.1 OAuth 设备码接入是“假接入”

- `add_provider.rs:240-242`（`OAuthPoll` 授权成功分支）、`:408-410`（`poll_device_code` 手动轮询分支）保存的 `Connection` 是 `api_key: ""` + `oauth: Some(credential)`，**但模型调用只读 `api_key`**（`blora-model/src/crewrouter.rs:59-61`）。OAuth 保存后 `CrewRouterProvider` 会以空 Bearer 发起请求，模型实际不可用。
- 这不是边缘路径：连接向导进入 `ApiKey` 步时默认 `CrewAuthMode::Choose`，此时按 Enter 直接启动 OAuth 设备码授权（`add_provider.rs:599-604`），即**默认接入方式**产物就不可用。
- 并且 OAuth scope 是 `models:read keys:read keys:write`（`device_oauth.rs:12`），CrewRouter 网关要求 `gateway:invoke`（`middleware/oauth-bearer.js` 的 `requiredScope`）。即便把 `oauth.access_token` 传进 provider header，也会 403 `insufficient_scope`。
- CrewRouter 设备授权页绑定的是一个本人 API Key（`server/routes/oauth.js` 的 key picker），授权结果里带 `api_key_id`，但**不会**把 key 原文下发（`user.js:338` 对 oauth 身份 `key_value: null`）。
- 另有：`refresh_token` 保存了但全仓无任何刷新逻辑（`blora-crewrouter` 只解析、不续期），24h 后 access token 过期即不可用。

**处理建议（三选一，推荐第 1 个）：**
1. 让 CrewRouter 给 `blora-agent` 客户端补 `gateway:invoke` scope，且设备授权页把绑定 Key 的可用模型/网关调用授权一并授予；Blora 侧 provider 在 `oauth` 存在时用 `access_token`，并在过期前用 `refresh_token` 刷新后写回 `crewrouter.json`。
2. 保留 OAuth 仅用于“模型库/路由管理”，在 UI 上明确“模型调用仍需 API Key”，并禁止 OAuth-only 连接被选为 provider（`provider_options` 的 `available` 要判断 `api_key` 非空）。
3. 直接下线 AddProvider 里的 OAuth 设备码分支，只留 API Key（Web 端已经是这样）。

无论哪种，都要补一个测试：OAuth-only/API-Key-only 连接在 `factory::one("crewrouter")` 下的可用性判断。

### 4.2 `provider_options` 把 OAuth-only 连接当成可用

`provider_dialog.rs:646-665` 只要有 `crewrouter.json` 就 `available: true`，不检查 `api_key` 是否为空，用户会选到一个注定 401 的供应商。应与 4.1 一起修。

### 4.3 本地 CrewRouter 检出落后

`/root/work/CrewRouter` 的 HEAD 不含中继（`relay-NOT-in-local-HEAD`）。本地调试 `/connect` 前先 `git fetch && git pull` 到 origin/main，否则配对会 404。

---

## 5. 分阶段实施

| 阶段 | 内容 | 风险 |
|---|---|---|
| P0 | 修 4.1 / 4.2：OAuth-only 不可用于推理；`available` 判定加 `api_key` 非空 | 低，纯前端/工厂判断 |
| P1 | 抽 `ConnectorConfigFile` + `validate_server_url` 等到共享 crate，删 `connect_wizard.rs` / `config.rs` 重复实现 | 低，纯重构；注意 TUI 不引入 tokio |
| P2 | Node CLI 优先转调 Daemon `/api/connector/*`，Node host 降级为无 Daemon 兜底 | 中，需处理 daemon 不可发现（Windows） |
| P3 | 统一“连接 CrewRouter”入口：模型 + 远程两个开关，落到两份配置 | 中，UI 改动跨 TUI/Web |
| P4 | 视 P0 选择，决定 OAuth 是升级为网关可用还是退回“仅管理” | 依赖 CrewRouter 服务端改动 |

---

## 6. 不建议做

- 不要把 `crewrouter.json` 与 `connector.json` 合成一个文件：两者凭据用途、轮换策略、权限边界完全不同（连接器令牌 `crc_` 与模型 Key 分离是安全设计）。
- 不要把“模型切换改服务端 Key 队列”（`set_key_models`）塞进 `/connect`：它影响复用同一 Key 的其他客户端，必须保留单独确认流程（`RoutingConfirmation`）。
- 不要在合并中引入新的加载动画；统一 `spinner(tick)`。

---

## 7. 合并执行手册（一个入口、两个后端）

> 若采用第 8 节的“单次 OAuth”方案，第 7 节 Step 1 中“暂时隐藏 OAuth”应跳过，直接按第 8 节实施；其余步骤仍然适用。

### 7.0 目标形态

```
CrewRouter 连接中心（TUI /connect、供应商 CrewRouter 行、Web 工作台共用同一入口）
├── 模型接入（写 crewrouter.json）
│   ├── 状态：已连接 <base_url> / Key 前缀 / OAuth 或 API Key
│   ├── [配置或更换 Key] → AddProvider crewrouter 流程
│   ├── [浏览模型库]     → ProviderDialog 的 CrewRouter 模型页
│   └── [断开模型接入]   → remove_connection()
└── 远程连接（写 connector.json，由 daemon 内置连接器执行）
    ├── 状态：未配对 / 配对中 / 在线 / 离线 / 已撤销
    ├── [配对]   → 输入服务端 + 配对码 → POST /api/connector/pair
    ├── [重连]   → POST /api/connector/reconnect
    └── [注销]   → DELETE /api/connector/pair
```

原则：**入口合并、状态合并展示、凭据与协议不合并**。CLI、TUI、Web 都指向同一套后端（daemon 的 `/api/connector/*` 与 `blora-crewrouter` 的配置读写）。

### 7.1 Step 1（P0）：先让“模型接入”真的可用

在合并入口之前必须解决 §4.1，否则新入口的“配置模型”分区仍是坏路径。**推荐先采用最稳妥的方案 3**（隐藏 OAuth 设备码入口，只保留 API Key），把 OAuth 升级为网关可用放到最后做跨仓库改造。

改动点：

- `crates/blora-tui/src/add_provider.rs`
  - `KeyCode::Enter if crew_auth && dialog.auth_mode == CrewAuthMode::Choose` 分支：不再启动 `oauth.start`，改为提示“CrewRouter 模型调用需本人 API Key；OAuth 设备授权暂不可用”，并把 `auth_mode` 置为 `ApiKey`。
  - `AddProviderAction::ChooseOAuth` 同样改为提示。
  - 删除或 `#[cfg(feature = "crewrouter-oauth")]` 掉 `OAuthPoll` 的调用路径（`device_oauth.rs` 先保留，供后续使用）。
- `crates/blora-tui/src/provider_dialog.rs:646-665`：`available` 改为 `!connection.api_key.is_empty()`；OAuth-only 连接显示为不可用并提示“需 API Key 才能调用模型”。
- 新增测试：`oauth_only_connection_is_not_selectable`（构造 `Connection { api_key: "", oauth: Some(...) }`，断言 `provider_options` 中 CrewRouter 行 `available == false`）。

如果决定保留 OAuth 作为主要接入方式（方案 1），则 Step 1 换成：

- CrewRouter：`server/utils/oauth-clients.js` 给 `blora-agent` 增加 `gateway:invoke` scope；`server/routes/oauth.js` 的授权页说明与 scope 同步。
- Blora：`blora-model/src/crewrouter.rs` 在 `oauth` 存在时用 `access_token`；新增 refresh 逻辑（`blora-crewrouter` 里用 `refresh_token` 调 `/oauth/token`，过期前刷新并写回 `crewrouter.json`）。
- 需要同时处理 401 重试与刷新失败后的降级提示。

### 7.2 Step 2（P1）：抽共享连接器配置，删三份重复

1. 在 `crates/blora-crewrouter/src/connector_config.rs` 新建模块，把 `crates/blora-server/src/connector/config.rs` 的以下内容原样迁入并 `pub` 导出：
   - `ConnectorConfigFile`
   - `redact_token`
   - `resolve_config_path`
   - `validate_server_url`
   - `derive_ws_url`、`validate_ws_url`
   - `read_config_file`、`write_config_file`、`remove_config_file`
2. `crates/blora-crewrouter/Cargo.toml` 增加 `url.workspace = true`（server 已经依赖 `url`，不引入新依赖）。
3. `crates/blora-server/src/connector/config.rs` 改为薄封装：
   ```rust
   pub(crate) use blora_crewrouter::connector_config::*;
   ```
   保持 `connector/mod.rs` 的 `use config::{...}` 不变。
4. `crates/blora-tui/src/connect_wizard.rs` 删除本地的 `validate_server_url` / `resolve_config_path` / `read_config_file` / `redact_token` 以及 `ConnectorConfigFile`，改为 `use blora_crewrouter::connector_config::{...}`。无 daemon 时的本地兜底逻辑保留，只换实现。
5. 把 `config.rs` 底部的 `validates_server_and_ws_urls` 测试迁到 `connector_config.rs`；`connect_wizard.rs` 的 URL 测试改为调用共享函数。
6. Node 侧不强行共用 Rust 代码：在 `connector-cli/config.js` 顶部注明规则来源，并让 `validateServerUrl` 的返回值与 Rust 的 `origin` 归一化一致（当前 Node 用 `url.origin`，已基本一致；补齐 IPv6 与端口断言测试即可）。

验收：`cargo test -p blora-crewrouter -p blora-server -p blora-tui`，并确认 `rg "fn validate_server_url|fn resolve_config_path|fn redact_token" crates` 只剩一份。

### 7.3 Step 3（P1）：Node CLI 以 Daemon 为准

目标：`blora connect …` 与 TUI `/connect` 操作的是同一个连接器实例，避免两份 host 互踢。

1. `sdks/node/local.js` 的 `DaemonAgent` 增加方法（复用现有私有 `#json`）：
   ```js
   connectorStatus() { return this.#json("/api/connector/status"); }
   connectorPair(server, code, name) {
     return this.#json("/api/connector/pair", { method: "POST", body: { server, code, name } });
   }
   connectorReconnect() { return this.#json("/api/connector/reconnect", { method: "POST", body: {} }); }
   connectorUnpair() { return this.#json("/api/connector/pair", { method: "DELETE" }); }
   ```
2. `sdks/node/connector-cli/cli.js`：
   - `pair`：先 `connectDaemon(daemonOpts)`；成功则 `connectorPair(serverOrigin, code, name)`，由 daemon 写 `connector.json` 并启动 WS；失败（daemon 不可达/版本旧）再走现有直连配对 + 本地写配置，并提示“当前为独立连接器模式”。
   - `status`：先读 daemon 状态（含 `paired/state/connected/lastError`），再合并本地 PID 信息；daemon 不可达时回退现有输出。
   - `logout`：daemon 可用则 `connectorUnpair()`；否则删除本地配置。
   - `start`：daemon 可用且启用内置连接器时，`connectorReconnect()` 后直接返回，不再 spawn `connector-host.js`；只有 daemon 不可用时才启动 Node host。
   - `stop`：需要“停 WS 但保留凭据”。当前 daemon 只有 unpair（会删凭据），建议新增：
     - `crates/blora-server/src/connector/mod.rs`：`ConnectorManager::pause()` 把 `active_stop` 置位、状态置 `Offline`；
     - 路由 `POST /api/connector/pause`，capability `connector.pause`；
     - `crates/blora-server/src/system_api.rs` 的 capabilities 列表加入 `connector.pause`；
     - `sdks/node/local.js` 加 `connectorPause()`，`cli.js` 的 `stop` 在 daemon 模式下调用它。
   - 在 `helpText` 中区分“Daemon 托管”与“独立模式”。
3. 测试：`sdks/node/test/connector-cli.test.js` 增加 mock daemon 分支，覆盖 pair/status/start/stop/logout 在 daemon 可用与不可达两种路径。

注意：`DaemonAgent.connect` 会校验 capabilities 并调用 `listSessions`，旧 daemon 缺少连接器能力时应在 Node 侧捕获并降级，不要直接报错退出。

### 7.4 Step 4（P2）：TUI 合并为单一对话框

1. `crates/blora-tui/src/view/connect_dialog.rs`
   - `ConnectDialog` 增加字段：
     ```rust
     pub model_connected: bool,
     pub model_base_url: Option<String>,
     pub model_has_api_key: bool,
     pub section: ConnectSection, // Model | Remote
     pub selected_model_action: usize,
     ```
   - `ConnectOverviewActionId` 增加 `ModelSetup`、`BrowseModels`、`ModelDisconnect`。
   - `action_items()` 按 `section` 返回模型区或远程区动作；渲染时分两段标题，未选中段折叠为一行状态。
2. `crates/blora-tui/src/connect_wizard.rs`
   - `open_connect_dialog` 读取 `blora_crewrouter::load_connection()` 填充模型状态（错误时显示在 `error`，不要 panic）。
   - `execute_overview_action` 处理模型动作：
     - `ModelSetup` / `BrowseModels` → 记录 `dialog.outcome = Some(ConnectOutcome::OpenModelSetup { browse: bool })`；
     - `ModelDisconnect` → `blora_crewrouter::remove_connection()` 后刷新。
   - 新增 `pub(super) enum ConnectOutcome { OpenModelSetup { browse: bool } }`，由 `dispatch_key` / `dispatch_pointer` 的调用方读取。
3. `crates/blora-tui/src/main_daemon.rs`
   - 在 `/connect` 按键/指针处理之后检查 `dialogs.connect_dialog.as_mut().and_then(|d| d.outcome.take())`：
     - `OpenModelSetup { browse: false }` → `stack.activate(DialogId::AddProvider)`，`add_dialog = Some(add_provider::open_crewrouter_setup_dialog())`；
     - `OpenModelSetup { browse: true }` → 打开 `ProviderDialog` 并选中 `crewrouter`（复用 `open_provider_dialog("crewrouter", ...)`）。
   - 关闭 AddProvider 后 `Connect` 仍在栈底，用户可返回继续配对，符合“连接中心”语义。
4. `crates/blora-tui/src/provider_dialog.rs`
   - CrewRouter 行未连接时，`SetupCrew` 不再直接开 AddProvider，而是打开 Connect 对话框（`PointerContext` 增加 `connect_dialog: &mut Option<ConnectDialog>` 与 `stack`）；已连接时保留进入模型库，并在模型页底部提供“远程连接”入口切到 Connect 的远程分区。
5. 渲染与交互测试：
   - `view.rs` 现有 `crewrouter_picker_*` / `connect_wizard_*` 测试扩展到两分区；
   - 新增“从 Connect 打开 AddProvider 后返回仍保留远程状态”的键盘路径测试；
   - 所有新增 loading 行使用 `spinner(tick)`。

### 7.5 Step 5（P3）：Web 工作台同一入口

- `web/workbench.js` 的 `crewRouterConnect(win)` 拆成两段：
  - 模型接入：现有 `/api/crewrouter/connection` 表单；
  - 远程连接：`bridge().api('/api/connector/status')` 展示状态，配对调用 `POST /api/connector/pair`。
- 如果 `bridge().api` 只代理白名单路由，在 `crates/blora-server/src/workbench/routes.rs` 增加 `/api/connector/*` 的转发（保持 daemon 控制令牌只在服务端）。
- 抽屉标题统一为“连接 CrewRouter”，`titles` 表只留一个条目。

### 7.6 Step 6：文档与版本

- `docs/architecture/providers.md`：说明 CrewRouter 行现在同时管理模型接入与远程连接，但凭据分离。
- `docs/protocols/connector.md`：补充 daemon 托管模式下 CLI 的行为（`pair/start/stop/status/logout` 均走 daemon）。
- `README.md`：`blora connect …` 段落改为“由 Blora daemon 内置连接器托管；daemon 不可用时回退独立模式”。

### 7.7 验证清单

1. `cargo test -p blora-crewrouter -p blora-server -p blora-tui -p blora-model`
2. `scripts/check.sh`
3. `cd sdks/node && node --test test/connector-cli.test.js`（以及全量 `npm test`）
4. 手工端到端（CrewRouter 需先 `git fetch && git pull` 到 origin/main）：
   - `blora daemon start --background`
   - `/connect` → 配对 → 状态 `online`；`blora connect status` 显示同一 connectorId
   - `blora connect start` 不再启动第二个进程（daemon 托管）
   - `/provider` → CrewRouter → 浏览模型库 → 切换模型 → 会话实际走新模型
   - CrewRouter 网页端对同一连接器发起一次 run，本机 Daemon 正常执行并回传事件
   - `blora connect stop` 后状态 `offline`，凭据仍在；`logout` 后 `unpaired`

### 7.8 需要同步修改的测试与门禁

- `crates/blora-tui/src/connect_wizard.rs` 的 `wizard_navigates_steps_and_closes_on_esc` 会受新 `section` 字段影响；
- `crates/blora-tui/src/view.rs` 的 `sample_crewrouter_dialog`、`crewrouter_picker_*` 快照；
- `crates/blora-server/src/system_api.rs` 的 capabilities 断言（新增 `connector.pause`）；
- `crates/blora-tui/src/daemon_client.rs` 的 connector capability 测试。

---

## 8. 单次 OAuth 同时建立模型接入与远程连接（跨仓库）

### 8.0 目标与前提

目标交互：

1. Blora 发起一次 OAuth 设备授权（scope 同时包含模型网关与连接器）；
2. 用户在 CrewRouter 网页登录后确认一次（若启用了 2FA/Passkey，同一页面完成一次 step-up）；
3. Blora 拿到 OAuth access/refresh token 后，自动换取连接器令牌并保存两份配置；
4. 之后模型调用走 `crh_` OAuth token（`gateway:invoke`），远程连接走 `crc_` 连接器 token；
5. 用户在 CrewRouter 撤销该应用授权时，连接器一并失效。

前提：以 **CrewRouter origin/main** 为准。当前 `/root/work/CrewRouter` 本地检出落后 1167 个提交，且 origin/main 已删除了 `blora-agent` 内置客户端、设备码申请端点从 `/oauth/device/authorize` 改为 `/oauth/device/code`。因此 Blora 现有的 `device_oauth.rs` 对 origin/main 本来就不兼容，必须同步修改。

结论：**CR 端必须动**，而且改动集中在 OAuth scope、设备授权页和新增的连接器自助注册端点。

### 8.1 CrewRouter 端改动

#### 8.1.1 重新登记 `blora-agent` 首方客户端

文件：`server/utils/oauth-clients.js`

在 `BUILTIN_CLIENTS` 中恢复（origin/main 当前只有 desktop/helper/cli）：

```js
Object.freeze({
  client_id: 'blora-agent',
  name: 'Blora Agent',
  type: 'public', first_party: true, enabled: true,
  scopes: Object.freeze(['gateway:invoke', 'console:read', 'keys:manage', 'connector:manage']),
  redirect_uris: Object.freeze([]), allow_loopback_any_path: false,
  description: 'Blora Agent 设备码登录、模型调用、本人模型路由与本机远程连接',
  source: 'builtin', editable: false, builtin: true,
}),
```

并在 `SCOPE_DEFINITIONS` 增加：

```js
'connector:manage': Object.freeze({
  description: '允许本机 Blora 连接器接入并接受远程运行与审批',
  assignable: true,
}),
```

注意：`normalizeScopeRequest` 要求请求的 scope 必须全部在 `client.scopes` 内，设备码申请时 scope 不要超出上述四项。

#### 8.1.2 把连接器 scope 标为高风险，复用现有 step-up

文件：`server/utils/oauth-scopes.js`

```js
const CLI_SCOPES = Object.freeze([..., 'connector:manage']);
const HIGH_RISK_SCOPES = new Set([..., 'connector:manage']);
```

`server/utils/oauth-step-up.js` 的 `requiresStepUp()` 直接读 `HIGH_RISK_SCOPES`，因此设备授权页会在同一页面要求 Passkey/TOTP，一次确认即可，不新增第二次登录。未配置 2FA 的账户将无法授权远程连接（这是现有 sudo 策略的延续，建议在页面上明确提示）。

另在 `consoleScope()` 中**必须先于通用权限匹配**加入：

```js
if (pathname.startsWith('/api/user/connectors')) return 'connector:manage';
```

否则 `request-auth` 对 OAuth token 的 `consoleScope()` 会在 `matchPermission` 返回 `null` 时直接 403 `session_required`，请求到不了处理函数。这一步是连接器自助注册端点可用的前提。

#### 8.1.3 设备授权页绑定本人 API Key，并在 token 响应回传

文件：`server/routes/oauth.js`

- `GET /oauth/device`：在 scope 列表后增加“绑定本人 API Key（用于模型路由）”下拉，列出 `api_keys WHERE user_id = $1 AND enabled = TRUE`；同时为 `connector:manage` 增加中文说明“允许此电脑被 CrewRouter 远程驱动”。
- `POST /oauth/device/authorize`：校验 `api_key_id` 属于当前用户且启用，写入 `oauth_device_codes.api_key_id`（表已有该列）。
- `handleDeviceCodeGrant`：返回体增加 `api_key_id`（`issueTokenPair` 已把 `api_key_id` 写进 `oauth_tokens`，只需从 `device` 或 `row` 回传）。Blora 用它保存 `OAuthCredential.api_key_id`，模型队列切换无需再靠 `key_value` 比对。
- 设备授权页的 scope 描述表补上 `gateway:invoke`、`keys:manage`、`connector:manage` 三项。

#### 8.1.4 新增连接器自助注册端点

建议挂在用户路由下，复用现有 OAuth-principal 通道（`/api/user/*` 已被 `request-auth` 允许接受 OAuth token，无需改 `SESSION_ONLY`）。

新文件：`server/routes/user/connectors.js`，在 `server/routes/user.js` 中 `router.use(require('./user/connectors'))`。

```js
// POST /api/user/connectors/enroll
// Authorization: Bearer crh_...
// { name, platform, version }
// -> { connectorId, token, wsUrl, name }
```

实现要点：

- 仅接受 `req.authActor.type === 'oauth_app'`，且 `req.authActor.scopes` 包含 `connector:manage`（`request-auth` 已通过 `loadOAuthToken(..., { accountOnly: true })` 校验令牌与 `oauth_authorizations.revoked_at`，处理函数再做一次防御性检查即可）；
- 限流（如每用户每小时 10 次）、`normalizeConnectorName` 校验、写审计日志；
- 生成 `connectorId()` / `connectorToken()`，插入 `agent_connectors`，同时写入 `authorization_id`、`client_id`、`source='oauth'`；
- `wsUrl` 复用 `connectors.js` 的 `websocketUrl(req)` 逻辑（建议抽成函数导出，避免复制）；
- 返回 token 原文仅此一次（与配对接口一致）。

可选补充：

- `GET /api/user/connectors`：列出本人连接器（含 online 状态），供 Blora 连接中心展示；
- `DELETE /api/user/connectors/:id`：自撤销（带 `connector:manage` scope），供 Blora `logout` 使用，避免用户必须去控制台。

#### 8.1.5 连接器表增加授权归属

文件：`server/utils/agent-connector-schema.js`

```sql
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS authorization_id BIGINT;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS client_id TEXT;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'pairing';
CREATE INDEX IF NOT EXISTS idx_agent_connectors_authorization ON agent_connectors (authorization_id);
```

不使用外键（OAuth 表是懒建的，避免初始化顺序问题），在鉴权时做 join 校验。

#### 8.1.6 撤销 OAuth 授权时让连接器同步失效

文件：`server/utils/agent-connector-hub.js` 的 `_authenticateToken()`

```sql
SELECT c.id, c.user_id, c.name, c.status, c.authorization_id, u.username, ...
FROM agent_connectors c
JOIN users u ON u.id = c.user_id
LEFT JOIN oauth_authorizations a ON a.id = c.authorization_id
WHERE c.token_hash = $1
```

若 `authorization_id` 非空且 `a.revoked_at IS NOT NULL`（或授权行不存在），返回 `null`，WebSocket 升级被拒。这样“一次 OAuth”对应的撤销也能覆盖远程连接，符合用户直觉。

#### 8.1.7 网关按绑定的 Key 路由

文件：`server/routes/gateway/auth.js` 的 `validateOAuthGateway()`

当前 `apiUser.keyId: null`。改为：

```js
keyId: row.api_key_id ?? null,
```

这样 OAuth 调用的模型选择与该 Key 的服务端队列一致，Blora 的“切换模型 = 更新队列”逻辑无需改动。若产品上希望 OAuth 走账户级路由而非某个 Key，则保留 `null`，但要在 Blora UI 上隐藏队列切换。

### 8.2 Blora 端配套改动

#### 8.2.1 设备码端点与 scope

文件：`crates/blora-crewrouter/src/device_oauth.rs`

- 申请端点改为 `POST /oauth/device/code`；为兼容旧服务端，可在 404 时回退 `/oauth/device/authorize`（旧 CR 本地版本）；
- `DEFAULT_SCOPE` 改为 `gateway:invoke console:read keys:manage connector:manage`；
- 解析 token 响应中的 `api_key_id`，写入 `OAuthCredential.api_key_id`。

#### 8.2.2 必须实现 refresh

origin/main 对绑定授权的 access token 只给 **15 分钟**（`accessLifetime()`），且 refresh 轮换带“重用侦测”。Blora 必须实现：

- 请求前检查 `expires_at`，提前 60 秒刷新；
- 刷新用 `grant_type=refresh_token`，成功后原子写回新的 access/refresh（保留旧文件直到写入成功）；
- 单飞（single-flight）：并发 401 只触发一次刷新，避免旧 refresh 被二次使用导致整链吊销；
- 刷新失败时把连接标记为需要重新登录，而不是继续用过期 token。

#### 8.2.3 模型调用使用 OAuth token

文件：`crates/blora-model/src/crewrouter.rs`

- 有 `oauth` 时使用 `oauth.access_token`，否则使用 `api_key`；
- 401 时刷新一次并重试；
- 保留 `x-crewrouter-client` 等现有头。

#### 8.2.4 授权成功后自动注册连接器

文件：`crates/blora-tui/src/add_provider.rs`（OAuth 成功分支）

1. 保存 `crewrouter.json`（`oauth` + `api_key_id`）；
2. 若 scope 含 `connector:manage`，调用 `POST /api/user/connectors/enroll`（Bearer access token），body `{name, platform, version}`；
3. 把返回的 `{connectorId, token, wsUrl}` 交给 daemon 保存并连接。

为此在 `crates/blora-server/src/connector/mod.rs` 增加：

```text
POST /api/connector/import
{ server, token, connectorId, wsUrl, name }
```

由 daemon 校验 URL、写 `connector.json`（0600）、更新状态并触发连接。不要在 TUI 里直接写文件后不通知 daemon，daemon 内存中的配置不会重载。

无 daemon 模式下才允许直接写文件，并提示用户启动 daemon。

#### 8.2.5 统一入口按第 7 节实施

连接中心只保留一个主按钮“用 CrewRouter 登录”，内部执行“设备码 → 换连接器 → 保存两份配置”。API Key 方式保留为高级选项。

### 8.3 一次 OAuth 的完整时序

```text
Blora                                    CrewRouter
  | POST /oauth/device/code                 |
  | scope=gateway:invoke console:read       |
  |       keys:manage connector:manage      |
  |---------------------------------------->|
  |<------- device_code, user_code, uri ----|
  |                                         | 用户浏览器打开 uri，登录
  |                                         | 选择绑定 Key，确认 scope，
  |                                         | 同一页面完成 Passkey/TOTP
  | POST /oauth/token (device_code)         |
  |---------------------------------------->|
  |<-- access(15m) + refresh(30d) + api_key_id
  |                                         |
  | POST /api/user/connectors/enroll        |
  | Authorization: Bearer crh_...           |
  |---------------------------------------->|
  |<---- connectorId, crc_ token, wsUrl ----|
  |                                         |
  | 保存 crewrouter.json + connector.json   |
  | daemon WS 连接 wss://.../api/connectors/ws
  |---------------------------------------->|
  | 模型调用 Bearer crh_ (gateway:invoke)   |
  |---------------------------------------->|
```

### 8.4 安全边界

- `connector:manage` 属于高风险 scope，授权时必须 step-up；`keys:manage` 同样是高风险 scope（origin/main 用它控制 API Key 密钥可见性与队列写入），因此这次 OAuth 确认本来就需要一次二次验证。若产品上不需要 OAuth 模式下的模型队列切换，可去掉 `keys:manage`，改用 `console:read`，但模型路由只能走账户级默认值。
- 连接器 token 绑定 `oauth_authorizations`；撤销应用授权会拒绝新的 WS 升级。已建立的连接需要 hub 主动断开（在授权撤销处理里调用 `hub.disconnect` 即可）。
- 两份凭据继续分离：`crh_` 只用于模型网关与管理 API，`crc_` 只用于 WS；不要把连接器 token 发给模型网关，也不要让 OAuth token 建立 WS。
- 连接器注册端点必须限流、审计、限制名称长度，并只允许 `oauth_app` 身份。
- 机器可能有多个；每个 `enroll` 创建独立连接器，撤销粒度按连接器；撤销整个 OAuth 授权则全部失效。

### 8.5 兼容与迁移

- 旧的“配对码 + API Key”路径保留，作为高级/离线选项；新流程不删除旧端点。
- Blora 旧版本调用 `/oauth/device/authorize` 申请设备码，会对 origin/main 失败；发布时需同时更新 Blora 客户端，必要时 CR 加一个临时别名端点（不推荐长期保留）。
- 已存在的 `crewrouter.json`（API Key 或旧 OAuth）无需迁移；下次登录会覆盖为新的 OAuth 凭据。
- CR 本地开发环境必须先更新到 origin/main，否则测试会对不上。

### 8.6 测试清单

CrewRouter：

- 设备码申请包含 `connector:manage` 时，授权页要求 step-up；未配置 2FA 时拒绝并给出提示；
- token 响应包含 `api_key_id`；
- `POST /api/user/connectors/enroll`：scope 不足 403、非 oauth_app 身份拒绝、限流生效、返回 token 只出现一次；
- 用返回的 `crc_` 建立 WS 并通过 hello；
- 撤销 OAuth 授权后，新 WS 升级被拒、已有连接被断开；
- OAuth 网关调用使用绑定 Key 的模型队列（`keyId` 非空）。

Blora：

- 设备码解析新端点与 `api_key_id`；
- refresh 单飞：并发 401 只刷新一次，旧 refresh 不会被二次使用；
- access token 过期后模型调用自动刷新并成功；
- OAuth 授权成功后自动写入两份配置并触发 daemon 连接；
- 撤销授权后 Blora 显示“需要重新登录”，不再重试连接器。

### 8.7 实施顺序

1. CR：scope + 内置客户端 + step-up（8.1.1–8.1.3）
2. CR：连接器自助注册 + 表字段 + hub 撤销校验（8.1.4–8.1.6）
3. CR：网关 keyId（8.1.7）
4. Blora：设备码端点/scope/refresh（8.2.1–8.2.3）
5. Blora：授权后自动注册连接器 + daemon import 端点（8.2.4）
6. Blora：统一入口改“一次登录”（8.2.5）

前 3 步只动 CrewRouter，可独立提交和联调；第 4 步起需要两边同时部署才能端到端验证。

---

## 9. 用户可见变化（before / after）

> 这一节描述第 8 节方案落地后的用户体验，不是当前已实现的行为。

### 9.1 一句话

从“模型和远程连接分别在两个地方配置、需要复制配对码”变成“一个入口点一次登录，网页确认一次，两件事同时完成”。

### 9.2 新用户首次使用

**现在**：

1. `/provider` 打开供应商列表，选 CrewRouter，进入接入向导；OAuth 设备码是默认项但保存后模型调不通，实际只能用 API Key。
2. 想远程连接时再打开 `/connect`，在 CrewRouter 网页生成配对码（需要 sudo/二次验证），回到终端输入服务端地址、配对码、设备名。
3. 两套状态互不相通，用户要理解两份配置文件。

**改后**：

1. 打开连接中心，只有一组状态和两个主按钮：
   ```text
   模型接入  未连接
   远程连接  未连接
   [用 CrewRouter 登录]  [使用 API Key]  [使用配对码（高级）]
   ```
2. 选择“用 CrewRouter 登录”，终端显示：
   ```text
   请在浏览器打开 https://crewrouter.com/oauth/device
   用户码：ABCD-EFGH
   等待授权…
   ```
3. 浏览器里登录 CrewRouter（未登录会先跳登录），页面显示：
   - 应用：Blora Agent
   - 权限：调用模型网关、读取控制台、管理本人 API Key、允许本机远程连接
   - 绑定 Key 下拉（用于模型路由）
   - 若账户启用了 2FA/Passkey，在同一页面完成一次验证
4. 点“同意授权”后终端显示：
   ```text
   已登录：模型调用与远程连接均已启用
   模型接入  https://crewrouter.com · Key: 工作 Key
   远程连接  在线 · 我的工作站
   ```
5. 不再需要复制配对码，也不需要再跑 `blora connect start`。

### 9.3 界面变化对照

| 界面 | 现在 | 改后 |
|---|---|---|
| TUI `/connect` | 连接器专用向导：配对 / 重连 / 刷新 / 注销，三步输入服务端、配对码、设备名 | 升级为“连接 CrewRouter”中心：上半模型接入、下半远程连接；主按钮是“用 CrewRouter 登录” |
| TUI `/provider` 的 CrewRouter 行 | 未连接时进入 AddProvider 向导，OAuth 默认但不可用；已连接时只显示模型库 | 无论是否连接都进入同一个连接中心；未连接显示“未登录”，已连接显示“已登录 · 远程在线/离线” |
| 模型库与模型切换 | 已有流程 | 不变；OAuth 登录通过绑定 Key 的队列生效，用户看不到差异 |
| Web 工作台“连接 CrewRouter” | 只有实例地址 + API Key 表单，没有远程连接 | 同一窗口分两段：模型接入与远程连接；登录走设备码，不再只支持 API Key |
| CLI `blora connect` | `pair --server --code` 复制配对码，再 `start --background` | 新增 `blora connect login --server …`；`start` 不再启动第二个进程，`status` 同时显示模型与远程状态 |
| CrewRouter 控制台设备授权页 | 只显示 OAuth 权限，没有连接器相关项 | 显示“允许本机远程连接”权限、绑定 Key 下拉；同一次确认完成 2FA |
| CrewRouter 控制台连接器列表 | 全部来自配对码 | 新增来源标记“通过 Blora Agent 登录”，可与配对码创建的连接器区分；撤销 OAuth 授权会同时断开这些连接器 |

### 9.4 CLI 具体变化

**现在**：

```bash
blora connect pair --server https://crewrouter.com --code ABCD-EFGH --name my-workstation
blora connect start --background
blora connect status
```

**改后**：

```bash
blora connect login --server https://crewrouter.com
# 打开浏览器确认一次，终端等待并自动完成模型 + 连接器
blora connect status
```

`status` 的输出从只有“连接器 + 后台进程”扩展为：

```text
模型接入  已登录 · https://crewrouter.com · Key: 工作 Key（令牌 12 分钟后自动刷新）
远程连接  在线 · my-workstation · 心跳 3s 前
```

命令语义：

- `blora connect pair` 保留但标记为高级/兼容模式；帮助里引导改用 `login`。
- `blora connect start`：登录完成后通常不需要；若 daemon 重启，`start` 等价于让 daemon 立即重连，不会再 spawn 一个独立 Node 连接器。
- `blora connect stop`：把远程连接置为离线，保留登录与凭据。
- `blora connect logout`：清除本机模型 OAuth 与连接器配置，并请求服务端撤销该连接器；用户看到“已退出 CrewRouter（模型与远程连接均已断开）”。

### 9.5 权限与错误提示变化

| 场景 | 现在 | 改后 |
|---|---|---|
| 账户未启用 2FA/Passkey | 生成配对码时被 sudo 拦截 | 设备授权页直接提示“远程连接需要二次验证，请先在安全设置启用双重认证或 Passkey” |
| 只用模型、不想开二次验证 | 可用 API Key | 仍可用“使用 API Key”；一键登录因为包含高风险 scope 不可用 |
| OAuth 登录后模型仍 401 | 当前就是这个问题（空 API Key） | 不再出现；登录即带有 `gateway:invoke` |
| access token 过期 | 无刷新，24h 后失效 | 自动刷新，用户无感；刷新失败才提示“登录已过期，请重新登录” |
| 在控制台撤销应用授权 | 只影响模型 token，连接器仍在线 | 模型调用失败且远程连接断开，界面显示“授权已被撤销，请重新登录” |
| daemon 未启动时登录 | 配对成功但连接器不会上线 | “已登录；启动 daemon 后远程连接生效”，不影响模型调用 |
| 网络失败 | 配对码报错，需要重新生成 | 设备码可继续轮询；过期后提示重新发起登录 |

### 9.6 已有用户的迁移

- **只用 API Key 接模型**：配置与行为不变；连接中心显示“已登录（API Key）”，提供“改用 CrewRouter 登录”按钮，但不强制迁移。
- **已用配对码连接远程**：配置与行为不变；重新用 `login` 会把该连接器重新绑定到 OAuth 授权（建议同一台机器先登录再退出旧配对，避免列表里出现重复设备）。
- **之前 OAuth 授权过但模型不可用**：连接中心会显示“缺少 API Key，模型不可用”，提供“重新登录”按钮；重新登录后恢复正常。
- **同时用 API Key 和配对码**：两份配置继续共存；一键登录成功后统一为 OAuth 模型 + OAuth 连接器。

### 9.7 不变的部分

- 模型切换仍然会更新绑定 Key 的服务端模型队列（最多 10 个），确认流程保留。
- API Key 方式、配对码方式仍可用，作为高级/离线选项。
- 凭据仍然分文件保存（`crewrouter.json` 与 `connector.json`，权限 0600），界面不展示 token 原文，只显示前缀。
- daemon 仍只监听回环地址，远程连接仍是本机主动外连。

### 9.8 需要产品确认的文案与策略

1. 主按钮叫“用 CrewRouter 登录”还是“连接 CrewRouter”：前者强调一次登录，后者延续现有叫法。
2. 是否允许“仅模型登录”（不授权远程连接）：若允许，需要第二组 scope/按钮，和一键登录的目标有冲突；建议只在 API Key 模式提供仅模型。
3. 同一台机器重复登录时，是复用并轮换旧连接器，还是新建一个：建议优先复用（Blora 在 enroll 时带上本地已有的 connectorId），避免控制台出现重复设备。
4. `logout` 是否同时撤销 OAuth 应用授权：建议是，否则模型 token 仍在有效期内。

---

## 10. 两份实施计划

> 实施约定：两侧都直接在各自的 `main` 上工作，不新建分支、不建 worktree。

- CrewRouter 侧：`docs/plans/crewrouter-side-single-oauth-plan.md`
- Blora 侧：`docs/plans/blora-side-single-oauth-plan.md`

## 11. 实施状态（2026-12-10）

两侧均已直接在各自 `main` 上完成实施：

| 侧 | 状态 | 提交 | 说明 |
|---|---|---|---|
| CrewRouter | ✅ | `e79516f8`、`be31a6eb` | CR-1～CR-6：scope 与内置客户端、设备授权绑定 Key、连接器自助注册、撤销联动、端到端测试、开关与迁移 |
| Blora Agent | ✅ | `411ae18`、`2e71a38` | B-1～B-9：设备码/刷新/enroll、daemon import、TUI 连接中心、CLI 与 Web、文档 |

验证：

- CrewRouter：`npm run test:oauth`、`npm run test:oauth-connector`、`test-agent-connector-integration`（配对码旧路径）全部通过。
- Blora Agent：`cargo test`（五个相关 crate）与 `sdks/node npm test` 通过；明细见各自计划的“实施状态”章节。
- 已知环境限制：CrewRouter 的 Chrome CDP 浏览器测试在本机因 `Network.setCookie` 挂起无法执行，独立探针确认与实现无关。

契约对齐：模型平面与远程平面仍保持两份配置（`crewrouter.json` 与 `connector.json`），`crc_` 只用于 WS，`crh_` 只用于网关与管理 API；配对码与 API Key 旧路径保留为高级选项。
