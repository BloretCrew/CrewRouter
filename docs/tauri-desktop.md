# CrewRouter Desktop（Tauri v2 原生架构）

27.0 Beta 起 Desktop 从 Electron 迁移到 **Tauri v2**，界面严格按 BloraDesign3 归档的**晶液（Liquid Glass）**最终规范重写。原生窗口、原生标题栏、原生应用菜单、原生对话框与目录选择、原生窗口材质、原生深链与单实例均由 Tauri / Rust 承担，主进程不再依赖 Electron 或 Node 运行时。

## 职责划分

| 层级 | 实现 | 说明 |
| --- | --- | --- |
| 窗口与标题栏 | Tauri `WebviewWindow`（系统原生 decorations） | 不画 HTML 假窗框或假窗控按钮；macOS/Windows/Linux 使用系统原生标题栏与窗口按钮 |
| 原生材质 | Tauri `windowEffects`（系统支持时） | 不支持的平台安全忽略，晶液退回官方 `--g-fallback` / `--g-fallback-menu` |
| 菜单 | Rust `tauri::menu` | 返回启动页 `CmdOrCtrl+Shift+H`、打开日志目录、重载、缩放、全屏、开发态 DevTools，随语言切换重建 |
| 对话框 / 目录选择 | `tauri-plugin-dialog`（Rust 侧调用） | 删除 Profile、重启/停止本地服务、退出/重启确认与一键配置写入确认都弹系统原生对话框；OpenCode 项目目录用原生目录选择器 |
| 外部浏览器 / 日志目录 | `tauri-plugin-opener`（Rust 侧校验后调用） | URL 先过 Rust URL 策略，拒绝凭据、内网、保留段与敏感 query |
| 深链与单实例 | `tauri-plugin-deep-link` + `tauri-plugin-single-instance` | `crewrouter://connect?serverUrl=...` 只预填启动页，不自动连接 |
| 生命周期 / 配置 / URL 策略 / PKCE | Rust（`src-tauri/src/`） | `profiles.json` 原子写（0600）、SSRF/DNS 校验、`/api/instance` 元数据校验、PKCE S256 + `127.0.0.1` 回环回调 |
| 客户端一键配置 | 独立 Rust 子 crate `src-tauri/crates/client-config` | JSONC 保注释局部编辑、TOML 逐行保注释编辑、JSON5/YAML 安全合并、符号链接/硬链接/属主检查、多文件 staging 回滚与 TOCTOU 复查 |
| Local 运行编排 | 独立 Rust 子 crate `src-tauri/crates/local-runtime` | 环境变量隔离、runtime 配置 0600、PG 原生二进制启停、Node sidecar 进程组管理、健康检查、日志脱敏 |
| 本地 Server 进程 | 独立 Node 22 sidecar 执行 `server.js` | 本地 Server 是 Express 服务（含 `worker_threads` 与外部 `node_modules`），不能低成本用 Rust 重写，只保留这一个 Node 进程 |

## IPC 与远程页面桥安全模型

- Tauri 只注册一个自定义命令 `desktop_invoke(channel, args)`，内部完整复刻原 `ipc.js` 的 24 个 `desktop:*` 通道允许矩阵，信任来源分为 `launcher`、`localConsole`、`remoteConsole`。
- **启动页**（`tauri://localhost` 或 `http://tauri.localhost`）走 Tauri 原生 `invoke` 与 `desktop:status` 事件。
- **远程控制台**（用户自定义 `https://...`）**不授予 `remote.urls` 通配 IPC 权限**，也不给 capabilities 开 `core:*`。桥的 `window.crewrouterDesktop` 通过 Rust 启动的 `127.0.0.1` 回环控制端口通信：
  - 校验 `Host` 必须为 `127.0.0.1:<port>` 或 `localhost:<port>`（防 DNS rebinding）；
  - 校验 `Origin` 精确等于当前 `state.target`，且与主窗口实际 URL 同源（防伪造来源）；
  - CORS 只回显精确 target origin，响应 PNA 预检头 `Access-Control-Allow-Private-Network: true`；
  - `launcher` 专属通道（如 `start-local`、`connect-custom-remote`）在回环桥上一律拒绝；
  - 页面切后台时暂停状态轮询。
