# Blora 侧实施计划：一次 OAuth 同时接入模型与远程连接

> 目标：Blora 发起一次 OAuth 设备授权，自动完成 `crewrouter.json`（模型）与 `connector.json`（远程连接）两份配置；模型调用与远程连接都可用。
> 依赖：CrewRouter 侧 `crewrouter-side-single-oauth-plan.md` 的 CR-1～CR-4 已部署。
> 非目标：不合并两份配置文件、不改连接器 WS 协议、不删除 API Key/配对码旧路径。

## 0. 基线与工作方式

- 仓库：`/root/work/Blora-Agent`
- 基线：当前 `main`（`dc4925e`）。
- **全程直接在 `main` 上工作，不新建分支、不建 worktree。** 开工前确认 `git branch --show-current` 输出 `main`；若工作区有未提交改动，先确认归属再继续。
- 拆分原则：先协议与刷新（B-1～B-3），再 daemon 接入（B-4～B-5），最后 UI/CLI/Web（B-6～B-8）。

## 1. 接口与数据结构

### 1.1 新增客户端方法（`blora-crewrouter`）

```rust
pub struct ConnectorEnrollment {
    pub connector_id: String,
    pub token: String,
    pub ws_url: String,
    pub replaced_connector_id: Option<String>,
}

pub fn enroll_connector(
    base_url: &str,
    access_token: &str,
    name: &str,
    platform: &str,
    version: &str,
    previous_connector_id: Option<&str>,
) -> Result<ConnectorEnrollment, CrewError>;

pub fn refresh_oauth(base_url: &str, credential: &OAuthCredential)
    -> Result<OAuthCredential, CrewError>;
```

### 1.2 新增 daemon 端点

```text
POST /api/connector/import
{
  "server": "https://crewrouter.com",
  "connectorId": "conn_...",
  "token": "crc_...",
  "wsUrl": "wss://.../api/connectors/ws",   // 可选，缺省时推导
  "name": "my-workstation"
}
-> ConnectorStatusSnapshot
```

capability：`connector.import`。

## 2. 任务分解

### B-1 OAuth 协议对齐（设备码、scope、刷新、enroll）

文件：

- `crates/blora-crewrouter/src/device_oauth.rs`
- `crates/blora-crewrouter/src/lib.rs`

改动：

1. 设备码申请端点改为 `POST /oauth/device/code`；若返回 404（旧服务端），回退 `POST /oauth/device/authorize`。
2. `DEFAULT_SCOPE` 改为：
   ```text
   gateway:invoke console:read keys:manage connector:manage
   ```
   提供 `scope_for(remote: bool)`：`remote=false` 时去掉 `connector:manage`（供“仅模型登录”预留）。
3. `poll_device_code` 解析 token 响应中的 `api_key_id`，写入 `OAuthCredential.api_key_id`。
4. 新增 `refresh_oauth()`：表单 `client_id=blora-agent&grant_type=refresh_token&refresh_token=...`，解析新的 access/refresh/expires_in/scope/api_key_id。
5. 新增 `enroll_connector()`：`POST /api/user/connectors/enroll`，Bearer 用 access token，body 带 `name/platform/version/previousConnectorId`。

测试（沿用 `src/http_tests.rs` 的 `TcpListener` 风格）：

- 设备码端点路径与 scope 表单正确；
- token 响应含 `api_key_id` 时能解析；
- refresh 请求体正确，响应轮换后字段完整；
- enroll 带 Bearer 与 `previousConnectorId`，响应解析正确。

### B-2 刷新协调（单飞 + 跨进程文件锁）

新增文件：`crates/blora-crewrouter/src/oauth_refresh.rs`
依赖：`fs4.workspace = true`（工作区已有）。

核心函数：

```rust
pub fn refresh_connection_if_stale(used_access_token: &str) -> Result<Option<Connection>>;
pub fn ensure_fresh(connection: &Connection, skew_secs: i64) -> Result<Connection>;
```

算法：

1. 取 `crewrouter.json` 路径，打开/创建 `crewrouter.json.lock`，用 `fs4` 排他锁（带超时重试，例如 5 秒）。
2. 拿到锁后重新 `load_connection()`：
   - 若磁盘上的 access token 已不同于 `used_access_token`，说明别的进程刚刷新过，直接返回新连接，不再刷新；
   - 若 `expires_at - now > skew`，返回当前连接；
   - 否则用磁盘上的 `refresh_token` 调 `refresh_oauth`，成功后用现有原子写（`save_connection_at`）落盘，返回新连接。
3. 进程内再用 `Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>` 做单飞，避免同进程多线程重复拿文件锁。
4. 刷新失败（`invalid_grant` / `invalid_token`）时返回明确错误，由调用方标记“需要重新登录”，不要重试旧 refresh（服务端有重用侦测）。

