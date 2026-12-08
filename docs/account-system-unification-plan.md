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
   - GitHub 仅在 Team 版启用。
   - 通行密钥是 credential，不改变登录矩阵；Personal 版开户后可注册和使用通行密钥。
6. 迁移期保持兼容，现有用户、密码、API Key、会话可以平滑过渡。
7. 本次重新支持 GitHub 登录：
   - 以 GitHub 稳定数字 ID 作为身份主体。
   - 服务端 state + 配置哈希校验，阻止 CSRF 和配置漂移。
   - 邮箱相同必须证明本地账号后绑定，禁止仅凭邮箱自动关联。
   - 支持组织白名单，也支持邀请链接；两者可以组合使用。
8. Team 采用单一归属：
   - `users.team_id` 是唯一权威。
   - `user_teams` 保留一行成员记录和角色，用于策略权限。
   - 不再支持一个用户属于多个 Team。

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
  allowedOrganizations?: string[];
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
  UNIQUE (provider, subject),
  UNIQUE (user_id, provider)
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
- `UNIQUE (user_id, provider)` 限制同一账号每种登录来源只能绑定一个身份；需要更换 GitHub 账号时必须先解绑。
- 解绑前必须确认账号仍保留至少一种可用登录方式，避免把账号锁死。

### 6.2 保留 `users` 作为账号主表

`users` 继续保存：

- 本地资料：`username`、`email`、`avatar`、`email_verified`
- 凭证：`password_hash`
- 权限：`is_admin`
- 状态：`suspended_*`、`policy_bypass*`
- 余额：`balance`、`refund_balance`
- 组织：`team_id`（唯一 Team）、`group_id`（迁移期保留，后续删除）
- 偏好：`theme_id`、`alert_*`

Team 归属规则：

- `users.team_id` 是唯一权威。
- `user_teams` 每个用户只保留一行，并增加 `UNIQUE (user_id)`。
- `user_teams.role` 只描述该唯一 Team 内的角色，用于策略权限。
- 不接受为非 `users.team_id` 的 Team 写入成员角色。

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
- `team_id` 继续表示开户后的唯一 Team；邀请不能把用户加入其他 Team。

### 6.5 登录方式配置

新增 `settings` 键 `auth_providers`，替代二选一的 `auth_mode`：

```json
{
  "password": {
    "enabled": true,
    "signup": "invite"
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
    "signup": "auto",
    "allowed_organizations": ["acme"],
    "require_verified_email": true,
    "email_collision": "require_proof",
    "force_password_setup": true,
    "base_url": "https://github.com",
    "api_base_url": "https://api.github.com"
  }
}
```

密码配置说明：

- 不提供 `open` 公开注册；Team 版密码开户只通过邀请。
- OOBE 首位管理员是唯一例外，由安装流程直接创建。
- 管理员创建成员、邀请开户、找回密码分别使用独立接口。

GitHub 配置说明：

- 本期只支持 `github.com`；`base_url` / `api_base_url` 为 GHES 预留，暂不开放其他取值。
- `signup` 默认 `auto`，但 `auto` 要求 `allowed_organizations` 非空；为空时按 `closed` 处理，避免任意 GitHub 账号开户。
- `allowed_organizations` 非空时，用户必须属于至少一个允许组织。
- `signup: "invite"` 时必须有邀请；`allowed_organizations` 仍可作为额外限制，两层都通过才能开户。
- `signup: "closed"` 只允许已绑定的 GitHub 身份登录，不创建新账号。
- `require_verified_email` 为 true 时，新账号必须拿到 GitHub 的 primary + verified 邮箱；已绑定用户不受影响。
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

### 6.7 会话策略

- 默认会话有效期为 30 天，与当前实现一致。
- 登录页增加「这是一台公用设备」选项。
- 勾选后使用浏览器会话 Cookie：不设置 `Max-Age` / `Expires`，关闭浏览器即失效。
- 勾选状态只影响本次登录，不写入用户偏好。
- 服务端会话记录 `public_device`，仍受 30 天上限约束，便于审计和全端下线。
- 未勾选时继续使用持久 Cookie，服务端保留 30 天。
- OAuth 登录把该选项放入服务端 state，回调签发会话时使用同一策略。

## 7. 初始余额配置

### 7.1 设置结构

新增 `settings` 键 `account_onboarding`：