- 导航白名单只允许启动页与 `state.target` 同源 URL；其他导航与 `window.open` 一律拦截并交系统浏览器打开。

## 登录与本地会话（一次性票据替代写 Cookie / 注入请求头）

### 官方站登录（Remote）

1. Rust 监听 `http://127.0.0.1:<动态端口>/callback`（5 分钟 TTL，nonce + PKCE S256），打开系统浏览器访问官方站 `/store?helper_login=1...`。
2. 收到合法回调后，Rust 用 `reqwest` 向目标实例 `POST /oauth/desktop-session`（`client_id: crewrouter-desktop` + `code_verifier`）。
3. 服务端消费授权码建立会话，并在响应 JSON 中返回一次性 `loginUrl`：`/oauth/desktop-ticket?ticket=...`（`server/services/account/desktop-login-ticket.js`：内存只存票据 SHA-256，60 秒有效，原子单次消费，固定跳 `/console`）。
4. WebView `navigate` 到 `<target_origin><loginUrl>`，由目标站服务端直接下发 HttpOnly `Set-Cookie` 并 302 到 `/console`。客户端不需要任何跨平台写 Cookie 代码。

### Local 登录（本机会话票据）

Tauri 无 Chromium `webRequest.onBeforeSendHeaders` 钩子，无法给页面所有请求注入 `x-crewrouter-desktop-token`。Local 改为两层凭证：

- Rust 后台（管理调用、取消授权）继续使用 `CR_LOCAL_TOKEN` + `x-crewrouter-desktop-token` 请求头（保留 `validateLocalToken` 原安全语义）。
- WebView 首次进入 Local 时，Rust 后台凭 token 调 `POST /auth/passport/desktop-ticket` 换取一次性 `ticketUrl`，WebView 导航到该 URL 消费票据，在 express-session 中写入 `localDesktopAuthorized = true` 与绑定当前 `http://127.0.0.1:<port>` 的 `localDesktopOrigin`（60 秒单次票据，`server/services/local-desktop-session.js`）。
- 后续 `/auth/passport` 入口、`/auth/passport/redirect-uri` 和回调通过 `validateLocalAccess` 校验该会话（要求 loopback 来源 + session 标记 + origin 精确匹配 server 端口），无需自定义请求头。PassPort OAuth 子窗口使用共享 WebView 数据目录共享同一 session Cookie，子窗口不注入 Desktop 桥脚本。

## 晶液界面规范落点

视觉唯一权威基准为 `BloraDesign3-ARCHIVE` 根 `index.html` 与 `themes/skins/liquid/`（`liquid.css`、`liquid.js`、`icons.css` 及 `themes/core/base.css`），不以 `demos/01-liquid` 或 `original/` 为准。

