# CrewRouter Desktop

> 当前 27.0 Beta 候选版本：`27.0.0-beta.6`。建议首先使用 Remote 模式；Local PassPort 登录需要独立应用凭据。

基于 **Tauri v2 + Rust** 的原生桌面壳，界面严格按 BloraDesign3 归档的**晶液（Liquid Glass）**最终规范实现。保留系统原生标题栏与窗口按钮、原生应用菜单、原生确认对话框与目录选择、原生外部浏览器打开、原生深链与单实例。连接成功后，控制台页面由目标 CrewRouter 提供；Desktop 只负责连接、身份兑换和本机管理桥。

详细架构与登录/票据/晶液规范说明见 [`docs/tauri-desktop.md`](../docs/tauri-desktop.md) 与 [`docs/liquid-glass.md`](../docs/liquid-glass.md)。

## 结构

```text
src-tauri/                          Tauri v2 Rust 主进程与壳配置
  src/                              状态机、桥信任矩阵（desktop_invoke）、原生菜单、窗口、PKCE 登录、URL 策略、ProfileStore、桥脚本
  crates/client-config/             原生 Rust 客户端一键配置（JSONC / TOML / JSON5 / YAML 保注释局部编辑与安全写入）
  crates/local-runtime/             原生 Rust Local Server + PostgreSQL 生命周期与 Node sidecar 进程组管理
  tauri.conf.json                   默认 Tauri 配置（frontendDist 指向 src/renderer 静态目录）
  tauri.local.conf.json             打包前由脚本生成的 Local 覆盖配置（Node sidecar 与 PG/server resources，gitignored）
src/renderer/
  index.html                        启动器与合并后的设置视图（7 个状态视图，Blora 2.1 Web Components）
  launcher.js                       状态快照渲染与业务事件（禁 innerHTML，无凭据落盘）
  styles.css                        布局层（不声明 --blora-* token）
  desktop-liquid.css                严格按归档晶液 themes 参数校准的 .lg-desktop 覆盖层（纸面/玻璃/平涂/水滴/WebKit 兜底）
  liquid-chrome.js                  1.75 线稿 SVG 图标与晶液首次默认配色辅助
  vendor/blora-design/              Blora 2.1.0 官方 CSS 与 Web Components
  theme-assets/                     由 prepare:themes 从主仓 public/ 逐字节同步的晶液引擎
scripts/
  prepare-theme-assets.js           同步主仓晶液主题源
  stage-server.js                   暂存主仓 release 内核到 staging/server（固定生产依赖锁）
  prepare-tauri-sidecar.js          准备 Node 22 sidecar（跨架构下载官方发行包并校验 SHASUMS256）
  prepare-tauri-local-bundle.js     校验 PG 原生二进制与 staged server，生成 tauri.local.conf.json
```

## 开发与测试

Linux 需要 WebKitGTK 4.1 等系统开发包（Fedora 示例：`sudo dnf install webkit2gtk4.1-devel gtk3-devel libsoup3-devel openssl-devel librsvg2-devel`；Debian/Ubuntu：`sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev patchelf`），以及 Rust stable 与 Node 22+。

```bash
npm install
npm start                 # 同步 Blora/晶液资源并运行 tauri dev
npm test                  # Node 桥/视图/打包契约测试
npm run syntax            # node --check 语法检查
cargo test --manifest-path src-tauri/Cargo.toml --workspace   # 全部 Rust 单元测试
npm run test:tauri:smoke   # xvfb-run 下真实 WebKitGTK 窗口冒烟（检查晶液启动页与桥接后自动退出）
```

## 打包

完整包包含 Local 能力（Node 22 sidecar + 原生 PostgreSQL 二进制 + staged Server）：

```bash
npm run pack:linux        # AppImage
npm run pack:win          # NSIS
npm run pack:mac          # DMG
npm run pack              # 当前平台默认目标
```

打包链路会自动执行 `stage:server` → `validate:server-bundle` → `prepare:tauri:local` → `tauri build --config src-tauri/tauri.local.conf.json`。如只需纯 Remote 精简安装包（不含 Node 与数据库二进制）：

```bash
npm run prepare:renderer
npm exec -- tauri build
```

## 远程模式

- **官方站**：Rust 在 `127.0.0.1` 动态端口监听 OAuth PKCE 回环回调，浏览器打开官方站选择实例；Rust 换取一次性登录票据 URL 后让 WebView 直接跳转，由目标站下发 HttpOnly 会话 Cookie。回调 nonce 不匹配时拒绝但不中断等待；5 分钟超时；可用 `CREWROUTER_DEMO_URL` 覆盖官方站地址。
- **自定义地址**：经过 Rust URL 策略（拒绝内网/保留段、凭据与敏感 query、校验全部 DNS 应答）后读取 `/api/instance` 并保存连接元数据。
- `crewrouter://connect?serverUrl=...` 深链只在启动页预填地址，由用户确认后才连接。

## 本地模式（Local）

- Rust `LocalManager` 在应用数据目录生成隔离的 `runtime/config.json`、数据与日志目录，剥离父进程继承的 `CR_*`/`PG*`/`DATABASE_URL` 配置，只监听 `127.0.0.1` 动态端口。
- PostgreSQL 直接使用随包分发的原生二进制（`postgres`/`initdb`/`pg_ctl`）由 Rust 启停，不再经过 Node `embedded-postgres` 包装库。随机数据库密码存于 `runtime/postgres.json`（0600）。
- Local Server 由 Rust 拉起独立 Node 22 sidecar 运行 `server.js`（独立进程组，停止时先 SIGTERM，超时 SIGKILL），日志脱敏写入 `server.log`。
- Tauri 无法跨平台给所有 WebView 请求注入自定义头，因此本地 PassPort 授权改用“Rust 持 token 后台换取一次性会话票据 → WebView 消费票据获得绑定 loopback origin 的 HttpOnly 会话 Cookie”机制；Rust 自身的后台请求继续使用 `x-crewrouter-desktop-token` 请求头。
- Local 需要独立的 PassPort 应用凭据，启动前设置环境变量：

```bash
export CREWROUTER_DESKTOP_PASSPORT_APP_ID="替换为独立应用的ID"
export CREWROUTER_DESKTOP_PASSPORT_APP_SECRET="替换为独立应用的Secret"
```

Beta 安全边界不变：不在安装包内置共享 Secret，不承诺开箱 Local PassPort 登录；Local 登录仅限受控开发/内部测试配置。
