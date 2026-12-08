# 账号系统统一与凭证安全改造计划

> 状态：草案，尚未实施。  
> 日期：2026-12-08。  
> 范围：控制台人类账号（登录、开户、身份绑定、会话、凭证存储），不包含 API Key 的网关计费逻辑、OAuth 授权业务逻辑本身。  
> 本次范围：统一账号系统 + 初始余额可配置 + 凭证安全 + 重新支持 GitHub 登录。
> 目标版本：27.x 后续版本。

## 1. 背景

当前账号系统可以正常工作，但同一件事存在多套实现和多个真相来源：

- 登录链路有四套：密码（`server/routes/auth.js`）、飞书（`server/routes/feishu.js`）、PassPort（`server/routes/passport-auth.js`）、通行密钥（`server/routes/passkey.js`）；旧 GitHub 登录已停用并固定返回 410。
- 旧 GitHub 登录停用的原因：没有服务端 state 校验，且会按邮箱自动关联已有账号，绕过本地凭证证明。本次重新支持时必须修复这两点。
- 开户逻辑有四份：OOBE（`server/routes/setup.js`）、PassPort 普通回调、Desktop Local 回调、飞书回调。
- 会话对象有六种构造点，字段类型不一致（`balance` 有时是数据库 numeric 字符串，有时是 `parseFloat` 结果）。
- 组织模型同时存在 `teams`、`user_teams`、`user_groups`、`policy_groups`，角色同时存在 `users.is_admin` 和 `user_teams.role`，语义不一致。
- 初始余额硬编码：OOBE 管理员 999，飞书和 PassPort 10。
- 部分凭证以明文存储：`api_keys.key_value`、`users.totp_secret`、`settings.feishu_login.appSecret`。
- 缺少找回密码、管理员重置密码、邮箱验证、账号停用/删除、会话管理。

本计划统一账号模型，支持现有全部登录方式，并把「初始余额」和「凭证安全」做成可配置、可审计的能力。

## 2. 目标

1. 一个本地账号（`users`）可以绑定多个外部身份（飞书、PassPort、GitHub 等）。
2. 登录方式实现为 provider 适配器，共享同一套「身份解析 → 开户策略 → 默认资源 → 会话签发」流程。
3. 初始余额全局可配，并支持按 provider 覆盖；只影响新账号。
4. 凭证默认安全：
   - 密码、API Key、邀请 token、OAuth token 使用不可逆哈希。
   - TOTP secret、上游应用 secret 使用可逆加密，且必须有主密钥和轮换方案。
   - 敏感值不写日志。
5. 保持现有 edition 与登录方式矩阵：
   - `desktop-local`：仅 PassPort。
   - `personal`：仅 PassPort。
   - `team`：密码 + 初始化时选择的外部 provider；本期外部 provider 包括飞书、PassPort、GitHub。
6. 迁移期保持兼容，现有用户、密码、API Key、会话可以平滑过渡。
7. 本次重新支持 GitHub 登录：
   - 以 GitHub 稳定数字 ID 作为身份主体。
   - 服务端 state + 配置哈希校验，阻止 CSRF 和配置漂移。
   - 邮箱相同必须证明本地账号后绑定，禁止仅凭邮箱自动关联。
   - 支持组织白名单，作为 GitHub 侧的企业/团队边界。

## 3. 非目标

- 不做整库透明加密（TDE）或数据库文件加密。
- 不改变网关鉴权、模型路由、计费规则。
- 不在本期重新设计 OAuth 2.0 授权服务器的业务流程。
- 不引入多租户 SaaS 隔离；一个实例仍是一个组织边界。

## 4. 设计原则

| 原则 | 说明 |
| --- | --- |
| 账号与身份分离 | `users` 是本地账号；`user_identities` 是外部身份。一个账号可绑定多个身份。 |
| 凭证不进入身份表 | 密码哈希、通行密钥属于 credential，不属于 identity。 |
| 开户是策略 | 自动、邀请、关闭是 provider 的配置，不写死在各路由。 |
| 一个能力一个实现 | 会话签发、默认资源、限流、失败清理各只有一份。 |
| 默认安全 | 密码不可逆、高熵 token 只存哈希、需要回读的秘密加密、密钥只显示一次。 |
| 禁止仅凭邮箱合并 | 外部 provider 返回的邮箱只能用来发现候选账号，绑定前必须验证本地密码或 2FA。 |
| 配置优先 | 初始余额、注册策略、默认 Team、默认角色都进设置表，不硬编码。 |
| 迁移可回滚 | 新表先加、双写、灰度读、最后删旧列。 |

## 5. 目标架构

```text
┌─────────────────────────────────────────────────────────────┐
│ 登录入口                                                     │
│ 密码 / 飞书 / PassPort / GitHub / 通行密钥 / OAuth 桌面会话  │
└───────────────────────────┬─────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────┐
│ Provider Adapter                                             │
│ 发起授权、取回身份、验证凭证、返回 signup 策略               │
└───────────────────────────┬─────────────────────────────────┘
                            │  Identity 或 Credential
                            ▼
┌─────────────────────────────────────────────────────────────┐
│ Account Service                                              │
│ 1. resolveAccount(provider, subject)                         │
│ 2. 未命中 → 检查 signup 策略 / 邀请 / 邮箱冲突               │
│ 3. 创建账号或绑定身份                                        │
│ 4. provision 默认资源（余额、Key、提示词、Team、角色）       │
│ 5. issueSession 统一签发会话                                 │
└─────────────────────────────────────────────────────────────┘
```

### 5.1 Provider 适配器接口

