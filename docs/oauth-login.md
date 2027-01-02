# CrewRouter OAuth 登录与授权体系

> 更新：2026-12-24。全面说明 CrewRouter 的用户登录体系（PassPort、飞书、Team 联邦 OAuth/OIDC、插件商店独立 PassPort）与自有 OAuth 2.0 授权服务（授权码 + PKCE、设备码、首次使用自动注册、RFC 7591 动态注册、RFC 9728 / MCP 发现、GitHub Actions OIDC 及上游供应商 OAuth Token）。

仓库内存在多个职责不同的 OAuth / OIDC 体系，按角色区分如下：

| 编号 | 体系 | 谁登录/授权谁 | CrewRouter 角色 | 当前状态 |
| --- | --- | --- | --- | --- |
| 1 | Bloret PassPort 主登录 | 用户 → CrewRouter | OAuth 客户端 | Personal / Desktop Local 唯一登录方式；Team 可选 |
| 2 | 飞书企业登录 | 用户 → CrewRouter | OAuth 客户端 | Team 实例可选（`auth_mode=feishu`）；与密码登录并存 |
| 3 | Team 联邦 OAuth / OIDC 登录 | 用户 → CrewRouter | OAuth / OIDC 客户端 | 仅 Team 版（非 Desktop Local）可用；支持 GitHub、Claude、Google、Apple、X、ChatGPT、LinuxDo、Discord、Microsoft |
| 4 | 插件商店 PassPort | 商店访客 → CrewRouter 商店 | OAuth 客户端 | 已迁移至独立私有门户项目；身份与主站隔离 |
| 5 | CrewRouter OAuth 2.0 授权服务 | Desktop / CLI / Blora Agent / MCP / 第三方应用 → CrewRouter | 授权服务器 | 正式；PKCE + 授权码 + 设备码 + 刷新令牌轮换 + 首次使用自动注册 + RFC 7591 动态注册 + RFC 9728/8414 发现 |
| 6 | GitHub Actions OIDC | CI Workflow → CrewRouter | Token 兑换服务端 | 预览；`POST /oauth/github-actions` 换取 10 分钟短期 `crh_...` 令牌（见 [github-actions-oidc.md](./github-actions-oidc.md)） |
| — | 旧版 GitHub 登录 | 用户 → CrewRouter | 原 OAuth 客户端 | 已停用，`/auth/github-legacy` 固定返回 410；新版请使用 `/auth/github` |
| 附 | 上游供应商 OAuth Token | CrewRouter → 上游供应商 | 令牌持有方 | 用于额度查询与上游调用，管理端导入 `auth.json`，不在 CrewRouter 内走登录流程 |

---

## 1. 实例认证策略与端点总览

实际允许的登录方式由 `server/utils/instance-edition.js` 的 `metadata()` 与 `server/services/account/signup-policy.js` 的 `providerAvailable()` 共同决定：

| runtime / edition | 允许的登录方式 |
| --- | --- |
| `runtime=desktop-local` | 仅 `passport`（Bloret PassPort） |
| `edition=personal` | `passport`（主登录）+ `passkey` |
| `edition=team` | `password` + 初始化时选择的 `feishu` 或 `passport` + `passkey` + 管理员启用的联邦登录（`github`、`claude`、`google`、`apple`、`x`、`openai`、`linuxdo`、`discord`、`microsoft`） |

- `auth_mode` 存在 `settings` 表，只允许 `feishu` / `passport`，在 `setup_complete` 写入后冻结；未设置时默认 `feishu`。见 `server/utils/auth-mode.js`。
- Team 实例即使选择 `auth_mode=passport`，仍同时允许密码登录与联邦登录；真正“仅 PassPort”的只有 `personal`（无本地密码）与 `desktop-local`。
- OOBE 入口：`/setup`。Personal 走 PassPort 授权完成初始化；Team 先选账号系统模式，飞书模式通过 `/api/setup/admin` 创建管理员。
- 登录页读取 `GET /auth/status` 决定显示哪些入口，返回 `auth`、`authMode`、`passportConfigured`、`feishuEnabled` 及各联邦登录提供方的启用状态；Desktop Local 额外返回 `passportOrigin`。不返回任何凭据。
- Personal / Desktop Local 缺少 PassPort 凭据时，登录入口直接不可用，不会回退到匿名或共享凭据。

### 1.1 认证与授权端点总览

| 方法 | 路径 | 体系 | 鉴权要求 |
| --- | --- | --- | --- |
| GET | `/auth/status` | 全站登录状态 | 否 |
| POST | `/auth/login` | 密码登录（Team） | 否 |
| GET | `/auth/passport` | PassPort 主登录入口 | 否 |
| GET | `/auth/passport/callback` | PassPort 主登录回调 | 否（校验 state） |
| GET | `/auth/passport/redirect-uri` | PassPort 回调地址探测 | 否 |
| GET | `/auth/passport/cancel` | Desktop Local 取消授权 | 否（校验 Desktop token） |
| GET | `/auth/feishu` | 飞书登录入口 | 否 |
| GET | `/auth/feishu/callback` | 飞书登录回调 | 否（校验 state） |
| GET | `/auth/feishu/status` | 飞书登录是否可用 | 否 |
| GET | `/auth/feishu/pending` | 飞书待绑定信息 | 绑定会话 |
| POST | `/auth/feishu/bind` | 飞书绑定已有账号 | 绑定会话 |
| GET | `/auth/{provider}` | Team 联邦登录入口（`github`/`claude`/`google`/`apple`/`x`/`openai`/`linuxdo`/`discord`/`microsoft`） | 否（已登录可发起绑定） |
| GET / POST | `/auth/{provider}/callback` | Team 联邦登录回调（Apple 同时支持 POST） | 否（校验 state） |
| GET | `/auth/{provider}/status` | 当前账号该提供方绑定状态 | 会话 |
| POST | `/auth/{provider}/unbind` | 解绑当前账号该提供方 | 会话 |
| GET | `/api/account-bindings` | 列出当前账号全部外部身份绑定与可用性 | 会话 |
| POST | `/api/account-bindings/:provider/unbind` | 统一解绑入口 | 会话 |
| GET / PUT | `/api/admin/{provider}-login` | 联邦登录配置管理（含 `feishu` 与上述 9 个提供方） | 管理员 |
| GET | `/oauth/authorize` | 自有 OAuth 授权入口 | 会话 |
| GET | `/oauth/authorize/info` | 授权确认页数据 | 会话 |
| POST | `/oauth/authorize/approve` | 同意/拒绝授权 | 会话 + CSRF |
| POST | `/oauth/authorize/passkey` | 授权确认页 Passkey step-up 验证 | 会话 + CSRF |
| POST | `/oauth/device/code` | RFC 8628 设备授权申请 | 公开（按客户端类型鉴权） |
| GET | `/oauth/device` | 设备授权用户码确认页 | 会话 |
| POST | `/oauth/device/authorize` | 同意/拒绝设备授权 | 会话 + CSRF |
| POST | `/oauth/token` | `authorization_code` / `refresh_token` / `device_code` 换取令牌 | 公开（token/客户端鉴权） |
| POST | `/oauth/desktop-session` | Desktop 授权码 + PKCE 换 Web Session | 公开（PKCE） |
| GET | `/oauth/me` | 获取当前 OAuth 令牌对应的账户与有效权限 | OAuth `crh_...` |
| GET | `/oauth/authorizations` | 当前用户活跃授权链列表 | 会话 / OAuth(`authorizations:manage`) |
| POST | `/oauth/authorizations/revoke` | 吊销指定授权链 | 会话 / OAuth(`authorizations:manage`) |
| POST | `/oauth/revoke` | RFC 7009 令牌吊销 | 公开（token 鉴权） |
| POST | `/oauth/register` | RFC 7591 动态客户端注册 | 公开 |
| POST | `/oauth/github-actions` | GitHub Actions OIDC 兑换 `crh_...` | 公开（OIDC JWT 鉴权） |
| GET | `/.well-known/oauth-authorization-server` | RFC 8414 授权服务器元数据 | 公开 |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728 受保护资源元数据（MCP） | 公开 |
| GET | `/.well-known/oauth-protected-resource/mcp` | RFC 9728 MCP 子路径元数据 | 公开 |

---

## 2. Bloret PassPort 主登录

### 2.1 配置

`server/config-loader.js` 中的顶层 `passport`：