```json
{
  "default_initial_balance": 0,
  "providers": {
    "password": { "initial_balance": 0 },
    "feishu": { "initial_balance": 0 },
    "passport": { "initial_balance": 0 },
    "github": { "initial_balance": 0 }
  }
}
```

解析规则：

1. 如果 provider 配置了 `initial_balance`，使用该值。
2. 否则使用 `default_initial_balance`。
3. 缺失整个设置时使用 `0`。

默认策略是所有新账号初始余额为 `0`；管理员可以在开户前按 provider 覆盖。配置只影响之后创建的账号。OOBE 首位管理员同样使用默认 `0`，不会自动获得 999 余额。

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
  "default_initial_balance": 0,
  "providers": {
    "password": { "initial_balance": 0 },
    "feishu": { "initial_balance": 0 },
    "passport": { "initial_balance": 0 },
    "github": { "initial_balance": 0 }
  }
}
```

响应返回规范化后的完整配置。仅 Team 版可见该页面；Personal 版使用固定默认值 `0`，但仍读取同一配置键，便于未来扩展。

### 7.4 管理界面

在管理后台「设置」中新增「账号与开户」区块：

- 默认初始余额输入框。
- 每种登录方式的初始余额覆盖输入框。
- 显示当前生效值来源（provider 覆盖 / 全局默认 / 缺失配置时默认 0）。
- 保存前展示差异确认。
- 变更记录进入审计日志。

### 7.5 测试

- 修改全局默认后，四种 provider 新开账号余额正确。
- provider 覆盖优先于全局默认。
- 缺失整个设置时新账号余额为 0。
- OOBE 首位管理员余额为 0。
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
| signup | `invite`；OOBE 首位管理员例外 |
| 公开注册 | 不提供 |
| 凭证 | Argon2id；兼容 bcrypt，登录成功后自动 rehash |
| 初始余额 | 默认 0；可读 `account_onboarding.providers.password.initial_balance` 覆盖 |
| 初始 Team | 配置或默认 Team |
| 邮箱验证 | 本期不做；邀请由管理员创建，邮箱视为已验证 |
| 找回密码 | 后续阶段增加一次性 token，token 只存哈希 |

`invite` 注册流程：

1. 管理员生成邀请，绑定邮箱、Team、角色。
2. 用户访问 `/register?invite=...`。
3. 校验邀请和邮箱。
4. 用户设置密码，创建账号，消费邀请。
5. 自动登录或跳转登录页。

本期不提供公开注册。引入邮箱验证之前，不允许把密码注册改为 `open`。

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
| signup | `auto` / `invite` / `closed`；`auto` 要求 `allowed_tenants` 非空 |
| 企业隔离 | 用户 `tenant_key` 必须命中 `allowed_tenants`；为空时按 closed 处理 |
| 邮箱冲突 | `require_proof`，保持现有绑定流程 |
| 初始余额 | 默认 0；可读 `account_onboarding.providers.feishu.initial_balance` 覆盖 |
| 邮箱验证 | 本期不做；使用飞书返回的邮箱作为参考 |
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
| 初始余额 | 默认 0；可读 `account_onboarding.providers.passport.initial_balance` 覆盖 |
| 邮箱验证 | 本期不做 |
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
- 本期不在 Desktop Local 模式开放通行密钥。

### 8.5 邀请

从「PassPort 专用」升级为通用准入层：

| 字段 | 用途 |
| --- | --- |
| `provider` | 限制可用登录方式；空表示任意 |
| `email` | 限制开户邮箱 |
| `team_id` | 开户后的唯一 Team |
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

- 迁移到 `user_passkeys` 表；一个账号可以注册多个通行密钥，对应不同设备。
- Personal 和 Team 版开放；Desktop Local 本期保持仅 PassPort。
- 作为 credential 挂到已有账号，不依赖 `password` 登录方式。
- Personal 版用户先通过 PassPort 开户，再在账号设置中注册通行密钥。
- 注册要求近期 step-up；无密码账号通过 PassPort 重新授权完成 step-up。
- 登录走统一账号服务 → `issueSession`，WebAuthn 只负责验证。
- 启用 2FA 的账号继续执行第二因子。

### 8.7 GitHub

**定位**：外部 identity provider。本次重新启用 GitHub 登录，仅作为 Team 版可选登录方式；Personal 和 Desktop Local 不启用。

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

本期只支持 `github.com`。`base_url` / `api_base_url` 作为 GHES 预留配置保留，暂不接受非 `github.com` 的取值；后续需要支持 GHES 时再补充 API 和测试矩阵。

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

#### 开户策略

| 配置 | 行为 |
| --- | --- |
| `auto` + 非空 `allowed_organizations` | 属于任一允许组织的成员可直接开户 |
| `auto` + 空 `allowed_organizations` | 配置无效，按 `closed` 处理，避免任意 GitHub 账号进入 |
| `invite` | 必须持有有效邀请；`allowed_organizations` 非空时还要通过组织校验 |
| `closed` | 只允许已绑定的 GitHub 身份登录，不创建新账号 |

- 默认值：`signup: "auto"`，且要求配置至少一个允许组织。
- 邀请可以绑定邮箱、Team、角色；GitHub 返回的 primary + verified 邮箱必须与邀请邮箱一致。
- 组织白名单和邀请可以组合：两者都配置时，两层都通过才开户。
- 新账号初始余额默认 0，可被 `account_onboarding.providers.github.initial_balance` 覆盖。
- 新账号默认强制设置本地密码（`force_password_setup: true`），与飞书一致。

#### 流程

1. `GET /auth/github`：
   - 检查 edition、provider 启用状态、`clientId` / `clientSecret` / `redirectUri`。
   - 生成服务端 `state`，TTL 10 分钟，绑定当前会话和配置哈希（`clientId + clientSecret + redirectUri + base_url + api_base_url + allowedOrganizations`）。
   - 生成 PKCE `code_verifier` / `code_challenge`；GitHub 支持时带上，不支持时保留 state 校验。
   - 重定向到 GitHub 授权页。
2. 回调 `GET /auth/github/callback`：
   - 校验 `state` 存在、未过期、配置哈希一致。
   - 用 `code` 换 `access_token`；使用带 DNS 固定和出站校验的 HTTP 客户端。
   - 拉取 `/user` 和 `/user/emails`，选择 `primary && verified` 的邮箱。
   - `signup: "auto"` 时检查 `allowed_organizations` 非空，并确认用户属于至少一个允许组织。
   - `signup: "invite"` 时校验邀请，并确认邮箱与邀请一致；配置了组织白名单时还要通过组织校验。
   - 生成 Identity。
3. 账号服务：
   - 按 `(github, id)` 查找 identity。
   - 未命中时，用已验证邮箱查找本地账号。
   - 邮箱命中：不自动绑定，进入「证明本地账号」流程。
   - 邮箱未命中：按 `signup` 策略开户或拒绝。
4. 开户默认值：
   - 初始余额默认 0，可读 `account_onboarding.providers.github.initial_balance` 覆盖。
   - 默认 Team / 角色读邀请或 provider 配置。
   - 默认 API Key、提示词、Team 与密码/飞书/PassPort 共用 `provision`。
5. 会话：统一 `issueSession`，记录 `method='github'`。
6. 不保存 GitHub access token。登录完成后 token 即丢弃；需要组织校验时在回调内完成。

#### 账号匹配与绑定

| 情况 | 行为 |
| --- | --- |
| 命中 `(github, id)` | 更新 identity 的 `provider_email` / `display_name` / `avatar` 和 `last_login_at`，登录 |
| 未命中 identity，邮箱命中本地账号 | 要求证明本地账号：有密码时校验密码，启用 2FA 时再校验 TOTP；无密码时通过已绑定身份重新授权或通行密钥完成 step-up |
| 未命中 identity，邮箱未命中 | 按 `signup` 策略开户或拒绝；`auto` 要求组织白名单，`invite` 要求邀请 |
| 邮箱为空或未验证 | `require_verified_email=true` 时拒绝开户；已绑定用户仍可凭 identity 登录 |
| GitHub ID 已被其他账号绑定 | `UNIQUE (provider, subject)` 拒绝，返回冲突 |
| 当前账号已绑定其他 GitHub 身份 | `UNIQUE (user_id, provider)` 拒绝；必须先解绑旧 GitHub 身份 |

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
- GitHub 邮箱可能为空或未验证；新账号要求 primary + verified 邮箱。
- 组织白名单使用 `read:org` scope；用户拒绝授权 scope 时无法使用组织限制。
- 组织成员检查存在 API 限流，回调内只查一次，失败按拒绝处理。
- GitHub 仅在 Team 版启用；Personal 和 Desktop Local 不显示入口。
- 同一账号只能绑定一个 GitHub 身份；换号必须先解绑。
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
      // 邀请和 provider 已验证邮箱在本期视为已验证；本地邮箱验证后续迭代再加。
      emailVerified: ctx.emailVerified !== false,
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
    publicDevice: ctx.publicDevice === true,
  });
  return account;
}
```