```js
/**
 * @typedef {Object} Identity
 * @property {'feishu'|'passport'|'github'} provider
 * @property {string} subject       // open_id / passport_username / GitHub numeric id
 * @property {string} [tenant]      // 飞书 tenant_key
 * @property {string} [appId]       // 飞书应用标识，换应用后仍可追溯
 * @property {string} [email]       // 外部返回的邮箱，仅作参考
 * @property {string} [displayName]
 * @property {string} [avatar]
 * @property {Object} [raw]         // 调试用，不落库
 */

/**
 * @typedef {Object} Provider
 * @property {string} id
 * @property {'identity'|'credential'} kind
 * @property {(ctx) => Promise<boolean>} enabled
 * @property {(ctx) => Promise<Object>} [begin]
 * @property {(ctx) => Promise<Identity>} [callback]
 * @property {(ctx) => Promise<{ account: Object, method: string }>} [authenticate]
 * @property {(ctx, identity) => Promise<SignupPolicy>} signupPolicy
 */
```

`SignupPolicy`：

```ts
type SignupPolicy = {
  signup: 'auto' | 'invite' | 'closed';
  allowedTenants?: string[];
  requireEmailVerification?: boolean;
  forcePasswordSetup?: boolean;
  emailCollision: 'require_proof' | 'reject' | 'auto_link';
  initialBalance?: number;
  defaultTeamId?: number | null;
  defaultRole?: 'owner' | 'admin' | 'member' | 'viewer';
};
```

## 6. 数据模型

### 6.1 新增 `user_identities`

```sql
CREATE TABLE IF NOT EXISTS user_identities (
  id              BIGSERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        VARCHAR(32) NOT NULL,
  subject         VARCHAR(255) NOT NULL,
  tenant          VARCHAR(255),
  app_id          VARCHAR(255),
  provider_email  VARCHAR(255),
  display_name    VARCHAR(255),
  avatar          VARCHAR(500),
  metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at   TIMESTAMPTZ,
  UNIQUE (provider, subject)
);

CREATE INDEX IF NOT EXISTS idx_user_identities_user
  ON user_identities (user_id);
```

设计说明：

- `subject` 是 provider 内的稳定标识。飞书用 `open_id`，PassPort 用 `passport_username`，GitHub 用数字用户 ID（`id`），不用可变的 `login`。
- `tenant` 和 `app_id` 用于飞书企业隔离和换应用后的追溯；GitHub 场景可记录命中的组织 `login`。
- `provider_email` 只保存外部返回的最近邮箱，不参与本地唯一性判断。
- `metadata` 保存 provider 返回的非关键信息，例如 GitHub `login`、头像 URL、组织列表快照。
- 一个账号可以有多行 identity，例如同时绑定 PassPort、飞书和 GitHub。

### 6.2 保留 `users` 作为账号主表

`users` 继续保存：

- 本地资料：`username`、`email`、`avatar`、`email_verified`
- 凭证：`password_hash`
- 权限：`is_admin`
- 状态：`suspended_*`、`policy_bypass*`
- 余额：`balance`、`refund_balance`
- 组织：`team_id`（主 Team）、`group_id`（迁移期保留，后续删除）
- 偏好：`theme_id`、`alert_*`

### 6.3 通行密钥迁移到独立表

```sql
CREATE TABLE IF NOT EXISTS user_passkeys (
  id                    BIGSERIAL PRIMARY KEY,
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id         TEXT NOT NULL UNIQUE,
  credential_public_key TEXT NOT NULL,
  counter               BIGINT NOT NULL DEFAULT 0,
  device_type           VARCHAR(32),
  backed_up             BOOLEAN NOT NULL DEFAULT FALSE,
  transports            JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_user_passkeys_user
  ON user_passkeys (user_id);
```

迁移完成后删除 `users.passkeys` JSONB。

### 6.4 邀请表扩展

```sql
ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS provider VARCHAR(32);
ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS email VARCHAR(255);
ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS role VARCHAR(16);
```

语义：

- `provider IS NULL` 表示任意 provider 可使用。
- `email IS NOT NULL` 表示邀请只允许该邮箱开户。
- `role` 写入 `user_teams.role`。
- `team_id` 继续表示开户后的主 Team。

### 6.5 登录方式配置

新增 `settings` 键 `auth_providers`，替代二选一的 `auth_mode`：

```json
{
  "password": {
    "enabled": true,
    "signup": "admin-only"
  },
  "feishu": {
    "enabled": true,
    "signup": "auto",
    "allowed_tenants": ["tenant_key_xxx"],
    "email_collision": "require_proof",
    "force_password_setup": true
  },
  "passport": {
    "enabled": false,
    "signup": "invite",
    "email_collision": "require_proof",
    "force_password_setup": false
  },
  "github": {
    "enabled": false,
    "signup": "invite",
    "allowed_organizations": ["acme"],
    "require_verified_email": true,
    "email_collision": "require_proof",
    "force_password_setup": true
  }
}
```

GitHub 配置说明：

- `allowed_organizations` 为空表示不限制组织；建议 Team 版至少配置一个组织，避免任意 GitHub 账号开户。
- `require_verified_email` 为 true 时，必须拿到 GitHub 的 primary + verified 邮箱才能自动开户。
- `signup` 支持 `auto`、`invite`、`closed`。
- `force_password_setup` 决定首次登录后是否跳转 `/set-password`。

兼容期：

- 保留 `auth_mode` 一个版本。
- `/auth/status` 优先读 `auth_providers`，缺失时回退到 `auth_mode` + edition 规则。
- `setup_complete` 写入后，provider 列表冻结；后续修改需要管理员显式操作并审计。

### 6.6 需要清理的旧结构

| 对象 | 处理 |
| --- | --- |
| `users.github_id` | 回填 `user_identities` 后删除列；新绑定只写 identity 表 |
| `users.group_id` | 随 `user_groups` 清理 |
| `user_groups` / `user_group_rules` | 下线，迁移到 `teams` |
| `users.passkeys` | 迁移到 `user_passkeys` |
| `settings.auth_mode` | 兼容一个版本后删除 |
| `CR_AUTH_METHODS` | 删除，登录方式由 `auth_providers` 决定 |

