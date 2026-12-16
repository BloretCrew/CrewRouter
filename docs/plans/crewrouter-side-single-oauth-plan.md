# CrewRouter 侧实施计划：一次 OAuth 同时授权模型与连接器

> 目标：让 `blora-agent` 通过一次 OAuth 设备授权，同时获得模型网关权限和连接器注册能力；不引入第二次配对码。
> 非目标：不改连接器 WS 协议、不改 Blora 本地 Daemon 协议、不改现有 API Key 配对路径。

## 0. 基线与工作方式

- 仓库：`/root/work/CrewRouter`
- **全程直接在 `main` 上工作，不新建分支、不建 worktree。**
- 开工前先同步本地 `main`（当前检出落后 origin/main 1167 个提交）：
  ```bash
  git fetch origin
  git checkout main
  git merge --ff-only origin/main
  git branch --show-current   # 必须输出 main
  ```
  如果 `--ff-only` 失败，说明本地 main 有分叉，先停下确认本地提交归属，不要强行重置。
- 前置基线测试：
  ```bash
  node --test server/scripts/test-oauth-clients.js
  node server/scripts/test-account-oauth-main.js
  node server/scripts/test-agent-connector-integration.js
  ```

## 1. 接口契约

### 1.1 OAuth 设备授权

```text
POST /oauth/device/code
  client_id=blora-agent
  scope=gateway:invoke console:read keys:manage connector:manage

POST /oauth/token  (grant_type=urn:ietf:params:oauth:grant-type:device_code)
-> { access_token, refresh_token, token_type, expires_in, scope, api_key_id }
```

- 绑定授权的 access token 生命周期为 15 分钟（现有 `accessLifetime()`）。
- `connector:manage`、`keys:manage` 属于高风险 scope，设备授权页必须走 `oauth-step-up`。

### 1.2 连接器自助注册

```text
POST /api/user/connectors/enroll
Authorization: Bearer crh_...
{ "name": "...", "platform": "linux", "version": "27.0.0", "previousConnectorId": "conn_..."? }
-> { "connectorId": "conn_...", "token": "crc_...", "wsUrl": "wss://.../api/connectors/ws",
     "replacedConnectorId": "conn_..." | null }

GET /api/user/connectors
-> [ { id, name, source, status, online, tokenPrefix, createdAt, lastSeenAt } ]

DELETE /api/user/connectors/:id
-> { "revoked": true }
```

- 仅接受 `req.authActor.type === 'oauth_app'` 且 scope 含 `connector:manage`。
- token 原文只在 enroll 响应出现一次。

## 2. 任务分解

### CR-1 scope 与内置客户端

文件：

- `server/utils/oauth-scopes.js`
- `server/utils/oauth-clients.js`

改动：

1. `CLI_SCOPES` 增加 `'connector:manage'`。
2. `HIGH_RISK_SCOPES` 增加 `'connector:manage'`。
3. `consoleScope()` 在 `isSessionOnly` 判断之前加入：
   ```js
   if (pathname === '/api/user/connectors' || pathname.startsWith('/api/user/connectors/')) {
     return 'connector:manage';
   }
   ```
   否则 `/api/user/connectors/enroll` 会因 `matchPermission` 返回 `null` 被 403。
4. `BUILTIN_CLIENTS` 恢复 `blora-agent`：
   ```js
   {
     client_id: 'blora-agent', name: 'Blora Agent', type: 'public', first_party: true,
     enabled: true, scopes: ['gateway:invoke', 'console:read', 'keys:manage', 'connector:manage'],
     redirect_uris: [], allow_loopback_any_path: false,
     description: 'Blora Agent 设备码登录、模型调用与远程连接',
     source: 'builtin', editable: false, builtin: true,
   }
   ```
5. `SCOPE_DEFINITIONS` 增加：
   ```js
   'connector:manage': { description: '允许本机 Blora 连接器接入并接受远程运行与审批', assignable: true },
   ```

测试：

- `server/scripts/test-oauth-clients.js`：`blora-agent` 可解析、scope 请求校验。
- 新增 `server/scripts/test-oauth-scope-console.js`：`consoleScope('POST','/api/user/connectors/enroll') === 'connector:manage'`；`requiresStepUp('connector:manage') === true`。

验收：

- 设备码申请包含四个 scope 成功；超出 client.scopes 被拒。
- 任意 OAuth token 调 `/api/user/connectors/enroll` 时，scope 不足返回 403 `insufficient_scope`。

### CR-2 设备授权页绑定 Key 并回传

文件：`server/routes/oauth.js`

改动：

1. `GET /oauth/device`：
   - 查询 `api_keys WHERE user_id = $1 AND enabled = TRUE ORDER BY id`；
   - 在权限列表后增加“绑定本人 API Key（用于模型路由）”下拉，必填；
   - 为 `gateway:invoke`、`keys:manage`、`connector:manage` 补 scope 说明，其中 `connector:manage` 文案明确“允许此电脑被 CrewRouter 远程驱动”。