约束：

- 事务内只做数据库操作，不调用外部 HTTP。
- 开户、identity 写入、邀请消费、默认资源、余额写入同一事务。
- 新账号初始余额默认 0；`provision` 读取 `account_onboarding` 后写入。
- 会话签发在事务提交之后；签发失败不得把账号标记为已登录。
- 并发开户由 `(provider, subject)` 唯一约束兜底，捕获唯一冲突后重新查询。
- 同一账号再绑定同类型身份由 `(user_id, provider)` 唯一约束拒绝，提示先解绑旧身份。
- `publicDevice=true` 时会话 Cookie 不设置 `Max-Age` / `Expires`。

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
| 会话 ID | 随机 256-bit | 不需要 | 服务端存储；默认 30 天，公用设备使用浏览器会话 Cookie |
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
4. 现有 Key 提供 30 天只读展示宽限期；30 天后清空 `key_value` 并删除列。
5. 宽限期内前端只显示前缀；完整明文仅在用户主动点击「查看旧 Key」时由审计记录后返回。
6. 无法恢复明文的旧 Key 不强制轮换，但提示用户重新生成。

### 10.7 日志与错误信息

- 禁止记录：密码、密码哈希、API Key、OAuth token、邀请 token、TOTP secret、Cookie。
- 外部 provider 错误只记录错误码和脱敏后的 subject 前缀。
- 登录失败统一返回「用户名/邮箱或密码错误」，不区分账号是否存在。
- 审计日志记录动作和结果，不记录凭证值。