## 7. 初始余额配置

### 7.1 设置结构

新增 `settings` 键 `account_onboarding`：

```json
{
  "default_initial_balance": 10,
  "providers": {
    "password": { "initial_balance": 999 },
    "feishu": { "initial_balance": 10 },
    "passport": { "initial_balance": 10 }
  }
}
```

解析规则：

1. 如果 provider 配置了 `initial_balance`，使用该值。
2. 否则使用 `default_initial_balance`。
3. 缺失整个设置时，按现有行为回退：密码管理员 999，其他 10。

### 7.2 约束

- 取值范围：`0` 到 `1,000,000`，最多 4 位小数，与 `users.balance DECIMAL(10,4)` 一致。
- 只作用于新账号创建；不回溯修改已有余额。
- 写入必须与账号创建在同一事务内，避免「账号已建、余额未写」。
- 创建失败时整个事务回滚，不允许只写余额不建账号。
- 管理员修改配置写审计日志：旧值、新值、操作人、IP。

### 7.3 管理接口

```text
GET  /api/admin/account-settings
PUT  /api/admin/account-settings
```

`PUT` 请求体：

```json
{
  "default_initial_balance": 10,
  "providers": {
    "password": { "initial_balance": 999 },
    "feishu": { "initial_balance": 10 },
    "passport": { "initial_balance": 10 }
  }
}
```

响应返回规范化后的完整配置。仅 Team 版可见该页面；Personal 版使用固定默认值，但仍读取同一配置键，便于未来扩展。

### 7.4 管理界面

在管理后台「设置」中新增「账号与开户」区块：

- 默认初始余额输入框。
- 每种登录方式的初始余额覆盖输入框。
- 显示当前生效值来源（provider 覆盖 / 全局默认 / 兼容回退）。
- 保存前展示差异确认。
- 变更记录进入审计日志。

### 7.5 测试

- 修改全局默认后，三种 provider 新开账号余额正确。
- provider 覆盖优先于全局默认。
- 旧配置缺失时保留 999 / 10 行为。
- 负数、超上限、超过 4 位小数、非数字被拒绝。
- 已有账号余额不变。
- 账号创建事务失败时余额不落库。

## 8. 每种注册方式的统一行为

### 8.1 密码账号

**定位**：本地 credential provider，不开辟外部身份。

**当前行为**：

- 仅 OOBE 创建管理员；Team 版密码登录始终可用。
- 没有公开注册、管理员创建成员、找回密码。
- 初始余额 999，密码 bcrypt cost 10，邮箱标记已验证。

**统一后**：

| 项目 | 行为 |
| --- | --- |
| provider id | `password` |
| kind | `credential` |
| 身份解析 | 用户名或邮箱直接定位 `users` |
| signup | `admin-only` / `invite` / `open` |
| 凭证 | Argon2id；兼容 bcrypt，登录成功后自动 rehash |
| 初始余额 | 读 `account_onboarding.providers.password.initial_balance` |
| 初始 Team | 配置或默认 Team |
| 邮箱验证 | `open` 注册必须验证；管理员创建可跳过 |
| 找回密码 | 后续阶段增加一次性 token，token 只存哈希 |

`invite` 注册流程：

1. 管理员生成邀请，绑定邮箱、Team、角色。
2. 用户访问 `/register?invite=...`。
3. 校验邀请和邮箱。
4. 用户设置密码，创建账号，消费邀请。
5. 自动登录或跳转登录页。

### 8.2 飞书

**定位**：外部 identity provider，企业内自动开户。

**当前行为**：

- 回调校验 state、配置哈希、可选 `tenant_key`。
- 按 `open_id` → 邮箱 → 用户名匹配。
- 邮箱或用户名命中时要求原账号密码 + TOTP 绑定。
- 新用户余额 10、无密码、强制设置密码。
- 企业隔离依赖 `tenantKey` 是否配置。

**统一后**：

| 项目 | 行为 |
| --- | --- |
| provider id | `feishu` |
| kind | `identity` |
| subject | `open_id` |
| tenant | `tenant_key`，写入 `user_identities.tenant` |
| appId | 飞书应用标识，写入 `user_identities.app_id` |
| signup | `auto` / `invite` / `closed` |
| 企业隔离 | `allowed_tenants` 必填；未配置时按 closed 处理或显式允许全部 |
| 邮箱冲突 | `require_proof`，保持现有绑定流程 |
| 初始余额 | `account_onboarding.providers.feishu.initial_balance` |
| 强制设密 | `force_password_setup`，默认 true |

流程：

1. provider.begin 生成 state，带上配置版本。
2. callback 换 token、取 user_info、校验 tenant。
3. 生成 Identity。
4. 账号服务按 `(feishu, open_id)` 查找。
5. 未命中且邮箱命中已有账号 → 进入绑定挑战。
6. 未命中且允许开户 → 创建账号 + identity + 默认资源。
7. 签发会话；无密码且 `force_password_setup` 时跳 `/set-password`。

### 8.3 PassPort

**定位**：外部 identity provider，Personal 版唯一登录方式，Team 版可选。

**当前行为**：

- 首个管理员由空实例自动产生；其他新用户必须邀请。
- 只按 `passport_username` 匹配，不按邮箱合并。
- 同邮箱冲突直接 409，没有绑定流程。
- 不强制设置密码。

**统一后**：

| 项目 | 行为 |
| --- | --- |
| provider id | `passport` |
| kind | `identity` |
| subject | `passport_username` |
| signup | `invite`；空实例首位管理员例外 |
| 邮箱冲突 | `require_proof`，与飞书一致 |
| 初始余额 | `account_onboarding.providers.passport.initial_balance` |
| 强制设密 | 配置化，默认 false |
| 邀请 | 支持绑定邮箱、Team、角色、provider |

