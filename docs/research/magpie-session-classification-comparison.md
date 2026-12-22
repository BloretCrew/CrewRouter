# magpie 会话分类与整理机制对照及 CrewRouter 改进建议

> 对照对象：`materials/magpie/`（magpie）与当前 CrewRouter 仓库。
> 目标：回答三个问题——magpie 如何给会话分类、如何把一个会话整理好、如何识别客户端；以及 CrewRouter 现状有哪些差异，应该优先改什么。

---

## 一、结论摘要

magpie 的会话体系建立在一个很严格的规则上：**会话身份只能由客户端明确声明的信息确定，不靠提示词或记录 ID 猜会话**；并且身份、内容、标题、检索、压缩、清理全部共用同一套会话身份。它会：

1. 用 `AgentOf(record.Agent) + record.Session` 作为网关会话身份，`Session` 优先从各客户端自己的 session header 读取（如 OpenCode、Codex、Claude Code、Pi/omp、DeepSeek Harness、WorkBuddy/CodeBuddy、MiniMax、Grok Build 等各自的 header），Claude Code 还支持从 Messages body 的 `metadata.user_id` 读取 1.x/2.x 两种格式。
2. 客户端没有声明会话 ID 时，**不伪造会话 ID**；该请求不进 Sessions 页，文本也不按会话保存，避免出现无法归属的"会话"。
3. 原生会话文件优先于网关投影；同一会话的别名、子代理、副本、fork 等会被归并；删除/隐藏/恢复也按同一身份处理。
4. 请求会被判定调用类型（正文对话、标题、压缩、审查、摘要、子代理、心跳等），侧调用不会冒充用户会话内容；"只搜用户 typed" 时会排除系统提示、上下文注入和侧调用。
5. 客户端识别以明确身份为主：已知 agent 注册表、User-Agent/产品名、库/运行时排除、API Key 名称、OpenRouter 应用头、Electron 应用名、Origin、浏览器扩展、本机进程对应安装应用；用户还能给客户端改显示名，但不会改变记录里的真实身份。
6. 会话整理包括标题、目录、模型/成本/Token、原生 transcript、分页、导出、搜索索引、删除/回收站/恢复、保存期限与容量限制、按 agent 的读取授权和网关会话录制开关。
7. 所有相关能力（列表、详情、搜索、统计、路由、删除、压缩等）都读同一套身份与同一套"请求说了哪些会话 ID"的规则，并用守卫测试约束新增 agent/header/route 不会漏接。

CrewRouter 目前已经有一套可用的会话时间线、工具折叠、AI 总结、客户端来源统计和 hook 事件上报，但与 magic 的核心模型相比，主要问题是：

- **会话身份提取覆盖不全**：漏掉多种客户端 session header，Claude Code 旧版 `metadata.user_id` 未解析，Codex 的 `client_metadata`/缺失 header 处理不足，OpenCode 甚至只在客户端检测里读了 `x-opencode-session`，会话身份里没有读。
- **会给无会话 ID 的请求伪造 `unknown-v2:<recordId>` 会话**：每个没有会话 ID 的请求都变成一条独立"会话"，会话列表和 AI 总结被大量噪声占满；这与 magpie "没有会话 ID 就不列会话" 的规则相反。
- **会话身份两套口径**：会话列表/详情按 `plugin_meta.session_identity.logicalSessionKey`，压缩与清理却按 `plugin_meta.attribution.sessionId`；这可能导致压缩分组错位，甚至让有逻辑会话但没有 attribution.sessionId 的记录被误判为"无主记录"提前清理。
- **内部调用、侧调用混入会话**：`session_summary`、`provider_parse`、`model_trace`、`playground` 等调用会写入 usage_records，其中部分没有会话身份，最终变成 `unknown-v2` 会话；`request_semantics` 虽然已经算出压缩/审查/子代理/标题等类型，但会话视图完全没有使用。
- **会话键包含 harness，而 harness 又由提示词指纹推断**：同一条会话在标题/压缩/侧调用请求上可能被判成不同 harness，同一个 session ID 被拆成多条会话；用户消息文本还能影响提示词指纹，造成来源误判或会话拆分。
- **协议适配只兼容 Chat/Anthropic messages 结构**：Responses 的 `input` 项、Gemini 的 `contents/parts` 被原样存入 `messages`，现有时间线/摘要解析器无法正确还原。
- **客户端识别仅支持固定 9 种**：没有 magpie 那样的已知 agent 注册表、库/运行时排除、产品名兜底、应用头/Key 名称/进程应用识别和显示名覆盖；前后端/助手/脚本里还各自维护一份来源列表，易漂移。
- **会话整理能力不足**：会话标题、重命名、删除/隐藏、导出、按会话的搜索索引、"只搜用户输入"、子代理/压缩折叠、摘要失效判断、上下文压力口径等都缺失或较弱；会话卡片直接展示哈希后的 `session-v2:claude_...` 前缀，可读性差。

建议先做 **身份统一与会话卫生**（P0），再做 **客户端识别注册表与协议归一化**（P1），最后完善 **会话标题/管理/检索与展示**（P2）。详细方案见第四节。

### 务实修订：不必照搬 magpie 的严格规则

magpie 是本地桌面应用，很多严格约束是为它的本机文件读取、多 agent 共存和反作弊场景服务的。CrewRouter 是中心化多用户网关，不需要逐条对齐：

- **不需要坚持“无显式 session ID 就不算会话”**。保留现有兜底、提示词指纹和 `unknown` 都可以；重点只是把最影响使用的 header 缺口补上，并避免大量噪声会话挤占列表和摘要。
- **不需要一次统一所有会话键或迁移 v3**。先让 retention/purge/compress 用 `COALESCE(logicalSessionKey, attribution.sessionId)` 兼容两种口径、修掉误删即可；新列/迁移可以以后按需要做。
- **不需要完整 purpose 枚举、结构化摘要、独立元数据表、全文索引**。这些小工程不是当前必须；先修过滤、筛选、压力指标、helper 命名等直接问题更划算。
- **不需要照抄本地功能**：原生会话文件读取、按 agent 读取授权、carry/relocate、录制显式 opt-in、回收站、插件 agent 注册表、本机进程识别，都是 magpie 作为本机应用才需要的；CrewRouter 可忽略。
- 下文 P0/P1/P2 当作**可挑选的问题清单**，不是必须全部执行的门槛。

如果只想做一小步，宽松版最小改动建议：