## 11. API 变更

| 接口 | 变更 |
| --- | --- |
| `GET /auth/status` | 返回 provider 列表、启用状态、signup 提示；保留 `authMode` 兼容字段 |
| `GET /auth/me` | 返回脱敏的已绑定身份列表、`needsPasswordSetup`、`authMethod`、`publicDevice` |
| `POST /auth/login` | 增加 `publicDevice` 布尔值；为 true 时使用浏览器会话 Cookie |
| `GET /auth/feishu` / `GET /auth/passport` | 接受 `publicDevice` 参数并写入服务端 state |
| `GET /auth/github` | 新增，接受 `publicDevice`，生成 state + PKCE |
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
- `user_identities` 同时建立 `UNIQUE (provider, subject)` 和 `UNIQUE (user_id, provider)`。
- 回填旧身份：`feishu_open_id`、`passport_username`、`github_id`。
- 回填前检查同一账号是否已有同类型身份；冲突时保留最早绑定并记录审计。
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
- 通行密钥改为 credential 流程，Personal 版开放；Desktop Local 保持仅 PassPort。
- 会话对象统一为一种结构，并支持「公用设备」浏览器会话 Cookie。
- 保留旧响应字段，避免前端立即改版。

验收：四种登录方式回归；会话字段一致；失败清理不残留半登录状态。

### Phase 2：初始余额配置化与 GitHub 登录

- 新增 `account_onboarding` 设置和管理接口/页面。
- 四处开户代码改为读取配置。
- 缺失配置时新账号初始余额为 0。
- 增加审计和测试。
- 实现 GitHub provider，仅 Team 版启用：
  - 服务端 state + 配置哈希，带 PKCE。
  - 使用稳定数字 ID，拉取 primary + verified 邮箱。
  - 默认 `signup: "auto"`，要求至少一个允许组织。
  - 支持邀请开户；配置组织白名单时两层都校验。
  - 邮箱命中已有账号时必须证明本地账号后绑定。
  - 新用户按 `signup` 策略开户，默认资源走统一 `provision`。
  - 不保存 GitHub access token。
  - 只实现 `github.com`，GHES 预留配置。
- 恢复 `/auth/github`、`/auth/github/callback`、`/auth/github/unbind`、`/auth/github/status`。
- 回填旧 `users.github_id` 到 `user_identities`。

验收：配置修改只影响新账号；缺失配置默认 0；GitHub 仅 Team 版可见；GitHub 全流程通过安全测试。

