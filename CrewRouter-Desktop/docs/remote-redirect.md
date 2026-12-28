# 远程连接与官方站登录（Tauri 原生壳）

## 官方站登录（Remote → 官方站）

1. 启动页选择“通过官方站连接”，Rust 壳（`src-tauri/src/official_login.rs`）创建 `nonce`、PKCE `code_verifier` / `code_challenge`（S256），并在 `127.0.0.1` 的动态端口启动一次性回调监听（5 分钟超时，可随时取消）。
2. 通过原生 opener 打开系统浏览器：`${CREWROUTER_DEMO_URL 或 https://crewrouter.bloret.net}/store?helper_login=1&state=<nonce>&redirect_uri=http://127.0.0.1:<port>/callback&client_id=crewrouter-desktop&scope=events:report&code_challenge=...&code_challenge_method=S256`。
3. 官方站列出该访问者登录过的 CrewRouter；用户选择后跳到目标实例 `/oauth/authorize`，授权完成后回调 `redirect_uri?code=...&state=<base64url({nonce, router_url})>`。
4. 回调校验：仅 `GET /callback`、`state.nonce` 等于本次 nonce（单次消费）、必须有 `code`、`router_url` 通过 Rust `url_policy` 校验。有效回调关闭回调监听。
5. Rust 后台直接向目标实例 `POST {origin}/oauth/desktop-session`（带 `code`、`client_id`、`code_verifier`），目标服务端返回单次、60s 有效的票据地址 `loginUrl`（`/oauth/desktop-ticket?ticket=...`）。
6. Rust 严格校验 `loginUrl` 必须是 `/oauth/desktop-ticket?` 开头的同源相对路径（拒绝绝对 URL、`//` 与 `://`），随后让主 WebView 直接导航到 `{origin}{loginUrl}`。由目标服务端完成 `issueSession` 并 `302` 到 `/console`、自己 `Set-Cookie`（HttpOnly，https 时 Secure），避免 Rust 手写 HttpOnly Cookie 进 WebView。
7. 服务端不支持票据 `loginUrl` 时给出明确中文错误提示升级服务端，不回退到把 Token 放进 URL 的方式。

Desktop 不持久化授权码或 API Key；会话 Cookie 保存在 Tauri WebView 自己的 Cookie 存储中，与浏览器登录等价。

## 自定义地址

输入 `http(s)` 地址后经 Rust `url_policy` 校验（仅 http/https、禁止凭据/fragment/敏感 query、远程模式拒绝 localhost 与内网 IP、DNS 解析到内网也拒绝），再读取 `/api/instance` 校验 runtime/edition/auth，成功后保存非敏感 profile 并打开目标页面。登录由目标服务器自身页面完成；连接后页面内需要桌面能力时通过回环 HTTP RPC 桥（校验 Host/Origin 与权限矩阵）通信。

## 深链

由 `tauri-plugin-deep-link` 与单实例参数处理 `crewrouter://connect?serverUrl=...`：只会唤起主窗口、打开启动页并预填服务器地址表单，需要用户确认后才连接。旧版基于 state 的 Demo 转向流程已移除。