流程与飞书共用账号服务，仅 provider 适配器不同。

### 8.4 Desktop Local PassPort

保留为独立部署模式，不进入公开 provider 列表：

- 继续要求本机 `CR_LOCAL_TOKEN`。
- 继续使用单选管理员绑定规则（唯一管理员、无其他身份）。
- 继续补齐个人 Team 和 Team 模型。
- 会话带 `localPassportAuth`，每请求由 `localSessionGuard` 复验。
- 仍写 `setup_complete`，但完成方式标记为 `local-passport-authorized`。

### 8.5 邀请

从「PassPort 专用」升级为通用准入层：

| 字段 | 用途 |
| --- | --- |
| `provider` | 限制可用登录方式；空表示任意 |
| `email` | 限制开户邮箱 |
| `team_id` | 开户后的主 Team |
| `role` | 开户后的 Team 角色 |
| `max_uses` / `used_count` | 使用次数 |
| `expires_at` | 过期时间 |
| `revoked` | 撤销 |

统一提供：

```js
validateInvite(token, client)  // 校验并 FOR UPDATE
consumeInvite(invite, userId, client) // 原子递增
```

所有 provider 的开户都调用同一对函数。

### 8.6 通行密钥

**定位**：credential，不是注册方式。

**当前行为**：

- 仅 Team 版且 `auth.methods` 包含 `password` 时可用。
- 存在 `users.passkeys` JSONB。
- 注册/删除会递增 `security_epoch` 并清 sudo。
- 登录时按 credential ID 唯一匹配账号；启用 2FA 时再走 TOTP。

**统一后**：

- 迁移到 `user_passkeys` 表。
- 作为 credential 挂到任意账号；是否允许由 provider 配置决定，不再与 `password` 方法硬绑定。
- 注册要求近期 step-up。
- 登录走统一的 `resolveAccount` → `issueSession`，WebAuthn 只负责验证。
- 启用 2FA 的账号继续执行第二因子。

### 8.7 GitHub

**定位**：外部 identity provider。本次重新启用 GitHub 登录，作为 Team 版可选登录方式。

#### 认证方式

使用 GitHub OAuth App，不要求 GitHub App：

- 授权地址：`https://github.com/login/oauth/authorize`
- 换取 token：`POST https://github.com/login/oauth/access_token`，`Accept: application/json`
- 用户信息：`GET https://api.github.com/user`
- 邮箱：`GET https://api.github.com/user/emails`
- 组织：`GET https://api.github.com/user/orgs`，或 `GET /orgs/{org}/members/{username}`

Scope：

| 配置 | Scope |
| --- | --- |
| 仅登录 | `read:user user:email` |
| 需要组织白名单 | 追加 `read:org` |

GitHub Enterprise Server 的 `baseUrl` / `apiBaseUrl` 本期不作为必做项；配置结构预留字段，默认使用 `github.com`。

#### 身份字段

```js
{
  provider: 'github',
  subject: String(githubUser.id),   // 数字 ID，稳定；login 会变
  tenant: matchedOrgLogin || null,  // 命中的组织 login
  appId: config.github.clientId,
  email: primaryVerifiedEmail,
  displayName: githubUser.name || githubUser.login,
  avatar: githubUser.avatar_url,
  metadata: {
    login: githubUser.login,
    html_url: githubUser.html_url,
    organizations: [...]            // 快照，仅调试和审计
  }
}
```

#### 流程

1. `GET /auth/github`：
   - 检查 edition、provider 启用状态、`clientId` / `clientSecret` / `redirectUri`。
   - 生成服务端 `state`，TTL 10 分钟，绑定当前会话和配置哈希（`clientId + clientSecret + redirectUri + allowedOrganizations`）。
   - 生成 PKCE `code_verifier` / `code_challenge`；GitHub 支持时带上，不支持时保留 state 校验。
   - 重定向到 GitHub 授权页。
2. 回调 `GET /auth/github/callback`：
   - 校验 `state` 存在、未过期、配置哈希一致。
   - 用 `code` 换 `access_token`；使用带 DNS 固定和出站校验的 HTTP 客户端。
   - 拉取 `/user` 和 `/user/emails`，选择 `primary && verified` 的邮箱。
   - 如果配置了 `allowed_organizations`，检查用户是否属于至少一个允许组织；不满足则拒绝。
   - 生成 Identity。
3. 账号服务：
   - 按 `(github, id)` 查找 identity。
   - 未命中时，用已验证邮箱查找本地账号。
   - 邮箱命中：不自动绑定，进入「证明本地账号」流程。
   - 邮箱未命中：按 `signup` 策略开户或拒绝。
4. 开户默认值：
   - 初始余额读 `account_onboarding.providers.github.initial_balance`。
   - 默认 Team / 角色读 provider 配置或邀请。
   - 默认 API Key、提示词、Team 与密码/飞书/PassPort 共用 `provision`。
5. 会话：统一 `issueSession`，记录 `method='github'`。
6. 不保存 GitHub access token。登录完成后 token 即丢弃；需要组织校验时在回调内完成。

#### 账号匹配与绑定

| 情况 | 行为 |
| --- | --- |
| 命中 `(github, id)` | 更新 identity 的 `provider_email` / `display_name` / `avatar` 和 `last_login_at`，登录 |
| 未命中 identity，邮箱命中本地账号 | 要求输入该账号密码；启用 2FA 时再校验 TOTP；验证通过后绑定 GitHub identity |
| 未命中 identity，邮箱未命中 | 允许开户时创建账号 + identity；不允许时拒绝 |
| 邮箱为空或未验证 | `require_verified_email=true` 时拒绝开户；已绑定用户仍可凭 identity 登录 |
| GitHub ID 已被其他账号绑定 | 唯一约束拒绝，返回冲突 |