### Phase 3：凭证安全加固

- 引入 `password.js`，Argon2id + bcrypt 兼容。
- 登录成功自动 rehash。
- API Key 改为哈希-only，迁移 `key_value`。
- TOTP secret、temp secret、飞书 appSecret、GitHub clientSecret 改为 AES-256-GCM。
- OAuth 授权码改为哈希存储。
- 日志脱敏检查。

验收：数据库中不存在明文密码/API Key/TOTP secret；旧密码可登录并升级；主密钥缺失时生产环境拒绝启动。

### Phase 4：组织模型收敛

- 固定 Team 为单一归属：`users.team_id` 是唯一权威。
- 给 `user_teams` 增加 `UNIQUE (user_id)`。
- 迁移去重规则：
  1. 优先保留 `team_id` 与 `users.team_id` 一致的成员行。
  2. 如果没有匹配行，保留角色最高的一行（`owner` > `admin` > `member` > `viewer`）。
  3. 其余行删除前写入审计，记录用户、保留的 Team、删除的 Team 和角色。
- `setUserTeam` 继续采用「删除该用户其他成员行 + 写入一行 + 更新 `users.team_id`」。
- `/policy-members/:userId/role` 只允许操作 `users.team_id` 对应的 Team；其他 Team 返回 409。
- 策略角色匹配器改用唯一的 `teamRole`，不再忽略 `user_teams.role`。
- 下线 `user_groups`、`users.group_id`、`github_id`。
- 删除 `auth_mode` 和 `CR_AUTH_METHODS`。

验收：Team 成员、角色、策略权限三处读取结果一致；不存在一个用户多行 `user_teams`。

### Phase 5：账号生命周期

- 找回密码、管理员重置密码。
- 邮箱验证：放在后续迭代，本期不实现。
- 账号停用/删除：软删除 + 审计，登录和 API 立即失效。
- 会话列表和全端下线。
- 身份绑定/解绑 UI。

验收：完整生命周期有审计、有权限校验、有测试。

## 13. 回滚策略

| 阶段 | 回滚方式 |
| --- | --- |
| Phase 0 | 新表可保留；读路径未切换，直接回退代码即可 |
| Phase 1 | 功能开关切回旧路由；旧字段仍双写 |
| Phase 2 | 删除配置键即回到默认 0；GitHub 入口可通过 provider 开关关闭 |
| Phase 3 | 密码哈希兼容双算法；API Key 保留 `key_value` 只读一个版本；加密读取兼容明文 |
| Phase 4 | 删除 `UNIQUE (user_id)` 前先备份被合并的成员行；旧列在确认无读路径后再删除 |
| Phase 5 | 新接口独立，关闭入口即可 |

## 14. 测试计划

### 单元测试

- `password.js`：Argon2id 哈希、bcrypt 兼容、rehash 判断、错误密码。
- `identity.js`：按 provider/subject 查找、唯一冲突、并发创建、同一账号重复绑定同类型身份。
- `signup-policy.js`：auto / invite / closed、`auto` 要求非空组织白名单、邀请 + 组织组合、缺失配置默认 0。
- `provision.js`：初始余额 0、provider 覆盖、默认 Key、提示词、Team、角色，事务失败回滚。
- `secret-crypto.js`：加密/解密、密钥轮换、明文兼容、错误密文。
- `session.js`：默认 30 天、公用设备不设置持久 Cookie、会话签发失败回滚。
- token 哈希：生成、存储、查找、过期、撤销。

### 集成测试