1. `session-identity.js` 补读常用 header（`x-opencode-session`、`x-claude-code-session-id`、`session_id`、`x-session-affinity`、`x-conversation-id`、`client_metadata.thread_id`），并兼容 Claude `metadata.user_id` 的字符串格式。
2. `usage-retention-sql.js` 的会话判断改成与 `usage-session-sql.js` 相同的 `COALESCE` 口径，避免只有 `session_identity` 的记录被当作“无主记录”提前清理。
3. 会话视图排除明显内部记录（`request_type='model_trace'`、`history_hidden`、`call_purpose=session_summary`）；至少给内部调用打上标记，不让它们继续制造 `unknown-v2` 会话。
4. 前端会话卡片优先显示标题或首条用户文本，而不是 `session-v2:...` 哈希前缀；`pressureLevel` 改用最近一次请求的上下文 token 数。
5. `listing-queries.js` 的 `sourceFilter` 也应用到 `client_agg`；搜索的 source 过滤放进 SQL；helper 的 `claude`/`qwen` 自动映射到 `claude_code`/`qwen_code`。
6. `sessions-view-data.js` 增加 Responses `input` 和 Gemini `contents/parts` 的基本解析，让这两类会话至少有内容。

其余项（FTS、重命名/删除/导出、完整注册表、结构化摘要、摘要过期标记、会话键 v3 迁移）都可以按实际需求再做，不影响当前功能可用。

---

## 二、magpie 的会话分类与整理模型

### 2.1 会话身份：明确声明、不猜、原生命名优先

参考：`docs/subsystems/gateway-sessions.md`、`internal/gateway/gateway.go`、`internal/gateway/claude_user_session.go`、`internal/gateway/session_parent.go`。

- 网关会话身份是 `AgentOf(record.Agent) + record.Session`；`Session` 是客户端发来的 session header，响应也会通过 `X-Magpie-Session` 返回。没有声明 session 的请求没有会话，文本也不会按会话存。
- Header 列表（`internal/gateway/gateway.go:14236` 的 `sessionHeaders`）：
  - `x-opencode-session`
  - `x-session-affinity`（Pi、omp）
  - `x-session-id`
  - `session_id`、`session-id`
  - `x-claude-code-session-id`
  - `x-conversation-id`（WorkBuddy / CodeBuddy）
  - `x-deepseek-harness-session-id`（DSH）
  - `agent-session-id`
  - `x-mavis-session-id`（MiniMax Code）
  - `x-grok-session-id`（Grok Build）
  - `X-Magpie-Claude-Session`（magpie 自己的内部 header，承接 Claude body 里的 session）
- Claude Code 的 Messages body `metadata.user_id` 支持 2.x 的 JSON 和 1.x 的 `user_<hash>_account_<uuid>_session_<uuid>` 两种形式（`internal/gateway/claude_user_session.go:36`、`:58`），通过内部 header 接入统一 session 读取（`:87`）。
- Grok Build 的 turn-summary 请求虽然带 `x-grok-session-id`，但 `x-grok-conv-id` 不一致时会被识别为不是该会话的一轮（`sessionIn`），避免摘要结果污染会话与账号亲和。
- Qoder 1.1.82 不再发送 session header 时，magpie 只在本机 Qoder 自己的会话文件目录里匹配用户 prompt 来补 session（`qoder_session.go`）；这是有限的本机文件校正，不是通用的"用提示词猜会话"。
- Codex 的 `client_metadata` / `x-codex-turn-metadata` 中 `thread_id`、`parent_thread_id`、`thread_source` 等由 `requestSessionMetadata` 读取（`internal/gateway/session_parent.go:48`），用来识别 side call、父会话、标题关系等（`:103`、`:120`）。
- 原生会话优先：同一身份既有原生会话文件又有网关投影时，原生会话胜出，网关投影被省略；一个原生会话可代表它的多个网关身份（`GatewayKeys`），如 Raft 的 Pi、omp 的子代理、Pi 的子代理、Claude Code copies、Claude Desktop Code tab、ZCode 裸 ID、各 fork 等。
- 会话别名、副本、fork、子代理都通过 `requestIDs` / `GatewayKeys` / `NativeIDs` 等单一入口回答"这个请求通过哪些 ID 指向同一会话"，列表、统计、删除、搜索共用。

### 2.2 请求分类：调用类型与侧调用

参考：`internal/gateway/conversation_kind.go`、`internal/gateway/session_parent.go`、`internal/usage/purpose.go`。

- 每个请求有 Kind / Purpose：用户正常对话之外，还会识别 compaction、subagent、title、summary、commit/PR 文案、prediction、memory、review、group review、advisor、auto mode check、agent summary、provider test、api detect、model list、MCP tool、cache keep-alive 等。
- `conversationKind`（`conversation_kind.go:33`）综合 header、Codex `thread_source`、DSH compact header、Claude subagent header、Claude 无 tools 的 `claudeCodeAsks` 等判定；`asideTurn`（`:60`）对旧记录按内容兜底识别。
- 这些类型用于：
  - 不把侧调用当成用户轮次展示/搜索（"Only what I typed" 只搜用户真正输入，排除系统提示、历史重放、工具结果、side call）；
  - 统计与路由按用途归类，不混入普通请求；
  - 记录层保留 Kind 但不改变原始身份。
- magpie 自己的探测请求（provider Test、Detect APIs、模型列表）有独立 probe 日志，`AgentOf`/统计/总览不会把它们算成用户调用；失败或非 2xx 的 probe 才记录，成功的模型列表甚至不落行。

### 2.3 会话整理：标题、内容、检索、生命周期

参考：`docs/subsystems/gateway-sessions.md` 的 "Which agents' sessions magpie reads"、"What was said in every agent's sessions"、"Local Gateway Conversation Recording"、"Carrying a session on in another agent" 等章节。

- **内容模型**：原生会话按各 agent 文件格式读取（Claude Code jsonl、Codex rollout、OpenCode DB、Pi/omp、Grok Build、ZCode、MiniMax、Hermes、CatPaw 等），归一化为 `Part`（`user/assistant/tool` × `text/thinking/tool_use/tool_result/context/image`），保留顺序、截断位置、模型、来源等；有 `TranscriptOf`、分页读取 `from/after/find/max_chars/full`、Markdown 导出（可只导出用户/助手文字）。
- **标题**：优先用户命名/应用标题（如 Orca 等），再是 agent 自己的标题，再退化为第一条用户 prompt；网关会话没有标题时显示首条有效用户消息（`GatewayTitle`），不会拿 `ses_…` 这种内部 ID 当标题。
- **搜索**：本机 `said-v3.db` 的 SQLite FTS5 索引，只存词项不存正文；支持多词、中文二元切分、URL 转义还原；搜索时按 agent 过滤，"其他 agent" 结果在 limit 之前排除当前 agent；可选 `only=typed` 只搜用户输入；结果附命中片段与前后文；搜索被限制/截断会明确说明。
- **展示**：会话面板把一轮拆成用户原话、可折叠的步骤（thinking/tool/结果/上下文）、最终回复；长会话按需展开，步骤节点数大幅下降；有"Show the rest"分页延续；加载时给出 pending 状态，避免首次打开卡死。
- **压缩/分支/子代理**：读取原生文件的 `parentUuid`、compaction boundary、Codex replacement_history、OpenCode compaction、Pi/omp parentId/context_edit、fork 继承等；统计时避免 fork/副本重复计数；子代理可以折算或归属到主会话（如 LiveAgent、Dim、CatPaw 等按各自语义）。
- **生命周期与隐私**：按 agent 的读取同意 `sessions.Reads`（默认先询问，每 agent 单独开关，网关模式不读本机文件）；网关会话录制默认关闭，开启前明确告知，支持保存天数/容量上限、删除并清空、垃圾回收、回收站恢复、隐藏，且不会改写 usage ledger；本机 agent 文件只读，删除/迁移有备份、校验和恢复说明。
- **测试与约束**：大量使用真实客户端 fixture（记录真实请求 header 与文件字节）、守卫测试（新 route/agent/settings 必进对应列表）、静态契约测试、并发/竞态测试；文档把关键设计约束写成可核查条款，并记录"不猜会话""同一身份单一入口""改动 hash/cache key 要说明用户升级影响"等经验。

