# GitHub Actions OIDC → CrewRouter API（预览）

本功能让可信 GitHub Actions workflow 用短期 OIDC 身份换取 CrewRouter 的短期 Bearer access token，避免把 CrewRouter API Key 存入 GitHub Secrets。

CrewRouter 支持两种互不影响的模式：

- **按用户绑定模式（推荐，适用于团队共用实例）**：管理员在管理后台打开开关；每个成员通过一次 OAuth 授权把自己名下的 API Key 绑定到某个 GitHub 仓库 + 自己的 GitHub 账号。评论触发 workflow 时，只有实际触发评论者的绑定生效，消耗的是评论者本人的额度；无需改 `config.json`、无需重启服务。
- **旧版全局配置模式**：在 `config.json` 固定一个 `userId` 和仓库/ref/workflow 白名单，所有触发都消耗这个固定用户的额度。仅用于单人或专用机器人场景。

当管理后台的开关打开时，接口走按用户绑定模式；开关关闭时，若 `config.json` 仍配置了旧版 `githubActionsOidc`，则保持旧版行为。

**它只认证到 CrewRouter。** 它不会为 OpenCode Console 签发 OpenCode 凭证，也不会绕过 CrewRouter 上游 Provider 已配置的 OpenCode Console API Key。Console 上游认证仍按现有 provider 的静态 Key 配置。

## 按用户绑定模式（团队共用实例）

### 1. 管理员开启开关

在管理后台「系统设置 → 认证 → GitHub Actions OIDC」中勾选启用（可留空仓库白名单以允许任意仓库绑定，或填入允许的 `owner/repo` 列表限制范围），保存后即时生效。

对应 API（管理员会话）：

- `GET /api/admin/github-actions-oidc` → `{ enabled, allowedRepositories, updatedAt, publicOrigin, audience, legacyConfigEnabled, boundCount, boundRepoCount }`
- `PUT /api/admin/github-actions-oidc`，body `{ enabled: true, allowedRepositories: ["owner/repo", ...] }`

配置保存在 `settings` 表的 `github_actions_oidc_policy` 键中，服务运行时热读取，不需要重启。

### 2. 成员绑定自己的仓库（一次 OAuth 完成）

方式 A：在控制台「安全设置 → GitHub Actions 仓库绑定」里填写仓库、GitHub 用户名（已关联 GitHub 登录会自动带出）并选择自己的 API Key。

方式 B：在本地仓库执行 `blora github setup`（Blora Agent 提供）。它会：

1. 用内置公开 OAuth 客户端 `blora-github-actions` 发起设备码登录，scope 仅为 `gateway:invoke github_actions:manage`；
2. 在浏览器授权页填入/确认仓库路径并选择本人 API Key，授权与绑定在同一事务内完成；
3. 生成带 `BLORA_CREWROUTER_OIDC_BASE` 的 `.github/workflows/blora.yml`。

对应 API（登录会话或 `github_actions:manage` scope 的 OAuth token）：

- `GET /api/user/github-actions-bindings`
- `POST /api/user/github-actions-bindings`，body `{ repository: "owner/repo", apiKeyId: 123, githubUsername: "octocat", workflowPath: ".github/workflows/blora.yml" }`
- `DELETE /api/user/github-actions-bindings/:id`

绑定记录存于 `github_actions_bindings` 表，唯一键 `(user_id, repository)`，保存 `github_actor_id`（GitHub 数字 ID，不可改名）、`github_login`、`api_key_id`、`workflow_path`。`api_key_id` 必须属于本人、启用、未过期且包含 `gateway.chat` 权限。

### 3. 换 token 时的校验

`POST /oauth/github-actions` 在绑定模式下：

- 验证 GitHub OIDC JWT 的签名（GitHub JWKS RS256）、`iss/aud/iat/exp/sub`，并额外校验 `event_name` 属于 `issue_comment` / `push` / `workflow_dispatch`、`ref` 是 `refs/heads/*` 且不含 `..`、`actor` 非空、`actor_id` 为数字、仓库命中管理员白名单（若配置）。
- 用 `(repository, actor_id)` 查找绑定；找不到、Key 被禁用/过期/移除 `gateway.chat`、用户被停用或删除、`workflow_ref` 与绑定记录的 `workflow_path` 不匹配时，返回 `403`，错误码 `github_actions_binding_required`。
- 校验通过后签发 10 分钟 `crh_` token，绑定到该绑定记录的 `api_key_id`；token 使用该 Key 的既有模型访问、额度、速率限制和策略。
- 校验失败不会回退到其他用户或旧版固定用户。