- 密码管理员 OOBE：默认余额 0；配置覆盖后取配置值。
- 飞书新用户：tenant 通过/拒绝、初始余额、强制设密。
- 飞书同邮箱绑定：密码 + 2FA、无密码拒绝、并发 409。
- PassPort 首位管理员、邀请开户、邀请过期、邀请用满、邮箱冲突。
- GitHub 新用户：verified 邮箱、组织白名单通过/拒绝、初始余额、强制设密。
- GitHub 同邮箱绑定：密码 + 2FA、无密码走 step-up、并发绑定 409。
- GitHub signup 策略：auto / invite / closed；`auto` 在组织白名单为空时拒绝开户。
- GitHub 组织 + 邀请组合：仅组织通过（缺邀请）拒绝、仅邀请通过（组织不匹配）拒绝、两者都通过成功、两者都缺失拒绝。
- GitHub 仅在 Team 版显示入口；Personal 和 Desktop Local 不显示。
- GitHub state：缺失、过期、配置哈希变化、重放。
- GitHub 组织白名单：不在允许组织、API 限流失败、拒绝授权 `read:org`。
- 旧 `github_id` 回填后可直接登录；同一 ID 对应多账号时按审计规则处理。
- 邀请绑定 provider/邮箱/Team/角色。
- 通行密钥注册、登录、2FA、删除、并发重复注册。
- Personal 版通过 PassPort 开户后注册并使用通行密钥。
- 同一账号已绑定 GitHub 时再次绑定第二个 GitHub，返回冲突并要求先解绑。
- OAuth 桌面会话：授权码一次性、PKCE、会话字段。
- 公用设备登录：响应不设置 `Max-Age` / `Expires`，关闭浏览器后需要重新登录。
- 会话签发失败：不留下已登录状态。
- 登出：清理两种 Cookie 路径。

### 迁移测试

- 回填数量、唯一约束、空值处理。
- `user_teams` 去重：优先保留与 `users.team_id` 一致的行，否则保留最高角色行。
- `user_identities` 同一账号同类型身份去重，冲突写入审计。
- API Key 哈希回填后网关仍可鉴权。
- 密码 rehash 后旧密码仍可登录一次。
- TOTP 明文升级密文后可继续验证。
- 回滚后旧代码可读新数据。

### 安全测试

- 登录限流、2FA 暴力尝试、邀请重放。
- State/CSRF、开放重定向、Session fixation。
- 公用设备选项不能通过客户端篡改把持久 Cookie 变成会话 Cookie，反之亦然。
- 解绑最后一个登录方式被拒绝。
- 日志中无凭证。
- SQL 注入和 JSONB 注入。
- 时序攻击：账号不存在与密码错误响应一致。

## 15. 风险与实施默认值

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Argon2 原生依赖安装失败 | 无法启用推荐算法 | 回退 bcrypt cost 12，配置记录算法 |
| API Key 改为哈希-only | 用户无法再次查看旧 Key | 一次性展示 + 宽限期 + 重新生成提示 |
| 主密钥丢失 | TOTP 和应用 secret 不可恢复 | 密钥备份、轮换演练、部署检查 |
| 邮箱冲突策略改变 | 用户可能无法登录 | 保留 `require_proof` 默认值，提供绑定入口 |
| 迁移期双写不一致 | 身份查找错误 | 唯一约束 + 对账脚本 + 灰度读 |
| Desktop Local 特殊路径 | 回归风险 | 保留独立测试和本地 token 校验 |
| GitHub 组织 API 限流或权限不足 | 无法判断组织归属 | 回调内只查一次，失败按拒绝处理 |
| GitHub 邮箱为空或未验证 | 无法开户或无法匹配 | 新账号要求 verified email；已绑定用户不受影响 |
| GitHub `login` 改名 | 身份错乱 | 只用数字 ID 作为 subject，`login` 仅展示 |
| 旧 `github_id` 多账号冲突 | 回填失败 | 保留最先绑定账号并审计，其余不自动合并 |
| Team 从多归属迁移到单归属 | 可能丢失非主 Team 成员行 | 迁移前备份，按规则去重并写审计 |
| 初始余额默认改为 0 | 新账号无法直接使用付费模型 | 管理后台可配置；开户前提示管理员设置 |
| 公用设备 Cookie 被错误持久化 | 公用设备关闭浏览器后仍可登录 | 服务端记录 `public_device`，测试检查 `Set-Cookie` |
| GitHub `auto` 未配置组织 | 任意 GitHub 账号可开户 | `auto` 要求非空 `allowed_organizations`，否则按 `closed` |
| 同一账号重复绑定同类型身份 | 登录来源歧义 | `UNIQUE (user_id, provider)` + 解绑 UI |

已确认的产品决策见第 16 节。以下为实施默认值，不再作为阻塞问题：

- 账号软删除后的数据保留期按 30 天设计，清理任务在后续迭代实现。
- 密码重置、邮箱验证属于后续迭代，本期只保留接口占位和设计。
- 登录限流继续使用现有「5 次 / 15 分钟」策略，统一到 `rate-limit.js`。
- 用户名冲突时使用邮箱前缀 + 数字后缀分配，最多重试 10 次。
- 会话清理任务删除超过 30 天的服务端记录。