### 2.4 客户端识别：已知注册表 + 明确信号，不用提示词猜身份

参考：`internal/usage/usage.go`、`internal/gateway/client_unnamed.go`、`internal/agent/agents.go`。

- `knownAgents()`（`internal/usage/usage.go:475`）由 agent 自己的描述生成，包含 id、显示名、别名、UA 前缀；插件还可以追加 agent。`AgentOf(ua)`（`:536`）按已知名称/UA 前缀识别，未知名保留产品名；`libraries` 表（`:512`）把 curl、python-httpx、node、OpenAI/Anthropic SDK 等库/运行时单独标记，不冒充某个 agent。
- `unnamedClient`（`internal/gateway/client_unnamed.go:60`）在该值只能落到 `other` 或库 UA 时，进一步尝试：
  1. 用户给 gateway key 起的名字（仅作标签，不冒充已知 agent）；
  2. OpenRouter 风格的 `X-Title`/`X-OpenRouter-Title`/`HTTP-Referer`（仅 `other`）；
  3. Electron 应用 UA 里的应用名；
  4. Origin 对应的站点；
  5. 浏览器扩展 Origin 的 `extension-<前 8 位>`；
  6. 本机连接所属进程对应的已安装应用。
- 客户端显示名可被用户改名（`settings.ClientLooks`、图标），但只改展示；记录、路由规则、key、配额仍使用客户端自己的 id；已知 agent 不允许被随意冒名。
- 系统提示/工具描述等给上游的文本也会避免点名 magpie/厂商限制，避免反作弊风险（LESSONS 中的约束）。

---

## 三、CrewRouter 现状与关键差异

### 3.1 CrewRouter 会话链路概览

- 会话身份：`server/utils/session-identity.js`（`extractRequestIdentity`，`:75`；`extractEventIdentity`，`:44`；`sessionKeyFor`，`:30`；`buildIdentity`，`:138`）。
- 客户端/来源识别：`server/utils/request-source.js`（`REQUEST_SOURCES`，`:17`；`HARNESS_SOURCES`，`:31`；提示词规则 `:82`、`:207`；`detectRequestSource`，`:709`）。
- 归因与语义：`server/utils/attribution.js`（`extractAttribution`，`:56`；`classifyCompaction`，`:42`）；`server/utils/request-semantics.js`（`classifyRequestSemantics`，`:126`）。
- 写入 plugin_meta：`server/routes/gateway/providers.js:82-99` 的 `buildUsagePluginMeta` 同时写 `attribution`、`session_identity`、`request_semantics`。
- 会话列表/详情/搜索/摘要：
  - `server/routes/sessions-view/listing-queries.js:11`、`server/routes/sessions-view/listing.js`
  - `server/routes/sessions-view/detail-queries.js:11`、`server/routes/sessions-view/details.js`
  - `server/routes/sessions-view/search-queries.js:9`
  - `server/routes/sessions-view/summary.js`、`summary-records.js:18`
  - `server/routes/sessions-view-data.js`（`pressureLevel` `:100`、`cleanDisplayText` `:122`、`parseMessagesToEvents` `:191`、`buildDetailRecords` `:460`）
- 会话键 SQL：`server/utils/usage-session-sql.js:3-7`。
- Hook 事件：`server/routes/client-events.js`、`server/utils/client-events-write.js`、`server/utils/client-events-schema.js`、`CrewRouterHelper/`。
- 保留/压缩/清理：`server/utils/usage-retention-sql.js`、`usage-compress.js`、`usage-purge.js`、`usage-log-indexes.js`。
- 前端：`public/js/app/sessions.js`、`session-summary.js`、`public/js/session-tool-groups.js`、`public/js/app/usage-logs.js`。

### 3.2 与 magpie 的逐项差异