测试：

- 两个线程并发用同一旧 access token 触发刷新，mock 服务端只收到一次 refresh 请求，两线程最终拿到同一新 token；
- 模拟“另一进程已刷新”：磁盘 token 已更新，直接返回而不发请求；
- 刷新失败不覆盖原文件。

### B-3 Provider 使用 OAuth token 并在 401 时刷新

文件：`crates/blora-model/src/crewrouter.rs`

改动：

1. Bearer 选择：`oauth` 存在时用 `oauth.access_token`，否则用 `api_key`。
2. 发送前若 `oauth` 的 `expires_at` 距现在不足 60 秒，先 `ensure_fresh`。
3. 匹配 `ureq::Error::Status(401, _)`：调用 `refresh_connection_if_stale(used_token)`，用新连接重试一次；仍 401 则返回可分类错误（提示重新登录）。
4. 其余 `ureq::Error` 继续走 `http::map_error`。

测试（`crates/blora-model/src/crewrouter_tests.rs`）：

- mock 服务端第一次 401、第二次 200 SSE：断言请求头从旧 token 换成新 token，且只刷新一次；
- 无 oauth 时仍用 `api_key`，行为不变。

### B-4 Daemon 导入连接器凭据

文件：

- `crates/blora-server/src/connector/mod.rs`
- `crates/blora-server/src/connector/config.rs`
- `crates/blora-server/src/system_api.rs`
- `crates/blora-tui/src/daemon_client/connector_api.rs`

改动：

1. `POST /api/connector/import`：
   - 校验 `server`（`validate_server_url`）、`token` 非空、`connectorId` 形状；
   - `wsUrl` 缺省时 `derive_ws_url`，显式时 `validate_ws_url`；
   - 写 `connector.json`（复用 `write_config_file`，0600），调用 `apply_paired_config`；
   - 返回 `ConnectorStatusSnapshot`。
2. `routes()` 增加路由；capability 列表增加 `connector.import`（与现有 `connector.status/pair/reconnect/unpair` 同处）。
3. `DaemonClient` 增加 `connector_import(...)`，沿用 `require_connector_capability("connector.import")`。
4. `tests`：import 后 `snapshot().paired == true`，配置文件权限与内容正确；非法 URL 被拒。

### B-5 TUI 授权成功后自动建立两份配置

文件：

- `crates/blora-tui/src/add_provider.rs`
- `crates/blora-tui/src/provider_jobs.rs`
- `crates/blora-tui/src/provider_dialog.rs`

改动：

1. `OAuthUpdate::Authorized` 分支：
   - 构造 `Connection { base_url, api_key: "", key_id: None, oauth: Some(credential) }`，保存；
   - 若 scope 含 `connector:manage`：
     - 调 `enroll_connector(base, access_token, hostname, OS, version, 本地已有 connectorId)`；
     - 有 daemon：`DaemonClient::connector_import(...)`；
     - 无 daemon：直接写 `connector.json` 并提示“启动 daemon 后远程连接生效”。
   - 模型登录成功、连接器注册失败时分开提示，不要整体回滚模型配置。
2. `provider_jobs.rs` 的 `OAuthDrain` 增加 `connector` 状态，供 UI 显示“远程连接已建立/待启动 daemon”。
3. `provider_dialog.rs` 的 CrewRouter 行：
   - `available = !api_key.is_empty() || oauth.is_some()`；
   - OAuth 但无 access token/已过期时显示“需要重新登录”，不可选。

测试：

- OAuth 成功 + enroll 成功的 mock 路径：两份配置都写入，daemon import 被调用；
- enroll 失败：`crewrouter.json` 保留，显示警告；
- 无 daemon：只写 `connector.json`，状态提示正确；
- `provider_options` 对 OAuth-only 连接标记可用（与 §4.2 修复一起）。

### B-6 统一连接中心（TUI）

按总设计文档第 7.4 节实施，具体拆分：

文件：

- `crates/blora-tui/src/view/connect_dialog.rs`
- `crates/blora-tui/src/view.rs`（导出 / Hit 映射）
- `crates/blora-tui/src/connect_wizard.rs`
- `crates/blora-tui/src/main_daemon.rs`
- `crates/blora-tui/src/provider_dialog.rs`

改动：

1. `ConnectDialog` 增加 `section: Model | Remote`、模型状态字段、`selected_model_action`、`outcome: Option<ConnectOutcome>`。
2. `ConnectOverviewActionId` 增加 `Login`、`ModelSetup`、`BrowseModels`、`ModelDisconnect`。
3. 主按钮“用 CrewRouter 登录”触发现有 `OAuthPoll`（可复用 `add_provider` 的 `OAuthPoll`，或把设备码流程抽成共享模块）。
4. `main_daemon.rs` 在 `/connect` 分发后消费 `ConnectOutcome`：
   - `OpenModelSetup` → AddProvider；
   - `BrowseModels` → ProviderDialog 选中 crewrouter；
   - `Login` → 关闭 Connect，打开 AddProvider 并自动开始 OAuth。