绑定必须在事务内完成，并使用 `password_hash` / `two_factor_enabled` / `totp_secret` 做乐观锁，防止并发修改凭证后仍按旧状态绑定。

#### 与旧实现的差异

| 旧实现 | 新实现 |
| --- | --- |
| `state` 直接取 query 参数，没有服务端校验 | 服务端 state + TTL + 配置哈希 |
| 邮箱命中直接写 `github_id` 登录 | 必须验证本地密码 / 2FA 后绑定 |
| 新用户直接拒绝 | 按 `signup` 策略开户或邀请 |
| 没有组织边界 | 可选 `allowed_organizations` |
| 不创建默认资源 | 统一 `provision` |
| 自己拼 `session.user` | 统一 `issueSession` |

#### 边界

- GitHub `login` 可以改名，身份主体使用数字 `id`。
- GitHub 邮箱可能为空或未验证；Team 版建议要求 verified email。
- 组织白名单使用 `read:org` scope；用户拒绝授权 scope 时无法使用组织限制。
- 组织成员检查存在 API 限流，回调内只查一次，失败按拒绝处理。
- 旧 `users.github_id` 数据回填后，已绑定用户可以直接登录；回填时若发现同一 `github_id` 对应多个账号，列冲突，保留最先绑定的账号并记录审计，其余不自动合并。

### 8.8 OAuth 桌面会话与机器身份

- `POST /oauth/oauth/desktop-session` 是一次性授权码 + PKCE 的「已有账号建会话」，不创建账号。
- 统一后只调用 `issueSession(req, user, { method: 'oauth_desktop' })`，不再自己拼 `session.user`。
- GitHub Actions OIDC、OAuth 设备码、API Key 属于机器身份，保持独立，不进入人类账号开户流程。
- GitHub 登录（人类账号）与 GitHub Actions OIDC（CI 机器身份）是两条独立链路，配置、路由和审计分开。

## 9. 统一登录与开户流程

```js
async function loginWithIdentity(provider, identity, ctx) {
  // 外部调用（换 token、取 user_info）必须在数据库事务之外完成。
  const policy = await accountService.signupPolicy(provider, identity, ctx);
  const account = await db.tx(async (tx) => {
    const existing = await findAccountByIdentity(tx, identity.provider, identity.subject);
    if (existing) {
      await touchIdentity(tx, existing.identityId, identity);
      return existing.account;
    }

    await assertSignupAllowed(tx, policy, identity, ctx);

    const byEmail = identity.email
      ? await findAccountByEmail(tx, identity.email)
      : null;

    if (byEmail) {
      await assertCanLink(tx, policy, byEmail, ctx); // 要求密码/2FA/step-up
      await linkIdentity(tx, byEmail.id, identity);
      return byEmail;
    }

    const account = await createAccount(tx, {
      username: await allocateUsername(tx, identity),
      email: identity.email,
      emailVerified: policy.requireEmailVerification === false,
    });
    await insertIdentity(tx, account.id, identity);
    await consumeInviteIfNeeded(tx, ctx.invite, account.id);
    await provision(tx, account, policy);
    return account;
  });

  await issueSession(ctx.req, account, {
    method: provider.id,
    provider: provider.id,
    identity: identity.subject,
    mfa: ctx.mfa === true,
  });
  return account;
}
```

约束：

- 事务内只做数据库操作，不调用外部 HTTP。
- 开户、identity 写入、邀请消费、默认资源、余额写入同一事务。
- 会话签发在事务提交之后；签发失败不得把账号标记为已登录。
- 并发开户由 `(provider, subject)` 唯一约束兜底，捕获唯一冲突后重新查询。

## 10. 凭证与加密方案

### 10.1 数据分类

「不可解密算法」适用于不需要回读的凭证。需要服务端再次使用的秘密必须使用可逆加密。两类不能混用。

| 数据 | 方案 | 可逆 | 说明 |
| --- | --- | --- | --- |
| 用户密码 | Argon2id（推荐）或 bcrypt | 否 | 只验证，不可恢复 |
| API Key | SHA-256 哈希 + 前缀 | 否 | 只在创建时显示一次 |
| 邀请 token | SHA-256 哈希 | 否 | 现有实现已如此 |
| OAuth access / refresh token | SHA-256 哈希 | 否 | 现有 `oauth_tokens.token_hash` 已如此 |
| OAuth 授权码 / 设备码 | SHA-256 哈希 | 否 | 短生命周期；统一改为哈希 |
| 会话 ID | 随机 256-bit | 不需要 | 服务端存储；Cookie 只放签名后的 sid |
| TOTP secret | AES-256-GCM | 是 | 验证时必须解密 |
| 飞书 / PassPort / GitHub 应用 secret | AES-256-GCM | 是 | 调用外部 API 时必须解密 |
| GitHub access token | 不落库 | — | 登录回调完成后立即丢弃 |
| 邮箱 | 明文 + 小写唯一索引 | — | 需要登录和通知；可选 HMAC 索引做隐私增强 |
| 飞书 open_id / passport_username / GitHub id | 明文唯一 | — | 身份查找；可选 HMAC 索引 |

### 10.2 密码哈希

推荐 Argon2id：

```text
memory: 64 MiB
iterations: 3
parallelism: 1
salt: 16 bytes random
hash length: 32 bytes
```

实现要求：

- 新增 `server/utils/password.js`，统一 `hashPassword` / `verifyPassword` / `needsRehash`。
- `password_hash` 通过前缀识别算法：`$argon2id$`、`$2b$`。
- 现有 bcrypt cost 10 继续可验证；登录成功后自动 rehash 为 Argon2id。
- 如果运行环境无法安装 Argon2 原生依赖，回退 bcrypt cost 12，并在配置中记录算法。
- 校验使用库提供的常量时间比较；不手写比较。
- 不记录明文密码、密码哈希、登录请求体。