| 维度 | magpie | CrewRouter 现状 | 影响 |
|---|---|---|---|
| 会话身份来源 | 统一 `sessionHeaders`（12 个 header）+ Claude body 1.x/2.x + Codex metadata | `session-identity.js:80` 只覆盖部分 header；缺 `x-opencode-session`、`x-session-affinity`、`session_id`（下划线）、`x-claude-code-session-id`、`x-conversation-id`、`x-deepseek-harness-session-id`、`agent-session-id`、`x-mavis-session-id` 等；Claude 1.x 未解析；Codex `client_metadata.thread_id` 未作为 session | OpenCode、DSH、WorkBuddy、Pi/omp、MiniMax、部分 Claude/Codex 请求拿不到会话 ID，被拆成单请求会话或串不上 |
| 无会话 ID 处理 | 没有 session 就没有会话，文本不按会话存 | `SESSION_KEY_SQL` 兜底 `unknown-v2:md5(record id)`；`buildIdentity` 允许 logicalSessionKey 为 null，SQL 再兜底 | 每个无 ID 的请求都是一条独立会话；会话列表、摘要、搜索充满噪声 |
| 身份口径 | `GatewayKeys` / `NativeIDs` / `requestIDs` 单一入口 | 列表/详情按 `session_identity.logicalSessionKey`；压缩/清理按 `attribution.sessionId`（`usage-retention-sql.js:3-11`、`usage-compress.js:91-94`）；`client_events` 用 `logical_session_id` | 同一会话在两套键下分裂；有 `session_identity` 但 `attribution.sessionId` 为空的记录会被清理逻辑当"无主记录"（`PURGE_ELIGIBILITY`，`usage-retention-sql.js:11`），压缩不到或提前可删 |
| 会话键组成 | `AgentOf(Agent)+Session`，Agent 来自请求明确 header/UA/已知注册表 | `session-v2:<harness>:md5(sessionId)`（`session-identity.js:30`），harness 来自每请求提示词/UA/header 混合推断 | 同一 session ID 在侧调用/标题/压缩请求上被分类成不同 harness 时拆成多条会话；用户消息文本可影响提示词指纹，造成来源误判/路由绑定误判 |
| 侧调用/内部调用 | Kind/Purpose 明确分类，侧调用不冒充用户内容；probe 不计入用户调用；内部 helper 不录制 | `request_semantics` 已分类并写 plugin_meta，但 sessions 视图不读取；`X-CrewRouter-Call-Purpose` 只用于跳过模型映射（`api.js:62-66`、`gemini.js:37-45`），不落库；summary/provider_parse 请求走普通网关并写 usage/session；`model_trace`（`history_hidden=TRUE`）、`playground` 等也出现在会话视角 | 会话列表/时间线/摘要被标题、压缩、审查、模型探测、会话总结自身污染；内部调用还可能计费/统计 |
| 协议内容归一化 | 协议层有 Chat/Anthropic/Responses/Gemini 统一读取与归一化 | `responses-usage.js`/`bridge-usage.js` 存原始 `input`/`contents`；`parseMessagesToEvents`（`sessions-view-data.js:191`）只认 OpenAI chat `messages` 结构，Gemini `contents/parts`、Responses `input` items、`function_call_output` 等无法正确展示 | Responses/Gemini 会话时间线、摘要不完整或为空；不同协议同会话呈现不一致 |
| 客户端识别 | 已知 agent 注册表 + UA/名称 + 库排除 + 应用头/Key 名/进程/Origin/扩展 + 可改名；覆盖大量 agent（包括插件 agent） | 固定 9 种 `REQUEST_SOURCES`；主要靠专用 header、提示词指纹、UA；缺 Cursor、Cline、Qoder、WorkBuddy/CodeBuddy、ZCode、Pi/omp、Droid、Kimi、MiniMax、Grok 以外的多数 coding agent；未识别统一归 `unknown` | 新客户端都显示"未知/其他"；无法分客户端统计/绑定模型；某些客户端有会话 ID 但来源未知 |
| 客户端识别信号 | 以明确身份为主；不靠提示词猜身份 | 提示词指纹优先级高于 UA/多数 header；规则覆盖 `messages` 前 4 条及 user 文本 6000 字（`request-source.js:extractPromptCorpus`） | 提示词可被用户文本/工具内容触发导致误判；规则库难维护；与"会话 ID 稳定"冲突 |
| 子代理/父子 | 子代理/副本/fork 归并或按语义归属；`parent_session_id`/`GatewayKeys` 处理 | 身份里有 `parentSessionKey`、事件里有 `parent_session_id`，但列表 `GROUP BY session_key` 不按父会话归组；客户端事件详情也只按 `logical_session_id` 匹配 | 子代理会话以独立会话出现；同一任务被拆成多条；任务树 `attribution-view` 与 Sessions 视图口径不一致 |
| 标题/管理 | 标题优先级、改名、删除/回收站/恢复/隐藏、导出 Markdown、活跃保护、按 agent 读取同意 | 无独立会话标题（摘要"目标"仅用于 hook 通知标题，`session-title.js`/`hook-notify-format.js:213`）；无重命名、删除/隐藏、导出；卡片显示 `session-v2:claude_…` 截断（`sessions.js:179`/`:261`） | 用户无法用会话标题识别/管理会话；隐私数据缺少删除入口 |
| 搜索 | FTS 词项索引、多词/CJK/URL 转义、only=typed、跨 agent、禁止/截断提示、带片段 | `search-queries.js` 对 `u.response ILIKE`/`u.messages::text ILIKE` 做原始 JSON 匹配；最多 7 天/20 会话；source 筛选在 SQL limit 之后在 JS 过滤（`search.js:45-54`）；不搜 client_events；no typed-only；会命中 system/tool/注入文本 | 搜不准、搜得慢、搜到侧调用和系统提示；筛选后总数/分页不一致 |
| 会话列表筛选 | 客户端/agent/日期/typed 等多维、过滤与计数一致 | `listing-queries.js` 的 `sourceFilter` 只加在 `usage_agg`（`:13`、`:24`），`client_agg` 未过滤；`client_agg` 与 usage 合并后再分页；`sessions.js` 客户端选项硬编码 | 按来源筛选时仍混入其他来源的纯 hook 会话；total 与展示不一致 |
| 使用量展示 | 存储/成本/模型/时长/缓存/速度/错误等；会话内容从文件读，不长期存全量正文（录制另选） | usage_records 存完整 messages/response 并按前缀 delta 压缩；摘要调用会再产生 usage/session；`history_hidden` 仅在 playground 自己的历史接口过滤（`playground.js:619`），sessions 视图不过滤 | 隐私/存储开销大；内部/隐藏记录泄漏进会话视图；压缩/清理与会话视图口径差异放大 |
| 压力指标 | 无固定"累计 Token 压力"；按上下文/模型窗口/压缩状态读取 | `pressureLevel(totalTokens)`（`sessions-view-data.js:100`）用整个会话累计 `SUM(tokens_used)` 除以固定 131072（`:18`），跨多轮请求/重复上下文永远 critical | 长会话几乎都标"高压"，指标没有区分度；应基于最近请求上下文/模型窗口 |
| 隐私/授权 | 按 agent 的 `Reads` 同意、gateway mode 关闭本机读取、录制显式 opt-in + 保留上限 + 清理 | 会话内容始终入库；没有按用户开关记录内容/清理接口；`CLAUDE.md`/系统提示防注入清理只针对显示（`cleanDisplayText`） | 不符合"默认不录制敏感正文"的最小化原则；多租户需明确数据策略 |
| 测试/注册表 | agent/route/settings 有守卫测试、真实 fixture、静态契约 | 有 session identity/classification 静态测试，但来源列表在 `request-source.js`、`source-stats.js:7`、`usage-logs-filter.js:6`、`hook-notify-format.js:18`、`crewrouter-command.js:349`、前端 `sessions.js:36`/`usage-logs.js:6-43` 多处重复 | 新增来源/客户端容易漏改一处，导致前后端筛选/标签/校验不一致 |

### 3.3 具体高优先级问题（可直接对应到代码）

#### P0-1：会话 ID 提取缺口导致大量客户端会话「失联」

对照 magpie `internal/gateway/gateway.go:14236` 列表，CrewRouter `server/utils/session-identity.js:80` 缺少：

| Header/字段 | 常见客户端 | CrewRouter 现状 |
|---|---|---|
| `x-opencode-session` | OpenCode | `request-source.js:617` 会用它识别来源，但 `session-identity.js` 不读它，会话 ID 丢失 |
| `x-session-affinity` | Pi、omp | 未读；Pi/omp 无法成为正确会话 |
| `session_id`（下划线） | Codex 等 | 只读 `session-id`（连字符）；Express 不会把下划线变连字符 |
| `x-claude-code-session-id` | Claude Code | 未读；依赖 `metadata.user_id` 时旧版 1.x 字符串也未解析 |
| `x-conversation-id` | WorkBuddy / CodeBuddy | 未读；且来源识别也没有该客户端 |
| `x-deepseek-harness-session-id` | DeepSeek Harness | 来源识别读它（`request-source.js:629`），但会话身份不读 |
| `agent-session-id` | 多 agent | 未读 |
| `x-mavis-session-id` | MiniMax Code | 未读 |
| Claude `metadata.user_id` 旧版 `user_..._session_...` | Claude Code 1.x/旧客户端 | `attribution.js:73-78` 只 `parseJson`，旧格式解析失败，无 session |
| Codex `client_metadata.thread_id` / `x-codex-turn-metadata` | Codex Responses | `attribution.js:93-95` 只把 thread_id 放入 `parentThreadId`，`session-identity` 不读 `client_metadata`；若没有 header 就丢会话 |