注意：GitHub OIDC 的 `actor_id` 取自 JWT 中的数字 ID，评论者改名不会影响绑定；若在 CrewRouter 中未关联 GitHub 身份，则绑定时通过 `https://api.github.com/users/{login}` 解析并保存数字 ID，之后无需再次查询。

## 旧版全局配置模式

在 `config.json` 启用并精确配置：

```json
{
  "githubActionsOidc": {
    "enabled": true,
    "userId": 7,
    "eventName": "push",
    "audience": "https://router.example.com/oauth/github-actions",
    "repositories": ["acme/private-service"],
    "refs": ["refs/heads/main"],
    "workflows": ["acme/private-service/.github/workflows/crewrouter.yml@refs/heads/main"],
    "subjects": ["repo:acme/private-service:ref:refs/heads/main"]
  }
}
```

要求使用 HTTPS 公网 origin；运行时要求服务实例的 `app.publicOrigin` 已配置且此 audience 必须严格等于 `${app.publicOrigin}/oauth/github-actions`。拒绝 `*`、通配符和宽泛匹配。`eventName` 必须显式设为 `push`、`workflow_dispatch`、`schedule` 或 `issue_comment`，且运行时 `event_name` claim 必须与之完全一致；如需同时允许多种事件，可改用 `eventNames: ["push", "issue_comment"]`（或用 `CR_GITHUB_ACTIONS_OIDC_EVENT_NAMES=push,issue_comment` 环境变量）。`userId` 是 CrewRouter 中固定 API Key 所有者：该用户必须有一个启用、未过期且含 `gateway.chat` 权限的 API Key。token 使用该 Key 的既有模型访问、额度、速率限制和策略；该 Key 必须已允许 GitHub Job 请求的模型。

可配置 `CR_GITHUB_ACTIONS_OIDC_ENABLED=true`、`CR_GITHUB_ACTIONS_OIDC_USER_ID=7`、`CR_GITHUB_ACTIONS_OIDC_EVENT_NAME=push`、`CR_GITHUB_ACTIONS_OIDC_EVENT_NAMES=...`、`CR_GITHUB_ACTIONS_OIDC_RATE_LIMIT=20`、`CR_GITHUB_ACTIONS_OIDC_AUDIENCE=...`；仓库/ref/workflow/subject 列表在 `config.json` 的对应数组中配置。若 OIDC 没有显式启用、缺 HTTPS public origin/audience 或任一信任列表（repository/ref/workflow/subject）为空，认证端点返回 404（关闭）。

## GitHub Actions workflow

将权限限定在专用 Job；不要为 workflow 顶层赋予 `id-token: write`。不要允许 fork pull request 运行这个获权 Job。部署前由管理员将 repository、ref、完整 workflow_ref、精确 `sub` 和允许的 `eventName` 写入上述白名单。

GitHub 在启用 `id-token: write` 的 Job 中提供 `ACTIONS_ID_TOKEN_REQUEST_URL` 与 `ACTIONS_ID_TOKEN_REQUEST_TOKEN`。它们是 Job 的 runner runtime 凭据；不要将其写入仓库 Secrets，也不要在日志或 artifact 中打印。

```yaml
jobs:
  use-crewrouter:
    if: github.repository == 'acme/private-service' && github.ref == 'refs/heads/main' && github.event_name != 'pull_request'
    permissions:
      contents: read
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Exchange GitHub OIDC assertion for CrewRouter token
        env:
          CR_BASE_URL: https://router.example.com
        run: |
          set -euo pipefail
          python3 - <<'PY'
          import json, os, urllib.parse, urllib.request
          token_url = os.environ['ACTIONS_ID_TOKEN_REQUEST_URL']
          separator = '&' if '?' in token_url else '?'
          audience = os.environ['CR_BASE_URL'] + '/oauth/github-actions'
          oidc_req = urllib.request.Request(
              token_url + separator + 'audience=' + urllib.parse.quote(audience, safe=''),
              headers={'Authorization': 'bearer ' + os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']})
          oidc = json.load(urllib.request.urlopen(oidc_req))['value']
          print('::add-mask::' + oidc)
          exchange = urllib.request.Request(
              os.environ['CR_BASE_URL'] + '/oauth/github-actions',
              data=json.dumps({'assertion': oidc}).encode(),
              headers={'Content-Type': 'application/json'})
          result = json.load(urllib.request.urlopen(exchange))
          print('::add-mask::' + result['access_token'])
          with open(os.environ['GITHUB_ENV'], 'a') as env_file:
              env_file.write('CREWROUTER_API_KEY=' + result['access_token'] + '\\n')
          del oidc, result
          PY
      - name: Call CrewRouter
        env:
          CR_BASE_URL: https://router.example.com
          MODEL: claude-fable-5
          CREWROUTER_API_KEY: ${{ env.CREWROUTER_API_KEY }}
        run: |
          curl --fail-with-body "$CR_BASE_URL/v1/chat/completions" \
            -H "Authorization: Bearer $CREWROUTER_API_KEY" \
            -H 'Content-Type: application/json' \
            -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"CI task\"}]}"
```