```json
{
  "passport": {
    "appId": "",
    "appSecret": "",
    "redirectCallbackHost": ""
  }
}
```

环境变量：

| 环境变量 | 配置路径 |
| --- | --- |
| `CR_PASSPORT_APP_ID` | `passport.appId` |
| `CR_PASSPORT_APP_SECRET` | `passport.appSecret` |
| `CR_PASSPORT_REDIRECT_CALLBACK_HOST` | `passport.redirectCallbackHost` |

补充说明：

- `baseUrl` 默认 `https://passport.bloret.net`，只能通过 `config.json` 设置；主登录环境变量映射中没有 `CR_PASSPORT_BASE_URL`。
- `redirectCallbackHost` 仍保留在默认配置与环境变量映射中，但 `passport-auth.js` 当前不读取它；回调来源由 `app.publicOrigin` 或请求 Host 推导。
- 凭据校验在 `server/utils/passport-credentials.js`：
  - 拒绝空白/控制字符、模板占位值（`your-*`、`change-me`、`<...>` 等）；
  - 拒绝历史已公开的共享 Secret（按 SHA-256 指纹）；
  - 环境变量显式设为空字符串会清空配置文件中的值，不会回填默认共享凭据。
- 无论主登录还是商店登录，缺少有效凭据时都保持关闭，不做降级。

### 2.2 服务端流程

入口与回调都在 `server/routes/passport-auth.js`，挂载于 `/auth`。

**发起：`GET /auth/passport`**

1. Desktop Local 先校验 `x-crewrouter-desktop-token`（`CR_LOCAL_TOKEN`，仅本机回环地址）。
2. 检查实例 `metadata().auth.methods` 是否包含 `passport`；不包含则返回“不支持”。
3. 检查 `hasPassportCredentials(config.passport)`；未配置时：
   - 普通 Server 跳 `/?error=passport_not_configured`；
   - Desktop Local 返回 503 页面。
4. 计算回调地址：
   - Server：`config.app.publicOrigin` 优先，否则由 `req.protocol` + `Host` 推导；最终固定为 `{origin}/auth/passport/callback`。若请求带 `redirect_origin`，必须与该 origin 完全一致。
   - Desktop Local：必须是 `http://127.0.0.1|localhost|[::1]:{config.app.port}`，且 `redirect_origin` 必须匹配当前 Local origin。
5. 生成 state：
   - Server：`server/utils/passport-login-state.js` 写入 `req.session.passportLogin`，包含 state（32 字节 hex）、sessionID、origin、context（`[baseUrl, appId]` 的 JSON）、invite、5 分钟过期时间；同时清理旧 `passportState` / `passportInvite`。
   - Desktop Local：`server/utils/local-passport.js` 使用进程内 `pendingStates` Map + `req.session.localPassportState`，同样 5 分钟；同一 session 发起新授权会使旧 state 失效。
6. state 同时放进回调地址的 query 与授权 URL 的 `state` 参数（兼容只回传 code、不保留 query 的提供方）。
7. 跳转 `${baseUrl}/app/oauth?app_id=...&redirect_uri=...&state=...`。

**回调：`GET /auth/passport/callback`**

1. 校验 state：必须为 64 位 hex、与 session 中完全一致、sessionID/origin/context 匹配、5 分钟内、未被消费；同一进程用有界 Map 拒绝并发重放。
2. 先持久化“已消费”状态，再发起外部交换；跨进程的一次性仍依赖 IdP 的一次性 code。
3. 用 code 换身份：`server/utils/passport-verifier.js`
   - 主登录使用 **POST** `${baseUrl}/app/verify`，JSON 体 `{ app_id, app_secret, code }`，并要求响应包含 `apptoken`；
   - 商店使用 **GET** 同一端点，不要求 `apptoken`；
   - 只接受 HTTPS、无凭据/查询/fragment 的 base URL；
   - 固定 DNS 解析结果、禁止重定向、总超时 10 秒、响应上限 64 KiB；
   - 严格检查 UTF-8/JSON/身份字段；只返回 `username`、`admin`、`nickname`、`email`、`avatar`（主登录还保留 `apptoken`），不记录或透传密码等字段。
4. 用户落库（事务内）：
   - 按 `users.passport_username` `FOR UPDATE` 查找；
   - 不存在时：
     - 若 `setup_complete` 不存在且用户数为 0，则本次授权创建初始管理员；
     - 否则必须提供有效 `invite`（邀请码），无邀请返回 403；
     - 创建 `users`，写 `passport_username`、昵称/邮箱/头像，`is_admin` 由是否首管理员决定，`balance=10`；
     - 同时创建默认 API Key（名为 `CrewRouter`，模型 `claude-fable-5`）、加入默认/个人 Team、播种默认注入提示词；
     - 首管理员写入 `setup_complete`（`method=passport-authorized`）。
   - 并发通过 `AUTH_MODE_LOCK` 与 `731947` 两个 advisory lock 串行化。
5. 成功后 `session.regenerate()`，写入 `req.session.user`，调用 `reportLoginEvent()`，跳 `/console`。
6. 失败状态码：state 无效 400、PassPort 未配置 503、实例不支持 403、邮箱冲突 409、其他 502。

**Desktop Local 回调差异**

由 `localCallback()` 处理：

- 必须带 Desktop token，且来源为回环地址；
- state 在异步交换前消费，并多次 `assertActive()`，取消/过期后不允许继续；
- 身份必须同时含 `username` 与 `apptoken`；
- 用户绑定规则（`chooseLocalUser()`）：
  - 已存在 `passport_username` 的用户：必须恰好一个、身份相同、且是管理员；
  - 没有绑定身份但已有用户：只有“唯一管理员且没有邮箱、密码、GitHub、飞书、2FA、PassKey”的旧本地管理员可被自动绑定；
  - 否则创建新用户。
- 创建个人 Team、写入全部可用模型、写 `setup_complete`（`method=local-passport-authorized`）；
- 成功后 session 标记 `localPassportAuth=true`，每请求由 `localSessionGuard()` 重新核对数据库中的 `passport_username` 与 `is_admin`。

**其他端点**

| 端点 | 作用 |
| --- | --- |
| `GET /auth/passport/redirect-uri` | 返回本实例将使用的回调地址；Desktop Local 或来源不合法时按本机规则返回 403 / 需确认 |
| `GET /auth/passport/cancel` | 仅 Desktop Local；校验 token、清空 pending state 并销毁会话，返回 204 |

### 2.3 前端与桌面端

- `public/pages/index.html`、`public/pages/plain-login.html`：根据 `/auth/status` 显示 PassPort / 飞书 / 联邦登录按钮；Desktop Local 隐藏密码表单并显示本地授权说明。
- `public/pages/setup.html`：OOBE 的 PassPort 授权入口，先请求 `/auth/passport/redirect-uri`，必要时让用户确认公网回调 origin。
- 邀请参数：登录页把 `?invite=` 暂存到 `sessionStorage`，再拼到 `/auth/passport?invite=...`。
- Desktop：`CrewRouter-Desktop/src/app/local-passport.js` 拦截本地 `/auth/passport`，在独立安全窗口内完成授权，导航仅允许 PassPort 来源、已知第三方授权域、目标实例回调和 `/console`；取消时调用 `/auth/passport/cancel`。

---

## 3. 飞书企业登录

### 3.1 配置

优先级：`settings` 表 `key='feishu_login'` → `config.feishu` → 环境变量 `CR_FEISHU_APP_ID` / `CR_FEISHU_APP_SECRET` / `CR_FEISHU_TENANT_KEY`。

- `enabled=true` 且存在 `appId` 才对外可用（`isFeishuLoginAvailable()`）；`config` 回退时 `enabled` 直接由 `appId` 是否存在决定。
- 管理后台：
  - `GET /api/admin/feishu-login` 返回配置，`appSecret` 脱敏为 `********`；
  - `PUT /api/admin/feishu-login` 保存配置；启用时必须填 App ID，且已有 Secret 或本次提供 Secret；写审计日志。
- `GET /auth/feishu/status` 是公开端点，只返回 `{ enabled }`，供登录页判断是否显示按钮。
- 配置保存后会清空 App Access Token 缓存。

### 3.2 登录流程（`server/routes/feishu.js`）