### 10.3 高熵 token 哈希

适用对象：API Key、邀请 token、OAuth token、会话 token、一次性重置 token。

规则：

- 生成：`crypto.randomBytes(32)` 以上，base64url 或 hex。
- 存储：`SHA-256(token)`，十六进制。
- 查找：先哈希再查唯一索引。
- 显示：只在创建响应中返回一次；之后只显示前缀。
- 比较：数据库唯一索引或常量时间比较，禁止逐字符比较。

### 10.4 可逆加密

复用现有 `server/utils/secret-crypto.js` 的 AES-256-GCM 实现：

- 主密钥来源：`CRW_MASTER_KEY` / `CR_MASTER_KEY` / `config.gateway.masterKey`。
- 生产环境启动时强制检查，缺失则拒绝启动。
- 密文格式：`aesgcm:<iv_hex>:<tag_hex>:<ciphertext_hex>`。
- 新增 `key_id` 前缀支持轮换，例如 `aesgcm:v2:<key_id>:...`。
- TOTP secret、temp TOTP secret、飞书 appSecret 全部走 `encryptSecret`。
- 读取时兼容历史明文，首次写入时升级为密文。

### 10.5 主密钥管理

- 密钥只放在环境变量或密钥管理服务，不进入仓库、日志、数据库。
- 启动时校验长度和来源；生产环境缺失时拒绝启动。
- 轮换流程：新增密钥 → 双密钥解密 → 后台重加密 → 移除旧密钥。
- 备份：主密钥丢失会导致 TOTP 和应用 secret 不可恢复；列入部署文档和恢复演练。
- 审计：记录密钥轮换时间、操作人，不记录密钥内容。

### 10.6 API Key 迁移

当前 `api_keys` 同时存 `key_hash` 和明文 `key_value`，网关按二者之一查找。目标：

1. 确认所有行都有 `key_hash`；缺失的行用 `key_value` 回填。
2. 网关只按 `key_hash` 查找。
3. 创建接口只在响应中返回一次明文，不再写 `key_value`。
4. 现有 Key 给一个只读展示宽限期，之后清空 `key_value` 并删除列。
5. 无法恢复明文的旧 Key 不强制轮换，但提示用户重新生成。

### 10.7 日志与错误信息

- 禁止记录：密码、密码哈希、API Key、OAuth token、邀请 token、TOTP secret、Cookie。
- 外部 provider 错误只记录错误码和脱敏后的 subject 前缀。
- 登录失败统一返回「用户名/邮箱或密码错误」，不区分账号是否存在。
- 审计日志记录动作和结果，不记录凭证值。

## 11. API 变更

| 接口 | 变更 |
| --- | --- |
| `GET /auth/status` | 返回 provider 列表、启用状态、signup 提示；保留 `authMode` 兼容字段 |
| `GET /auth/me` | 返回脱敏的已绑定身份列表、`needsPasswordSetup`、`authMethod` |
| `GET /auth/github` | 新增，GitHub 登录入口，生成 state + PKCE |
| `GET /auth/github/callback` | 新增，校验 state、换 token、取身份、登录或开户 |
| `POST /auth/github/unbind` | 兼容旧路径；内部调用统一解绑逻辑 |
| `GET /auth/github/status` | 兼容旧路径；返回当前账号是否绑定 GitHub |
| `GET /api/admin/account-settings` | 新增，读取开户与初始余额配置 |
| `PUT /api/admin/account-settings` | 新增，修改配置，写审计 |
| `GET /api/account/identities` | 新增，列出当前账号绑定的身份 |
| `POST /api/account/identities/:provider/link` | 新增，登录态下绑定外部身份，要求 step-up |
| `DELETE /api/account/identities/:provider` | 新增，解绑，要求 step-up；最后一个登录方式不可解绑 |
| `POST /auth/password/reset/request` | 后续阶段，发送一次性 token |
| `POST /auth/password/reset/confirm` | 后续阶段，消费 token 并设置新密码 |

## 12. 迁移阶段

### Phase 0：结构准备（不改行为）

- 新增 `user_identities`、`user_passkeys`、`account_onboarding` 设置。
- 回填旧身份：`feishu_open_id`、`passport_username`、`github_id`。
- 回填密码算法标记和 API Key 哈希。
- 新表双写：登录成功或身份更新时同步 `user_identities`。
- 读路径仍走旧字段，出问题可回滚。

验收：回填数量与源表一致；唯一约束无冲突；现有登录全部通过。

### Phase 1：账号服务与会话统一

- 新增 `server/services/account/`：
  - `identity.js`：查找、绑定、并发冲突处理。
  - `provision.js`：余额、默认 Key、提示词、Team、角色。
  - `session.js`：统一 `issueSession`。
  - `signup-policy.js`：provider 策略解析。
  - `rate-limit.js`：可替换的限流实现。
- 密码、飞书、PassPort、通行密钥改为调用账号服务。
- 会话对象统一为一种结构。
- 保留旧响应字段，避免前端立即改版。

验收：四种登录方式回归；会话字段一致；失败清理不残留半登录状态。

### Phase 2：初始余额配置化与 GitHub 登录

- 新增 `account_onboarding` 设置和管理接口/页面。
- 四处开户代码改为读取配置。
- 保留缺失配置时的 999 / 10 回退。
- 增加审计和测试。
- 实现 GitHub provider：
  - 服务端 state + 配置哈希，带 PKCE。
  - 使用稳定数字 ID，拉取 primary + verified 邮箱。
  - 可选组织白名单。
  - 邮箱命中已有账号时必须验证本地密码 / 2FA 后绑定。
  - 新用户按 `signup` 策略开户，默认资源走统一 `provision`。
  - 不保存 GitHub access token。