2. `POST /oauth/device/authorize`：
   - 读取 `api_key_id`，校验属于当前用户且 enabled；
   - 在 `UPDATE oauth_device_codes SET ...` 中写入 `api_key_id`；
   - 校验失败返回 400，不消耗用户码。
3. `handleDeviceCodeGrant`：
   - 成功响应增加 `api_key_id: device.api_key_id ?? null`（两个分支都加）。

测试：

- 扩展 `server/scripts/test-account-oauth-main.js`：授权后 token 响应含 `api_key_id`；非法 Key 被拒。
- 扩展 `server/scripts/test-account-oauth-browser.js`：授权页渲染 Key 下拉与三类 scope 文案。

验收：

- 未选择 Key 或 Key 不属于当前用户时不能批准。
- token 响应中的 `api_key_id` 与选择一致。

### CR-3 连接器自助注册端点

文件：

- `server/utils/agent-connector-schema.js`
- `server/routes/user/connectors.js`（新增）
- `server/routes/user.js`
- `server/routes/connectors.js`（导出 wsUrl 推导函数）

改动：

1. 表结构：
   ```sql
   ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS authorization_id BIGINT;
   ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS client_id TEXT;
   ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'pairing';
   CREATE INDEX IF NOT EXISTS idx_agent_connectors_authorization ON agent_connectors (authorization_id);
   ```
   不使用外键，避免 OAuth 表懒建导致的初始化顺序问题。
2. `server/routes/connectors.js` 抽出并导出 `websocketUrl(req)`、`originFor(req)`（或迁到 `utils/agent-connector-url.js`），供新路由复用。
3. 新路由 `server/routes/user/connectors.js`：
   - `POST /connectors/enroll`
     - 校验 `req.authActor.type === 'oauth_app'` 且 scopes 含 `connector:manage`；
     - 限流：`consumeRateLimit('oauth-connector-enroll:' + userId, 10, 60*60_000)`；
     - `normalizeConnectorName` 校验名称；
     - `previousConnectorId` 若存在且属于当前用户，标记为 revoked 并通知 hub 断开；
     - 生成 `connectorId()` / `connectorToken()`，插入 `agent_connectors`（带 `authorization_id`、`client_id`、`source='oauth'`）；
     - `logAction(ACTIONS.CONNECTOR_PAIR, ...)` 审计；
     - 返回 `{ connectorId, token, wsUrl, replacedConnectorId }`。
   - `GET /connectors`：列出本人连接器，附 `online: hub.isOnline(id)`。
   - `DELETE /connectors/:id`：仅撤销本人连接器；调用 `hub.disconnect`；更新 status/revoked_at。
4. `server/routes/user.js` 挂载：`router.use(require('./user/connectors'))`。

测试：新增 `server/scripts/test-oauth-connector-enroll.js`

- scope 不足 403；非 oauth_app 身份拒绝；
- 未配置 2FA 的账户无法获得 token（在 CR-2 覆盖）；
- enroll 成功返回可用的 `crc_`，WS 能通过 hello；
- `previousConnectorId` 被替换并断开；
- 限流第 11 次返回 429；
- DELETE 只能撤销本人连接器。

### CR-4 授权撤销联动与网关路由

文件：

- `server/utils/agent-connector-hub.js`
- `server/routes/oauth.js`
- `server/routes/admin-oauth-clients.js`
- `server/routes/gateway/auth.js`

改动：

1. `_authenticateToken()` 查询增加授权校验：
   ```sql
   SELECT c.id, c.user_id, c.name, c.status, c.authorization_id, ...
   FROM agent_connectors c JOIN users u ON u.id = c.user_id
   LEFT JOIN oauth_authorizations a ON a.id = c.authorization_id
   WHERE c.token_hash = $1
   ```
   若 `authorization_id` 非空且授权行不存在或 `revoked_at IS NOT NULL`，返回 `null`。
2. 授权撤销后主动断开：
   - 在 `POST /oauth/authorizations/revoke` 提交后，查询 `agent_connectors WHERE authorization_id = $1 AND status='active'`，逐个 `hub.disconnect(id, 'authorization revoked')` 并把 status 置 `revoked`。
   - `admin-oauth-clients.js` 的 client 级撤销同样处理。
3. `validateOAuthGateway()`：`apiUser.keyId = row.api_key_id ?? null`，让模型队列与绑定 Key 一致。

测试：

- 扩展 `server/scripts/test-oauth-revocation-security.js`：撤销授权后连接器 WS 升级被拒、已有连接关闭。
- 扩展 `server/scripts/test-account-oauth-gateway.js`：OAuth 网关调用 `keyId` 等于绑定 Key。

### CR-5 端到端集成测试

新增 `server/scripts/test-oauth-connector-integration.js`（可基于 `test-support/connector-route-fixture.js`）：

1. 申请设备码（四个 scope）；
2. 模拟授权页批准（含 step-up 测试用 passkey/TOTP fixture）；
3. 轮询 token 拿到 access + api_key_id；
4. 调 enroll 拿到 `crc_`；
5. 用 `crc_` 建立 WS，发送 hello，确认在线；
6. 调撤销授权，确认 WS 被关闭、再次升级失败。