5. 供应商行未连接时打开 Connect，而不是直接 AddProvider；已连接时保留模型库，并在底部提供“远程连接”入口。
6. 所有新增等待行使用 `view/text_helpers.rs` 的 `spinner(tick)`。

测试：

- 键盘：Connect → 登录 → 返回后远程状态保留；
- 渲染：两分区标题、未连接/已连接文案、spinner；
- 指针：各动作命中区域。

### B-7 CLI 与 npm 分发

文件：

- `crates/blora-cli/src/cli_schema.rs`
- `crates/blora-cli/src/connect_commands.rs`（新增）
- `crates/blora-cli/src/command_dispatch.rs`
- `crates/blora-cli/src/main.rs`
- `npm/blora-agent/bin/blora.js`
- `sdks/node/connector-cli/*`（兼容路径）

改动：

1. 新增 `Commands::Connect { command: ConnectCommands }`：
   ```text
   blora connect login [--server URL] [--name NAME] [--model-only]
   blora connect status
   blora connect start        # daemon 重连
   blora connect stop         # 置离线，保留凭据
   blora connect logout       # 清两份配置并撤销连接器
   blora connect pair ...     # 旧配对码，标记 deprecated
   ```
2. `login` 实现：
   - 复用 `device_oauth` 申请设备码，打印 URL、用户码；
   - 轮询（`spinner` 或纯文本）；
   - 成功后保存 `crewrouter.json`，调 enroll，再通过 daemon `/api/connector/import` 落盘；
   - 输出模型与远程两行状态。
3. `logout`：先 `DELETE /api/user/connectors/:id`（用 OAuth token），再清 `crewrouter.json` 与 `connector.json`；失败也清本地并提示服务端可能仍在线。
4. `stop`：daemon 增加 `POST /api/connector/pause`（capability `connector.pause`），只停 WS 保留凭据。
5. npm 包装：
   - `args[0] === "connect"` 且 Rust 二进制存在时，转发给 Rust 二进制；只有二进制缺失时才走 `sdks/node/connector-cli`。
   - `sdks/node/connector-cli` 保持兜底，但 `pair/status/logout` 优先调用 daemon `/api/connector/*`（避免两个 host 互踢）。

测试：

- `blora-cli` 参数解析与命令分发单测；
- mock OAuth/daemon 的 login/status/logout 集成测试；
- `sdks/node/test/connector-cli.test.js` 增加 daemon 优先分支。

### B-8 Web 工作台

文件：

- `web/workbench.js`
- `crates/blora-server/src/workbench/routes.rs`（如 bridge 需要代理）

改动：

1. “连接 CrewRouter”窗口分两段：
   - 模型接入：保留现有 API Key 表单，增加“用 CrewRouter 登录”入口（显示用户码与链接）；
   - 远程连接：显示 `/api/connector/status`，提供登录/重连/离线。
2. 若 `bridge().api` 有白名单，增加 `/api/connector/status|import|pause` 的代理（控制令牌只在服务端）。
3. 抽屉标题统一为“连接 CrewRouter”。

测试：`scripts/web-commands.test.cjs`、`scripts/web-parity-browser-test.cjs` 增补窗口段落与状态断言。

### B-9 文档与迁移提示

- `docs/architecture/providers.md`：CrewRouter 行同时管理模型与远程，但凭据分离。
- `docs/protocols/connector.md`：增加 daemon 拖管与 OAuth 注册模式。
- `README.md`：`blora connect login` 为主，`pair` 标记兼容。
- 旧 OAuth-only 连接（`api_key == ""` 且无可用 `oauth`）在 UI 显示“需要重新登录”。

## 3. 兼容与迁移

- API Key、配对码路径保留；`provider_options` 继续识别 `api_key` 连接。
- 检测旧 OAuth 连接：`oauth.is_some()` 但 `expires_at` 已过且无 refresh，或 `api_key` 为空且 access token 为空 → 提示重新登录。
- 刷新失败（`invalid_grant`）时清理 `oauth` 但保留 `base_url`，提示重新登录，不删除用户配置。
- 不在本计划内合并 `crewrouter.json` 与 `connector.json`。

## 4. 测试矩阵

```bash
cargo test -p blora-crewrouter
cargo test -p blora-model
cargo test -p blora-server
cargo test -p blora-tui
cargo test -p blora-cli
scripts/check.sh
# 若改 Node：
cd sdks/node && npm test
```

手工端到端（CR origin/main）：