结果：这些客户端在 Sessions 页要么完全看不到（请求落进 `unknown-v2` 单请求会话），要么同一会话被拆成多条；Hook 事件与 usage 记录也因 `logicalSessionId` 不一致无法合并。

#### P0-2：`unknown-v2:<md5(recordId)>` 为每条无会话请求造会话

`server/utils/usage-session-sql.js:3-7`：

```sql
COALESCE(
  NULLIF(u.plugin_meta->'session_identity'->>'logicalSessionKey', ''),
  NULLIF(u.plugin_meta->'attribution'->>'sessionId', ''),
  'unknown-v2:' || md5(COALESCE(u.id::text, 'unknown'))
)
```

- `session-identity.js:168` 也提供 `identityWithRecordKey` 兜底，但真正的 SQL 兜底使列表/详情/摘要一律把无会话记录当成独立会话。
- 每个 `session_summary` / `provider_parse` / `playground` / `model_trace` / `agent-billing` 等没有会话 ID 的写入都会生成一条独立"会话"。
- `client_events` 恰好相反：`logical_session_id IS NULL` 的事件不会出现在列表和详情；两套入口对"无会话"的处理不一致。

建议：会话视图只展示 `logicalSessionKey` 非空的记录；无会话记录留在 Usage/调用记录中，UI 可在会话页显示"未归入会话的请求数"并链接到调用记录，而不是为每条造会话。若历史数据已产生大量 `unknown-v2` 会话，列表查询先过滤/隐藏并保留数据，提供迁移/清理脚本（见 P0-3）。

#### P0-3：会话视图、压缩、清理使用了不同的会话键

- 会话列表/详情/搜索：`session_identity.logicalSessionKey` + SQL 兜底 `unknown-v2`（`usage-session-sql.js`）。
- 压缩/清理：`usage-retention-sql.js:3-11` 的 `ATTRIBUTION_SESSION_ID = plugin_meta->'attribution'->>'sessionId'`：
  - `usage-compress.js:91-94` 按 `attribution.sessionId` 找会话并加载/回写，`readCompressibleSessions` 的 `GROUP BY ${SESSION_ID}`（`:167`）也只看它；
  - `PURGE_ELIGIBILITY = (SESSION_ID IS NULL OR SESSION_ARCHIVED)`（`:11`），无 attribution.sessionId 的记录即视为"无主记录"，可能不经过压缩就满足清理条件；
  - `usage-log-indexes.js:23`、`29` 也分别按两套键建索引。
- `extractAttribution`（`attribution.js:56`）只从 body 字段、Anthropic JSON metadata、`x-grok-session-id`/`x-hermes-session-id` header、`prompt_id` 前缀取 sessionId；并不读取 `x-session-id`、`x-opencode-session`、`x-codex-*` 等大量 header。
- 后果：
  1. 用 header 提供会话 ID 的请求（如 `x-session-id`、`x-opencode-session`、`x-deepseek-harness-session-id`）有 `session_identity.logicalSessionKey`，却可能 `attribution.sessionId` 为空；一旦到期就被当无主记录清掉，或永远不被压缩。
  2. 同时有 `attribution.sessionId` 和 `logicalSessionKey` 的记录可能被按两种粒度分组，压缩链跨了不同逻辑会话（尤其 harness 不同但 raw sessionId 相同）或一个逻辑会话分成多段。
  3. 数据保留/清理行为与会话列表展示不一致，用户删除/保留策略无法解释。
- 建议：把 `logicalSessionKey`（或新的统一 `session_key` 列/表达式）作为唯一会话键，所有组件统一读取；修 `PURGE_ELIGIBILITY`，至少有 `logicalSessionKey` 的记录不得被当无主记录；若需要兼容旧压缩数据，迁移时按新旧键做一次映射/重算，并加一致性集成测试（同一批数据经列表、详情、压缩、清理后分组一致）。

#### P0-4：内部调用与侧调用混入会话

- `session_summary`：
  - `server/routes/sessions-view/shared.js:63`/`:102` 发请求时带 `X-CrewRouter-Call-Purpose: session_summary`；
  - `api.js:62-66` / `gemini.js:37-45` 只把它用于 `_skipRequestModelMapping`，`_upstreamAttemptContext.purpose` 仅打日志（`proxy-pool.js:619-620`），没有写入 usage 记录；
  - 请求以内部 OAuth token 走 `/v1/chat/completions`，仍会走 `buildUsagePluginMeta` + `recordUsageAndDeduct`；
  - 没有 session ID → `unknown-v2` 会话；摘要本身还会产生一条多余 usage（可能扣费/统计），并且摘要 prompt 包含原会话文本，可能干扰提示词指纹。
- `provider_parse`（`quick-add-provider.js:264`）同理。
- `model_trace`：`model-trace-store.js:195-199` 写入 `request_type='model_trace'` 且 `history_hidden=TRUE` 的 usage_records，但 `sessions-view` 没有 `request_type` / `history_hidden` 过滤，会作为无会话记录出现在会话与统计中；`playground` 专用历史接口倒是过滤了 `history_hidden`（`playground.js:619`），两处不一致。
- `playground` 的 `recordUsage`（`playground.js:561`）没有传 `plugin_meta` 的 `session_identity`，每次 playground 请求都落成独立 `unknown-v2` 会话，虽然 playground 自己有 conversation 表却没用上。
- `agent-billing.js:45` 的 usage insert 没有 `plugin_meta`/identity，同样产生无会话会话。
- `request_semantics` 已经分类出 compaction/review/subagent/plan/title/heartbeat/other_automation 等，并被策略/追踪使用，但会话视图没有：
  - 不标注侧调用；
  - 不把侧调用排除出"用户轮次"/`typed` 搜索/摘要/压力；
  - 不折叠子代理/压缩调用。
- 建议：
  1. 在网关入口把 `call_purpose`（来自 `X-CrewRouter-Call-Purpose` 或内部上下文）持久化到 `usage_records.request_type` 或 `plugin_meta`，给出明确枚举（如 `user_request/session_summary/provider_parse/model_test/model_trace/playground`），不要只用它跳过模型映射。
  2. 会话列表/详情/搜索/摘要明确排除 `session_summary`、`provider_parse`、`model_trace`（以及 `history_hidden=TRUE` 的记录）；`playground` 要么映射到它自己的 conversation/会话身份，要么在 Sessions 页单列/排除；`agent-billing` 同理。
  3. 用 `request_semantics.type` 给每个 record 打 `call_kind`；会话时间线默认折叠/标记 compaction/title/subagent 等，摘要 digest 和"只搜用户输入"排除侧调用；子代理按 parentSessionKey 归到父会话或嵌套展示。
  4. 内部摘要/解析如果仍要计费或留痕，作为独立用途在调用记录中展示（可筛选）；不要把内部调用变成 `unknown-v2` 用户会话。