1. **入口 `GET /auth/feishu`**
   - 检查实例允许 `feishu`；检查 `enabled` 与 `appId`；
   - 回调地址 `buildRedirectUri()`：`app.publicOrigin` 优先；否则依次使用 `x-forwarded-host`、`Host`、`x-forwarded-proto`/`req.protocol`；最后回退到 `http://localhost:{port}` 或 `https://{host}`；
   - state 为 16 字节 hex，存入 session，TTL 10 分钟，同时保存配置哈希（`appId + appSecret + tenantKey`）；
   - 跳转 `https://open.feishu.cn/open-apis/authen/v1/authorize?app_id=...&redirect_uri=...&state=...`。
2. **回调 `GET /auth/feishu/callback`**
   - 精确比对 session 中的 state 与过期时间；再检查实例策略、配置完整、配置哈希未变化；
   - `getAppAccessToken()`：调用飞书 `app_access_token/internal`，缓存到过期前 5 分钟；
   - 用 code 换 `user_access_token`：`authen/v1/oidc/access_token`；
   - 拉取 `authen/v1/user_info`；若无邮箱，尝试 `contact/v3/users/{open_id}` 获取 `enterprise_email` / `email`；
   - 若配置了 `tenantKey`，要求 `userInfo.tenant_key` 完全一致，否则拒绝（企业隔离）；
   - 身份键优先 `feishu_open_id`，其次规范化邮箱、飞书用户名。
3. **用户处理**
   - 已有 `feishu_open_id`：直接登录，更新头像/邮箱；邮箱冲突则失败；
   - 邮箱命中已有用户、或用户名命中已有用户：进入“绑定已有账号”流程；
   - 都没有：创建新用户，写 `feishu_open_id`，`email_verified=true`，`balance=10`，创建默认 `CrewRouter` API Key、播种提示词、分配初始 Team。
4. **绑定已有账号**
   - 会话写入 `feishuPending`（5 分钟），跳 `/feishu-bind`；
   - `GET /auth/feishu/pending` 返回待绑定信息；
   - `POST /auth/feishu/bind` 要求本地密码；若账号启用 2FA，还必须提供有效 TOTP；
   - 限流：同一 `IP + userId` 15 分钟内最多 5 次；使用条件 UPDATE 校验 `password_hash`、`two_factor_enabled`、`totp_secret` 未变化；
   - 成功后写审计日志、轮换 session、上报登录。
5. 成功后跳 `/console`；未设置密码的用户跳 `/set-password`。失败统一用 `/?error=...` 返回（`feishu_state_invalid`、`feishu_not_enterprise`、`feishu_conflict` 等）。

### 3.3 前端

- 登录页 `public/pages/index.html` / `plain-login.html` 显示飞书按钮。
- 绑定页 `public/pages/feishu-bind.html` 调 `/auth/feishu/pending` 与 `/auth/feishu/bind`。
- 管理后台系统设置中维护飞书 App ID / Secret / Tenant Key。

---

## 4. Team 联邦 OAuth / OIDC 登录与账号绑定

除 PassPort 与飞书外，CrewRouter 在 Team 版（且 `runtime !== 'desktop-local'`）提供 9 个外部联邦登录提供方。所有提供方的 access token / refresh token 仅在回调阶段短暂使用，**不写入数据库或日志**，仅存储外部身份主体与邮箱等资料。

### 4.1 支持的提供方与配置

配置读取优先级：`settings` 表（加密存储敏感字段）→ `config.json` 对应段 → 环境变量（`server/config-loader.js`）。启用状态及注册策略统一保存在 `settings` 表 `key='auth_providers'` 中。

| 提供方 | 路由前缀 | 管理端 API | 必填配置字段 | 环境变量 |
| --- | --- | --- | --- | --- |
| GitHub | `/auth/github` | `/api/admin/github-login` | `clientId`、`clientSecret`、`redirectUri` | `CR_GITHUB_CLIENT_ID`、`CR_GITHUB_CLIENT_SECRET`、`CR_GITHUB_REDIRECT_URI` |
| Claude | `/auth/claude` | `/api/admin/claude-login` | `clientId`、`clientSecret`、`redirectUri` | `CR_CLAUDE_CLIENT_ID`、`CR_CLAUDE_CLIENT_SECRET`、`CR_CLAUDE_REDIRECT_URI` |
| Google | `/auth/google` | `/api/admin/google-login` | `clientId`、`clientSecret`、`redirectUri` | `CR_GOOGLE_CLIENT_ID`、`CR_GOOGLE_CLIENT_SECRET`、`CR_GOOGLE_REDIRECT_URI` |
| Apple | `/auth/apple` | `/api/admin/apple-login` | `servicesId`、`teamId`、`keyId`、`privateKey`、`redirectUri` | `CR_APPLE_SERVICES_ID`、`CR_APPLE_TEAM_ID`、`CR_APPLE_KEY_ID`、`CR_APPLE_PRIVATE_KEY`、`CR_APPLE_REDIRECT_URI` |
| X | `/auth/x` | `/api/admin/x-login` | `clientId`、`redirectUri`（`clientSecret` 可选） | `CR_X_CLIENT_ID`、`CR_X_CLIENT_SECRET`、`CR_X_REDIRECT_URI` |
| ChatGPT (OpenAI) | `/auth/openai` | `/api/admin/openai-login` | `clientId`、`redirectUri`（`clientSecret` 可选） | `CR_OPENAI_CLIENT_ID`、`CR_OPENAI_CLIENT_SECRET`、`CR_OPENAI_REDIRECT_URI` |
| LinuxDo | `/auth/linuxdo` | `/api/admin/linuxdo-login` | `clientId`、`clientSecret`、`redirectUri` | `CR_LINUXDO_CLIENT_ID`、`CR_LINUXDO_CLIENT_SECRET`、`CR_LINUXDO_REDIRECT_URI` |
| Discord | `/auth/discord` | `/api/admin/discord-login` | `clientId`、`clientSecret`、`redirectUri` | `CR_DISCORD_CLIENT_ID`、`CR_DISCORD_CLIENT_SECRET`、`CR_DISCORD_REDIRECT_URI` |
| Microsoft | `/auth/microsoft` | `/api/admin/microsoft-login` | `clientId`、`clientSecret`、`redirectUri` | `CR_MICROSOFT_CLIENT_ID`、`CR_MICROSOFT_CLIENT_SECRET`、`CR_MICROSOFT_REDIRECT_URI` |

特殊约束：
- **Apple Sign in with Apple**：`redirectUri` 必须为 **HTTPS 域名地址**，拒绝 HTTP、IP、`.localhost` 与 `localhost`（`isValidAppleRedirectUri()`）；回调同时支持 `GET /auth/apple/callback` 与 `POST /auth/apple/callback`（Apple `form_post` 模式）。
- **状态与防重放**：所有提供方均使用服务端 session state + 配置哈希 + PKCE（OIDC 提供方额外校验 `nonce`）。

### 4.2 注册与邮箱冲突策略（`signup-policy.js`）

- `signup` 模式：`auto`（自动开户）、`invite`（默认，需有效邀请码）、`closed`（仅允许已绑定账号登录，拒绝新开户）。
- **GitHub 保护**：当 `github.signup = 'auto'` 但 `allowed_organizations` 为空时，自动降级为 `closed`，防止任意 GitHub 账号直接开户。
- `email_collision`：当新外部身份的邮箱命中已有本地账号时，默认 `require_proof`（需证明本地账号所有权后绑定，不可静默接管），可选 `reject` 或 `allow`。

### 4.3 账号绑定管理（`server/routes/account-bindings.js`）

- `GET /api/account-bindings`：仅限浏览器会话（`SESSION_ONLY`），返回全部 11 种外部身份（9 个联邦提供方 + `feishu` + `passport`）的绑定状态、实例可用性与可解绑状态。
- 发起绑定：已登录用户直接访问 `GET /auth/{provider}`（或各前端安全设置入口）完成 OAuth 回调即可将外部身份绑定至当前账号。
- 解绑：`POST /api/account-bindings/:provider/unbind` 或 `POST /auth/{provider}/unbind`，写入审计日志；保留“最后一个登录方式不可解绑”保护。

---

## 5. 插件商店 PassPort 登录（独立身份）

> 插件商店已拆分至独立的私有门户项目。以下内容保留作为原商店 OAuth 契约的历史说明，开源主服务不再挂载 `/store` 路由。

商店登录与 CrewRouter 主站 session 完全隔离，仅用于插件提交、评分、审核等商店写操作；商店管理员身份也独立。

### 5.1 挂载与配置