1. `blora daemon start --background`
2. `blora connect login --server https://crewrouter.com`
3. 浏览器确认（含 2FA）→ 终端两行状态均为已连接/在线
4. `/provider` 浏览模型库并切换模型，发起一次真实对话
5. CrewRouter 网页对本机发起一次远程 run
6. 等待超过 15 分钟后再发起对话，确认静默刷新
7. 在控制台撤销 OAuth 授权：模型 401、连接器离线；重新 login 恢复
8. `blora connect stop` 后离线但凭据保留；`logout` 后两份配置清除且连接器被撤销

## 5. 风险与回滚

| 风险 | 缓解 |
|---|---|
| refresh 重用导致整链吊销 | 文件锁 + 单飞 + 刷新前重读磁盘；失败不重试旧 refresh |
| 多进程同时刷新 | `fs4` 排他锁；锁超时后返回“稍后重试” |
| access 仅 15 分钟 | 请求前 60 秒缓冲刷新；长连接只在请求开始时校验，不影响流式输出 |
| CR 尚未部署 | 设备码 404 时回退旧端点；enroll 405/404 时保留模型登录并提示远程不可用 |
| 控制台重复设备 | enroll 带 `previousConnectorId`；无旧 ID 时提示用户撤销旧连接器 |
| 旧客户端被新 CR 影响 | CR 侧全部增量；Blora 保留 API Key/配对码 |

回滚：

- Blora 侧关闭新入口即可（环境变量或隐藏开关），旧路径仍可用；
- 已写入的 `connector.json` 可被旧的 `/connect` 管理；
- 不修改现有配置文件格式，无需数据迁移。

## 6. 里程碑与依赖

| 里程碑 | 内容 | 依赖 | 可验证结果 |
|---|---|---|---|
| M1 | B-1～B-3 | CR-1、CR-2 已部署 | OAuth 登录后模型调用可用，15 分钟自动刷新 |
| M2 | B-4、B-5 | CR-3 已部署 | 一次登录同时写入两份配置，远程连接在线 |
| M3 | B-6、B-7、B-8 | M2 | TUI/CLI/Web 同一入口与命令 |
| M4 | B-9 | M3 | 文档、迁移提示、发布说明 |

建议每个里程碑单独提交与验收，M1 可以先于 UI 合并，让 OAuth 模型路径先恢复可用。
## 7. 实施状态（2026-12-10）

Blora 侧 B-1～B-9 已全部完成并提交 `main`：

- 提交 `411ae18`：功能实现（B-1～B-9）。
- 提交 `2e71a38`：测试 mock 读取完整请求，消除偶发连接重置。

| 任务 | 状态 | 主要落点 |
|---|---|---|
| B-1 | ✅ | `blora-crewrouter/src/device_oauth.rs`：`/oauth/device/code` + 旧端点回退、四项 scope、`api_key_id`、`refresh_oauth`、`enroll_connector` |
| B-2 | ✅ | 新增 `blora-crewrouter/src/oauth_refresh.rs`：文件锁 + 进程内单飞、刷新前重读、失败不覆盖 |
| B-3 | ✅ | `blora-model/src/crewrouter.rs`：OAuth Bearer、60 秒缓冲刷新、401 采用磁盘新凭据重试一次 |
| B-4 | ✅ | `blora-server/src/connector/mod.rs`：`/api/connector/import`、`/api/connector/pause` 与 capability；`DaemonClient` 对应方法 |
| B-5 | ✅ | `add_provider.rs` / `provider_jobs.rs` / `provider_dialog.rs`：登录后写两份配置，enroll + daemon import，OAuth-only 可用性判定 |
| B-6 | ✅ | `view/connect_dialog.rs` / `connect_wizard.rs` / `main_daemon.rs` / `main_keyboard.rs`：模型 + 远程两区连接中心与 Outcome 消费 |
| B-7 | ✅ | `blora-cli/src/connect_commands.rs`：`blora connect login/status/start/stop/logout`，`pair` 标记兼容；npm 转发原生二进制；Node CLI 优先 Daemon |
| B-8 | ✅ | `web/workbench.js` 双分区连接窗口；`/api/crewrouter/oauth/device|poll` 与 `/api/connector/*` 复用同源路由 |
| B-9 | ✅ | `providers.md`、`connector.md`、`README.md` |

验证：`cargo test -p blora-crewrouter -p blora-model -p blora-server -p blora-tui -p blora-cli`
全部通过（20 / 29 / 86 / 860 / 56）；`sdks/node npm test` 与 `scripts/check-sdk-node.sh` 通过；
新增 Web 结构测试通过。已知既有问题：`scripts/web-commands.test.cjs` 的目录同步断言与
工作区级 `clippy -D warnings` 在本次改动前即失败，与本次实现无关。