#### P0-5：harness 参与会话键，但分类信号不稳定/可被提示词影响

- `sessionKeyFor(sessionId, harness)`（`session-identity.js:30`）将 `normalizeRequestSource(harness)` 拼入会话键。
- harness 由 `detectRequestSource`（`request-source.js:709`）决定，顺序为：强 header/显式声明 > 提示词身份规则 > 其余 header > UA。
- `extractPromptCorpus` 会把 messages 前 4 条、user 消息前 6000 字、部分 tool 描述拼接后送入 `PROMPT_IDENTITY_RULES`（`:82`）和 `PROMPT_SUPPORT_RULES`（`:207`）。
- 风险：
  - 同一会话中标题生成、压缩、子代理、工具型请求的 system prompt 可能不同，某次落入其他 harness 或 unknown，**同一个 session ID 被拆成多条会话**，且 usage 与 hook 事件对不上。
  - 用户输入文本可包含 "You are Claude Code..." 等字样，可能改变来源判定，进而影响按 harness 的模型绑定/会话键；这与 magpie 把提示词仅当内容、不用来猜会话/身份的原则相反。
  - `harness` 同时承担"路由模型绑定"和"客户端展示分类"两个职责，新增客户端会让绑定 UI/配置膨胀（`HARNESS_SOURCES` 用于 per-harness model binding）。
- 建议：
  - 客户端识别与可绑定模型解耦：引入 `client`（检测、展示、统计、会话归属）与 `harness`（可绑定模型的路由类别）两个字段/注册表；或至少把所有已知客户端登记为 source，但只把需要路由绑定的标为 `routable`。
  - 会话归属优先使用稳定信号（显式 header/UA/已知客户端）；提示词指纹只读 system/instructions/tool definitions，不读 user 消息和 tool 输出；最好在分类前显式 header 可覆盖。
  - 对同一 session ID 做 source 稳定性处理：首次成功识别后缓存 session→client（短期），后续侧请求沿用；或把 harness 从会话键移除，只在展示/路由绑定使用（需迁移 v3 键并说明影响）。至少不能因侧调用切换 harness 而拆会话。
  - 若保留分类缓存，注意 magpie "状态按 feature/provider 维度 keyed，不进程级共享"的教训（`LESSONS`：b70563ec6 的教训），缓存要有上限/过期/按用户隔离。

#### P0-6：Responses / Gemini 等协议内容与时间线解析不匹配

- `server/routes/gateway/responses-usage.js:37` 存入的 `messages` 实际是 `input` 变量（Responses 原始 `input` 数组/字符串），而不是 `convertResponsesInputToMessages` 后的标准 messages；`bridge-usage.js:112` 存入的是 `requestBody?.contents ?? requestBody?.input`，Gemini `contents` 的 `parts` 结构也不是 OpenAI `messages`。
- `parseMessagesToEvents`（`sessions-view-data.js:191`）只处理 `role` 为 system/developer/user/assistant/tool 且 `content`/`tool_calls` 为 OpenAI/Anthropic 形态；Gemini 的 `role:'model'`、`parts`，Responses 的 `message`/`function_call`/`function_call_output`/`reasoning` 等不会被正确解析。
- 同时 `extractCwd`（`:294`）只查第一条 system 消息的几种文本模式；`readMessagePreview` 也假定 messages 结构。
- 结果：通过 Responses 或 Gemini 协议使用 CrewRouter 的会话，列表预览、时间线、摘要、搜索可能缺失或错误；而这些客户端（Codex Responses、Gemini CLI 等）正是主要来源。
- 建议：在写入时或读取时把各协议请求归一化为统一消息/事件模型（可复用 `server/protocol` 里的 codecs/IR，或复用网关已有的 `convertResponsesInputToMessages`、Gemini bridge 转换结果）；`sessions-view-data.js` 增加按 `request_type` 选择归一化器的路径；为 Responses input items、Gemini contents/parts 写 fixture 级测试。

#### P0-7：Helper 上报器与客户端登记的 harness 命名不一致

- `CrewRouterHelper/src/clients.js:36` 给 Claude Code / Qwen Code 的手动安装提示分别是 `cr-report hook --harness claude` 和 `--harness qwen`；而服务端 `HARNESS_SOURCES` 接受的是 `claude_code` / `qwen_code`（`request-source.js:31`），`normalizeRequestSource` 会把 `claude`/`qwen` 归为 `unknown`，`client-events.js:70-72` 因 `HARNESS_SET.has('unknown')` 为 false 还会返回 400 invalid harness。
- JS helper 的 `normalizeHook`（`CrewRouterHelper/src/events.js:12`）只发 `session_id`、`tool_name`、`cwd`，没有 Python 版（`cr-report.py:303-309`）的 `parent_session_id`、`subagent_id`、`project`、`event_type`；还只从 `session_id`/`sessionId` 取会话，不兼容 `conversation_id`/`thread_id`。
- Python 版文档/示例使用 `--harness claude_code`，JS 版提示用 `claude`，两边不一致；服务端也没有 alias 归一化（`crewrouter-command.js:349` 的 `HARNESS_ALIAS` 只在命令解析用）。
- 建议：服务端 `normalizeRequestSource` 接受别名（`claude`/`claudecode`/`claude code` → `claude_code`，`qwen`→`qwen_code`，`dsh`→`deepseek_harness`，`blora`→`blora_agent` 等，复用同一 alias 表）；JS/Python helper 共用同一规范化；JS helper 对齐 Python 字段（parent/subagent/project/event_type、conversation_id/thread_id）；把 `clients.js` 中 Claude/Qwen 的示例改为标准 id，并补全 Hermes/OpenClaw/DeepSeek Harness/Blora Agent 等客户端说明与测试。

### 3.4 其他应修正的问题（P1）

1. **客户端识别覆盖与信号质量**
   - `REQUEST_SOURCES` 只有 9 种；magpie 已知 agent 表覆盖大量 agent（如 Cursor、Cline、Qoder、WorkBuddy/CodeBuddy、ZCode、Pi/omp、Droid、Kimi、MiniMax、Alma、OpenMausBot、LiveAgent、Kiro Crew 等，并支持插件 agent）。
   - CrewRouter 未识别时统一 `unknown`，丢失了"是什么产品"的区分；建议至少保留产品名/客户端名（类似 `AgentOf` 未知产品名保留），并增加库/运行时排除（curl/python-httpx/node/OpenAI SDK 等不冒充 agent），可选使用 `X-Title`/`HTTP-Referer`/Origin/Electron 应用名/API Key 名称作为展示客户端的辅助信号（注意 Key 名仅作显示，不能把任意客户端伪装成已知 agent）。
   - 提示词指纹规则过重且含 user 内容；magpie 明确不使用 prompt 判断身份。建议保留有限指纹只针对 system/instructions/tools 且作为最后手段，并优先修正明确 header/UA 规则。
   - 前后端/脚本来源列表多处重复（见 3.2 表），建议建立单一 `client-registry` 源，后端 API 下发前端选项/标签/颜色，加静态守卫测试防止新增来源漏改。