真实 workflow 中优先使用 `actions/github-script`/小型运行器代码获取 token，并通过 runner masking API 隐藏换取的 CrewRouter token；禁止 `set -x`，不要打印 assertion 或响应 JSON。上面仅作协议示意。

## 评论机器人场景（Blora / `issue_comment`）

Blora Agent 的评论触发工作流由 `issue_comment` 事件驱动。配置示例（需把 `userId` 换成真实用户 ID）：

```json
{
  "githubActionsOidc": {
    "enabled": true,
    "userId": 7,
    "eventNames": ["issue_comment"],
    "audience": "https://router.example.com/oauth/github-actions",
    "repositories": ["BloretCrew/Blora-Agent"],
    "refs": ["refs/heads/main"],
    "workflows": ["BloretCrew/Blora-Agent/.github/workflows/blora.yml@refs/heads/main"],
    "subjects": ["repo:BloretCrew/Blora-Agent:ref:refs/heads/main"]
  }
}
```

`issue_comment` 事件的 OIDC claim 特点（与白名单一一对应）：

- `event_name` 固定为 `issue_comment`（即使评论写在 Pull Request 的 Conversation 页下，只要走 Issue 评论区就是 `issue_comment`）。
- `ref` 是**默认分支**引用（如 `refs/heads/main`），不是 PR 分支。
- `sub` 形如 `repo:<owner>/<repo>:ref:<默认分支>`。
- `workflow_ref` 必须带完整后缀 `@refs/heads/main`。

客户端（如新版 Blora）拿到 token 后会在接近过期或收到 401 时自动重新用 GitHub OIDC 换 token，因此 10 分钟有效期不影响长时间任务。若只用一次性 shell 脚本调用，请注意 10 分钟过期后需重新换取。`pull_request` / `pull_request_target` 与 `pull_request_review_comment` 始终拒绝（后者的 `ref` 随 PR 编号变化，不适合精确白名单）。为安全起见，Blora 只在确认评论者拥有仓库 `write`/`admin` 权限后才会触发首次换 token；PR 的 Files 行内评论（`pull_request_review_comment`）不在本配置支持范围内，请在 Conversation 评论区使用触发词。

## Token 与安全边界

- Endpoint: `POST /oauth/github-actions`, JSON `{ "assertion": "<GitHub OIDC JWT>" }`。
- audience: 必须精确等于 `${app.publicOrigin}/oauth/github-actions`；token issuer 固定为 `https://token.actions.githubusercontent.com`，签名使用 GitHub JWKS 的 RS256 公钥验证。
- 校验 `iss/aud/iat/exp/sub`，要求 assertion 总寿命不超过 10 分钟；再精确匹配 `repository`、`ref`、`workflow_ref`、`sub` 四个 allow-list，并拒绝 pull_request/pull_request_target 事件。
- 成功返回一次性可见的 `crh_...` Bearer token，有效 10 分钟；数据库只保存 SHA-256 token hash，授权绑定到配置的用户和已有 API Key。token scope 是 `gateway:invoke`。
- token 不能刷新；过期后 workflow 必须再次向 GitHub 请求新的 OIDC assertion 换取（客户端自动重换取也是重新签发新 token）。短期 token 不记录 assertion 的 claims/仓库名在 oauth_tokens 中；首次签发回落用户现有 API Key lifecycle、停用/过期、额度、速率、模型与策略校验。
- 兑换接口按验证通过的仓库维度限流（默认每分钟 20 次，可用 `githubActionsOidc.rateLimit` 或 `CR_GITHUB_ACTIONS_OIDC_RATE_LIMIT` 调整，超限返回 429 与 `Retry-After: 60`），另有一层按客户端 IP 的宽松防洪水限流（默认每分钟 120 次）；这只是实例级内存限速，生产仍应配合反向代理/WAF 的分布式限速。请求错误/信任不匹配时不降级到静态 Key。
- 当前只支持 GitHub Actions Job 内运行的 CrewRouter 客户端。部署在 Job 外的常驻 CrewRouter 服务没有该 Job OIDC 身份，不能使用此机制。
- 每个 OIDC access token 消耗现有 OAuth `oauth_tokens` 表；应配置既有 token 过期清理任务/数据库保留策略。不要将 endpoint 暴露给非 HTTPS 公网流量。