- 恢复 `/auth/github`、`/auth/github/callback`、`/auth/github/unbind`、`/auth/github/status`。
- 回填旧 `users.github_id` 到 `user_identities`。

验收：配置修改只影响新账号；旧行为默认不变；GitHub 全流程通过安全测试。

### Phase 3：凭证安全加固

- 引入 `password.js`，Argon2id + bcrypt 兼容。
- 登录成功自动 rehash。
- API Key 改为哈希-only，迁移 `key_value`。
- TOTP secret、temp secret、飞书 appSecret、GitHub clientSecret 改为 AES-256-GCM。
- OAuth 授权码改为哈希存储。
- 日志脱敏检查。

验收：数据库中不存在明文密码/API Key/TOTP secret；旧密码可登录并升级；主密钥缺失时生产环境拒绝启动。

### Phase 4：组织模型收敛

- 明确 Team 归属语义：单主 Team + `user_teams` 成员角色，或彻底单归属。
- 修复 `setUserTeam`、成员列表、策略角色匹配器的一致性。
- 下线 `user_groups`、`users.group_id`、`github_id`。
- 删除 `auth_mode` 和 `CR_AUTH_METHODS`。

验收：Team 成员、角色、策略权限三处读取结果一致。

### Phase 5：账号生命周期

- 找回密码、管理员重置密码。
- 邮箱验证。
- 账号停用/删除（软删除优先）。
- 会话列表和全端下线。
- 身份绑定/解绑 UI。

验收：完整生命周期有审计、有权限校验、有测试。

## 13. 回滚策略

| 阶段 | 回滚方式 |
| --- | --- |
| Phase 0 | 新表可保留；读路径未切换，直接回退代码即可 |
| Phase 1 | 功能开关切回旧路由；旧字段仍双写 |
| Phase 2 | 删除配置键即回到 999 / 10 回退 |
| Phase 3 | 密码哈希兼容双算法；API Key 保留 `key_value` 只读一个版本；加密读取兼容明文 |
| Phase 4 | 旧列在确认无读路径后再删除；删除前做备份 |
| Phase 5 | 新接口独立，关闭入口即可 |

## 14. 测试计划

### 单元测试

- `password.js`：Argon2id 哈希、bcrypt 兼容、rehash 判断、错误密码。
- `identity.js`：按 provider/subject 查找、唯一冲突、并发创建。
- `signup-policy.js`：auto / invite / closed、provider 覆盖、缺失配置回退。
- `provision.js`：余额、默认 Key、提示词、Team、角色，事务失败回滚。
- `secret-crypto.js`：加密/解密、密钥轮换、明文兼容、错误密文。
- token 哈希：生成、存储、查找、过期、撤销。

### 集成测试

- 密码管理员 OOBE：余额取配置值。
- 飞书新用户：tenant 通过/拒绝、初始余额、强制设密。
- 飞书同邮箱绑定：密码 + 2FA、无密码拒绝、并发 409。
- PassPort 首位管理员、邀请开户、邀请过期、邀请用满、邮箱冲突。
- GitHub 新用户：verified 邮箱、组织白名单通过/拒绝、初始余额、强制设密。
- GitHub 同邮箱绑定：密码 + 2FA、无密码拒绝、并发绑定 409。
- GitHub signup 策略：auto / invite / closed 三种取值。
- GitHub state：缺失、过期、配置哈希变化、重放。
- GitHub 组织白名单：不在允许组织、API 限流失败、拒绝授权 `read:org`。
- 旧 `github_id` 回填后可直接登录；同一 ID 对应多账号时按审计规则处理。
- 邀请绑定 provider/邮箱/Team/角色。
- 通行密钥注册、登录、2FA、删除、并发重复注册。
- OAuth 桌面会话：授权码一次性、PKCE、会话字段。
- 会话签发失败：不留下已登录状态。
- 登出：清理两种 Cookie 路径。

### 迁移测试

- 回填数量、唯一约束、空值处理。
- API Key 哈希回填后网关仍可鉴权。
- 密码 rehash 后旧密码仍可登录一次。
- TOTP 明文升级密文后可继续验证。
- 回滚后旧代码可读新数据。

### 安全测试

- 登录限流、2FA 暴力尝试、邀请重放。
- State/CSRF、开放重定向、Session fixation。
- 日志中无凭证。
- SQL 注入和 JSONB 注入。
- 时序攻击：账号不存在与密码错误响应一致。

## 15. 风险与开放问题

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Argon2 原生依赖安装失败 | 无法启用推荐算法 | 回退 bcrypt cost 12，配置记录算法 |
| API Key 改为哈希-only | 用户无法再次查看旧 Key | 一次性展示 + 宽限期 + 重新生成提示 |
| 主密钥丢失 | TOTP 和应用 secret 不可恢复 | 密钥备份、轮换演练、部署检查 |
| 邮箱冲突策略改变 | 用户可能无法登录 | 保留 `require_proof` 默认值，提供绑定入口 |
| Team 单/多归属未定 | 组织模型继续不一致 | 在设计评审中先定语义，再改代码 |
| 迁移期双写不一致 | 身份查找错误 | 唯一约束 + 对账脚本 + 灰度读 |
| Desktop Local 特殊路径 | 回归风险 | 保留独立测试和本地 token 校验 |
| GitHub 组织 API 限流或权限不足 | 无法判断组织归属 | 回调内只查一次，失败按拒绝处理 |
| GitHub 邮箱为空或未验证 | 无法开户或无法匹配 | 默认要求 verified email；已绑定用户不受影响 |
| GitHub `login` 改名 | 身份错乱 | 只用数字 ID 作为 subject，`login` 仅展示 |
| 旧 `github_id` 多账号冲突 | 回填失败 | 保留最先绑定账号并审计，其余不自动合并 |