2. **子代理/压缩/审查等侧调用的组织**
   - 已有 `parentSessionKey`、`subagentId`、`request_semantics` 信息，但 `listing-queries` 按 `session_key` 分组不使用父会话，`details.js` 也只用 `session_key`；建议：
     - 子代理会话归入父会话（可带子节点列表），或在会话卡片上标"子代理"并提供展开；
     - 压缩调用、标题生成、上下文摘要等不在用户轮次中重复展示（在时间线中作为生命周期事件折叠，`pre_compact/post_compact` hook 事件已有 `compact` 映射）；
     - 摘要 digest、`pressureLevel`、typed 搜索都应跳过侧调用。

3. **搜索与筛选**
   - `search-queries.js` 直接用 `messages::text ILIKE` / `response ILIKE`，会命中 system prompt、工具输出、注入的 `system-reminder`；同时 `search.js:45-54` 先 SQL 取 top 20 再在 JS 过滤 source，`totalSessions` 也被改写，筛选结果不完整。
   - `listing-queries.js:13` 的 `sourceFilter` 只作用于 `usage_agg`，`client_agg`（`:26-33`）不按 source 过滤；按客户端筛选时纯 hook 会话仍会混入。
   - 搜索只支持 7 天（`SEARCH_MAX_DAYS = 7`）、20 个会话、未覆盖 client_events；magpie 用索引支持更长历史、多词/CJK、URL 转义、typed-only。建议：
     - 先给搜索加规范化展示文本（排除系统/注入/工具/侧调用），支持"只搜用户输入"；
     - source/日期等条件进 SQL 再分页/计数；把 client_events 纳入统一搜索/详情；
     - 长期用 PostgreSQL `tsvector` 或 pg_trgm/FTS 表（或异步索引）替代 `ILIKE` 全表扫描；保留 7 天默认但可配置更长；
     - 修复 `client_agg` 的 source 过滤与 `totalSessions` 计算。

4. **压力指标**
   - `pressureLevel`（`sessions-view-data.js:100`）用整个会话累计 `totalTokens`（`SUM(tokens_used)`）对 131072 固定窗口，长会话必然告警；应考虑最近一轮请求的上下文大小（`orig_ctx_msgs`/`orig_ctx_bytes`、最后一次请求的 prompt tokens/cached tokens、模型 context window）并排除侧调用/重试；若无法获得，宁可不显示或显示实际上下文窗口占用而非固定阈值。

5. **标题、摘要与管理**
   - 会话卡片显示 `key.slice(0,18)`（`sessions.js:179`/`:261`），哈希会话键不可读。建议：
     - 会话标题优先级：用户重命名 > 摘要中结构化 `标题/目标` > 第一条真实用户 prompt（排除注入/system/tool/侧调用，可复用 `sessionTitleFromPrompt` 的注入块过滤思路）；无标题才回退短 ID；
     - 增加 `session_metadata`（或扩展现有 `session_summaries`）：title/category/tags/archived/hidden/updated_at，支持重命名、隐藏/删除/恢复、导出 Markdown；
     - AI 总结输出建议结构化 JSON（`title/category/summary/status/next_steps`），校验长度/类型，不直接信任模型自由文本；摘要生成后若会话有新记录应标记 stale（可在列表显示"摘要可能过期"或自动提示更新）；
     - 摘要 prompt 说明中的"分类标签"目前只是自由 Markdown，未落到字段，无法用于筛选/统计；建议落到 `session_metadata.category`，并保留用户可改。
   - `session_summary` 内部调用作为 `unknown-v2` 会话的问题同时修复（P0-4）。

6. **列表/详情/摘要的日期与清理一致性**
   - 会话列表默认 7 天、最大 90 天；搜索 7 天；详情 90 天；压缩/清理按配置保留；清理在未压缩时可能只清理无主记录，压缩后才能清理已归档会话。建议把"列表可见范围/详情可见范围/压缩/清理"统一成同一份 retention 配置和文档，并明确被清理记录是否会从会话列表消失；`history_hidden`/内部记录需显式过滤。

### 3.5 建议的改动优先级（完整方案，可挑选）

> 本节是严格对标 magpie 的完整清单，不是必须全做；优先参考前面“务实修订”里的宽松版最小改动。

**P0（先修复会话正确性，避免继续产生脏数据）**

1. 补全会话身份提取（`session-identity.js`/`attribution.js`）：
   - 增加 magpie 同款 header：`x-opencode-session`、`x-session-affinity`、`session_id`、`session-id`、`x-claude-code-session-id`、`x-conversation-id`、`x-deepseek-harness-session-id`、`agent-session-id`、`x-mavis-session-id`、`x-grok-session-id`，并兼容大小写/连字符与下划线；
   - Claude Messages `metadata.user_id` 解析 2.x JSON 和 1.x `user_..._account_..._session_...`；
   - Codex 读取 `client_metadata.x-codex-turn-metadata/thread_id/parent_thread_id`、`X-Codex-Turn-Metadata`；
   - Grok Build 的 turn-summary 判定（`x-grok-conv-id` 与 `x-grok-session-id` 不一致不归入会话）；
   - 明确哪些字段只做 side-call/父会话识别，不用 `prompt_id` 前缀猜会话。
2. 会话列表/详情/搜索/摘要去掉 `unknown-v2` 兜底显示；无会话 ID 的记录只留在调用记录；历史上已有 `unknown-v2` 会话隐藏/迁移。
3. 统一会话键：会话列表、详情、搜索、摘要、压缩、清理、事件归并能用同一表达式/列（建议新增并维护 `session_key` 或统一 `usage-session-sql.js`）；修 `usage-retention-sql.js` 的 `PURGE_ELIGIBILITY` 与 `usage-compress.js` 的分组，不再按 `attribution.sessionId` 单独判断无主。
4. 内部调用用途化：持久化 call purpose；会话与摘要排除 `session_summary`/`provider_parse`/`model_trace`/`history_hidden`；playground/model_trace/agent-billing 等缺失 `session_identity` 的写入路径补 identity 或明确排除；避免内部调用生成会话/影响统计。
5. 使用 `request_semantics`：对会话记录标注/折叠 compaction/subagent/title/review/heartbeat 等；摘要和 typed 搜索排除侧调用；子代理按 `parentSessionKey` 归组。
6. 补协议归一化：Responses `input` 项、Gemini `contents/parts` 转为统一事件；或写入时保存标准化消息；加真实协议 fixture 测试。

**P1（客户端识别与展示质量）**