### CR-6 开关、迁移与回滚

- 增加配置开关 `config.oauth?.bloraConnectorEnrollment !== false`：
  - 关闭时 enroll 返回 404，`blora-agent` 的 `connector:manage` 从 scope 列表移除（或设备码请求被拒）。
- 迁移只做 `ADD COLUMN IF NOT EXISTS`，旧连接器默认 `source='pairing'`，无需数据回填。
- 回滚：关闭开关并回退 scope 列表；已创建的 OAuth 连接器仍可按连接器撤销，不影响配对码设备。

## 3. 安全清单

- [x] `connector:manage` 在高风险集合中，设备授权必须 step-up。
- [x] enroll 仅接受 `oauth_app`，且 scope、授权状态、限流、审计齐全。
- [x] 连接器 token 原文只返回一次；列表只给前缀。
- [x] 授权撤销会断开并拒绝该授权下的连接器。
- [x] 连接器 token 不用于模型网关；OAuth token 不用于 WS。
- [x] `previousConnectorId` 只能替换本人连接器。

## 4. 测试命令与验收

```bash
node --test server/scripts/test-oauth-clients.js
node --test server/scripts/test-oauth-scope-console.js
node server/scripts/test-account-oauth-main.js
node server/scripts/test-account-oauth-browser.js
node --test server/scripts/test-oauth-connector-enroll.js
node server/scripts/test-agent-connector-integration.js
node --test server/scripts/test-oauth-revocation-security.js
node server/scripts/test-account-oauth-gateway.js
node --test server/scripts/test-oauth-connector-integration.js
node server/scripts/test-console-route-auth-coverage.js
```

验收标准：

1. 一次设备授权（含 step-up）后，token 可用于 `/v1/chat/completions` 且排队使用绑定 Key。
2. 同一 token 可调 enroll 并获得可用 `crc_`，WS 在线。
3. 撤销授权后模型调用 401、连接器断开；撤销单个连接器不影响模型。
4. 旧配对码、API Key 路径全部回归通过。

## 5. 部署顺序

1. 先部署 CR-1～CR-4（全部是增量接口，旧客户端无感）。
2. 打开 `bloraConnectorEnrollment`，观察 enroll 与 WS 日志。
3. 与 Blora 新版本联调（Blora 侧计划见 `blora-side-single-oauth-plan.md`）。
4. 回滚只需关闭开关。

## 6. 实施状态（2026-12-10）

CrewRouter 侧 CR-1～CR-6 已全部完成并提交 `main`：功能提交 `e79516f8`，回滚开关 404 语义修复提交 `be31a6eb`。

| 任务 | 状态 | 主要落点 |
|---|---|---|
| CR-1 | ✅ | `server/utils/oauth-scopes.js`：`connector:manage` 加入 CLI/高风险 scope 与 `consoleScope` 映射；`oauth-clients.js` 恢复 `blora-agent` 内置客户端及 scope 定义 |
| CR-2 | ✅ | `server/routes/oauth.js`：设备授权页绑定本人 API Key、写入 `oauth_device_codes.api_key_id`，token 响应回传 `api_key_id` |
| CR-3 | ✅ | 新增 `server/routes/user/connectors.js`（enroll/列表/撤销，限流 + 审计）；`agent-connector-schema.js` 增加 `authorization_id/client_id/source`；`agent-connector-url.js` 共享 wsUrl 推导 |
| CR-4 | ✅ | `agent-connector-hub.js` 校验授权行存在且未撤销；撤销授权或停用/删除客户端时联动断开连接器；`gateway/auth.js` 的 `keyId` 使用绑定 Key |
| CR-5 | ✅ | 新增 `server/scripts/test-oauth-connector-integration.js`：设备码 → step-up → token(`api_key_id`) → enroll → WS hello → 撤销后断开并拒绝重连 |
| CR-6 | ✅ | `config.oauth.bloraConnectorEnrollment` 开关（端点 404 + scope 移除）；迁移仅 `ADD COLUMN IF NOT EXISTS`，旧连接器默认 `source='pairing'` |

验证：

- `npm run test:oauth`：单元测试（含 `test-oauth-enrollment-switch`）、`test-oauth-clients-postgres`、`test-account-oauth-main`（含账户级网关与角色降级）、`test-oauth-revocation-security` 全部通过。
- `npm run test:oauth-connector`：enroll、hub、端到端集成全部通过。
- `test-agent-connector-integration`（配对码与 API Key 旧路径）通过。
- 已知环境限制：`test-account-oauth-browser.js` 依赖 Chrome CDP，本机 Chrome 的 `Network.setCookie` 挂起；独立探针确认与本次改动无关。

实现取舍：设备授权页在账户存在启用中的 API Key 时强制绑定；账户没有任何启用 Key 时允许不绑定，以保留 CLI 账户级登录（`test-account-oauth-main` 的零 Key 场景，已由 `test-account-oauth-gateway` 覆盖）。该规则已写入 `docs/oauth-login.md`。