- 插件商店的页面、路由、数据初始化与 PassPort 配置均由私有门户项目拥有，主仓库不再包含这些实现。
- 配置在 `store.passport`：
  - `baseUrl`、`appId`、`appSecret`、`redirectUri`、`sessionSecret`、`adminUsernames`；
  - 环境变量优先级：`PASSPORT_*` / `CR_STORE_PASSPORT_*`（`PASSPORT_BASE_URL`、`PASSPORT_APP_ID`、`PASSPORT_APP_SECRET`、`PASSPORT_REDIRECT_URI`）；
  - 会话密钥来源依次为 `CR_STORE_SESSION_SECRET`、`PASSPORT_SESSION_SECRET`、`store.passport.sessionSecret`、`store.sessionSecret`、`app.sessionSecret`；
  - 会话密钥必须 32–4096 字节、非模板/默认值，否则商店登录关闭。
- `config.example.json` 明确注明：`store.passport` 仅用于插件商店；顶层 `passport` 用于主认证。

### 5.2 授权流程

**`GET /store/auth/login`**

1. 检查 `appId` / `appSecret` / `sessionSecret`；
2. 解析 `redirect_uri`：显式配置优先，否则 `{proto}://{host}/store/auth/callback`；
3. `server/utils/passport-store-state.js` 把 state 写入签名 Cookie：
   - HTTPS 下 Cookie 名 `__Host-cr-store-oauth`，否则 `cr_store_oauth`；
   - `HttpOnly`、`SameSite=Lax`、`Path=/`、5 分钟；
   - 载荷包含随机 32 字节 state、context（`[baseUrl, appId, 去掉 state 的 redirect_uri]` 的 SHA-256）、清洗后的 `returnTo`、过期时间；
   - HMAC-SHA256 签名，密钥为 `sessionSecret`；`returnTo` 仅允许站内绝对路径，默认 `/store`；
   - 同进程另有 10,000 条已消费 state 缓存，阻止并发重放。
4. 跳 `${baseUrl}/app/oauth?app_id=...&redirect_uri=...&state=...`。

**`GET /store/auth/callback`**

1. 从 Cookie 读取并验签 state，校验 context、过期时间、一次性；
2. 使用 **GET** `${baseUrl}/app/verify?app_id&app_secret&code` 验证，不要求 `apptoken`（历史契约）；
3. 只接受 `username`、`avatar`、布尔 `admin`；
4. 管理员判定：PassPort 返回 `admin=true`，或用户名在 `adminUsernames` 白名单；
5. 写入独立 Cookie `bl_store_session`（HMAC-SHA256，7 天，载荷 `{username, avatar, admin, iat}`），跳回 `returnTo` 并附加 `auth=ok`。

**退出**

- `GET /store/auth/logout`：清 Cookie 后跳 `/store?auth=logout`；
- `POST /store/auth/logout`：清 Cookie 后返回 JSON。

### 5.3 与 Desktop 官方站登录的关系

`GET /store/api/install-targets?helper_login=1` 在未登录时也允许访问，按访问者 IP 与设备信息列出“登录过的 CrewRouter”，供 Desktop 选择目标实例。普通商店操作仍要求独立 PassPort 会话。

### 5.4 已知边界

- 商店 state 依赖浏览器 Cookie 签名，跨进程的一次性仍依赖 PassPort 的一次性 code。
- 历史契约是 GET 交换，`app_secret` 会出现在查询串中；HTTPS 只保护链路，不消除端点日志风险。
- 商店 Cookie 没有单会话撤销能力；轮换 `sessionSecret` 会让全部商店会话和待授权 state 失效。
- 商店由私有门户项目独立部署；顶层 PassPort 配置不会自动配置商店。

---

## 6. CrewRouter 自有 OAuth 2.0 授权服务

实现：`server/routes/oauth.js`，非 demo 模式下挂载在根路径（`mounts.js`）。浏览器中已登录的用户可以向 Desktop、Helper、CLI、Blora Agent、MCP 客户端和第三方应用委托账户权限。

### 6.1 客户端注册表与 scope

客户端有四个来源（按优先级合并，`server/utils/oauth-clients.js`）：

1. **内置客户端**：代码内定义，始终优先，后台不可编辑；
2. **`config.oauth.clients`**：部署时声明，只读；
3. **`oauth_clients` 表（后台创建或首次使用时自动注册）**：管理员可在后台创建、编辑、轮换密钥、删除；未登记的公共客户端首次发起授权码或设备码请求时也会自动写入此表；
4. **RFC 7591 动态注册（`POST /oauth/register`）**：自动写入 `oauth_clients` 表（`client_id` 前缀 `mcp-`），供远程 MCP 等客户端零配置接入。

**首次使用时自动注册**：管理员不再需要预先在后台登记第三方客户端。未知 `client_id` 携合法的授权码请求（含 PKCE 与 `redirect_uri`）或设备码请求首次出现时，服务端自动将其登记为公共客户端：

- 仅自动注册公共客户端（无 `client_secret`）；已登记为机密客户端或已停用的客户端不会被覆盖或重新启用；如需永久阻止某个客户端请使用停用而非删除（删除后该 `client_id` 会在下次请求时重新注册）；
- 授权码流程要求请求结构合法（`response_type=code`、S256 PKCE、有效回调地址、合法 scope）才会登记，畸形请求不产生记录；
- 登记的 `redirect_uris` 取首次请求地址，`scopes` 取首次请求的 scope（省略时默认 `gateway:invoke`）；之后按已登记值严格校验，需调整时由管理员在后台编辑；
- 同意页会显示应用名、回调地址与申请权限，第三方标记与高风险 scope 的 Passkey/TOTP step-up 仍然生效；
- 每个 IP 10 分钟内最多自动注册 30 次；`config.oauth.autoRegisterClients = false`（或环境变量 `CR_OAUTH_AUTO_REGISTER_CLIENTS=false`）可关闭该行为（关闭后未知客户端仍返回 `invalid_client`）。

内置客户端（共 4 个）：

| client_id | 名称 | 类型 | 允许 scope | 回调策略 |
| --- | --- | --- | --- | --- |
| `crewrouter-desktop` | CrewRouter Desktop | 公共 | `events:report` | 任意 loopback 路径 |
| `crewrouter-helper` | CrewRouter Helper | 公共 | `events:report` | 任意 loopback 路径 |
| `crewrouter-cli` | CrewRouter CLI | 公共 | `CLI_SCOPES`（网关、事件、控制台读写及角色可委托管理权限） | 任意 loopback 路径 |
| `blora-agent` | Blora Agent | 公共 | `gateway:invoke console:read keys:manage connector:manage shortcuts:manage` | 无回调（仅设备码） |

第三方客户端分两类：

- **公共客户端（public）**：原生应用、CLI、MCP 客户端、SPA；无 `client_secret`，强制 PKCE；可登记 loopback、自定义 scheme 或 HTTPS 回调。
- **机密客户端（confidential）**：服务端应用；必须提供 `client_secret`，支持 `client_secret_basic` 与 `client_secret_post`；仍强制 PKCE。

回调地址规则：

- 登记的 HTTPS 地址按协议、主机、端口、路径、查询串精确匹配；
- 回环地址（`127.0.0.1`、`localhost`、`[::1]`）只允许 `http:`，并忽略端口，以兼容 RFC 8252 动态端口；
- 自定义 scheme（如 `myapp://oauth/callback`）按完整地址精确匹配，且必须带 authority；仅建议公共客户端使用；
- 拒绝非回环 `http:`、`javascript:`、`data:`、`file:`、带凭据或 fragment 的地址；
- 内置客户端（`allow_loopback_any_path: true`）保留原有行为：任意 `http://127.0.0.1|localhost|[::1]:<port>/<path>`。

可用 scope（`SCOPE_DEFINITIONS`）：