## 16. 决策记录

### 16.1 已确定

| 决策 | 结论 |
| --- | --- |
| 账号模型 | 一个 `users` 账号绑定多个 `user_identities` 外部身份 |
| 登录实现 | 每种方式一个 provider 适配器，共享账号服务 |
| Team 归属 | 单一归属；`users.team_id` 唯一权威；`user_teams` 一行并加 `UNIQUE (user_id)` |
| 邮箱冲突 | 验证后绑定；有密码校验密码 + TOTP，无密码走已绑定身份或通行密钥 step-up |
| GitHub 范围 | 仅 Team 版；支持组织白名单和邀请，两者可组合 |
| GitHub 开户 | 组织内自动开户；`auto` 要求非空 `allowed_organizations` |
| GitHub 邮箱 | 新账号必须 primary + verified |
| GitHub 版本 | 本期仅 `github.com`；GHES 预留配置 |
| 密码注册 | 邀请制；OOBE 首位管理员例外；不开放公开注册 |
| 强制设密 | 飞书和 GitHub 默认 true；PassPort 默认 false |
| 通行密钥 | Personal 和 Team 开放；Desktop Local 不开放 |
| 邮箱验证 | 本期不做 |
| 账号删除 | 软删除 + 审计；登录和 API 立即失效 |
| 初始余额 | 所有新账号默认 0；全局可配，并支持按 provider 覆盖 |
| API Key 明文宽限 | 30 天 |
| 会话 | 默认 30 天；勾选「公用设备」后使用浏览器会话 Cookie |
| 身份数量 | 同一账号每类登录来源只能绑定一个身份 |
| GHES | 本期不支持，只预留 `base_url` / `api_base_url` |

### 16.2 实施默认值

没有需要产品确认的阻塞问题。以下默认值在实施时采用：

| 项目 | 默认值 |
| --- | --- |
| 软删除数据保留期 | 30 天，后续迭代实现清理任务 |
| 登录限流 | 5 次 / 15 分钟，按 IP + 登录名 |
| 用户名冲突 | 邮箱前缀 + 数字后缀，最多重试 10 次 |
| 会话清理 | 删除超过 30 天的服务端会话记录 |
| 密码重置 | 后续迭代实现 |
| 邮箱验证 | 后续迭代实现；在此之前不允许公开注册 |

## 17. 验收标准

- [ ] 所有登录方式走同一套账号服务，会话对象只有一种结构。
- [ ] 新增外部身份只需新增 provider 适配器，不改开户和会话代码。
- [ ] 所有新账号初始余额默认 0，可在管理后台按 provider 覆盖，只影响新账号。
- [ ] 数据库中不存在明文密码、API Key、TOTP secret、飞书 appSecret、GitHub clientSecret。
- [ ] 密码使用 Argon2id 或 bcrypt cost 12，旧哈希可平滑升级。
- [ ] API Key 只在创建时显示一次，网关按哈希鉴权；旧 Key 明文最多保留 30 天。
- [ ] 邀请可绑定 provider、邮箱、Team、角色。
- [ ] 飞书、PassPort、GitHub 的邮箱冲突行为一致，均要求证明后绑定。
- [ ] 同一账号每类登录来源只能绑定一个身份，重复绑定返回冲突。
- [ ] GitHub 登录仅 Team 版可见，使用服务端 state + PKCE，不保存 access token。
- [ ] GitHub `auto` 要求非空组织白名单；邀请开户与组织白名单可组合。
- [ ] GitHub 新账号要求 primary + verified 邮箱。
- [ ] 旧 `github_id` 已回填到 `user_identities`，旧绑定用户可直接登录。
- [ ] Team 为单一归属：`users.team_id` 唯一权威，`user_teams` 每个用户只有一行。
- [ ] 通行密钥在 Personal 和 Team 可用，不依赖密码登录方式；Desktop Local 不开放。
- [ ] 默认会话 30 天；勾选「公用设备」后 Cookie 不设置 `Max-Age` / `Expires`。
- [ ] 账号创建、身份绑定、默认资源、邀请消费在同一事务。
- [ ] 迁移脚本可重复执行，回滚路径明确。
- [ ] 本期不实现邮箱验证，且不开放公开注册。
- [ ] 关键路径有单元、集成、迁移和安全测试。