- **共享引擎不改**：`src/renderer/theme-assets/` 仍由 `npm run prepare:themes` 从主仓 `public/` 逐字节同步（测试强制校验）。Desktop 专属覆盖层为 `src/renderer/desktop-liquid.css`（在 `liquid-material.css` 之后加载），图标与首次默认配色辅助为 `src/renderer/liquid-chrome.js`。
- **玻璃只给控制层**：顶部品牌与工具胶囊、设置侧栏、菜单/下拉浮层、toast 用玻璃；Hero、选择卡、Profile 列表、表单分组、设置详情均在 `--sheet` / `--sheet-2` 纸面。
- **几何与平涂**：同心圆角 `28 → 20 → 12`（分组 18），玻璃 `border: 0`，靠 `--g-depth` 多层内高光与双层软阴影；主按钮、勾选框、开关轨道平涂 `var(--accent)`（`background-image: none`），无彩色外发光。
- **水滴选中态**：设置分类导航带 `data-indicator` + 单个 `.indicator`（`.sidebar-list` 纵向），由生产 `liquid-glass.js` 引擎接管点击滑动（`--glide`）与按住 5px 拖拽吸附；切换分类和切换语言后触发扫描/resize 重算水滴几何。
- **六配色与壁纸**：`mineral`（Desktop 首次默认）/ `ice` / `sand` / `sage` / `iris` / `rose`，斜扫平直色带 SVG 壁纸（换色不改路径）；外观设置面板直接挂载生产 `[data-liquid-settings]`，保留减少透明度、减少动态和性能优先细项。
- **跨引擎光学策略**：
  - Windows（WebView2，Chromium）保留 SVG 位移 `backdrop-filter: url(#...)` 实时透镜；
  - macOS（WKWebView）与 Linux（WebKitGTK）由 `CSS.supports` + UA 双重判定保证不注入 `url(#lens)`，退回归档官方 `--g-fallback`（`blur + saturate + brightness`）高饱和清透模糊 + 多层内高光；
  - WebKit 兼容兜底：`var(--drop-clear, 0)` 默认值、`--glide` 前置 `cubic-bezier` 声明并用 `@supports` 包裹 `linear()`、避免在 Desktop 覆盖层依赖未兜底的相对颜色语法 `oklch(from ...)`。

## 构建与打包

- 开发运行：`npm install && npm start`（先同步 Blora 与晶液资源，再 `tauri dev`，直接以 `frontendDist` 静态目录提供，不需要前端 dev server）。
- 默认测试：`npm test`（Node 桥/静态契约与打包契约测试）+ `npm run syntax` + `cargo test --manifest-path src-tauri/Cargo.toml --workspace`。
- 真机冒烟（Linux）：`CREWROUTER_DESKTOP_SMOKE=1 xvfb-run -a cargo run --manifest-path src-tauri/Cargo.toml --release`，页面加载并确认桥接存在后打印 `CR_TAURI_SMOKE_OK` 并退出。
- Local 真机链路验证（可选，不进默认测试）：先用 `npm run pack:tauri:prepare`（或 `CREWROUTER_RELEASE_ROOT=<release 目录> node scripts/stage-server.js`）准备 staged server 与 PG 二进制，再运行 `CREWROUTER_E2E_SERVER_ROOT=<staging/server> CREWROUTER_E2E_PG_NATIVE_DIR=<PG native 目录> cargo test --manifest-path src-tauri/Cargo.toml -p crewrouter-local-runtime --test e2e_local_stack -- --ignored --nocapture`。覆盖原生 PG initdb/启停、Node sidecar 就绪、`issue_session_ticket` 签票与兑换、Cookie 会话访问 `/auth/passport/redirect-uri` 与干净停止。
- GitHub Actions 全量验证：`build-desktop.yml` 支持 `workflow_dispatch`，可在功能分支通过 `gh workflow run build-desktop.yml --ref <branch>` 手动触发；`test` job 在 xvfb 下跑真实 WebKitGTK 冒烟，`package` job 在 Linux/Windows/macOS(arm64/x64) 打 AppImage/NSIS/DMG。Rust 测试需保持 `-- --test-threads=1`（`client-config` 按原 JS 设计为进程级单写锁）。
- 完整打包（含 Local sidecar 与 PG）：
  - `npm run pack:linux`（AppImage）、`npm run pack:win`（NSIS）、`npm run pack:mac`（DMG），或 `npm run pack`（当前平台默认目标）；
  - 打包前自动执行 `stage:server` + `validate:server-bundle` + `prepare:tauri:local`：后者按目标 Rust triple 准备 Node 22 sidecar（跨架构下载官方发行包并校验 `SHASUMS256.txt`），并把当前平台 `@embedded-postgres/<os>-<arch>/native` 与 `staging/server` 写入 gitignored 的 `src-tauri/tauri.local.conf.json` 的 `resources` / `externalBin`；
  - 纯 Remote 精简包（不带 Node/PG resources）：`npm exec -- tauri build`（不含 `tauri.local.conf.json` 覆盖）。