| scope | 含义 | 主要适用端点 | 可分配给第三方 | 高风险（需 step-up） |
| --- | --- | --- | --- | --- |
| `events:report` | 上报客户端使用事件 | `POST /api/client-events` | 是 | 否 |
| `gateway:invoke` | 通过网关调用模型 | `/v1/*`、`/v1beta/*`、`/api/chat\|models\|messages\|responses` | 是 | 否 |
| `console:read` | 读取控制台基础数据 | 只读控制台接口、`GET /api/user/shortcuts*` | 是 | 是 |
| `connector:manage` | 自助注册并管理本机连接器 | `/api/user/connectors*` | 是 | 是 |
| `shortcuts:manage` | 创建、修改和运行快捷指令与虚拟模型 | `/api/user/shortcuts*`（非 GET） | 是 | 是 |
| `console:write` | 修改控制台业务设置 | 写入控制台接口 | 否 | 是 |
| `keys:manage` | 管理 API Key 和密钥 | Key 管理接口（除 `keys.read`） | 否 | 是 |
| `providers:manage` | 管理供应商和模型，读取供应商凭据 | 供应商和模型管理接口 | 否 | 是 |
| `authorizations:manage` | 查看和撤销授权应用 | `/oauth/authorizations` 及撤销端点 | 否 | 是 |
| `admin:manage` | 管理当前角色可用的业务功能 | 管理员接口（且需用户 `is_admin=true`） | 否 | 是 |

管理接口（仅管理员）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/oauth-clients` | 列出内置、配置和数据库客户端 |
| POST | `/api/admin/oauth-clients` | 创建客户端；机密客户端返回一次性 `client_secret` |
| PUT | `/api/admin/oauth-clients/:clientId` | 更新；可同时轮换密钥 |
| POST | `/api/admin/oauth-clients/:clientId/rotate-secret` | 轮换机密客户端密钥 |
| DELETE | `/api/admin/oauth-clients/:clientId` | 删除客户端，并吊销其授权码与全部令牌 |

`config.oauth.clients` 示例：

```json
{
  "oauth": {
    "clients": [
      {
        "clientId": "my-web-app",
        "name": "My Web App",
        "type": "confidential",
        "secret": "replace-with-at-least-32-random-characters",
        "scopes": ["gateway:invoke"],
        "redirectUris": ["https://app.example.com/oauth/callback"],
        "enabled": true
      },
      {
        "clientId": "my-cli",
        "name": "My CLI",
        "type": "public",
        "scopes": ["gateway:invoke"],
        "redirectUris": ["http://127.0.0.1/callback"],
        "enabled": true
      }
    ]
  }
}
```

> `config.oauth.clients` 中的 `secret` 是明文配置项，应与 `config.json` 一同保护，且至少 32 个字符；后台或 RFC 7591 创建的客户端只保存 SHA-256 哈希和末位提示。

### 6.2 授权服务器端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/oauth/authorize` | 授权入口；要求控制台 session；校验参数后返回确认页 `public/pages/oauth-consent.html` |
| GET | `/oauth/authorize/info` | 确认页数据：客户端信息、scope、回调地址、state、可用 API Key |
| POST | `/oauth/authorize/approve` | 同意/拒绝；同意时签发 10 分钟一次性授权码并 302 回调 |
| POST | `/oauth/authorize/passkey` | 授权确认页 Passkey step-up 校验（WebAuthn） |
| POST | `/oauth/device/code` | RFC 8628 设备授权申请，返回 `device_code`、`user_code`、验证 URI、有效期与轮询间隔 |
| GET | `/oauth/device` | 登录后输入用户码并查看客户端名称及请求 scope |
| POST | `/oauth/device/authorize` | CSRF 保护下同意或拒绝设备授权 |
| POST | `/oauth/token` | `authorization_code`、`refresh_token` 与 `urn:ietf:params:oauth:grant-type:device_code` 三种 grant |
| POST | `/oauth/desktop-session` | Desktop 用授权码 + PKCE 换取 Web Session Cookie |
| GET | `/oauth/me` | 返回当前 OAuth 令牌对应的用户信息、有效 `scopes` 与 `client_id` |
| GET | `/oauth/authorizations` | 当前用户的活跃授权链列表（控制台“授权管理”） |
| POST | `/oauth/authorizations/revoke` | 吊销当前用户指定授权链 |
| POST | `/oauth/revoke` | RFC 7009 风格吊销；未知 token 返回 200，服务端失败返回 503 |
| POST | `/oauth/register` | RFC 7591 动态客户端注册（支持 `none` / `client_secret_basic` / `client_secret_post`） |
| POST | `/oauth/github-actions` | GitHub Actions OIDC JWT 换取 10 分钟 `crh_...`（见 [github-actions-oidc.md](./github-actions-oidc.md)） |
| POST | `/api/user/connectors/enroll` | OAuth 应用自助注册本机连接器（需 `connector:manage`），返回一次性 `crc_` 令牌 |
| GET/PUT | `/api/user/oauth-app-models` | 读取/更新 OAuth 应用的模型绑定（应用令牌需 `keys:manage` 且仅限自身 `client_id`） |
| GET | `/api/user/connectors` | 列出本人连接器及在线状态（需 `connector:manage`） |
| DELETE | `/api/user/connectors/:id` | 撤销本人连接器（需 `connector:manage`） |
| GET | `/.well-known/oauth-authorization-server` | RFC 8414 授权服务器元数据 |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728 受保护资源元数据（指向 `${issuer}/mcp`） |
| GET | `/.well-known/oauth-protected-resource/mcp` | 同上（MCP 路径约定） |

### 6.3 授权码流程

1. `GET /oauth/authorize` 参数校验：
   - `client_id` 必须能解析到已启用客户端；未登记的公共客户端在请求参数合法时自动注册（见 6.1），`response_type=code` 必须显式提供；
   - `redirect_uri` 按该客户端回调策略匹配；
   - `scope` 必须是该客户端白名单子集；为空时取客户端默认全集；
   - PKCE challenge 必须符合 RFC 7636，且 `code_challenge_method=S256` 必须显式提供；未登录 HTML 导航跳 `/?error=login_required`。
2. `POST /oauth/authorize/approve`：
   - `decision=deny` → 302 到回调地址，带 `error=access_denied` 与 `state`；
   - 同意时按当前账户角色计算实际范围。包含 `HIGH_RISK_SCOPES` 时须提交绑定当前请求与会话的一次性 Passkey（经 `/oauth/authorize/passkey`）或 TOTP 验证；
   - 授权码为 32 字节随机 base64url，10 分钟、一次性，存入 `oauth_auth_codes`；
   - 302 回调，带 `code` 与 `state`。
3. `POST /oauth/token` 的 `authorization_code`：
   - 必须通过 POST `application/x-www-form-urlencoded` 提交 `code`、`client_id`、原始 `redirect_uri`、`code_verifier`；机密客户端还须按注册方式认证；
   - **先原子认领 code（`used=TRUE`），再校验 `redirect_uri` 与 PKCE**，防止并发或暴力枚举；
   - 签发：
     - access token：`crh_` + 32 字节随机 base64url。账户级授权（`authorization_id != null`）有效期 **15 分钟**；无 `authorization_id` 的旧绑定路径为 **24 小时**；
     - refresh token：同格式，**30 天**；
     - 库内只存 SHA-256，明文只在响应中出现一次；
     - access 行的 `rotated_from` 指向同批签发的 refresh 行，使吊销链遍历能覆盖每一代 access。
4. `POST /oauth/token` 的 `refresh_token`：
   - 事务 + 两个 advisory lock（用户/客户端主体锁、token hash 锁）串行化；
   - 缺失、已吊销、过期 → `invalid_grant`；
   - 已吊销仍被出示或该 refresh 已有子代 refresh → 视为重放/重用，吊销整条链；
   - 否则轮换出新 access + 新 refresh，更新旧 refresh 的 `last_used_at`。

### 6.4 RFC 8628 设备授权流程

适用于不能方便打开浏览器或接收回调的 CLI、终端代理与远程主机：

1. 客户端 POST 表单到 `/oauth/device/code`，提交 `client_id` 和可选 `scope`（机密客户端按注册要求认证）。未登记的公共客户端（且未携带客户端密钥）会在满足 scope 合法时自动注册（见 6.1），随后正常签发设备码。
2. 成功响应包含 `device_code`、`user_code`、`verification_uri`、`verification_uri_complete`、`expires_in`（600 秒）与 `interval`（5 秒）。数据库只存 `device_code` 的 SHA-256。
3. 用户登录后打开 `verification_uri`，输入用户码并查看客户端与实际可授予权限。批准高风险 scope 时需完成 Passkey 或 TOTP step-up。
4. 设备端按 `interval` 轮询 `/oauth/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`），处理 `authorization_pending`、`slow_down`（间隔 +5 秒）、`access_denied`、`expired_token`。
5. 用户批准后，设备可一次性兑换令牌：
   - 账户级授权（`authorization_id != null`）：签发 15 分钟 `access_token` + 30 天 `refresh_token`；
   - 无 `authorization_id` 的旧设备码路径：签发 24 小时 `access_token`（无 refresh token）。
