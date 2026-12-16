# Provider 能力矩阵

内核只保存 canonical transcript。Adapter 负责编译请求、解析流、归一化 usage。

| Provider | 环境变量 | 协议 | 流式 | 工具调用 | Fixture |
|---|---|---|---|---|---|
| blora (Bloret PassPort) | 登录 PassPort 后默认，或 `BLORA_PROVIDER=blora` | Chat Completions | SSE | tool_calls | `passport.rs` |
| openai | `BLORA_PROVIDER=openai` | Chat Completions | SSE | tool_calls | `crates/blora-model` |
| responses | `BLORA_PROVIDER=responses` | OpenAI Responses | SSE | function_call | `responses.rs` |
| anthropic | `BLORA_PROVIDER=anthropic` | Messages | SSE | tool_use | `anthropic.rs` |
| gemini | `BLORA_PROVIDER=gemini` | Gemini generateContent | SSE | functionCall | `gemini.rs` |
| crewrouter | “连接 CrewRouter”保存的 API Key 或 OAuth 登录（`blora connect login`） | OpenAI Chat Completions Gateway | SSE | tool_calls | `crewrouter.rs` + `blora-crewrouter` |

回退：`BLORA_PROVIDER=openai,anthropic`。认证失败不回退；429 / timeout / connection 可回退。

密钥：`BLORA_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`。不写入事件。

## CrewRouter

CrewRouter 客户端在独立 `blora-crewrouter` crate 中按公开 HTTP API 契约实现，不依赖 Node SDK（官方 SDK 仅提供 Node/Python/Go 客户端）。连接的 URL 与 API Key 保存于用户配置目录 `blora/crewrouter.json`，Unix 权限为 `0600`；远端必须 HTTPS，loopback 可用 HTTP。Key 不写入 session events、日志或 Web 响应。

CrewRouter 的 `model` 请求字段通常不决定上游路由。完整用户可见模型库使用模型库/搜索 API；切换模型会在用户确认后更新可识别的本人 Key 的 `api_key_models` 有序队列（最多 10 项），需要 `models.read`、`keys.read`、`keys.secret`、`keys.write`。因此会影响复用此 Key 的其他客户端；BA 不会用管理员 API 或 OAuth token 提权，未取得权限时不回退到其他供应商。

供应商列表中的 CrewRouter 行同时是“连接 CrewRouter”入口：一次 OAuth 设备登录（`blora connect login`、TUI `/connect` 或 Web 工作台）会写入两份**相互独立**的凭据：

- 模型接入 → `blora/crewrouter.json`：OAuth access/refresh token（`gateway:invoke`），或旧的 API Key。调用网关时优先使用 OAuth access token；距过期不足 60 秒时用 refresh token 静默刷新（文件锁 + 进程内单飞，避免轮换令牌被并发重用），401 时重读磁盘上的新凭据并重试一次。OAuth 过期且无 refresh token、或两者皆空时，界面显示“需要重新登录”。
- 远程连接 → `blora/connector.json`：`crc_` 连接器令牌，由本机 Daemon 内置连接器持有。登录时若 scope 含 `connector:manage`，会自动向 CrewRouter 注册连接器并经 `/api/connector/import` 交给 Daemon；没有 Daemon 时只写文件，下次启动 Daemon 生效。

两份文件均以 `0600` 保存，凭据不合并：`crh_` 只用于模型网关与管理 API，`crc_` 只用于 WebSocket。API Key 与配对码路径继续保留，作为高级/离线选项。

## Bloret PassPort（blora）

Bloret PassPort 的 AI API 代理（`https://passport.bloret.net/v1`，OpenAI Chat Completions
兼容）。模型调用名固定为 `blora`（服务端会覆盖上游模型），展示名为 **Blora**。

认证使用 OAuth 三段式 Key `{AppID};{AppSecret};{UserToken}`：`UserToken` 来自 PassPort
登录（设备码或回调）后存储的 `passport_app_token`，`AppID`/`AppSecret` 复用
`BLORA_PASSPORT_APP_ID`/`BLORA_PASSPORT_APP_SECRET`（默认内置应用）。Web 与 TUI 登录
PassPort 后，未显式选择供应商的会话默认走 blora；显式 `provider` 请求仍然优先。
PassPort 每日限额见其 `/ai` 页面（默认 200 次/天）。

Gemini 及其他协议在内部模型稳定后再加。