7. 建立统一客户端注册表（单一来源）：`id/name/aliases/uaPrefixes/headers/sessionHeaders/protocols/hooks/routable/icon/color`；服务端 `request-source.js`、`source-stats.js`、`usage-logs-filter.js`、`hook-notify-format.js`、`crewrouter-command.js`、前端 `sessions.js`/`usage-logs.js` 全部从注册表/API 取；加守卫测试。
8. 扩展客户端识别：补齐 Cursor/Cline/Qoder/WorkBuddy/CodeBuddy/ZCode/Pi/omp/Droid/Kimi/MiniMax 等；未知 UA 保留产品名；排除库/运行时；可选应用头/Key 名/Origin 辅助显示；提示词指纹只读 system/instructions/tools，不读 user 内容，且作为低优先级兜底；增加"显示客户端名"与真实 `harness`/`request_source` 分离，避免 `HARNESS_SOURCES` 膨胀。
9. 会话归属稳定性：对 session→client 做短期一致性缓存（按用户隔离、有容量/过期），避免同一 session 因侧请求切换 harness；若要改会话键版本，评估现有 `session-v2` 行迁移/回填（保留旧数据可读，新数据用新键，说明升级影响）。
10. Helper 对齐：服务端 alias 归一化；Python/JS helper 字段和 harness 名一致；JS helper 补 parent/subagent/project/event_type/conversation_id/thread_id；client-events 接受别名或返回清晰错误；文档与手动步骤改标准 id。

**P2（会话体验与长期治理）**

11. 会话标题/重命名/隐藏/删除/恢复/导出；`session_metadata` 与结构化摘要；摘要 stale 标记；UI 卡片显示标题+agent+cwd+短 ID，不再只显示 hash 前缀。
12. 搜索升级：统一展示文本、typed-only、client_events 纳入、过滤条件前置 SQL、SQL 索引/FTS；展示命中片段和截断状态。
13. 压力指标改为最近上下文/模型窗口口径；排除缓存重复、侧调用。
14. 保留/隐私策略：明确消息正文存储与保留策略（参考 magpie 录制默认关闭、保留天数/容量、清空与回收站）；提供删除/导出能力与文档；内部调用不落用户会话内容。
15. 测试体系：真实客户端 header fixture、Claude metadata 1.x/2.x、Codex client_metadata、OpenCode/DSH/WorkBuddy/Pi/GSH header、Grok summary、Responses/Gemini 内容、source 筛选 client_events、内部调用排除、会话键一致性（列表/详情/搜索/压缩/清理）；静态守卫"每个客户端 session header 都要在 identity 提取中存在"、"每个来源在各列表一致"、"新增内部用途必须标记且默认不进会话"。

---

## 四、给 CrewRouter 的"单会话整理"建议流程

对标 magpie，建议把"一个会话整理好"拆成固定流水线，避免每个页面各算一套：

1. **定身份**：只接受客户端明确声明的会话 ID（所有 header/body 兼容 + Claude metadata），无 ID 不创建会话；需要区分 `agent/client` 与 `sessionId`，不拿提示词、记录 ID 伪造。
2. **定调用类型**：用 `request_semantics`/内部 purpose 判断 primary/subagent/compaction/title/review/...；侧调用有标签、可折叠，不进入用户 typed 搜索和摘要主语。
3. **归一化内容**：按协议（Chat/Anthropic/Responses/Gemini）解析为统一事件（text/thinking/tool_call/tool_result/context/image），清理注入块和系统提示的展示噪声；保留原始数据时注意脱敏与保留策略。
4. **组织会话结构**：按父会话/子代理/压缩边界/分支折叠；上下文重放去重但明确重试/分支；避免 fork/副本重复计数。
5. **生成标题与摘要**：标题优先级（用户命名 > 摘要结构化标题/目标 > 首条真实用户 prompt > 短 ID）；摘要结构化输出并校验，记录生成时间与数据版本，过期标记；分类标签落库可筛选，不只存在 Markdown 里。
6. **暴露操作**：重命名、隐藏/删除/恢复、导出、按用户 typed 搜索、按客户端/来源/时间/压力筛选；这些操作全部使用同一会话键。
7. **约束与测试**：同一身份表达式在列表/详情/搜索/统计/摘要/压缩/清理/事件中复用；新增客户端、header、内部用途必须过登记表和守卫测试；使用真实客户端请求样本做回归，而不是只造相似样本。

---

## 五、参考位置

magpie：
- `docs/subsystems/gateway-sessions.md`（Gateway Session Aggregation、Which agents' sessions magpie reads、Local Gateway Conversation Recording、What was said in every agent's sessions、Carrying a session on in another agent、Usage over the gateway, and subagents、The request feed）
- `internal/gateway/gateway.go:14236`（`sessionHeaders`）、`:14305`（`sessionOf`）
- `internal/gateway/claude_user_session.go:36`、`:58`、`:87`
- `internal/gateway/session_parent.go:48`、`:103`、`:120`
- `internal/gateway/conversation_kind.go:33`、`:60`
- `internal/usage/usage.go:475`、`:512`、`:536`、`:570`
- `internal/usage/purpose.go`
- `internal/gateway/client_unnamed.go:60`
- `internal/sessions/access.go:42`
- `internal/sessions/search.go:388`、`internal/sessions/search_typed.go:158`、`internal/sessions/said_index.go:143`
- `internal/sessions/gateway.go:227`、`:323`，`internal/gateway/conversations.go:61`
- `AGENTS.md`、`LESSONS.md`、`docs/subsystems/README.md`

CrewRouter：
- `server/utils/session-identity.js:30`、`:44`、`:75`、`:80`、`:138`
- `server/utils/attribution.js:56`、`:73`、`:89`
- `server/utils/request-source.js:17`、`:31`、`:82`、`:207`、`:540`、`:709`
- `server/utils/request-semantics.js:126`
- `server/routes/gateway/providers.js:82-99`
- `server/utils/usage-session-sql.js:3-7`
- `server/utils/usage-retention-sql.js:3-11`
- `server/utils/usage-compress.js:91-94`、`:167`
- `server/utils/usage-purge.js`
- `server/routes/sessions-view/listing-queries.js:11-56`
- `server/routes/sessions-view/details.js:22-65`
- `server/routes/sessions-view/search-queries.js:9-57`
- `server/routes/sessions-view/search.js:45-54`
- `server/routes/sessions-view/summary.js:22-34`
- `server/routes/sessions-view/shared.js:63`、`:102`
- `server/routes/sessions-view-data.js:18`、`:100`、`:122`、`:191`、`:294`、`:460`
- `server/routes/api.js:42-66`、`server/routes/gemini.js:37-45`
- `server/utils/model-trace-store.js:195-199`
- `server/routes/playground.js:561`、`:619`
- `server/utils/agent-billing.js:45`
- `server/routes/client-events.js:70-102`
- `CrewRouterHelper/cr-report.py:303-309`
- `CrewRouterHelper/src/events.js:12`
- `CrewRouterHelper/src/clients.js:36`
- `public/js/app/sessions.js:18-45`、`:179`、`:261`
- `public/js/app/usage-logs.js:6-43`
- `server/utils/source-stats.js:7`
- `server/utils/usage-logs-filter.js:6`
- `server/utils/hook-notify-format.js:18`、`:213-229`
- `server/utils/crewrouter-command.js:349`