6. 账户级设备授权（`authorization_id != null`）**不再要求选择绑定 Key**（`api_key_id` 保持 `NULL`）；只有 GitHub Actions 专用客户端（`blora-github-actions`）仍在授权页选择计费用的本人 Key。普通客户端即使在旧缓存页面里残留 `api_key_id`，也只有本人已启用的 Key 会被兼容绑定，他人或不存在的 Key 会被拒绝。账户级授权签发的 access / refresh token 在响应和 `oauth_tokens` 中的 `api_key_id` 均为 `null`（refresh 轮换后仍为 `null`）；模型列表与调用按应用的模型绑定队列与请求中的 `model` 执行，用量以 `oauth_authorization_id` / `oauth_client_id` 归因。历史已绑定 `api_key_id` 的 token 保持原有兼容行为。

#### 6.4.1 OAuth 应用模型绑定

账户级 OAuth 令牌在网关路由时不再依赖某一把 API Key 的模型队列，而是使用按应用保存的模型设置：

- 表 `oauth_app_model_settings` 按 `(user_id, client_id)` 或 `authorization_id` 保存有序队列 `model_ids`（最多 10 个）与 `harness_models`（Harness 专属绑定）。
- 管理端点 `GET / PUT /api/user/oauth-app-models`：OAuth 应用令牌需 `keys:manage` scope，且只能读写自身 `client_id` 的绑定；控制台浏览器会话可管理指定 `client_id` 的绑定。
- 网关对账户级 OAuth 令牌加载应用模型设置并按其校验 Team 可用性：请求 `model` 为 `"auto"` 或空时按 `model_ids` 有序回退；显式传入已在绑定队列中的模型 ID 时将其置顶、其余作为回退；已配置的 Harness 专属绑定优先于默认队列。
- `GET /v1/models` 对账户级 OAuth 令牌返回该应用绑定队列中的模型。

#### 6.4.2 连接器自助注册（Blora Agent）

`blora-agent` 内置客户端通过一次设备授权同时获得模型网关与远程连接能力：

1. 设备码申请 scope 为 `gateway:invoke console:read keys:manage connector:manage shortcuts:manage`；
2. 用户在设备授权页确认（无需选择 API Key），并在同一页面完成 Passkey/TOTP step-up；
3. 设备用 `crh_...` 调用 `POST /api/user/connectors/enroll`（要求 `req.authActor.type === 'oauth_app'` 且含 `connector:manage`），body `{ name, platform, version, previousConnectorId? }`；
4. 响应 `{ connectorId, token, wsUrl, replacedConnectorId }`，获得一次性 `crc_` 连接器令牌；
5. 传入 `previousConnectorId` 时自动撤销并断开旧连接器；撤销 OAuth 授权（`app:<id>`）会连带撤销该授权下的连接器并断开在线连接。
6. 开关：`config.oauth.bloraConnectorEnrollment = false` 时，上述连接器端点返回 404，且 `blora-agent` 的 scope 列表移除 `connector:manage`。

### 6.5 RFC 7591 动态注册与 MCP 远程鉴权发现

远程 MCP 客户端（无需管理员预先登记）可通过标准流程零配置接入：

1. 客户端访问 `/mcp` 未带凭据时，`server/routes/mcp.js` 返回 `401` 并携带响应头：
   `WWW-Authenticate: Bearer realm="CrewRouter MCP", resource_metadata="<origin>/.well-known/oauth-protected-resource"`
2. 客户端读取 `/.well-known/oauth-protected-resource`（或 `/mcp` 子路径）获取 `authorization_servers` 与 `scopes_supported`，再读取 `/.well-known/oauth-authorization-server` 获取 `registration_endpoint`（`/oauth/register`）、`authorization_endpoint`、`token_endpoint`。
3. 客户端向 `POST /oauth/register` 提交 `redirect_uris`（必填）、可选 `client_name`、`token_endpoint_auth_method`（`none` | `client_secret_basic` | `client_secret_post`）和 `scope`（默认为 `CLI_SCOPES` 或有效子集），服务端创建 `client_id` 为 `mcp-<hex>` 的客户端（机密客户端返回 `mcs_<hex>` 密钥）。登记的回调地址按精确策略匹配（回环地址忽略端口），不再使用“任意回环路径”通配；该端点同样受注册频率限制。
4. 客户端走标准授权码 + PKCE（S256）流程换取 `crh_...`，携带 `Authorization: Bearer crh_...` 调用 `/mcp`。

### 6.6 令牌校验与使用范围

`crh_...` OAuth 访问令牌在请求入口有两条校验路径：

1. **网关、客户端事件与 MCP（`oauthBearer` / `loadOAuthToken`）**：
   - `POST /v1/chat/completions`、`GET /v1/models`、`POST /v1/messages`、`POST /v1/responses`（以及同路由表的 `/api/*` 路径）→ 要求 `gateway:invoke`
   - Gemini 网关：`GET /v1/models`、`GET/POST /v1/models/*`、`/v1/interactions*`、`/v1beta/models*`、`/v1beta/interactions*`（`server/routes/gemini.js`）→ 要求 `gateway:invoke`
   - `POST /api/client-events` → 要求 `events:report`
   - `GET/POST/DELETE /mcp` → 支持账户级 OAuth 令牌（`accountOnly: true`）
2. **账户级控制台与管理端点（`server/middleware/request-auth.js` + `server/utils/oauth-scopes.js`）**：
   - 仅接受账户级 OAuth 令牌（`authorization_id != null`），按 `consoleScope(method, pathname)` 映射到对应 scope：
     - `GET /oauth/me` → 仅需有效账户级令牌（`identity`）
     - `GET /oauth/authorizations`、`POST /oauth/authorizations/revoke` → `authorizations:manage`
     - `/api/user/connectors*` → `connector:manage`
     - `/api/user/shortcuts*` → GET/HEAD 需 `console:read`，写入/运行需 `shortcuts:manage`
     - 其余映射了 API Key 权限的非 `SESSION_ONLY` 端点 → 按权限族映射到 `admin:manage`、`keys:manage`、`providers:manage`、`console:read` 或 `console:write`
   - `SESSION_ONLY` 路径（`/auth/*`、`/api/2fa/*`、`/api/passkey/*`、`/api/account-bindings/*`、`/api/setup/*`、`/api/admin/update/*`、`/oauth/authorize*`、`/oauth/device`、`/oauth/device/authorize`、`/oauth/github-actions*`、`/oauth/authorizations*` 中无 `consoleScope` 映射部分、`/api/user/model-trace/*`、`/api/user/model-tests/*`、`/api/connectors/*`、`/api/security/*`）不接受 OAuth 令牌，返回 `403 session_required`；scope 不足返回 `403 insufficient_scope`。
   - OAuth 令牌不进入普通 API Key 内存缓存。

### 6.7 Desktop 官方站登录

链路：Desktop → 官方站 `/store` → 目标实例 `/oauth/authorize` → Desktop 回环回调 → `/oauth/desktop-session`。

1. Desktop 主进程生成 nonce、PKCE verifier/challenge，在 `127.0.0.1` 动态端口启动一次性回调服务器。
2. 打开 `${CREWROUTER_DEMO_URL 或 https://crewrouter.bloret.net}/store?helper_login=1&state=<nonce>&redirect_uri=http://127.0.0.1:<port>/callback&client_id=crewrouter-desktop&scope=events:report&code_challenge=...&code_challenge_method=S256`。
3. 官方站列出该访问者登录过的 CrewRouter；用户选择后跳到目标实例 `/oauth/authorize`，state 为 `base64url({nonce, router_url})`。
4. Desktop 回调只接受 `GET /callback`，校验 `state.nonce`、`code` 与 `router_url`；无效回调返回 400 但不终止等待（5 分钟超时）。
5. Desktop 向 `router_url/oauth/desktop-session` POST `{code, client_id, code_verifier}`；服务端原子认领 code、校验 PKCE、`session.regenerate()` 并签发 Web Session Cookie。
6. `/oauth/desktop-session` 的 CSRF 例外仅适用于：POST、JSON Content-Type、且无浏览器 `Origin`/`Referer`/`Sec-Fetch-*` 头。

### 6.8 数据模型与吊销链

`ensureOAuthTables()` 在首次使用时懒建以下表：