需要确认的开放问题：

1. Team 最终是单归属还是多归属？建议「多 Team 成员 + 一个主 Team」。
2. 邮箱相同是否自动合并？建议统一为「要求证明后绑定」。
3. 飞书是否强制设置密码？建议做成 provider 配置，默认保持强制。
4. 通行密钥是否允许 Personal 版使用？当前不允许，需产品确认。
5. 旧 API Key 的明文展示宽限期多长？建议 30 天。
6. GitHub 是否要求组织白名单？建议 Team 版至少配置一个组织；为空时只允许邀请开户。
7. GitHub 是否允许自动开户？建议 `auto` + 组织白名单，或 `invite`；公开发布默认 `closed`。
8. GitHub 是否在 Personal 版启用？建议不启用，Personal 继续仅 PassPort。
9. 是否本期支持 GitHub Enterprise Server？建议预留 `baseUrl` / `apiBaseUrl`，默认只支持 `github.com`。
10. GitHub 是否必须 verified email？建议是；没有 verified email 时只能通过邀请或已有绑定登录。
11. GitHub 是否请求 `read:org`？建议仅在配置了组织白名单时请求，缺少该 scope 直接拒绝。
12. GitHub 新账号是否强制设置密码？建议与飞书一致，默认 true。

## 16. 待决策清单

### 16.1 已确定

| 决策 | 结论 |
| --- | --- |
| 账号模型 | 一个 `users` 账号绑定多个 `user_identities` 外部身份 |
| 登录实现 | 每种方式一个 provider 适配器，共享账号服务 |
| 初始余额 | 全局可配 + 按 provider 覆盖，只影响新账号 |
| 凭证安全 | 密码/API Key/token 不可逆哈希；TOTP/应用 secret 可逆加密 |
| GitHub | 本次重新支持，使用稳定数字 ID，禁止邮箱自动关联 |

### 16.2 需要产品确认

| 编号 | 决策 | 选项 | 建议 | 影响 |
| --- | --- | --- | --- | --- |
| D1 | Team 归属语义 | 单归属 / 多 Team 成员 + 主 Team | 多 Team 成员 + 主 Team | 决定 `user_teams` 是否保留角色 |
| D2 | 邮箱冲突处理 | 要求证明 / 直接拒绝 / 自动合并 | 要求证明 | 影响飞书、PassPort、GitHub 的统一行为 |
| D3 | GitHub 组织限制 | 不限 / 白名单 / 必须邀请 | 白名单，Team 版至少一个组织 | 决定是否请求 `read:org` |
| D4 | GitHub 开户策略 | auto / invite / closed | Team 版 auto + 组织白名单；公开发布 closed | 决定新用户能否直接注册 |
| D5 | GitHub verified email | 必须 / 可选 | 必须 | 决定无邮箱用户能否开户 |
| D6 | GitHub 是否支持 GHES | 是 / 否 | 本期只支持 `github.com`，预留配置 | 影响 API 地址和测试矩阵 |
| D7 | 密码注册模式 | admin-only / invite / open | Team 版 invite，Personal 保持 admin-only | 决定是否新增注册页 |
| D8 | 首次登录强制设密 | 全部 / 仅飞书/GitHub / 不强制 | 飞书和 GitHub 默认 true，PassPort 默认 false | 决定用户是否需要本地密码兜底 |
| D9 | 通行密钥是否支持 Personal | 是 / 否 | 否，保持现状 | 影响 Personal 版安全能力 |
| D10 | 邮箱验证 | 本期做 / 后续做 | 后续做；邀请和 verified provider 邮箱可视为已验证 | 影响 open 注册 |
| D11 | 账号删除 | 软删除 / 硬删除 / 仅停用 | 软删除 + 保留审计，硬删除需管理员二次确认 | 影响数据保留和合规 |
| D12 | 旧 API Key 展示宽限期 | 立即 / 7 天 / 30 天 | 30 天 | 影响用户迁移体验 |
| D13 | 会话有效期 | 30 天 / 7 天 / 记住我 | 保持 30 天，增加「记住我」开关可后续做 | 影响安全与体验 |
| D14 | 一个 provider 是否允许多个身份 | 一个 / 多个 | 一个 provider 一个身份，避免歧义 | 影响唯一约束 |
| D15 | 默认初始余额 | 保持 999/10 / 调整 | 保持 999/10，管理员可改 | 影响新账号余额 |

## 17. 验收标准

- [ ] 所有登录方式走同一套账号服务，会话对象只有一种结构。
- [ ] 新增外部身份只需新增 provider 适配器，不改开户和会话代码。
- [ ] 初始余额可在管理后台配置， provider 可覆盖，只影响新账号。
- [ ] 数据库中不存在明文密码、API Key、TOTP secret、飞书 appSecret、GitHub clientSecret。
- [ ] 密码使用 Argon2id 或 bcrypt cost 12，旧哈希可平滑升级。
- [ ] API Key 只在创建时显示一次，网关按哈希鉴权。
- [ ] 邀请可绑定 provider、邮箱、Team、角色。
- [ ] 飞书、PassPort、GitHub 的邮箱冲突行为一致，均要求证明后绑定。
- [ ] GitHub 登录使用服务端 state + PKCE，不保存 access token。
- [ ] GitHub 组织白名单生效，未授权组织无法开户。
- [ ] 旧 `github_id` 已回填到 `user_identities`，旧绑定用户可直接登录。
- [ ] 账号创建、身份绑定、默认资源、邀请消费在同一事务。
- [ ] 迁移脚本可重复执行，回滚路径明确。
- [ ] 关键路径有单元、集成、迁移和安全测试。