- `oauth_clients`：`client_id`、`name`、`first_party`、`client_type`、`redirect_uris`、`scopes`、`allow_loopback_any_path`、`secret_hash`、`secret_hint`、`description`、`logo_uri`、`enabled`、`created_at`、`updated_at`（写入 4 个内置种子）。
- `oauth_authorizations`：`id`、`user_id`、`client_id`、`created_at`、`revoked_at`、`mfa_method`、`mfa_verified_at`、`device_name`、`device_id`、`legacy_merged`。
- `oauth_auth_codes`：`code`、`client_id`、`user_id`、`api_key_id`、`scope`、`redirect_uri`、`code_challenge`、`expires_at`、`used`、`authorization_id`。
- `oauth_device_codes`：`device_code_hash`、`user_code`、`client_id`、`user_id`、`api_key_id`、`scope`、`status`、`expires_at`、`interval_seconds`、`last_polled_at`、`created_at`、`device_name`、`device_id`、`authorization_id`。
- `oauth_tokens`：`id`、`token_hash`（唯一）、`user_id`、`api_key_id`、`client_id`、`scope`、`kind`（`access`/`refresh`）、`expires_at`、`revoked`、`rotated_from`、`created_at`、`last_used_at`、`authorization_id`。
- `oauth_approval_challenges`、`oauth_approval_attempts`、`oauth_approval_totp`：用于高风险授权确认的 step-up 挑战、限流与 TOTP 防重放。

吊销链（`revokeChain()`）：以目标 token 为锚点向上找根、向下递归吊销整个连通分量（`UNION` 去重，上限 10,000 行，严格按 `user_id + client_id` 隔离，advisory lock 串行化，失败返回 503）。

### 6.9 控制台、确认页与 CLI 支持状态

- 确认页：`public/pages/oauth-consent.html` + `public/js/oauth-consent.js`，支持展示客户端图标、权限与第三方回调警告，高风险 scope 触发一次性 Passkey / TOTP step-up。
- 控制台「API 密钥 → 授权应用」可查看已授权应用、设备名称、权限与最近使用并撤销。
- 管理后台「系统设置 → 登录与认证 → OAuth 应用」可管理数据库客户端（`logo_uri` 仅允许 `/icons/` 或 `/assets/` 同源静态路径）；首次使用时自动注册的客户端同样出现在列表中，可编辑、停用或删除（停用或改为机密客户端后不会被再次自动注册）。
- **CLI 支持**：`cr login --oauth`（支持 `--oauth-low-scope` 仅申请 `gateway:invoke`）通过设备码流程登录并轮换 refresh token；`cr status` 调用 `GET /oauth/me` 显示账户与有效权限；`cr logout` 调用 `/oauth/revoke` 撤销当前设备。详情见 [cli.md](./cli.md)。

### 6.10 内部 OAuth 令牌

`server/utils/internal-oauth.js` 为服务端内部调用签发令牌：

- `client_id` 固定 `crewrouter-internal`，scope `gateway:invoke`；
- 绑定用户某个启用的 API Key（优先指定 Key，否则名为 `CrewRouter` 的 Key）；
- 24 小时有效，库内只存 SHA-256，内存缓存 5 分钟，并发签发用 `pendingTokens` 去重；
- 用于会话总结（`server/routes/sessions-view.js`）等内部链路调用本地 `/v1/chat/completions`，避免读取 API Key 明文。

### 6.11 接入示例

**公共客户端（原生 / CLI，授权码 + PKCE）**

1. 公共客户端无需预先登记：直接携带 `client_id` 与 PKCE 参数发起授权请求，首次请求会自动登记（也可在管理后台「OAuth 应用」预先创建并登记回调，例如 `http://127.0.0.1/callback` 或 `myapp://oauth/callback`）。
2. 生成 PKCE：`code_verifier`（43–128 位随机字符串）与 `code_challenge = base64url(SHA-256(code_verifier))`。
3. 打开授权页：

```text
https://your-router/oauth/authorize
  ?client_id=app_xxx
  &response_type=code
  &redirect_uri=http://127.0.0.1/callback
  &scope=gateway%3Ainvoke
  &state=<random>
  &code_challenge=<challenge>
  &code_challenge_method=S256
```

4. 用户同意后回调收到 `code` 和 `state`，换取令牌（**`redirect_uri` 为必填项**，须与授权请求一致）：

```bash
curl -X POST https://your-router/oauth/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=authorization_code' \
  -d 'code=<code>' \
  -d 'client_id=app_xxx' \
  -d 'redirect_uri=http://127.0.0.1/callback' \
  -d 'code_verifier=<verifier>'
```

**机密客户端（服务端 Web）**

```bash
# 方式一：HTTP Basic 认证
curl -X POST https://your-router/oauth/token \
  -u 'app_xxx:<client_secret>' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=authorization_code' \
  -d 'code=<code>' \
  -d 'redirect_uri=https://app.example.com/oauth/callback' \
  -d 'code_verifier=<verifier>'

# 方式二：表单提交 client_id + client_secret
curl -X POST https://your-router/oauth/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=authorization_code' \
  -d 'client_id=app_xxx' \
  -d 'client_secret=<client_secret>' \
  -d 'code=<code>' \
  -d 'redirect_uri=https://app.example.com/oauth/callback' \
  -d 'code_verifier=<verifier>'
```

**刷新令牌**

```bash
curl -X POST https://your-router/oauth/token \
  -u 'app_xxx:<client_secret>' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=refresh_token' \
  -d 'refresh_token=<refresh_token>'
```

公共客户端刷新时不带 `client_secret`，但仍需带 `client_id`。每次刷新都会轮换新令牌，旧 `refresh_token` 再次使用会吊销整条授权链。

**设备码授权（CLI / 终端应用）**

```bash
# 1. 申请设备码
curl -X POST https://your-router/oauth/device/code \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'client_id=crewrouter-cli' \
  -d 'scope=gateway:invoke'

# 2. 用户在浏览器完成 verification_uri 授权后，轮询换取令牌
curl -X POST https://your-router/oauth/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=urn:ietf:params:oauth:grant-type:device_code' \
  -d 'device_code=<device_code>' \
  -d 'client_id=crewrouter-cli'
```

**调用网关**

```bash
curl https://your-router/v1/chat/completions \
  -H "Authorization: Bearer crh_..." \
  -H 'Content-Type: application/json' \
  -d '{"model":"...","messages":[{"role":"user","content":"hello"}]}'
```

---

## 7. GitHub Actions OIDC（预览）

GitHub Actions 工作流可使用 GitHub OIDC JWT 通过 `POST /oauth/github-actions` 兑换 10 分钟有效的 `crh_...` Bearer 令牌（scope 固定为 `gateway:invoke`，不可刷新，按 `githubActionsOidc` 配置严格校验 `iss`/`aud`/`sub`/`repository`/`ref`/`workflow_ref`/`eventName`）。完整配置与 workflow 示例见 [github-actions-oidc.md](./github-actions-oidc.md)。

---

## 8. 旧版 GitHub 登录（已停用）

- 路由：`server/routes/oauth-github.js`（挂载于 `/auth/github-legacy`），对任何请求固定返回 `410`：

```json
{
  "error": "旧版 GitHub 登录已停用，请使用当前实例提供的登录方式",
  "type": "auth_method_disabled"
}
```

- 不做 code 交换、不写数据库；新版 GitHub 登录请使用第 4 节的 `/auth/github`（`server/routes/github-auth.js`）。

---

## 9. 上游供应商 OAuth Token（非用户登录）

用于管理员将上游账号的 OAuth Token 导入供应商配置，供额度查询或上游调用使用：

- `providers` 表字段：`oauth_access_token`、`oauth_refresh_token`、`oauth_expires_at`、`oauth_account_id`、`oauth_issuer`、`oauth_client_id`（`server/scripts/init-db.js`）。
- 管理端导入：`POST /api/admin/import-grok`（Grok `auth.json`）与 `POST /api/admin/import-codex`（Codex `auth.json`）。
- Token 刷新与额度查询：Codex `https://auth.openai.com/oauth/token` / `chatgpt.com/backend-api/wham/usage`（`server/utils/codex-usage.js`）、Grok `/oauth2/token`（`server/utils/grok-usage.js`）、Claude `api.anthropic.com/api/oauth/usage`（`server/utils/cpa-usage.js`）。
- CrewRouter 不提供“点击登录上游账号”的浏览器 OAuth 流程。

---

## 10. 安全机制与测试

### 10.1 核心安全边界

| 机制 | 说明 |
| --- | --- |
| state 防 CSRF | PassPort 主登录用 session + 5 分钟 TTL + origin/context；商店用签名 Cookie；联邦登录用 session state + 配置哈希；OAuth 服务使用登录会话 + CSRF |
| 一次性消费 | 主登录进程内 Map + session 删除；商店签名 Cookie + 进程内 Map；OAuth 授权码原子 `UPDATE ... WHERE used=FALSE`；设备码原子置 `consumed` |
| PKCE | 自有 OAuth 服务强制 `S256`；Desktop 官方登录、`/oauth/desktop-session` 及联邦登录均使用 PKCE |
| 令牌只存哈希 | `oauth_tokens.token_hash` 与 `oauth_device_codes.device_code_hash` 只存 SHA-256；明文只在签发响应出现一次 |
| refresh 轮换与重用检测 | 旧 refresh 再次使用或已有子代 refresh → 吊销整条链 |
| 吊销串行化 | advisory lock + 事务；上限 10,000 行；失败返回 503 |
| 客户端认证与回调校验 | 内置优先；配置/数据库/动态注册客户端校验启用状态、类型、登记回调与 scope；机密客户端恒时比较 secret 哈希 |
| 客户端首次使用自动注册 | 仅公共客户端；要求授权参数合法（PKCE/回调/scope）；登记值取首次请求并严格匹配后续请求；不覆盖已停用或机密客户端；每 IP 限流；可用 `config.oauth.autoRegisterClients=false` 关闭 |
| scope 与 step-up | 网关/事件/MCP/控制台端点按 `oauthBearer` 与 `consoleScope` 校验；高风险 scope 强制 Passkey 或 TOTP step-up |
| 凭据校验 | 拒绝模板值、空白、控制字符、历史泄露 Secret；商店会话密钥至少 32 字节 |
| IdP 响应校验 | HTTPS、固定 DNS、禁止重定向、10 秒超时、64 KiB 上限、严格 JSON/UTF-8 |
| 外部身份碰撞保护 | 飞书绑定已有账号需密码 + 2FA；联邦登录默认 `require_proof` |

### 10.2 相关测试

| 测试脚本 | 覆盖内容 |
| --- | --- |
| `server/scripts/test-oauth-bearer-policy.js` | OAuth access token 鉴权、禁用/过期、scope、额度、策略字段、不进入 Key 缓存 |
| `server/scripts/test-oauth-clients.js` | 客户端注册表、回调 URI 策略、scope 子集、公共/机密客户端认证 |
| `server/scripts/test-oauth-clients-postgres.js` | 隔离 PostgreSQL：旧表升级、创建/列出/更新/轮换/删除、首次使用自动注册、RFC 7591 回调匹配、停用与轮换时吊销令牌 |
| `server/scripts/test-oauth-revocation-security.js` | 吊销链向上/向下遍历、跨用户隔离、环、10,000 行上限、并发轮换、503 语义 |
| `server/scripts/test-oauth-scope-console.js` | 账户级 OAuth 令牌访问控制台与 `consoleScope` 映射 |
| `server/scripts/test-oauth-step-up` / `test-oauth-enrollment-switch.js` / `test-oauth-connector-enroll.js` / `test-oauth-connector-integration.js` | Step-up、Blora Agent 连接器自助注册与灰度开关 |
| `server/scripts/test-mcp-oauth-discovery.js` | RFC 9728 / RFC 8414 / RFC 7591 与 MCP 401 发现 |
| `server/scripts/test-passport-login-security.js` / `test-passport-credentials.js` / `test-passport-verifier-security.js` | PassPort 主登录安全与凭据校验 |
| `server/scripts/test-passport-store-security.js` / `test-store-session-security.js` | 商店 PassPort state 与会话安全 |
| `server/scripts/test-feishu-binding-security.js` | 飞书绑定密码/TOTP、并发条件更新、限流、审计 |
| `server/scripts/test-local-passport.js` | Desktop Local token、state、绑定、取消、会话安全 |
| `server/scripts/test-auth-status-security.js` / `test-csrf-boundaries.js` | `/auth/status` 脱敏、认证策略、CSRF 豁免边界 |
| `CrewRouter-Desktop/test/official-login.test.js` / `local-passport.test.js` | Desktop 官方站登录与本地 PassPort 窗口约束 |

常用运行命令：

- `npm run test:oauth-bearer-policy`
- `npm run test:oauth-clients`
- `npm run test:oauth-clients-postgres`（需本机 `initdb` / `pg_ctl`）
- `npm run test:passkey-security`
- `npm run test:security-guards`
- `npm run audit:blora-pages`

---

## 11. 已知边界与注意事项

1. **`redirectCallbackHost` 未使用**：顶层 `passport.redirectCallbackHost` 仍保留在默认配置与环境变量映射中，但主登录路由没有读取它。
2. **主 PassPort 的 `baseUrl` 无环境变量映射**：只能写 `config.json`；商店则支持 `PASSPORT_BASE_URL` / `CR_STORE_PASSPORT_BASE_URL`。
3. **商店已拆分**：`/store` 由私有门户项目提供；开源 CrewRouter 不包含商店 OAuth 路由。
4. **商店 GET 交换会暴露 `app_secret` 到查询串**：属于历史契约。
5. **当前不支持 OpenID Connect ID Token**：自有 OAuth 2.0 授权服务不签发 `id_token`；未为浏览器 SPA 配置跨域 CORS，SPA 建议使用后端代理或 PKCE 公共客户端模式。
6. **Desktop 官方登录与商店耦合**：`helper_login=1` 的实例列表按访问者 IP/设备弱关联，不要求商店 PassPort 会话。

---

## 12. 快速定位

| 主题 | 文件 |
| --- | --- |
| 认证策略 / edition | `server/utils/instance-edition.js`、`server/utils/auth-mode.js`、`server/services/account/signup-policy.js`、`server/routes/auth.js` |
| PassPort 主登录 | `server/routes/passport-auth.js`、`server/utils/passport-login-state.js`、`server/utils/passport-verifier.js`、`server/utils/passport-credentials.js` |
| Desktop Local PassPort | `server/utils/local-passport.js`、`CrewRouter-Desktop/src/app/local-passport.js` |
| 飞书登录 | `server/routes/feishu.js`、`server/utils/feishu-config.js`、`server/routes/admin/feishu.js`、`public/pages/feishu-bind.html` |
| Team 联邦登录 | `server/routes/{github,claude,google,apple,x,openai,linuxdo,discord,microsoft}-auth.js`、`server/routes/admin/federated-login.js`、`server/routes/admin/github-login.js`、`server/routes/account-bindings.js`、`server/utils/oauth-login-config.js` |
| 商店 PassPort | 已迁移至独立私有门户项目（原 `server/routes/store.js`、`server/store/passport.js`、`server/store/session.js`、`server/utils/passport-store-state.js`） |
| 自有 OAuth 服务 | `server/routes/oauth.js`、`server/middleware/oauth-bearer.js`、`server/middleware/request-auth.js`、`server/utils/oauth-scopes.js`、`server/utils/oauth-step-up.js` |
| OAuth 客户端注册表 | `server/utils/oauth-clients.js`、`server/routes/admin-oauth-clients.js` |
| MCP OAuth 发现 | `server/routes/mcp.js`、`server/routes/oauth.js` |
| GitHub Actions OIDC | `server/routes/github-actions-oidc.js`、`server/utils/github-oidc.js`、`docs/github-actions-oidc.md` |
| OAuth 确认页与管理 UI | `public/pages/oauth-consent.html`、`public/js/oauth-consent.js`、`public/js/app/api-keys-00-oauth-cards.js`、`public/js/admin/oauth-clients.js` |
| Desktop 官方站登录 | `CrewRouter-Desktop/src/app/official-login.js`、`CrewRouter-Desktop/src/redirect-flow.js`、`CrewRouter-Desktop/docs/remote-redirect.md` |
| 内部 OAuth | `server/utils/internal-oauth.js`、`server/routes/sessions-view.js` |
| 旧 GitHub 登录（410） | `server/routes/oauth-github.js` |
| 上游供应商 token | `server/routes/admin.js`（`import-grok` / `import-codex`）、`server/utils/codex-usage.js`、`server/utils/grok-usage.js`、`server/utils/cpa-usage.js` |
