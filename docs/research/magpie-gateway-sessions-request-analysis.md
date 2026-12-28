# magpie 网关页、会话页与请求分析链路研究报告

> 研究对象：`materials/magpie/` 的 Gateway 页、Sessions 页、Usage 页，以及支撑它们的 GUI API、网关路由/失败切换与请求记录链路。
>
> 对照对象：当前 CrewRouter 仓库（`public/js/app/sessions.js`、`public/js/app/session-summary.js`、`public/js/features/usage-logs/index.js`、`public/js/app/client-config.js`、`server/routes/gateway/`、`server/routes/sessions-view/` 等）。
>
> 方法：逐文件阅读前端插件、GUI handler、网关中间件、usage/sessions/provider 存储与投影代码。本文没有启动 magpie 桌面 GUI；所有 UI 结论来自实际 DOM 模板与渲染函数，涉及视觉断点的细节只描述布局逻辑，不冒充截图验证。既有 `docs/research/magpie-session-classification-comparison.md` 已经系统讨论过会话身份与分类，本文不重复那套专题，只在必要处引用其结论并聚焦「页面结构、分析机制、请求诊断链路、CrewRouter 对照」。

---

## 一、核心结论摘要

1. **magpie 的 Gateway 页不是单纯的“端口状态页”，而是“入口配置 + 密钥治理 + 模型暴露清单 + 最近调用检查器”的组合页面。** 前端入口位于 `materials/magpie/internal/gui/assets/plugins/gateway/client.js` 的 `magpie.plugin("gateway", ...)`，按顺序渲染状态卡、局域网地址、Gateway keys、Connect、Models、Recent calls、插件设置；长列表没有分页请求，但通过折叠、分页绘制与按需加载请求/响应正文控制体量。

2. **Gateway 页对“请求为什么这样走”的直接帮助是“可观察入口 + 最近调用”，完整解释在一次请求的 Routing 页。** Gateway 页最近调用显示时间、客户端、模型、协议方向 `from → to`、HTTP 状态/错误、总耗时/TTFT、脱敏摘要、cap 限额拦截说明，并可展开请求体、响应体、SSE 事件视图与双向请求头；更深一层的候选排序、权重、冷却、规则命中与失败切换解释由 Routing 页的 `firstWhy` / `behindWhy` / `leftWhy` / `ruleWhy` / `affWhy` 等函数完成。两边通过 route id、`/api/gateway/trace`、`/api/gateway/route` 与 `/api/gateway/call` 共享数据。

3. **magpie 的密钥治理粒度非常细，但实现是“多层权限交集”，不是一张大表单。** 一把 key 可以同时受：协议/路径权限（只读、浏览器专用、管理 API、Library API、Memory）、模型与路由组白名单、账号/供应商 key 白名单与排除项、模型别名、MCP server/tool 白名单、服务层级、路由覆盖、脱敏模式、并发上限/是否排队、活跃会话上限、一个或多个 token/费用/账号百分比限额约束。前端以 badges + 菜单原地编辑呈现，后端集中在 `internal/access/access.go` 的 `Key`、`Change`、`Update`、`Identity`、`Authenticate` 以及 `internal/gateway/key_models.go`、`key_limit.go`、`key_slots.go`、`session_cap.go`。

4. **magpie 把“请求正文”和“用量账本”分成两条独立存储链。** 正文由 `recordConversation` / `SaveGatewayTurnGeneration` 写入按天分片的 `gateway-conversations/YYYY-MM-DD/<hash>/turns.jsonl`，受开关、保留天数与空间上限约束；用量由 `usage.AppendWith` 追写到 `usage.jsonl`，包含多协议归一化后的 token、缓存、成本、延迟、尝试次数、路由 id、会话 id、调用用途（Kind）等。Usage 页再以不可变日志块、2 秒摘要缓存、请求页磁盘缓存、cursor/SSE feed 做投影；Sessions 页再把网关会话投影与原生会话文件合并，原生优先、网关只读补位。

5. **Sessions 页的“讨论感”来自三层压缩：目录/文件树折叠、连续工具与思考摘要折叠、单段 thinking/context 折叠与长度截断。** 列表每目录默认 100 条、服务端一次 500 条、详情 transcript 单页上限 400,000 字符且单 part 最多 8,000 字符；对话弹窗按轮次定位、支持搜索命中高亮、分步展开、SSE 之外的原始 `pre` 文本与错误/截断提示。Sessions 页使用纯文本 `<pre>` 展示 transcript，Markdown 只在导出时生成，这与 CrewRouter 会话详情中助手正文做 Markdown 清洗渲染的取向相反。

6. **Usage 页是一套独立于 Sessions 管理页的分析工作台。** Overview 看周期成本、Token/cache/reasoning/calls、趋势、Agents/Models/Accounts/Gateway keys 排行与配额卡；Requests 是真正的请求明细 ledger，支持按 model/provider/agent/purpose/account/callerKey/computer/route/failable/retried/via 等筛选，展示 Sent/Served/Wire 差异、缓存读写、TTFT/总时长/速度/TTFT 拆解、路由链接与内容查看；Sessions tab 提供会话数、P50/P90、token/成本/cache、active 时间、项目/模型/小时/形状/工具/技能分布；Context tab 提供按会话的上下文窗口占用、缓存、基线、增长与 compaction 检测。

7. **magpie 的请求“用途”是一套独立于协议/请求类型的受控词表。** `internal/usage/purpose.go` 将 `Call.Kind` 表示成 `kind:compact`、`kind:review`、`kind:thread_title`、`kind:collab_spawn` 等 purpose；判定优先级依次来自 Codex metadata/`thread_source`、`callKind` 的专用 header 与 User-Agent、compact 判定、Claude Code 辅助请求推断。代码中没有 `heartbeat` 这个 usage purpose（保活只出现在 SSE/route events 中，最接近的是 `cache_keepalive`）。路由组的 `classifier`/`Intent` 又属于“消息意图路由”，与 usage purpose 不是同一概念。

8. **magpie 的成本/速度口径强调“失败尝试可计费但请求只计一次、速度需排除 burst/短样本”。** `HandedOn` 的失败 try 可贡献 token/cost，但 `Totals.count()` 不让它增加 Calls/Errors；最终行 `Tries > 1` 才记 Retried。速度计算由 `usage.Record.Decode()` / `DecodeWindow` 要求最小 100ms、排除先积攒后爆发、reasoning 与 answer 混速等；TTFT 定义为从请求开始到首个内容（文本、推理或工具调用开始），总时长 `Millis` 包含排队、重试、遮蔽与上游连接。

9. **CrewRouter 已经有相当完整的网关内核、API Key 权限/模型绑定、会话时间线、AI 摘要与调用日志，但缺少 magpie 那种“请求决策可复盘”的统一观测面。** 当前 CrewRouter 网关在一次请求失败后会执行模型队列回退、供应商端点回退与 key 回退，但 `request-metrics.js` 明确“只保留最后一个成功 attempt 的 metrics”；`usage_records` 最终只落一条主记录（失败尝试多写 `api_error_records`，无统一 attempt 时间线）；会话页能按 `logicalSessionKey` 聚合，并在当前代码中通过 `sessionVisibleFilterSql` 排除内部调用与 `unknown-v2`；但会话时间线、调用详情和 Usage 筛选仍看不到 purpose、完整路由决策、每次 retry 的原因、缓存写入与排队/脱敏/连接耗时拆分。

10. **CrewRouter 的「管理后台 → 添加网关系统」与 magpie Gateway 页不是同一层能力。** CrewRouter 该页面是把外部 Magpie 当作上游目录源：`public/js/admin/gateway-editor.js` 提供名称/地址/key/纳入类型/定时同步与探测预览；`server/utils/gateway-adapters/magpie.js` 探测 `/api/hello`、拉取 `/v1/models` 与媒体模型；`server/utils/gateway-sync.js` 在事务中拆成子供应商和模型并定时同步。magpie Gateway 页是「自身网关的运行时与请求观测入口」。两者可以互补，但 CrewRouter 目前没有一个对应的“自身网关运行台 + 最近请求诊断”页面。

---

## 二、magpie「网关（Gateway）」页深拆

### 2.1 页面信息架构与渲染机制

入口是 `materials/magpie/internal/gui/assets/plugins/gateway/client.js` 末尾的：

```js
magpie.plugin("gateway", (ctx) => { ... ctx.slots.add("page", { key: "gateway", title: "Gateway", loads: "providers", html: `...`, loading: renderGatewayLoading, draft(), render(was) { ... }, open: loadGatewayKeys, ... }) })
```

DOM 顶层依次为（`client.js` 约 1117–1136 行）：

| 区块 | 主要 DOM | 渲染函数 | 数据来源 |
|---|---|---|---|
| 状态卡 | `#gateway` | `renderGateway()` | `/api/providers` 的 `providers.gateway` |
| 局域网分享/地址 | `#gatewayLan` | `renderGatewayLan()` | `providers.gateway.lan`、`LANURLs`、`/api/settings/lan` |
| Gateway keys | `#gatewayKeysBlock`、`#gatewayKeys`、`#gatewayKeysUsage`、`#accountGroups`、`#addGatewayKey` | `renderGatewayKeys()`、`gatewayKeyForm()` | `/api/caller-keys` 与 `/api/caller-keys/{action}` |
| Connect 接入 | `#connectNote`、`#connect`、`#foldConnect` | `renderConnect()` | 地址、密钥列表、`FLAVORS`、`gatewayModels()` |
| Models 列表 | `#modelsCount`、`#gwModels`、`#gwMedia`、`#gwKinds` | `renderGatewayModels()`、`renderGatewayMedia()` | `providers.gateway.groups`、`providers.providers[].models`、`providers.deciders` |
| 最近调用 | `#callsNote`、`#activity` | `renderActivity()`、`loadCallBodies()` | `providers.gateway.calls`、`/api/gateway/call?id=` |
| 插件设置 | `#gwOwnHead`、`#gwOwn` | `renderGatewayOwn()` | `/api/settings` 中内置 `gateway` 插件 schema 与 `POST /api/plugins/builtin` |

页面生命周期特点：

- `loading()` 用骨架屏占位 `#gateway`、`#connect`、`#gwModels`、`#activity`，不先画空卡。
- `draft()` 在已有 `providers` 缓存时立即恢复页面，避免从其他页切回时“先空屏再填满”。
- `render(was)` 比较前后两次 `providers` 时，特意先忽略 `gateway.calls` 再比较其余字段：如果只有 calls 变了，只调用 `renderActivity()`；只有状态/模型/地址变了，才走完整 `renderGatewayView()`，并调用 `refreshGatewayKeys()`。
- `MutationObserver` + `visibilitychange` 驱动 `gatewayKeysTicks()`：只有 Gateway 页可见、文档未隐藏且至少有一把启用 key 时，才每 15 秒刷新 `/api/caller-keys`，并且只有返回 JSON 与现有状态不同才重绘；有草稿/正在编辑限额/有重命名输入时不覆盖。
- `callBodies` 是“打开哪一行才请求正文”的 `Map`，避免 `/api/providers` 一次把所有最近调用正文塞进响应。代码注释明确说明原因：此前 40 条调用的正文让刚刷新 `/api/providers` 就达到约 20MB（`client.js` 约 966 行）。
- `g.window`、`g.mine`、`g.older`、`g.version`、`g.paused`、`state.gatewayHeld`、`state.gatewayOther` 共同决定状态卡的不同分支文案。Gateway 页能区分：本进程在服务、另一 magpie 在服务、老版本在服务、端口被占用、被暂停、启动中。`gatewayFixButton()` 根据这些状态显示 `Resume gateway` / `Take over` / `Restart gateway` / `Start gateway`，调用 `POST /api/gateway/pause`、`POST /api/gateway/take-over` 或 `POST /api/gateway/restart`，并把失败原因翻译为用户可读文本（`gatewayFixSays()` 区分 `not-magpie`、`container`、`denied`、`reserved`、`taken`、`other` 等原因）。

这套“状态机 + 显式失败原因文案”对中心化网关也有借鉴意义：不是简单地显示“启动失败”，而是把占用端口、被旧进程服务、容器转发、权限不足、系统保留端口分别讲清楚。不过 CrewRouter 是多用户服务而不是桌面本机端口进程，具体“退出旧 magpie”动作本身不适合照搬。

GUI 路由文件归属也很清楚：`internal/gui/api.go` 在 `Handler` 的装配处调用 `providerRoutes(mux, w)`、`usageRoutes(mux, w)`、`callerKeyRoutes(mux)`、`sessionRoutes(mux, w)`、`sessionManageRoutes(mux, w)`（`api.go` 约 2231–2237 行），从而把各页数据接到同一个 `/api/` mux。Gateway 页的数据由 `internal/gui/providers.go` 的 `providerRoutes`（`GET /api/providers`、`GET /api/gateway/call`）、`internal/gui/caller_keys.go` 的 `callerKeyRoutes`、`internal/gui/trace.go` 的 `traceRoutes`（`/api/gateway/route`、`/trace`、`/history`、`/remote-route`）、`internal/gui/gatewaypause.go` 的 `gatewayPauseRoutes`、`internal/gui/gateway_takeover.go` 的 `gatewayFixRoutes`、`internal/gui/gatewaymode.go` 的 `gatewayModeRoutes` 提供；内置网关设置由 `internal/gui/builtins.go` 的 `/api/plugins/builtin` 读写。

### 2.2 局域网分享、地址与设置边界

`renderGatewayLan()` 展示“本机/局域网”分段控制、所有可复制地址（本机回环、局域网、容器宿主地址、公网静态地址、LazyCat 客户端地址等）、地址说明和复制按钮。切换会调用 `settings/lan`；返回的 `ns.rekeyed` 若是错误文本会提示（例如共享关闭导致默认 key 迁移/重签）。`renderConnect()` 的地址选择器 `#connectAddress` 也使用同一批地址；如果当前地址已不在列表里，会回落到当前最优地址。`gatewayModels()` / `FLAVORS` 中，非本机调用必须选择 enabled 的 Gateway key，本机默认 `API key` 可以是 `magpie`（当 `g.lan` 关闭时）。

设置本身并不都堆在 Gateway 页，而是由 `gateway/settings.js` 注入 Settings 的 Network/Models 页面：

- `renderPort()`：端口范围 1024–65535，`MAGPIE_ADDR` 环境变量存在时只显示不可编辑的完整地址。
- `renderBareIds()` / `renderBusyLoad()` / `renderContextCap()`：模型 id 去前缀、繁忙模型排序阈值、统一上下文上限。
- `renderCORS()`、`renderAllow()`、`renderMTLS()`、`renderHTTPS()`、`renderTunnels()`、`renderKeyHere()`：允许的浏览器 Origin、IP/CIDR 白名单、客户端证书签发与吊销、本地 HTTPS 证书、隧道、本机 loopback 是否强制 key。
- `renderLAN()`：局域网共享、地址选择、复制。

关键安全边界（`internal/gateway/allow.go`、`cors.go`、`routing_untold.go`）：

- `AllowedFrom` / `allowedIn` 只信连接的真实 `RemoteAddr`，不信任 `X-Forwarded-For` 用于放行；该 header 只作为展示信息 `ClientFwd`。
- CORS 只为明确列出的 origin 放行且浏览器脚本必须携带 gateway key；`keyedCaller` 检查 key，不允许“共享关闭时匿名 webpage 随便调”。本机 loopback 上的浏览器页面与外部页面不同：无 Origin 的 agent 请求不受影响，但同机 http 页面若未被列在 CORS origin 中也会被 `foreignPage` / `corsGuard` 拦截，除非携带有效 gateway key。
- `ownCaller` 指本机且没有 gateway key 的 agent；`routingUntold` 对来自网络/带 key 调用方移除 `X-Magpie-Provider`、`X-Magpie-Model`、`X-Magpie-Resets-At`、`X-Magpie-Route` 以及上游账户身份头；只有另一个 magpie（`magpieAsks`）保留路由头以做 Remote routing。

### 2.3 Connect：如何把“接入”讲清楚

`renderConnect()` 是 Gateway 页最“产品化”的部分：

- 支持 5 种 API 方言（`FLAVORS`）：OpenAI（`/v1`，Chat Completions）、Responses（`/v1`）、Anthropic（根地址，`/v1/messages`）、Gemini（根地址，`/v1beta/models/{model}:generateContent`）、magpie 自有 System One（`/v1/systemone`）。
- 用户先选 API、地址、Gateway key、模型，再从 `shell` / `curl` / `python` / `node` 四种示例中切换；Shell/curl 还区分 Windows PowerShell 与 macOS/Linux 的 POSIX shell，且 `curlSnippet()`/`shQuote()`/`psHeader()`/`winArg()` 对带引号、`$`、`[ ]` 的 key 和模型 id 做了实际转义，而不是简单字符串拼接。
- 模型 id 由统一 model picker 选择，并和下方 Models 列表的选中行联动：点击某一行模型会改变当前 flavor 与 snippet 里的 model（`useExampleModel()`）。
- 折叠时标题行保留 Base URL 和本机默认 key（`#connectNote` 直接渲染 `code` + 复制按钮），展开时显示完整示例；折叠状态保存在本地 `localStorage["magpie.gwConnectFolded"]`。
- 对于路由组（`providers.gateway.groups`），`gatewayModels()` 把组本身作为一个可调用模型 id 列出，`provider.name` 标为 `routing group · providers...`；对于决策模型组（`decisionGroups`）则只暴露给 System One 示例，不出现在普通 agent 的模型 picker。
- 对于单个模型，`gatewayModels()` 会跳过关闭的 provider（与后端 `providerEntries` 的 off gate 保持一致）、跳过 `p.unlisted`，以及被路由组单独“保留”且不被独立列出的 `keptBy[m.id]`；这避免了“页面列表说能用、请求却被 404/403”的错位。

从 CrewRouter 的角度，这套“选地址 → 选 key → 选模型 → 自动生成多语言、跨 shell 的安全 snippet”比单纯给一段固定 curl 更接近可验证的接入体验。CrewRouter 的 `public/js/app/client-config.js` 已经能按客户端工具生成并合并 JSON/环境变量，甚至在桌面桥可用时直接写入文件，且覆盖工具更多；两边侧重点不同：magpie 强在“一个页面里任意语言/任意 API 方言即时预览 + key/模型同步选择”，CrewRouter 强在“面向已有客户端配置文件的写入与备份”。

### 2.4 Gateway keys：页面上的每一枚 badge 都是一种可验证的治理维度

密钥数据由 `materials/magpie/internal/gui/caller_keys.go` 的 `callerKeyRoutes` 提供：

- `GET /api/caller-keys` → `{keys, accountNames, accountGroups, usageHidden}`，每条 key 附加 `used`/`usedAll`/`spend`。
- `GET /api/caller-keys/models` → `{models, accounts, providers, groups}`，其中模型项区分：chat provider model、routing group、decision group、媒体/嵌入/重排/音频组、账号、供应商 key、decision model、`unticked` 隐藏模型、远程 magpie 自己的账号/模型。
- `GET /api/caller-keys/mcp` → magpie 自有 MCP + Library 的 MCP server 与 tools。
- `POST /api/caller-keys/{action}` → 统一调用 `access.Update(action, Change)`，成功后回传最新 key 列表与可选的 `secret`。

前端行内容由 `renderGatewayKeys()`（`gateway/keys.js` 约 232 行）拼装，从左到右通常是：

1. 启用/禁用勾点：`on-key` / `off-key`；
2. 名称 `gatewayRename()`（内联输入、Enter 保存、Esc 取消）；
3. 掩码 secret `k.masked`；
4. 复制调用 key 按钮 `copyCallerKeyBtn()`，实际每次通过 `POST caller-keys/copy-key` 取明文，避免前端缓存完整 secret；
5. 来源/类型标签：
   - `browser`：Browser only，只能连浏览器扩展；
   - `readOnly`：Read only，只能读统计/配额，不能调模型或 MCP；
   - `admin`：Management API（`/v1/magpie/admin/`，区分本机或任意电脑）；
   - `memory`：Memory from any computer；
   - `library`：可写 Library；
6. `gatewayModelsBadge()`：模型白名单、账号白名单、路由组白名单；`No model`（`-`）表示仅 MCP 可用；
7. `gatewayKeptOutBadge()`：排除账号（`provider/!account`、`!@group`）；
8. `gatewayMCPBadge()`：MCP server/tool 白名单；
9. `gatewayQuotasBadge()`：这个 key 是否被告知它所用量模型的供应商 quota 卡片；
10. 非 browser/readOnly 时还有：
    - `gatewayConcurrencyBadge()`：`MaxConcurrency`（1/2/3/5/10/自定义，最多 1000），以及 `NoQueue`（超过时立刻 429，不排队）；
    - `gatewaySessionsBadge()`：`MaxSessions`（最多 1000）；会话活跃定义为“有请求在途或最后请求结束未超过 30 分钟”，达到上限后新会话被拒，既有会话继续；
    - `gatewayTierBadge()`：`serviceTier`（跟随请求/standard/fast/ultrafast）；
    - `gatewayRoutingBadge()`：覆盖 key 所调用路由组的路由方式（Quota first、In order、Until used up、In turn、Least used first、By weight、Free first、Speed first、Cheapest first、Small context first 等）；
    - `gatewayRedactBadge()`：强制开启/关闭/跟随设置；
11. `gatewayLimitBadge()`：一个或多个限额的“绑定最紧”摘要；展开后是 `gatewayLimitEditor()`；
12. `gatewayKeyMore()` 菜单：启用/停用、切换只读、MCP servers、Model names（仅给 key 自己的模型别名）、Keep accounts out、Sessions at once、Rotate key、Advanced（Models listed、Management API、Library API、Magpie Memory）、Remove。

密钥行的下方（`under`）在未编辑限额时显示：

- `gatewayLimitLine(k,u)`：每个限额的 token/费用/账号窗口使用率、剩余、重置时间、是否 in-flight、模型范围；
- `gatewaySpendLine(k)`：今日/本月/累计 calls、tokens、cost（按 usage 价格换算，含未定价 call 数量提示）；
- `Hide usage` 按钮将 usage 行隐藏并持久化到 `settings.gatewayKeysUsageHidden`。

后端更新语义（`internal/access/access.go`）：

- `Update` 在进程锁下原子读写 key 存储；`add-key` 生成随机 ID + 默认 `sk-magpie-key-...` 或接受用户自定义 secret（去重），`rotate-key` 同逻辑并立即生效；`remove-key` 默认 key 会先禁再删并写入 `revokedLANPrefix` 镜像，防止旧版本进程仍接受旧 key。
- key 上的 `Limit` / `More` 最多 5 条。`Limit` 支持 `day/week/month/days/hours/account/total` 与自定义月重置（`monthly.day/hour/minute/zone`），维度可包括 `tokens`、`cost`、`cacheReads`、`models`、`account`+`accountWindow`+`usedPct`；`Limit.Valid()` 负责规范化。`More` 与第一条同时生效，“每条都必须有余量”。
- `Identity` 是认证后的运行时视图：`Models` 已合并成 `HeldModels(k.Models, k.Accounts)`，并携带 `Aliases`、`Accounts`、`MCP`、`Quotas`、`ReadOnly`、`Browser`、`Admin`、`Memory`、`Library`、`Kinds`、`Expires`、`Issuer`、`Issues`、`MaxConcurrency`、`NoQueue`、`MaxSessions`、`ServiceTier`、`Redact`、`Routing`、`Spent` 等。子 key（`Issuer`）受父 key 限额与并发约束，不能越权。
- `key_models.go` 的 `modelAllowed` / `groupAllowed` / `membersAllowed` / `accountHolds` / `keyList` 在模型列表、chat、Responses、Messages、Gemini、embeddings、images、videos、decision、MCP 等入口反复做同一套判断，并有专门测试约束“每个新路由都要接上这套检查”。

这套设计可提炼成三个 UX 原则：

1. **权限用“可点击的即时状态”显示，不用隐藏配置页**：每枚 badge 既是当前状态说明，也是修改入口；用户不必猜“这把 key 到底能不能用某模型”。
2. **危险操作都有显式确认/结果语义**：轮换、删除、接管进程等都有确认或失败说明；copy secret 每次从服务端取，不把明文散落在本地 state。
3. **“额度使用”与“请求统计”在 key 行直接可见**：`used/usedAll/spend` 让用户能直接判断某 key 是否撞到 429，而不必跳去另一个日志页。

### 2.5 Recent calls：页面到底能诊断什么，不能诊断什么

`renderActivity()` 读取 `providers.gateway.calls`，最多展示 `recentMost = 40` 条（`internal/gateway/gateway.go` 的 `recentMost` / `keepRecent`）。每条 call 行（`.call-item`）展示：

- 展开箭头、时间（时:分:秒）；
- `Agent`（来自客户端/User-Agent 识别，失败时 `—`）；
- `Model`；
- 协议方向 `c.from → c.to`（如 Chat → Anthropic；同协议只显示一个）；
- 若 `c.masked` 有数量/警告/未知项，显示 `maskedBadge()`；
- 状态与耗时：若 `c.error` 非空，显示 `status + error`（若被用户 cap 拦截，显示 `capHeldSaid()` 生成的简短解释）；否则显示 `status · 总耗时`，有 TTFT 时追加 `TTFT ...`；
- 若 `c.canceled`，行使用 `gone` 样式，不当作失败；
- 点击后按需请求 `GET /api/gateway/call?id=`，展开：

  - **Request Body / Response Body**：`callBodyPanel()`。如果 body 是 SSE，`sseBodyPanel()` 解析事件，提供 `Reply` / `Events` / `Raw` 三视图；Reply 会把多协议事件归一成统一结构（`sseReply()`），Events 用可折叠 JSON 树 `jsonTree()`/`jtNode()` 渲染，超长流每页 200 个事件（`SSE_PAGE = 200`），可继续加载；Raw 展示原文；每个面板显示是否被截断（request/response 均为前 256KB）并可复制；
  - **Headers**：`wireHeadersView(body.headers, ...)` 展示脱敏后的客户端入站头、每一跳上游请求/响应头；`GET /api/gateway/call` 返回 `{requestBody, responseBody, requestTruncated, responseTruncated, headers}`；
  - **隐藏正文**：若设置开启 `Show request content` 关闭，接口返回 `{hidden:true}`，页面只提示“magpie keeps none of what requests said”或指向 Privacy & Security 设置。

从“请求为什么这样走”看，Gateway 页 Recent calls 能回答：

- 请求有没有到网关、被哪个客户端发出、用了哪个模型名；
- 协议是否被翻译（`from → to`）；
- 返回状态、错误文本、是否被用户自己设置的账号 cap 拦截、是否被 agent 取消；
- 总耗时/TTFT 是否异常；
- 原始请求/响应/上游 header 长什么样；
- 请求是否被脱敏，以及哪些类型的敏感内容被替换（`pluginMeta.masking` 由 Usage 页呈现，Gateway 页只显示摘要 badge）。

它**不能单独回答**：

- 为什么在多个 provider/account/group 成员中选中了当前这一个（候选顺序、权重、余额百分比、冷却时间、规则命中、亲和保持等）；
- 为什么先试了 A 又切到 B、每个失败候选的具体失败原因；
- 哪一个路由组规则/classifier 命中；
- 请求用途（`Kind`）、会话归并后的上下文压力、token/cost 明细。

这些答案在 magpie 的其他页面：

- **Routing 页**：`materials/magpie/internal/gui/assets/plugins/routing/client.js` 的 `firstWhy()` 解释“为什么是它先”，`behindWhy()` / `leftWhy()` 解释被排在后面或提前排除的原因，`ruleWhy()` / `classWhy()` 解释规则和分类器，`affWhy()` 解释会话亲和/账本；数据来自 `/api/gateway/trace`（实时 60 条 trace，`traceKeep = 60`）、`/api/gateway/route`（按 id）与 `/api/gateway/history`（按天历史文件）。`internal/gateway/trace.go` 的 `Route`/`Weighed` 保存了每个候选的额度使用、续期时间、近期 tokens、延迟、价格、上下文窗口、rest/冷却、pinned、held/capped、规则命中、tries 状态/错误/rest 等；`Order` 数组顺序本身表达“第一候选”，`Tries` 表达实际尝试过程。
- **Usage 页的请求详情**：通过 `route` 链接跳回 Routing，或在详情中直接展示端到端指标、来源、缓存、成本、content 与 prompt context。`GET /api/gateway/call?route=` 让 Routing 页也能打开同一份请求/响应正文。
- **网关响应头/API**：本机调用方会收到 `X-Magpie-Provider`、`X-Magpie-Model`；另一个 magpie 可收到 `X-Magpie-Route`；`GET /v1/magpie/route?session=...` 或 `?id=...` 给 agent UI 返回单条 `SessionRoute`（asked、group、routing、rule、nested、tries 等摘要）。但对外部共享 key 或远端普通调用，`routingUntold` 会移除这些头；这体现了 magpie 对“多租户信息泄露”的谨慎。

> **结论定位**：Gateway 页是“接入与观测入口”，Recent calls 是“请求检查器”；真正的“决策解释中心”是 Routing 页。两者通过 Route ID 与相同的 Call/Trace 数据源衔接，而不是把所有解释硬塞进 Recent calls 行里。

### 2.6 网关请求后端链路：认证、授权、限流、并发与失败切换

`internal/gateway/gateway.go` 的 `Server.Handler()` 给出完整中间件骨架：

```go
socketEntry(s.dumpFirst(retryCapped(s.counted(headerLogged(holdCatalog(
  corsGuard(callerGuard(routingUntold(
    readOnlyGuard(mux, keySurfaceGuard(mux, withCaller(
      keptBodyRequests(keyLimited(remoteHeld(agentHeld(
        s.keySessions(mux, s.keySlots(mux, mux))
      )))
    )))
  ))))
))))
```

可以按请求经过的顺序理解：

1. **入口与观测**：`socketEntry` 接 WebSocket/HTTP，`dumpFirst`、`retryCapped`、`counted`、`headerLogged`、`holdCatalog` 负责调试 clock、重试计数、并发统一计数、请求日志和流式持有。
2. **CORS 与认证**：`corsGuard` 只允许本机/明确列出的 Origin（有 key 约束），`callerGuard` 从 `Authorization: Bearer` / `x-api-key` / `x-goog-api-key` / 查询参数等识别 gateway key，调用 `access.Authenticate`/`access.Caller`；无 key 的 loopback 请求可作为本机调用，但受 settings `Require key on this computer` 影响。
3. **信息脱敏**：`routingUntold` 根据调用方类别剥离 provider/model/route/resets 与上游组织账户头。
4. **只读/路由面限制**：`readOnlyGuard` 拒绝只读 key 访问模型、MCP、管理写接口；`keySurfaceGuard` 把浏览器扩展 key 限制在浏览器扩展面；`withCaller` 将 `access.Identity` 放入 context。
5. **请求体与密钥命中**：`keptBodyRequests` 保留需要用于会话/正文捕获的 body；`keyLimited` 在进入具体协议 handler 前检查 key 的 token/费用/账号窗口限额，`reserveFor` 通过 `gwbudget.Limiting(who)` 预留/结算，超限返回 429 + `Retry-After` + `X-Magpie-Limit-Reset`（部分模型限额不写这个头，避免远端整个 key 被休）；拒绝时直接写一条 `Rejected:true` 的 `usage.Record`，`ErrType` 为 `gateway_key_limit`。
6. **远端/agent 绑定**：`remoteHeld` 处理远端 magpie 带来的持有信息，`agentHeld` 限制 agent 只能使用指定账号/模型。
7. **会话与并发**：`keySessions` 用 `session_cap.go` 的 `sessionSet` 统计每 key 活跃会话（`MaxSessions`，空闲 30 分钟后释放），`keySlots` 用 `key_slots.go` 的 `keyHold` 为需要槽位的路由获取 `MaxConcurrency` 槽位；无队列时立刻 429，有队列时按先到先服务等待并写入 `Try.Queued`。
8. **具体协议与路由**：`mux` 注册 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/{call...}`、`/v1/models`、`/v1/systemone`、`/v1/images/*`、`/v1/embeddings` 等；`serve()` 解析模型、路由组、分类器、规则、亲和和候选计划，构造 `Route` trace 并执行 tries。

路由/失败切换的细节（`internal/gateway/routing.go`、`trace.go`、`member.go`、`key_models.go`）：

- 请求 model 可解析为：具体 `provider/model`、路由组 `group/<id>`、自动发现组 `auto/<model>`、裸模型名、key alias、远程 magpie 模型。`keyRouted` 决定 key 自己的 routing 是否覆盖所在 group 的 routing（Manual 组固定选择不受 key 覆盖）。
- 候选（`Weighed`）会经过额度、余额、价格、上下文窗口、冷却/rest、pinned、affinity、规则、分类器、权重/轮转/速度/成本等排序；`trace.Route` 保存 `Order` / `Left` / `Tries` / `Affinity` / `Rule` / `Nested` / `Moved` / `Prompt` / `Masked` / `CapHeld` / `Fail` 等字段。
- 上游失败时：在客户端响应头尚未发出前，可以尝试下一个成员/账号/key；失败成员写入 `rest`（含 `by/why/status/error/failures/backoff` 等），下个请求会跳过或排在后面；会话亲和会尽量把同一会话保持在同一账号/缓存上，但可按 `Stays` / 失败断开。
- 响应头 `X-Magpie-Provider`/`X-Magpie-Model` 由 `member.go` 的 `noteMember()` 记录；`memberWriter` 可在 JSON/SSE 响应体里把 vendor model 名改写成请求名/member id，避免 agent 看到别名/组后误报模型。
- `/v1/magpie/route-events` 的 `routeActivity` 只暴露有限的阶段事件（started/attempt/responding/attempt_done/done/dropped），不暴露账号/key 指纹；这是给外部屏幕/仪表盘消费的“轻量实时轨迹”。

---

## 三、magpie「会话（Sessions）」页、Usage 页与请求分析链路

### 3.1 Sessions 页：列表、目录树、过滤与来源

入口在 `internal/gui/assets/plugins/sessions/client.js` 的 `magpie.plugin("sessions", ...)`；页面不是平铺表格，而是“agent 标签 + 目录树 + 会话行 + 详情/对话 sheet”的结构。后端 GUI handler 分成三组：`internal/gui/sessions.go` 的 `sessionRoutes` 注册 `GET /api/sessions`、`/stats`、`/overview`、`/progress`、`/one`、`/transcript`、`/markdown` 以及 `POST /export`、`/terminal`、`/carry` 等；`internal/gui/sessions_manage.go` 的 `sessionManageRoutes` 先挂 `sessionReadsRoutes(mux)`，再注册 `GET /api/speeds`、`/api/sessions/manage`、`/search`、`/said` 与 `POST /api/sessions/recording`、`/delete`、`/codex-provider`、`/restore`、`/purge` 等管理接口；`internal/gui/sessions_reads.go` 的 `sessionReadsRoutes` 注册 `GET/POST /api/sessions/reads`。这些文件同样共享 `sessions` 包的 `ExternalSession` / `Managed` / `Transcript` 结构，避免前端另造口径。

顶部 `head()`（约 752 行）包括：

- `.sm-agents`：每个 agent 一个 tab，带图标、名称、`AgentCount.Count`；窄屏时可用 `openProtoMenu` 切为 `.sm-agent-pick` 下拉。agent 选择存 `localStorage["magpie.sessionsAgent"]`。
- `.sess-filter`：搜索框，输入/组合输入 200ms/100ms 去抖，支持 `Enter`/`Escape`；旁边 `.sm-find-opts` 切换 `Only what I typed`（`ownWords`，存 `localStorage["magpie.sessionsOwnWords"]`）。
- `.sm-select`：当当前 agent 可删除且存在 `deletable` 行时显示，进入批量选择。
- `.sm-trash-btn`：回收站入口，带条数。
- `.sm-toset`：按状态跳到设置中的隐私/保留/终端设置。

主体 `body()`/`folder()`/`item()`：

- `groupOf(s)`：`DRAFTS`（ZCode `.zcode/workspace`、Codex `Documents/Codex/YYYY-MM-DD` 或临时目录）→ `GW`（网关会话、无 cwd）→ 空（No folder）；普通目录按 `cwd` 分组。`folderTree()` 合并共享父路径，避免 `X/Y/1` 与 `X/Y/2` 成为平级顶层。
- 文件夹行 `.sm-folder`：`aria-expanded`、箭头、name/path、最新会话标题 `.sm-latest`、最新活动时间 `.sm-when`、会话数、可选文件夹菜单（例如 Claude Code Relocate project / Delete all sessions）。
- 列表分页绘制：`SM_PAGE = 100`，目录和会话行都按 100 条分页显示，`moreRow()` / `moreFolders()` 负责“Show N more”；不是虚拟滚动，代码注释提到 1000 行会生成约 17,000 个元素导致卡顿，所以主动分页。
- 服务端读取：`SM_LOAD = 500`，`load()` 首次取当前 agent 最新 500 条；`older()` / `olderNear()` 在滚动接近底部时追加下一页或 `all` 全量；搜索时走 `askAll()` 全量检索。
- 行 `item(s)`（约 1541 行）显示：
  - 标题（`s.title || "(no prompt)"`）、来源 icon、WSL badge；
  - 副标题：`ago(s.last)`、模型列表、消息数、大小（网关 `s.size > 0` 时为 `{size} recorded`，原生是 `fmtBytes(s.size)`）、短 id、`s.via` 的 tooltip；
  - 右侧 `sessSpent(s)`：token 数、`{in} in · {out} out · cached` 小字、cost（未定价显示 `—`）；
  - `speedCell(s)`：来自 `/api/speeds` 的实时/均速曲线；
  - 操作：Resume 命令复制、终端打开（桌面端）、carry 到另一个 agent、删除/不可删除原因；没有该能力的行用 `.sm-slot` 占位保持列对齐。
- 搜索：
  - 当前 agent 关键词搜索 `GET /api/sessions/search?agent=&q=&only=typed`；
  - 跨 agent 搜索 `GET /api/sessions/said?q=&not=&limit=20&only=typed`，使用 FTS5 `said-v3.db` 索引，前后端都过滤 system prompt、历史重放、工具输出和 agent 侧调用（`internal/sessions/search_typed.go` 的 `typedPart()` / `gatewayTyped()`）；
  - 每个匹配行用 `<mark>` 标出命中片段（`hitLine()`），点击进入对话 sheet 并定位；
  - 列表页本地还会按标题、cwd、id、模型名做包含筛选（`shown()`）。
- 详情展开 `details(s)`：
  - 时间范围、WSL、Folder、Session ID（复制）；
  - Resume 命令/carry 菜单；
  - `sessUsageDetail()`（在 `usage/page.js` 约 5275 行）：`Whole` 总额及 Main agent/Subagent 拆分行、按模型 token/cache/cost、按 `via` 的 `Routed: provider/model · effort · calls · tokens [credits]`、`Context` 行（异步调用 `/api/context/session` 并用 `ctxSpark` 绘制请求级上下文曲线）；
  - 文件路径（多文件显示 `+N more`）、`Show conversation` / `Export Markdown`；
  - 子代理 `subagentsBox()`/`subTree()`：支持会话内 `s.subagents` 与独立成会话的 Codex 子线程（`role:"subagent"` + `parent_session`），折叠行 `{n} branches` / `{n} subagents`，循环父链/超深度（`MAX_DEPTH = 8`）安全回退到顶层。

### 3.2 对话 transcript 与折叠展示

`talkSheet(s, sa, find)`（约 2073 行）打开宽 modal：

- 头部有 agent 图标、标题、turns 计数、Top/Previous turn/Next turn/Bottom 导航；
- `drawTalk()` 请求 `GET /api/sessions/transcript?agent=&id=&sub=&find=`（必要时加上 `after=`）；
- 后端 `TranscriptAt` / `TranscriptAfter` / `GatewayTranscriptAt` 返回 `parts[]`、`cut`、`from`、`source`、`captured`、`turns`、`turnsBefore`、`tail`；上限 `transcriptMax = 400,000` 字符、单 `partMax = 8,000` 字符、单 call 内容 `contentMax = 160,000` 字符（`internal/sessions/transcript.go`、`content.go`）；
- 前端把 parts 分组为 turn：首个 user 消息为 `head`，其后工具/思考/context/assistant 为 `rest`；最后一个 assistant text 作为 `sess-final`，中间步骤放入 `<details class="sess-steps">`，默认折叠，只有首次打开才调用 `fill()` 填充，避免长会话的 thinking/tool 输出一次性塞进 DOM；
- 每个 part 由共享 `ledSaid(p, model)`（`usage/page.js` 约 5314 行）绘制：
  - 头显示角色、工具名、模型；
  - `kind === "thinking"` / `"context"` 默认 `<details class="cx-part fold">`；
  - 超过 700 字符或 9 行用 `.clamp` + `Show full content`/`Collapse content`；
  - 后端截断显示 `.cx-cut`；gateway 尾部截断显示 `Show the rest`（`restButton()` 用 `after=` 继续读）；
  - transcript 来源提示：gateway 为“Recorded gateway traffic only; earlier, expired or uncaptured content may be missing”，原生为“Read from the agent's session file; magpie keeps no copy”；
  - 搜索命中时用 `markFound()` + CSS Custom Highlight API 高亮，`.sess-found` 滚入视野；
  - 原始文本以 `<pre class="cx-t">` 展示，未做 Markdown 渲染；`details()` 的“Export Markdown”才走 `sessions.Markdown` 生成（支持 `only=said` 只导出 user/assistant 文本，排除 thinking/tool/context）。SSE 的 Reply / Events / Raw 三视图只用于 Gateway / Usage 的请求/响应正文面板，不是 Sessions transcript 的渲染方式。

“上下文行”的来源是独立 API `GET /api/context/session?agent=&id=&from=&to=`（`internal/gui/context.go`），缓存 30 秒，用于把每个请求的 prompt token / window 占比画成 sparkline。Context tab 的 `contextOfRecsFor()` 从 `Route.Prompt` 与历史生成 `ctxAgent`/`ctxSession`，默认未知窗口用 `200000`，会忽略 `fill > 1.1` 的异常点；`scoreAgent()` 的分数构成为 cache 35 + lean 25 + pace 20 + reliable 20，标签包括 `cache-friendly`、`lean`、`near-full`、`compacts`、`flaky` 等；compaction 检测为“同会话前一个 prompt >= 20,000 且下一个小于前一个的 60%”。

### 3.3 会话管理与保护边界

- **录制开关**：`recordingCard()` 在 applicable 时显示 `smRecordName` switch，开启前确认正文可能包含私有代码，调用 `POST /api/sessions/recording {on}`；`data.recorded` 时提供 `Delete saved conversations…`（`{clear:true}`），会推进 `gatewayGeneration`，使清空后仍在途的旧请求不能把正文写回（`sessions.SetGatewayRecording`）。
- **保留策略**：`sessions/settings.js` 默认 `gatewayKeepDays = 7`、`gatewayKeepMB = 256`；`-1` 表示永久/不限。`SaveGatewayTurnGeneration` 对每个 turn 做 `gatewayBoundHistory` / `gatewayBound` 裁剪（优先保留用户最后问题）并检查 `gatewayTurnMax = 1MiB`，写入前校验 `gatewayGeneration`，防止清空后旧请求写回；`PruneGatewayConversations` 按天和总字节预算清理过期目录/最旧文件。
- **读取许可**：`consentCard()` / `laterCard()` 首次授权读取各 agent 本地会话文件；`GET/POST /api/sessions/reads` 保存，未授权时仍显示网关 usage 统计但明确说明不读本机会话文件。`sessions.Reads(agent)` 在读取处统一门控。
- **删除/回收站**：
  - `askDelete()` → `POST /api/sessions/delete`；网关会话由 `sessions.DeleteGateway` 移到 `trash/sessions/gateway/<timestamp>-<hash>/` 并写入 `.magpie-trash.json`，同时记入隐藏列表；最近 1 分钟仍有活动的会话拒绝删除（`ActiveWindow`）；Usage ledger 不删，花费仍在；
  - 原生可删会话走 `sessions.DeleteSeen`；部分 agent 是“永久删除型”通过 CLI 删；只读/Cursor 等给出不可删原因；不可删除 agent 可 `Forget`；
  - `POST /api/sessions/restore`、`POST /api/sessions/purge` 与 `trash()` 负责恢复/彻底删除；页面明确提示“网关正文在回收站里仍按保留策略过期”。
- **空态/加载**：`failed` 显示 `.empty-state`；首次无数据用四行 `.skeleton.sk-line`；无 agent/无匹配/正在搜索分别提示；`fillSoon()` 每 1.5 秒补读 `pending` 行，避免文件扫描未完成时长期不完整。

### 3.4 Usage 页：Overview、Requests、Sessions、Context

页面骨架在 `internal/gui/assets/plugins/usage/client.js`，由 `page.js` 驱动；`USAGE_TABS` 为 `Overview`、`Requests`、`Sessions`、`Context`。后端方面，`internal/gui/usage.go` 的 `usageRoutes` 注册 `/api/usage`、`/api/usage/requests`、`/api/usage/requests/content`、`/api/usage/requests.csv`、`POST /api/usage/requests/export`、`/api/usage/heatmap`、`/api/usage/recap`、`/api/usage/traffic`、`/api/usage/quotas`、`/api/usage/mcp`、`/api/usage/clear` 等；Sessions/Context 则复用前述 `internal/gui/sessions.go` 与 `internal/gui/context.go` 的接口。

#### Overview

`loadUsage()` 读取 `GET /api/usage?period=&via=all&tz=`（`via=all` 包含本地 agent session 的 direct calls，默认通过 `via=through` 只看网关）；`renderUsage()` 约 1332 行负责：

- 周期：今天、过去 24 小时、7 天、30 天、全部，支持自定义昨天/月/上月/90 天/last:Nh/任意日期区间，带浏览器时区 `tz`；
- 成本头：`fmtCost` + 未定价模型数量提示（可直达 `setModelPrice()`）；
- 4 个 KPI：总 tokens（可切换是否包含 cache；tooltip 展开 in/out/cache）、cache read + hit rate + cache write、reasoning（标注 `inside output`）、calls（credited/errors/retried/canceled/unpriced 说明）；
- 趋势图 `#chart`：按 `u.bucket`（hour/day/week）绘制，tooltip 显示 token/calls/cost；
- 排行榜：Agents、Models、Accounts、Gateway keys；Agents 支持“Count as agent…”/“Count on its own”/隐藏/恢复，隐藏只影响列表不影响总量；Models 行支持设置价格/清空用量；
- 配额卡 `#subscriptionUsage` 来自 `/api/usage/quotas`，可刷新、隐藏、切换周期趋势；
- “清空用量” `POST /api/usage/clear`，写 cleared mark，不重写原始日志；后续预算/额度仍能反映实际额度；
- 自动刷新：`USAGE_EVERY` 支持 Off/5s/…/30m，默认 5s；只在页面可见、无 open popover 时刷新，且 `refreshUsage()` 串行化；Sessions tab 至少 15s 一次，Requests tab 只有第一页自动刷新。

#### Requests（真正的请求明细 Ledger）

`request` 查询参数集中在 `ledParams()`（约 2786 行）：

```
period, tz, day, agent, purpose, provider, account, computer,
callerKey, via, route, failed, retried, model/q, offset, limit
```

`GET /api/usage/requests` 返回 `Ledger`（`rows[]`、`totals`、`series`、`by`、`agents`、`providers`、`purposes`、`accounts`、`speeds`、`tools` 等）；每页 `LED_PAGE = 100`，表格列为：

`Time`、`Agent`、`Requested`、`Provider · account`、`Sent`、`Served`、`Effort`、`In`、`Out`、`Cache write`、`Cache read`、`Cache hit rate`、`Cost`、`TTFT`、`Duration`、`Speed`、`Status`。

关键交互：

- 顶部 KPI `renderLedgerDash()`（约 3783 行）：Tokens、Requests、failed/succeeded、retried/canceled、Up/Down 字节、图片节省字节、cost、cache hit rate、Output speed + TTFT、实时流量 `GET /api/usage/traffic`（每秒轮询）、速度表、MCP tools 表、upstream bytes 分解、趋势图与 53 周热力图；
- 列语义：
  - `Sent` 是实际发往上游的模型名（含 `wire` 别名/改写），`Served` 是响应实际回报模型（不同会 `.swap`，经它路由会 `.routed`，缺失显示 `—`）；
  - `In` 默认显示拆出 cache 后的输入（或整段 prompt split，取决于设置 `inUncached`）；`Out` 的 tooltip 说明 reasoning 在 output 内；
  - `Cache write` 可显示 1h TTL 拆分；cache hit rate 由 `ledCacheHit()` 计算，`cache_unknown` 时为空；
  - `Cost` 显示 `fmtCost`/credits，无价显示 `—` 并提示；
  - `TTFT`、`Duration`、`Speed` 对失败/取消/无首 token 显示明确 dash 与 `ledNoSpeed_()` 原因；
  - `Status` 显示 HTTP status、取消/转交（handed on）、tries 次数、错误摘要；
- 点击行打开 `#ledReqPane` 详情（`ledDetail()` 约 3123 行），字段包括：
  - Time、Agent（未知 caller 可改名/改图标）、Source IP、Requested、Provider、Account、Sent、Served、Effort、Service tier、Status/Error/Error type/Upstream said、Duration、Routing link、Computer、Client、Cache hit rate、Tokens（in/out/cache read/create）、Cost、Credits、Speed、Sent upstream、Made of（system/tools/images 分解）、Received、Saved by image files、Request ID、Endpoint、Protocol（含 WebSocket）、Upstream stop reason、Upstream provider、Session ID、Called for（`kindName(r.kind)`）、Set in（own ask link）、First token、内部拆解 `In magpie`（Own/Retried/Queued/Masking）、Classifier、Tries that failed first、Waiting for a slot、Connecting and sending、Vendor's first token、Reasoning tokens、Recorded provider ID、Session account、Login method、API price reference、Request archive、Data source；
  - “Request content”：点击后调用 `GET /api/usage/requests/content`，从 agent 会话文件或归档找 input/output，使用 `ledSaid()` 绘制；
  - 归档开启时 `archivePanel()` 可展示 headers/body；
  - “Routing” 链接跳到对应 Routing trace（按 route id）；
- 筛选器支持多选（`\n` 分隔）、purpose 下拉（来自 `purposeOptions(l.purposes)`）、route filter、failed/retried、`via=all/through/direct/reported`；其中 `all` 是不过滤，`through/direct/reported` 为 Requests 的 via 子筛选项。
- 导出：web 下 `GET /api/usage/requests.csv`，桌面端 `POST /api/usage/requests/export` 导出全部页并避免覆盖；用户端 `GET /api/user/usage-logs/export` 最大 5 万行。

#### Usage › Sessions 与 Context

Usage 的 Sessions tab 是**统计分析**而非管理：

- 读取 `GET /api/sessions`、`/api/sessions/stats?days=`、`/api/sessions/overview?days=&agent=&model=&cwd=`、`/api/sessions/progress`（索引动画）；
- 6 个 KPI：会话数+median/p90、总 token（可含 cache）、成本、cache read+hit rate、active 时间（有 model 过滤时不可用）、projects 数；
- 活动图：≤100 天按日柱状图，101–371 天日历热力图，>371 天按周聚合；可切换 tokens/output/messages/sessions/cost/active；
- 卡片：Projects、Models、By hour（7×24 active 分布）、Top sessions（点开 `/api/sessions/one`）、Session shape（messages/minutes/tool calls per prompt 分桶）、Tool use（按工具种类/周堆叠）、Top skills；
- 列表分页 200，`sessionItem()` 点击优先调用独立 Sessions 插件的 `reveal` 跳转；插件关闭时原地展开 `sessionDetail()`，复用 `sessUsageDetail()` 与 context sparkline。

Context tab：`GET /api/context?days=1|7|30`，展示 agent/session 上下文使用、缓存、基线、增长、窗口、prompt parts、评分与标签，以及会话逐请求 sparkline；全局列表最多 80 个 session、每个 session 在全局列表保留最近 160 点；单会话详情（`?only=`）最多 1000 点。

### 3.5 调用用途（Purpose）与分类边界

用途定义在 `materials/magpie/internal/usage/purpose.go`，前端目录由 `routing/purposes.js` 生成。`PurposeOf(kind)` 规则：空 Kind → `unmarked`；已知 Kind → `kind:<canonical>`；未知非空 Kind → `kind:<raw>`。完整词表（按语义分组）：

- Approval check/guardian、Review、Group review；
- Compaction、Memory、Title、Description、Summary（线程摘要，非 AgentSummary）、Commit & PR text、Prediction、Subagent/collab_spawn、Luna Reserve、Suggestions；
- Web search、Read a page、Image description、Routing classifier、Translation、Group drafting；
- Connection check、Test、Detect APIs、Model list、MCP tool、Cache keep-alive、Advisor；
- Progress summary（`agent_summary`/`agent_summary_inferred`）、Auto mode check（`auto_mode_check`/`auto_mode_check_inferred`）；
- Unmarked（空 Kind）。

判定优先级（`internal/gateway/session_parent.go`、`codex_backend.go`、`gateway.go` 与 `internal/gateway/observe.go` 的 `inferredKind()`）：

1. `requestSessionMetadata()` 读 body 的 `client_metadata` 或 `x-codex-turn-metadata`，取 `turn_id/thread_id/thread_source/parent_thread_id/...`；
2. `requestCallKind()`：若 `X-Openai-Subagent` / `X-Openai-Memgen-Request` 存在走 `callKind`；否则 `thread_source` 非空且不是 `user`/`subagent` 时直接作为 Kind；
3. `callKind()` 顺序：`X-Openai-Subagent` → `X-Openai-Memgen-Request`（`memgen`）→ `x-codex-turn-metadata.thread_source` → DSH `x-deepseek-harness-compact` → 特定 User-Agent（SearchAgent=`web_search`、VisionAgent=`vision`、RouterAgent=`routing`、AdvisorAgent=`advisor`、ReviewAgent=`group_review`、TranslateAgent=`translate`、GroupDraftAgent=`group_draft`）→ `X-Openai-Codex-Luna-Reserve` → 空（普通用户轮）；
4. 请求进入 `serve()` 后，空 Kind 且 `factsOf(...).compact` / `unaryCompact(r)` → `compact`；仍为空则 `inferredKind()` 识别 Claude Code 的 auto-mode / AgentSummary；桌面探活 `desktopProbe` → `connection_check`；
5. Conversation 录制层另有 `conversationKind()`，额外把子代理会话标记为 `subagent`（部分用于“只搜用户输入”过滤），不是 usage 的 purpose。

注意区分：

- **usage purpose** 是“这条用量属于什么工作”（压缩、标题、子代理、MCP…）；
- **`request_type`** 在 magpie 的 `usage.Extra` 中只有 `stream`/`sync`，不是用途；
- **路由 `classifier`/`Intent`**（`provider.Rule.Intent`、`gateway/classify.go`）是“用户消息更难/更易/图片等意图”，用于决定路由组选哪个成员；分类器自身的调用会以 `Agent:"magpie"`、`Kind:"routing"`/`group_review` 记入 usage；
- **代码没有 `heartbeat` usage purpose**；SSE/route-events 的 heartbeat 是保活事件，usage 里最接近的是 `cache_keepalive`。

### 3.6 指标口径：token、成本、缓存、延迟、速度与上下文

| 指标 | 精确口径与实现 |
|---|---|
| Input / Output | `usage.Record.Input` 是不含 cache read/write 的输入；`Output` 是模型总输出且**包含** reasoning tokens；`Reasoning` 只是输出中的 reasoning 部分，UI 标注 `inside output`，不可再叠加 |
| Cache | `CacheRead` 为读缓存 token；`CacheWrite` 为写缓存总量（含 5m/1h TTL），`CacheWrite1h` 是其中 1h 部分；`CacheUnknown` 表示 vendor 不报告缓存能力（例如只报 credits），此时 hit rate 分母排除该 prompt |
| Cache hit rate | `cache_read / (input + cache_read + cache_write - cache_unknown)`；分母 ≤ 0 或无缓存信息时为 null/false |
| 价格与成本 | `Record.CostAt` / `ledger.go` 顺序：记录自带 `OwnCost` → provider rename 兼容 → 用户显式 model/provider 价格（0 价有效）→ 实际 `Served` 模型价 → provider key/API 特定价 → 原模型→served 回退 → session 文件声明的 provider `SessionProvider` → Kimi Code membership → Agy 本地调整 → service tier → 长上下文档位（按 input+cache 总量）→ 峰时倍率（DeepSeek/Ollama 等 `PeakFactor=2`）→ 1h cache 写通常 2× input；公式在 `catalog.Price.CostSplit` |
| 失败/取消/重试计费 | `IsRejected()` 的本地拒绝行不计总额；`HandedOn` 的失败 try 请求数直接跳过，但其已产生的 token/cost 仍计入；最终行 `Tries > 1` 计 `Retried++`；取消（499 + `agent_canceled`）计 `Canceled` 不计 Failed；只有 cache token、无 input/output 且无 OwnCost 的行不是 billable；`TriedOnly` 无 token 行不计 Calls/token/cost |
| TTFT / 总时长 | `Millis` 从请求开始到回复结束；`TTFT` 到首个内容（text、reasoning、tool call 开始），由 `firstToken` 解析 SSE/JSON；`FirstText` 到第一段可见文本；`FirstReasoning` 到首个 reasoning 信号（不可见时按 `reasonedFrom()` 回退到发往上游时刻）；`Flow` 为内容 10%→90% 时间外推 |
| 时间拆解 | `Sent` = 请求开始到最终 attempt 请求 body 写完；`Own` = magpie 自有处理；`Masking` = Own 中脱敏耗时；`Retried` = 之前失败 try 与等待；`Queued` = 等 key/account 槽位或并发/ RPM；剩余为连接与发送；`Token in flight` 可从 `Try` 与 `usage.Record` 读取 |
| 速度 | `Decode`/`DecodeWindow` 要求 `TTFT>0`、`w=ms-start >= MinDecodeMs(100)`、`out*1000 <= MaxDecodeSpeed(10000)*w`；排除 burst（`flow*4 < tail`）、短窗口、reasoning 后 answer 异常快（`ThinkPace=20`）；`Totals.Rate` 用 2% TPS 直方图中位数；`Floor()` 给只有总量无首 token 的原生记录下界；`speedRank` 排除 rejected/canceled，要求 `Output>=MinRankTokens(100)` 才进中位数 |
| 上下文窗口 | `windowOf()` 顺序：用户 provider model `Contexts[model]` → provider catalog 的 `Entry.Context` → `settings.CappedOwn(p.ContextOf(model))` → 默认；Context tab 未知窗口默认 `200000`；`calibrate(counted, window)` 用上游 `Input+CacheRead+CacheWrite` 校准 prompt 估算，必要时补 `PartUpstream` |
| 上下文压力 | Sessions 列表行本身不显示压力百分比；Sessions/Usage 的会话详情在存在 `s.via` 时异步请求 `/api/context/session`，用 `ctxSpark` 画逐请求曲线并显示最大 prompt 占窗口比例 `fill = peak/window`：`context.js` 的 `ctxHealth` 以 75%/90% 分 Healthy / Filling up / Near full；Context tab 的 `PeakFill >= 0.85` 才打 `near-full` 标签；`fill` 计算会忽略 `tokens/window > 1.1` 的异常点，未知窗口用 `defaultWindow = 200000` |
| active 时间 | 原生会话相邻记录间隔 < `idleGap=5min` 才计入后一条所在日期/小时；子代理不累计 active；`Rollup.Active` 在 model 过滤时为 -1；`Stats.Day.Active.Seconds = ms/1000` |

### 3.7 从一次网关请求到 Sessions / Usage / Context 投影

一次请求的完整链路：

1. **入口与捕获**：`Server.Handler()` 进入协议 handler；`recordConversation()`（`internal/gateway/conversations.go`）在 `GatewayConversations=true` 且能确定 session 时，保留截断/精简后的输入（`conversationBodyMax = 8MiB`）并包装 response writer，把完整响应写入临时 spool；普通 `captureResponseWriter` 保存前 256KB 用于最新调用/归档，并扫描工具调用、估算 live bytes。
2. **请求识别与路由**：`requestSessionMetadata()`、`sessionOf()`、`requestCallKind()` 确定会话 id 与 Kind；`keyModels` / `keyRouted` / `rules` / `classify` / `affinity` 选出候选、规则、effort、tier；`trace.beginFor()` 创建 `Route`，记录 `Order/Left/Tries/Rule/Affinity/Prompt`，实时更新 `routeActivity` 与 `Route.Prompt`。
3. **失败切换与尝试**：每次 `forwardOnce()`/协议翻译会建立 `firstToken` 流解析器和 `upBytes`；失败的已发往上游 try 以 `HandedOn:true` 的 `usage.Record` 写入（如已产生 token），最终成功或最终失败再写最终 `Record`（`Tries > 1`）。`trace.Try` 受累、冷却策略影响，`rest` 影响后续请求排序。
4. **正文落盘**：请求结束时 `recordConversation` 做 `redact.ScrubJSON()` 去敏，`conversationParts()` 把 system/tools/input/tool_use/tool_result/image/context 转成 parts，`conversationKind()` 标注用途；`SaveGatewayTurnGeneration()` 按 generation 校验写入 `gateway-conversations/YYYY-MM-DD/<sha256(agent,id)>/turns.jsonl`，单 turn 1MiB、全量按 `GatewayKeepBytes` 裁剪。
5. **用量落盘**：`appendUsageWith()`（`internal/gateway/lan.go`）补齐 CallerKey/Issuer/Local/ClientIP/Session/purpose 等字段，`usage.AppendWith()`（`internal/usage/extra.go`）把 Record + `Extra{usage_unknown, asked_effort, upstream_status, request_type}` 追加到 `usage.jsonl`；`observeLedger()`（`internal/usage/observe.go`）通知已注册 Observer，`codexUsedNew()` / `spentNew()` 更新预算/额度/Codex used；`log_index.go` 按 512 行压缩成不可变 rowChunk，`log_rotate.go` 在 32MiB 轮转压缩到 `usage-archive/`。
6. **投影到 Sessions**：
   - `/api/sessions` 读原生会话列表与 `usage.ListedGateway`，`MergeExternal` 按 `Agent+ID` 与 `GatewayKeys` 去重，原生优先；`/api/sessions/manage` 同一逻辑给管理页，并按页填充 gateway 行标题/大小/`via`；
   - `/api/sessions/transcript` 对原生走 `TranscriptAt/After`，对网关走 `GatewayTranscriptAt/After`，后者会去重重放的历史前缀和相同 system context；
   - `/api/sessions/stats` / `/api/sessions/overview` 通过 `StatsAndNativeAll()` 按天聚合并由 `MergeExternalStats()` 合并网关统计；`statsMemo` 10 秒刷新、2 分钟空闲释放；响应通过 `writeJSONRows`/`writeJSONSame` 做 Tag/行差量。
   - `/api/context`、`/api/context/session` 读取 Routing history + live `gw.Trace()` 的 `Route.Prompt`，生成上下文曲线。
7. **投影到 Usage**：
   - `/api/usage` → `usageapi.PageAllIn` 合并本地 session direct calls，`usage.SummarizeTopIn` 两遍扫描，`summaryPrefix` 增量折叠，`pageSummary` 2 秒缓存；
   - `/api/usage/requests` → `usageapi.LedgerPageContext` → `usage.QueryPageContext`，读取并合并 log blocks 与 session files，`pairRows()` 配对重放避免 gateway 与本地 direct calls 重复计数，计算过滤/图表/分页/速度/tool/upstream/heat；
   - `/api/usage/requests/content` 按需从 session 文件/归档读正文，不在 usage 日志落大 body；
   - `/api/usage/heatmap` 53 周、`/api/usage/recap` 年度汇总，均复用 request page 缓存与 2 秒 heat 缓存；
   - `/v1/magpie/usage/requests` 支持 dependencies-free 的 `cursor`/`stream` feed（`usage-feed.jsonl` 保留 30 天 tombstone），适合远程 magpie/外部看板订阅。
8. **缓存与增量**：
   - `writeJSONSame()` 对响应 body SHA-256 生成 `X-Magpie-Tag`，客户端带 `X-Magpie-Had` 未变时返回 `X-Magpie-Same:1`；
   - `writeJSONRows()` 对长列表按行 hash，带 `X-Magpie-Delta: rows` 只回传新增/复用行；
   - `QueryPage` 限制 `limit<=500`、并发查询 `queryRunning=3`/`queryWaiting=32`，过载返回 503+`Retry-After:1`；`request_disk.go` 的 `requests-v1.bin` 按文件 size/mtime 与源码 hash 复用。
   - `traceKeep=60`、`recentMost=40` 都是内存环，重启即丢；历史 Route 另由 `history.go` 按天持久化。

---

## 四、CrewRouter 现状逐项对照

### 4.1 能力对照表

| 能力项 | CrewRouter 现状 | 代码证据 |
|---|---|---|
| 自身网关对外协议入口 | **已有**。支持 Chat Completions、Messages、Responses、Gemini/Interactions、models，并带 API Key 认证和权限路由。 | `server/routes/mounts.js`、`server/routes/api.js`、`server/routes/gemini.js`、`server/routes/gateway/auth.js`、`public/js/api-key-permissions.json` |
| 客户端接入配置 | **已有**，形式不同。按工具生成并合并配置、支持桌面桥写入与备份；缺少 magpie 那种“所有 API 方言即时 snippet + 地址/key/模型同步选择器”。 | `public/js/app/client-config.js` 的 `generateToolConfig()`、`public/js/client-config.js`、`server/routes/user/keys-signature.js` 的 `GET /api-keys/:id/config`、`public/pages/console.html` 配置弹窗 |
| 独立「网关运行台」页面 | **部分有 / 实际缺失**。管理后台的“网关系统”页面（`admin/gateway-editor.js`）是外部 Magpie 目录接入/同步，不是 CrewRouter 自身网关状态、流量、最近调用页。 | `public/js/admin/gateway-editor.js`、`server/routes/admin/gateways.js`、`server/utils/gateway-adapters/magpie.js`、`server/utils/gateway-sync.js` |
| 密钥生命周期 | **已有**。创建、过期、启停、轮换、删除、复制/明文导出（需 owner + 可解密）、默认网关权限；但无独立“读取 secret 做跨网关迁移”的 caller-key 体系。 | `server/routes/user/keys-core.js`（`POST/DELETE/PUT /api-keys/:id`、`/rotate`）、`server/routes/user/keys-signature.js`、`public/js/app/api-keys-00-oauth-cards.js`、`public/js/app/api-keys-01-tags.js`、`public/js/app/api-keys-02-sort-model-picker.js`、`public/js/app/api-keys-03-options-permissions.js`、`public/js/app/api-keys-04-members.js`、`public/js/app/api-keys-05-inline-rename.js` |
| 协议/路径级权限 | **已有**。权限目录单一事实来源为 `public/js/api-key-permissions.json`，后端 `server/utils/api-key-permissions.js` 做路由正则匹配、`validateGrant()` 做可授予子集校验；`gateway.chat/messages/responses/gemini/models` 按端点/方法划分。 | `server/utils/api-key-permissions.js`、`server/routes/gateway/auth.js`、`public/js/app/api-keys-05-inline-rename.js` |
| 模型级授权/路由 | **已有**。API Key 有 `current_model_id`、有序 `api_key_models` 队列、`api_key_harness_models`、`api_key_request_model_bindings`、`model_route_parameters`；`refreshApiUserModelAuthorization()` 预检未授权模型并拒绝；`resolveModelQueueForRequest()` 按请求名/Harness/默认队列展开。 | `server/routes/gateway/model-queue.js`（`resolveModelQueue`、`refreshApiUserModelAuthorization`、`resolveModelQueueForRequest`）、`server/routes/gateway/model-resolution.js`、`server/routes/gateway/handler-chat.js` |
| 账号/供应商级路由选择 | **部分有**。供应商组支持加权/插件 `provider:select`；缓存亲和由 `affinityKeyForRequest`/proxy pool 等按请求提取；但没有 magpie 那种按账号额度百分比、冷却、价格、延迟、上下文窗口逐 seat 解释的统一模型。 | `server/routes/gateway/providers.js` 的 `getProviderForRequest()`、`server/utils/provider-selector.js`、`server/utils/provider-routing.js`、`server/routes/gateway/key-fallback.js` |
| 限流与并发 | **部分有**。有按 user/team/model 的 RPM/TPM 内存桶（`createModelRateLimitCheck`），有策略引擎的并发/队列 action（`policy/actions.js` 的 `queue` 与 `policy/concurrency.js`）；但主 API Key 没有 magpie 式的每 key 多窗口 token/cost 限额、并发上限、排队/noQueue、活跃会话上限。 | `server/routes/gateway/rate-limit.js`、`server/utils/policy/actions.js`、`server/utils/policy/concurrency.js`、`server/db/migrations/api-keys.js` |
| 重试/故障切换 | **部分有**。模型队列循环、供应商端点回退、key 回退都存在；但重试策略仅对发送前 `ENOTFOUND/EAI_AGAIN/ECONNREFUSED` 等错误默认可重试，单端点 HTTP 错误不重发；且只记最后成功 attempt 的 metrics。 | `server/routes/gateway/handler-chat.js` 的 loop、`server/routes/gateway/key-fallback.js` 的 `runWithEndpointFallback()` / `runWithProviderKeyFallback()`、`server/utils/upstream-retry-policy.js` 的 `canRetryUpstreamError()`、`server/utils/request-metrics.js` |
| 请求决策解释/路由 trace | **缺失（核心）**。没有持久化候选顺序、规则命中、冷却/额度权衡、每个失败 try 的原因与耗时；日志只在 `Logger.warn`/`api_error_records`；请求详情只能看到最终记录。 | `server/routes/gateway/handler-chat.js`、`server/utils/request-metrics.js`、`server/routes/user/usage-logs.js`、`server/routes/admin/usage-logs.js` |
| 最近调用与请求正文检查 | **部分有**。调用日志详情展示 `messages/response`、耗时、限流状态、脱敏、自定义提示词；不是“实时最近调用”列表，也没有网关页式的双向 headers / SSE 事件三视图。 | `public/js/features/usage-logs/index.js` `showUsageDetail()`、`server/routes/user/usage-logs.js` `GET /usage-logs/:id`、`public/pages/console.html` |
| 会话列表聚合 | **已有**。`/api/user/sessions` 按 `plugin_meta->session_identity->logicalSessionKey` 优先、`attribution.sessionId` 回退聚合 `usage_records`，并 UNION `client_events`；当前 `VISIBLE` 已排除 `session_summary/provider_parse/model_trace`、hidden 和 `unknown-v2`；支持 days/source/分页与卡片上的 harness/title/cwd/summary/token/cache/tool/pressure。 | `server/routes/sessions-view/listing.js`、`server/routes/sessions-view/listing-queries.js`、`server/utils/usage-session-sql.js`、`public/js/app/sessions.js` |
| 会话身份提取 | **已有且比旧报告覆盖更广**。已含 OpenCode/Claude Code/DSH/Grok/Hermes/Codex thread/Conversation 等 header，Claude `metadata.user_id` JSON 与 1.x 字符串已在 `parseClaudeUserId()` 支持；identity 存储 `sessionIdSource/confidence/parentSessionKey/subagentId/cwd/project`。 | `server/utils/session-identity.js` 的 `extractRequestIdentity()`、`server/utils/attribution.js` 的 `parseClaudeUserId()` / `extractAttribution()` |
| 会话详情与工具折叠 | **部分有**。详情按 40 条游标加载，消息解析成 text/tool_call/tool_result/thinking/system/lifecycle；连续 ≥3 工具调用合并摘要行，≥2 reasoning 折叠；assistant Markdown 白名单渲染，system/thinking 折叠，图片附件 data URL 展示；支持客户端 hook 事件（session_start/compact/subagent 等），并通过 `ModelIdentity.session()` 展示单次调用的 requested/resolved/response 模型身份。但记录头缺 cost、路由、provider、错误、TTFT、缓存写、purpose；meta 只汇总已加载页。 | `public/js/app/sessions.js` 的 `loadSessionMessages()`、`_renderTimelineRecord()`、`renderTimelineEvent()`、`renderToolSummaryRow()`；`public/js/session-tool-groups.js` 的 `groupToolRuns()`；`public/js/model-identity.js`；`server/routes/sessions-view-data.js` 的 `parseMessagesToEvents()` |
| 会话搜索 | **部分有**。`GET /api/user/sessions/search` 对 response/messages 做 `ILIKE`（最多 20 个会话、每会话最多 3 条预览、days≤7）；不支持“只搜索用户 typed 文本”语义，跨会话 full-text 搜索仍有进一步优化空间。 | `server/routes/sessions-view/search.js`、`server/routes/sessions-view/search-queries.js` |
| 会话 AI 摘要 | **部分有**。支持缓存读取、SSE 流式生成、内联与弹窗、跨页后台任务条、重新生成；但 `session_summaries` 只按 `(user_id, session_key)` upsert，没有版本/失效检测，后续新增消息不会让旧缓存失效；总结使用会话可用 API Key 调内部 LLM，记录提示词里会排除敏感注入。 | `public/js/app/session-summary.js`、`server/routes/sessions-view/summary.js`、`server/routes/sessions-view/summary-records.js`、`server/db/migrations/base.js` 的 `session_summaries` |
| 上下文压力/上下文分析 | **部分有**。会话卡片/筛选使用 `pressureLevel(last_prompt_tokens)`，窗口常量固定 131072（85%/93%），未按模型真实窗口；没有 magpie 的 Context tab（prompt part 拆分、压缩检测、cache/lean/pace 评分）。 | `server/routes/sessions-view-data.js` 的 `PRESSURE_WINDOW_TOKENS` / `pressureLevel()`、`server/routes/sessions-view/listing.js`、`public/js/app/sessions.js` |
| 调用记录/用量明细 | **已有基础，部分字段弱**。用户和管理端 `/usage-logs` 列表/详情/导出、Team 用户/供应商筛选、请求类型/来源筛选、`ModelIdentity` 的 requested/resolved/response 模型身份对比、详情展示 TTFT/上游首字节/生成/TPOT/TPS/E2E、service_tier、rate_limit、masking、customInstructions、message_analysis；缺 magpie 式 wire/served/routed 语义标注、purpose、route 解释、cache write token、reasoning token 数字和每次 fallback 尝试。 | `server/routes/user/usage-logs.js`、`server/routes/admin/usage-logs.js`、`public/js/features/usage-logs/index.js`、`public/js/model-identity.js`、`server/utils/usage-logs-filter.js`、`server/utils/usage-logs-export.js` |
| token/cache/cost 数据源 | **部分有**。`token-normalize.js` 能把 Anthropic 的 cache read/create 与 Gemini tool prompt 归一，计算 `cacheCreationTokens`、`imageTokens`；但 `usage_records` 持久字段以 `cached_tokens` 为主（未看到独立 `cache_write_tokens`/`reasoning_tokens` 列），页面也未展示 reasoning token 数值；`calculateCost` 负责积分/倍率。 | `server/utils/token-normalize.js`、`server/routes/gateway/handler-chat.js` 的 INSERT、`server/db/migrations/usage.js`、`server/routes/gateway/bridge-usage.js` |
| 请求用途/语义分类 | **部分有（存而未显）**。`buildUsagePluginMeta()` 把 `session_identity`、`attribution`、`request_semantics`（primary/compaction/review/subagent/title/plan/heartbeat/retry/other_automation）、`call_purpose`、`masking` 写入 `plugin_meta`；`sessionVisibleFilter()` 排除内部 purpose；但 `request_semantics` 没有出现在会话/调用详情筛选，调用日志的“类型”筛的是 `request_type`（chat/responses/…）而不是用途。 | `server/routes/gateway/providers.js` 的 `buildUsagePluginMeta()`、`server/utils/request-semantics.js` 的 `classifyRequestSemantics()`、`server/utils/usage-session-sql.js` 的 `INTERNAL_CALL_PURPOSES`、`public/js/features/usage-logs/index.js` |
| 客户端 hook 事件 | **已有**，magpie 本机侧靠原生文件扫描/网关录制获得子代理等事件；CrewRouter 另有 `/api/client-events` + `cr hooks install`，把 session_start/compact/subagent/tool_use 等上报并按 logical_session 合并进详情。 | `public/pages/console.html` hooks 段落、`server/routes/client-events.js`、`server/routes/sessions-view/details.js`、`server/routes/sessions-view-data.js` 的 `clientEventToTimeline()` |
| 会话管理（重命名/删除/导出） | **缺失 / 当前只读**。会话页没有删除、隐藏、回收站或导出；服务端也未提供对应 API。 | `public/js/app/sessions.js` 无删除/导出方法；`server/routes/sessions-view.js` 仅挂载 listing/search/details/summary |

### 4.2 关键差异与痛点分析

1. **CrewRouter 的网关主路径“可跑但不可解释”。**
   `handler-chat.js`、`bridge-usage.js`、`handler-messages.js`、`handler-responses.js`、`gemini.js` 都各自实现了“模型队列 → 供应商 → 端点/key 回退”的循环；每个入口都只把最后一个成功 attempt 的 `requestMetrics` 和最终结果写入 `usage_records`。虽然 `api_error_records` 会记录失败错误（且有 `isFinal`），但它不是与某个成功请求关联的 attempt 链，也不含“第 1 个模型 404 → 第 2 个 key 429 → 端点切换成功”的顺序、等待时间和候选排除原因。于是用户看到一条成功记录时，无法解释：为什么没走我更想用的那个模型？为什么这次花了 9 秒（排队/重试/脱敏/连接各占多少）？为什么前一个请求失败后再试就好了？

2. **CrewRouter 的限流/配额是“用户-模型”视角，缺“密钥-资源”视角。**
   目前 `rate-limit.js` 的桶键是 `rpm:${userId}:${upstreamModel}` / `tpm:${userId}:${upstreamModel}`，模型/用户表有 `rate_limit_rpm/tpm`，策略引擎可对请求条件做 `queue`/`throttle`。但 `api_keys` 表有 `permissions`、`expires_at`、`enabled`、`mask_mode`、`swallow_images`、`crewrouter_commands`、`key_group`，没有 `max_concurrency`/`max_sessions`/per-day token 或 cost cap；Key 的额度更多是账户 points/balance 和全局限额。这样难以回答“给某团队的某把自动化 key 定量限流”这种运营需求。magpie 的 `access.Limit` 多窗口 + `keySlots`/`keySessions` 是一个可直接借鉴的模型，但需要按 CrewRouter 的多租户模型做映射（user/team/key）。

3. **CrewRouter 的会话页看起来信息很多，但“分析字段”仍停留在请求级展示的简化版。**
   会话卡片有 request/tool/cache/pressure，详情有 token/cache/latency；但没有 cost（成本在 Usage 才有）、没有路由/模型切换/错误/回退说明、没有 TTFT/缓存写/reasoning、没有“这条记录是否压缩/子代理/标题调用”的用途标签。`_detailStats` 只是把已加载页的 `r.tokens/r.cachedTokens` 累加，`firstTs/lastTs` 也受分页加载顺序影响；模型只取本页第一个 `r.model`，不一定代表全会话。meta bar 也不是全量统计。对排障者来说，“这是不是一个大上下文会话、是否被上一轮 compaction 影响、缓存为什么没命中、最近为什么变慢”仍需要跳去别的页面拼图。

4. **CrewRouter 的上下文压力只有单一常数阈值。**
   `PRESSURE_WINDOW_TOKENS = 131072`，85/93% 分级；它不区分 8K、32K、128K、200K、1M 模型，也不区分 cache read 与未缓存 input。`prompt_tokens` 在不同协议归一化后已包含 cache read（Anthropic 的 prompt = input + cache_read + cache_create；OpenAI prompt 本身含 cached），但固定窗口会让 32K 模型永远不告警、1M 模型过早告警。magpie 的 `windowOf()` + `calibrate()` + `PeakFill` 以及 Context tab 的 prompt parts 拆分，更接近可行动信息。

5. **CrewRouter 的 AI 摘要功能体验不错，但缓存失效策略弱。**
   `session_summaries` 没有任何“摘要覆盖到哪条 record / 摘要版本 / 最后记录更新时间”的列；`GET /summary` 永远返回旧摘要，`POST /summary` 只有用户主动点“生成/重新生成”才覆盖。长会话新聊了几十轮后，卡片仍显示“缓存摘要 · 3 天前”，容易误判。magpie 的 Sessions 界面没有 CrewRouter 这种一键 AI 会话摘要，但它有 `Digest`/`gatewayTyped`/`turnsBefore` 等“内容边界”思想，可以借鉴为摘要水印/过期提示。

6. **CrewRouter 的调用详情已经采集了很多延迟字段，但缺“归因拆分”和“尝试链”。**
   `request-metrics.js` 记录 `ttftMs`、`upstreamFirstByteMs`、`generationMs`、`tpotMs`、`outputTps`、`e2eMs`、`upstreamProcessingMs`、`serviceTier`、`rateLimit`；`usage-logs` 详情展示了它们。但 `upstreamFirstByte` 与 `e2e` 之间没有 `queued`、重试、脱敏、连接发送的拆分；`rateLimit` 只保留响应头摘要，不能直接说明“这次 429 是上游限流还是本地 RPM/TPM 桶”。另外 `request_metrics` 注释明确“只保留最后成功 attempt”，这与 magpie 的 `Try[]` + `Tries` 理念形成直接差距。

7. **CrewRouter 管理端的“网关系统”是供应商同步工具，不是请求观测入口。**
   `server/utils/gateway-adapters/magpie.js` 仅调用 `/api/hello` 与 `/v1/models`；`gateway-sync.js` 把返回的组/供应商/模型写入本地 `providers`、`models`，并对缺失项禁用；它不读取 Magpie 的 `/v1/magpie/usage`、`/v1/magpie/route` 或 `/api/gateway/call`，也不拉取最近调用、配额/余额、route trace。它属于“把外部网关当目录源”而不是“监控自身/外部网关”。用户若想把 Magpie 作为上游，可借它导入模型；但若要诊断“CrewRouter 自身的路由”，需要一套独立于目录同步的运行时观测。

8. **既有研究中的部分历史问题在代码中已修复，但仍需保持架构税务。**
   例如 `usage-session-sql.js` 已通过 `sessionVisibleFilter` 过滤内部 `call_purpose`/`model_trace`/隐藏记录，并通过 `sessionVisibleFilterSql` 排除 `unknown-v2`；`extractRequestIdentity` 也补齐了多种 header 与 Claude body metadata。这些改动说明仓库在朝 magpie 的“会话卫生”靠拢；当前更值得优先做的是**可观测性**和**统一上下文/用途口径**，而不是继续加更多猜测式归因。

---

## 五、按 P0 / P1 / P2 的可借鉴建议

### P0（先做：直接提升故障定位与运营闭环）

| # | 借鉴点 | CrewRouter 痛点 | 预计涉及模块 | 落地要点 |
|---|---|---|---|---|
| P0-1 | **持久化请求路由/尝试链（Route + Try）并在详情中展示** | 当前只落最终 `usage_records`，失败模型/key/端点尝试只存在于日志与 `api_error_records`；`request-metrics` 只保留最后成功 attempt；排障无法复盘“为什么先走了 A，何时切到 B”。 | `server/routes/gateway/handler-chat.js`、`bridge-usage.js`、`handler-messages.js`、`handler-responses.js`、`gemini.js`、`key-fallback.js`、`server/utils/request-metrics.js`、新增迁移 `usage_records`/新表 `usage_attempts`、`server/routes/user/usage-logs.js`、`public/js/features/usage-logs/index.js` | 为每次 HTTP 请求生成 `route_id`/`request_id`；在 `runWithEndpointFallback`/模型队列/重试循环处写入 attempt 级记录（candidate model/provider/key 别名脱敏、status、error_type、queued_ms、connect_send_ms、upstream_ms、ttft_ms、rest/reason、是否最终）；成功主记录关联 `route_id`；详情页加“尝试时间线”与失败原因；响应头仅在本机/admin 调试或显式开关下发 `X-CrewRouter-Route-Id`，避免向租户泄露内部 provider 账户。 |
| P0-2 | **管理后台增加“网关运行台”**（融合状态、实时最近调用、密钥用量、接入示例） | 目前模型库、API Key、调用日志、错误日志、统计、网关系统同步分散在不同页；没有一个地方像 magpie Gateway 页那样同时看到“服务是否正常、哪些 key 正在用、最近请求是什么、正文/头如何、模型暴露哪些”。 | `public/pages/admin.html`、新增 `public/js/admin/gateway-console.js`、`public/css/admin-gateway-console.css`、`server/routes/admin/` 新端点、`server/routes/admin/usage-logs.js`、`server/utils/error-records.js` | 以 magpie 的分层做“轻量版”：状态条（端口/版本/健康/活跃请求数）、最近 40 条请求（时间、用户/Key、requested→resolved、provider、协议、status、total/TTFT、错误、是否 retry）、按需加载 request/response/headers（脱敏、权限审计、可关闭保留）；点击“诊断”跳转新增的 Route 详情；密钥区直接显示今日/本月 token/成本/限额消耗（可增量从 usage_records 聚合）。不要把外部 magpie 目录同步混进这个页面。 |
| P0-3 | **把会话详情升级为“记录级诊断视图”** | 会话详情当前只显示 token/缓存/latency；缺少每条记录的 cost、路由、provider、错误、TTFT、压缩/子代理/标题等用途标记，`_detailStats` 也只统计已加载页。 | `public/js/app/sessions.js`、`server/routes/sessions-view/details.js`、`detail-queries.js`、`sessions-view-data.js`、`server/routes/gateway/providers.js`、`usage-session-sql.js` | 在详情 API 返回每条记录：`cost`（可按用户币种格式化）、`provider_id/display_name`、`requested_model/resolved_model/response_model`、`status/error`、`ttft_ms/latency_ms`、`request_semantics.type`、`call_purpose`（已过滤的无需重复）、`cache_creation_tokens`/`reasoning_tokens`、`round` 归属；时间线头展示一行可折叠摘要，避免占屏。全会话 meta 改为服务端聚合（总条数、总 token/cost/cache、真实首末时间、模型集合），不依赖前端已加载页。支持从记录跳转 Usage 请求详情/Route 诊断（用同一 id/关联键）。 |

### P1（第二阶段：治理粒度与分析深度）

| # | 借鉴点 | CrewRouter 痛点 | 预计涉及模块 | 落地要点 |
|---|---|---|---|---|
| P1-1 | **Key 级预算、并发/会话与只读诊断权限**（借鉴 magpie `Limit`+`keySlots`+`keySessions`，按 CrewRouter 多租户改造） | 现有 API Key 只有 permissions/expires/model 绑定；RPM/TPM 是 user+model 级，缺 per-key token/cost 周期限额、并发/排队、活跃会话上限、只读观测 key。 | `server/db/migrations/api-keys.js`、`server/routes/gateway/auth.js`、`rate-limit.js`、`key-fallback.js`、`server/routes/user/keys-core.js`、`public/js/app/api-keys-03-options-permissions.js`、`public/pages/console.html` | 逐步引入：① `api_keys.max_concurrency`、`no_queue`、`max_sessions`（内存槽位 + Redis/DB 可选，注意多实例部署需共享状态）；② `api_key_limits` 多窗口表（token/cost、模型范围、周期/月重置），在进入上游前 reserve、结束后 settle，拒绝返回 429+`Retry-After`；③ 只读诊断 key（只能看本人/本 key 的 usage-logs/requests，不能调模型或改配置），用现有 permissions 目录新增 `account.usage.read`/`gateway.diagnostics` 等。前端把每项做成可点击 badge 与行内使用进度。 |
| P1-2 | **把 `request_semantics` / purpose 做成可见维度** | `buildUsagePluginMeta()` 已写入 `request_semantics` 与 `call_purpose`，但会话/调用详情无展示，Usage 只有 `request_type`（协议）筛选；用户分不清标题、压缩、子代理、重试、正常对话；内部调用目前靠 `INTERNAL_CALL_PURPOSES` 屏蔽，但缺少白名单显式口径。 | `server/utils/request-semantics.js`、`server/routes/gateway/providers.js`、`server/routes/user/usage-logs.js`、`server/routes/admin/usage-logs.js`、`server/routes/sessions-view/*`、`public/js/features/usage-logs/index.js`、`public/js/app/sessions.js` | 统一“purpose”命名与展示（可复用现有 primary/compaction/review/subagent/title/plan/heartbeat/retry/other_automation，另加 `call_purpose` 作为独立 “来源用途”，避免混用）；调用列表加入 purpose 筛选列与 badge，详情显示 reason_codes/confidence；会话时间线将 compaction/subagent/title/retry 行加标签；对内部调用保留默认隐藏并给 admin 提供开关；搜索支持“只搜用户输入”可选过滤（利用 request_semantics=primary 与消息 role 过滤）。 |
| P1-3 | **模型真实窗口的上下文压力与上下文分析** | 固定 131072 窗口造成误报/漏报；无 prompt parts 拆分、无 compaction 检测、无上下文曲线。 | `server/routes/sessions-view-data.js`、`server/routes/sessions-view/listing.js`、新增 `server/routes/context*.js`、`server/utils/gateway-adapters/magpie.js`（已有 `context_length` 导入，可扩展到本地模型表）、`public/js/app/sessions.js`、`public/js/features/stats-latency/index.js` | 为模型/供应商配置 `context_window`（当前 `models` 表无此列，可在迁移新增并从 Magpie 目录同步的 `context_length` 回填）；请求记录保存 `prompt_tokens` 分项（system/tools/files/messages 估算或 vendor counted）；`pressureLevel` 改为 `prompt_tokens / model.context_window`，按 85/93 分级并显示“% + 窗口”；会话详情/additional drawer 展示请求级上下文 sparkline 与 compaction 事件（可复用 client_events compact 与语义 compaction）；Context 页或会话侧栏展示 top fill sessions、cache hit、增长趋势。初期可只做“模型窗口 + 最近一次压力”及压缩提示，避免一次做满 magpie 的完整 Context 分析。 |
| P1-4 | **摘要版本化与失效提示 + 调用内容分析入口** | `session_summaries` 永久缓存且无过期/覆盖范围，长会话新消息后仍显示旧总结；调用详情有 message_analysis 但会话页未联动。 | `server/db/migrations/base.js`、`server/routes/sessions-view/summary.js`、`summary-records.js`、`public/js/app/session-summary.js`、`sessions-view-data.js` | `session_summaries` 增加 `through_created_at`/`through_id`/`record_count`/`model_id`/`prompt_version`；GET 摘要时返回 `stale`（比较会话最新 record 时间/id），前端显示“已过期/有新消息，建议重新生成”；生成前使用与 `readSummaryRecords` 相同的增量消息解析，记录摘要输入是否截断；支持手动/定时后台刷新策略（按需）。把 `message_analysis` 的结果作为详情标签而非另页。 |
| P1-5 | **调用详情补齐缓存与延迟拆解，并统一缓存口径** | 详情显示 TTFT/生成/TPOT/TPS/E2E，但无 cache write、reasoning token、排队/脱敏/连接发送拆解；`cached_tokens` 与 `prompt_tokens` 在不同协议下的分母解释需要明确。 | `server/utils/token-normalize.js`、`server/utils/request-metrics.js`、`server/routes/gateway/*` 的写库路径、`server/utils/billing.js`、`public/js/features/usage-logs/index.js` | `usage_records` 增加 `cache_creation_tokens`、`reasoning_tokens`（若供应商提供）；`request-metrics` 增加 `queued_ms`、`masking_ms`、`connect_send_ms`、`upstream_first_byte_ms` 的明确语义；前端详情把 `In magpie` 拆成 Queue/Mask/Connect/Upstream first byte；Cache 面板分别显示 read/write/1h；统一 hit rate 公式与 tooltip，明确 prompt_tokens 是否含 cache（推荐内部统一 `input_uncached + cache_read + cache_write`，展示时标注）。 |

### P2（增强型：体验与生态，不急）

| # | 借鉴点 | CrewRouter 痛点 | 预计涉及模块 | 落地要点 |
|---|---|---|---|---|
| P2-1 | **统一“模型暴露清单 + 多协议 snippet”接入向导** | 现有 `client-config.js` 强在写配置文件，但缺少一个页面集中查看“这台 CrewRouter 当前对外列出了哪些模型/路由组、各自支持什么模态/上下文，以及 OpenAI/Anthropic/Gemini 的最简可复制示例”。模型库偏管理，不偏接入诊断。 | `public/js/app/client-config.js`、`public/pages/console.html`、`server/routes/user/keys-signature.js`、`server/routes/api.js` | 在 API Key 配置或管理后台加“Connect”只读区块：按模型/路由组显示 native_endpoints、reasoning、图片/视频/音频输入、上下文、是否路由组；提供 OpenAI/Responses/Anthropic/Gemini 四类 snippet 的 shell/curl/Python/Node 变体和“复制当前模型 id”；不要把 key 明文写入前端 state，按需从后端取并带权限审计。 |
| P2-2 | **会话分析与导出/管理能力（谨慎引入）** | 当前 Sessions 只读，不能重命名/隐藏/导出；对用户排障、分享或清理无用会话不便。但删除/移动本机会话在中心化产品中风险高。 | `server/routes/sessions-view/*` 新 API、`public/js/app/sessions.js`、`public/pages/console.html`、审计日志 | 优先做“导出 Markdown/JSON（仅当前用户自己的会话，支持仅文本/含工具参数）”“重命名/收藏/归档（只改 CrewRouter 侧元数据，不动原始记录）”；暂不做物理删除本机会话/回收站；所有操作写 audit_logs。 |
| P2-3 | **分析视图增强：用途/路由聚合与速度稳健口径** | 当前统计有模型/客户端/供应商/缓存等，但没有按 route/fallback/attempt 的失败率、重试率、purpose 分布、被降级/切换后的成本节省；速度指标直接取 latency/output，没有排除突发流与短流。 | `server/routes/user/usage-logs.js`、`server/routes/admin/stats.js`、`public/js/app/stats-01-overview.js`、`public/js/app/stats-02-trends-leaderboard.js`、`public/js/app/stats-04-charts-tables.js`、`public/js/features/stats-latency/index.js` | 基于 P0 attempt 数据增加：fallback 成功率/平均尝试次数/每模型 429 分布；按 purpose 的请求/成本/延误；按 route 的 sent→served 模型切换；速度计算增加最小生成时长、非流式不计 speed、burst 检测（可先用简化版：只对 `generation_ms>=500 && completion>20` 计算，并标注口径）。 |

---

## 六、不值得照搬的 magpie 本机桌面专属设计

| 设计 | 为什么不适合照搬 CrewRouter |
|---|---|
| 本机进程/端口接管：`gatewayFixButton`、`gatewaySkewLine`、`/api/gateway/take-over`、杀旧版 magpie、检测 `pid/path/name`、MAGPIE_ADDR 端口占用 | CrewRouter 是服务端部署（可容器/多实例），没有“这台电脑上一个桌面进程抢 3425 端口”的语义。应保留健康检查、版本/部署状态和配置校验，不做进程互杀。 |
| 本机默认回环信任与 `magpie` 万能 key；LAN 地址枚举（Docker bridge、LazyCat、Tailscale） | CrewRouter 是多租户中心化网关，API Key 应始终是认证主体；不依赖“本机回环即信任”。地址/NAT 发现属于本地桌面/容器环境适配，应交给反向代理/部署配置。 |
| mTLS 自签设备证书、证书签发/下载/吊销、HTTPS 本地 CA | 这是为“局域网里另一台电脑连接本机 magpie”服务的。CrewRouter 的外网接入应走标准反向代理/TLS/网关层，避免在业务应用里维护一套自签 CA 生命周期。 |
| 原生 agent 会话文件读取、Resume 终端、carry 转换、relocate-claude、永久删除/清空本机 agent 文件 | 中心化服务不应直接操作用户本机 Claude/Codex/OpenCode 的文件与终端。CrewRouter 可保留客户端 hook 上报、日志导出和服务端数据管理，避免跨机器文件系统耦合。 |
| 本机 Agent 探测/配置接管、TUI、tray、菜单栏、LaunchAgent/systemd 集成 | 桌面生命周期和系统托盘是 magpie 作为本机 app 的核心体验，与 CrewRouter 的 Web 控制台/集中部署边界不同。客户端配置生成已由 `client-config.js`/Desktop bridge 覆盖，不需要额外做本机进程管理。 |
| 严格“无显式 session header 就没有会话、绝不推断归属”作为硬约束 | magpie 为本地多 agent 共存和数据隔离而设计；CrewRouter 已有 `unknown-v2` 兜底的历史和 hook 事件通道。更合适的是“噪声过滤 + 优先级 + 可配置”，而不是直接丢弃无 session 的请求；否则会损失无 header 客户端的排障信息。 |
| magpie 专有的消费级订阅账号池/额度抓取/自动签到、Remote Magpie 的私有路由头透传协议 | 这是 magpie 对 Codex/Claude/Copilot 等订阅账号和自身远程实例的产品策略；CrewRouter 的 provider/key 模型不同，且 `X-Magpie-Route` 只面向“另一个 magpie”，直接复制会引入私有协议耦合和跨租户泄露风险。 |
| 将“未计费但失败”的 local provider key/账号休息逻辑整套照搬 | CrewRouter 已有自己的 `provider`、`key-fallback` 和 `upstream-retry-policy`；magpie 的 `rest`/`LimitNotice` 更贴合订阅账号风控。可借鉴“失败冷却与可见原因”概念，但应按 CrewRouter 的 provider/key/endpoint 模型重新设计，而不是移植具体判定表。 |

---

## 七、验收用引用与核实清单

### magpie 关键路径/符号（均已实际存在）

- `materials/magpie/internal/gui/assets/plugins/gateway/client.js`：`renderGatewayView`、`renderGateway`、`renderGatewayLan`、`renderConnect`、`FLAVORS`、`gatewayModels`、`renderGatewayModels`、`renderActivity`、`loadCallBodies`、`capHeldSaid`、`sseBodyPanel`、`jsonTree`、`callBodyPanel`、`magpie.plugin("gateway", ...)`。
- `materials/magpie/internal/gui/assets/plugins/gateway/keys.js`：`loadGatewayKeys`、`refreshGatewayKeys`、`gatewayKeysTicks`、`gatewayKeyAction`、`gatewayKeyForm`、`renderGatewayKeys`、`gatewayModelsBadge`、`gatewayMCPBadge`、`gatewayQuotasBadge`、`gatewayConcurrencyBadge`、`gatewaySessionsBadge`、`gatewayTierBadge`、`gatewayRoutingBadge`、`gatewayRedactBadge`、`gatewayLimitBadge`、`gatewayLimitEditor`、`gatewaySpendLine`。
- `materials/magpie/internal/gui/assets/plugins/gateway/settings.js`：`renderPort`、`renderBareIds`、`renderBusyLoad`、`renderContextCap`、`renderCORS`、`renderAllow`、`renderMTLS`、`renderHTTPS`、`renderLAN`、`renderKeyHere`。
- `materials/magpie/internal/gui/caller_keys.go`：`callerKeyRoutes`、`keyRow`、`withLimits`、`GET /api/caller-keys`、`GET /api/caller-keys/models`、`GET /api/caller-keys/mcp`、`POST /api/caller-keys/{action}`。
- `materials/magpie/internal/gui/providers.go`：`providersState`、`GET /api/providers`、`GET /api/gateway/call`。
- `materials/magpie/internal/gui/trace.go`：`GET /api/gateway/route`、`GET /api/gateway/trace`、`GET /api/gateway/history`、`GET /api/gateway/remote-route`。
- `materials/magpie/internal/gateway/gateway.go`：`Server.Handler()`、`Call`、`Server.Recent()`、`keepRecent()`、`recentMost = 40`、`Serve` 中的路由与 `usage.Record` 写入。
- `materials/magpie/internal/access/access.go` 的 `Key`、`Change`、`Update()`、`Identity`、`Authenticate()`；`internal/access/limit.go` 的 `Limit`、`Valid()`、`MaxLimits`；`internal/gateway/key_models.go` 的 `modelAllowed`、`groupAllowed`、`keyList`；`key_limit.go`、`key_slots.go`、`session_cap.go`、`routing_untold.go`、`member.go`、`remote_route.go`。
- `materials/magpie/internal/gateway/trace.go` 与 `route_events.go`：`Route`、`Weighed`、`Try`、`TraceState`、`traceKeep = 60`、`routeActivity`。
- `materials/magpie/internal/gateway/key_models.go`、`key_aliases.go`、`key_limit.go`、`key_page.go`、`key_routing.go`。
- `materials/magpie/internal/gui/assets/plugins/routing/client.js`：`firstWhy`、`behindWhy`、`leftWhy`（`const` 箭头函数）、`ruleWhy`、`affWhy`、`classWhy`、`failWord`（`const` 箭头函数）、`restSay`（`const` 箭头函数）。
- `materials/magpie/internal/gui/sessions.go`、`sessions_manage.go`、`sessions_reads.go`：`sessionRoutes`（`/api/sessions`、`/stats`、`/overview`、`/one`、`/transcript`、`/markdown`、`/export`）、`sessionManageRoutes`（`/api/sessions/manage`、`/search`、`/said`、`/recording`、`/delete`、`/restore`、`/purge`、`/api/speeds`）、`sessionReadsRoutes`（`/api/sessions/reads`）。
- `materials/magpie/internal/gui/usage.go`：`usageRoutes`（`/api/usage`、`/api/usage/requests`、`/api/usage/requests/content`、`/api/usage/heatmap`、`/api/usage/recap`、`/api/usage/traffic`、`/api/usage/quotas`、`/api/usage/mcp`、`/api/usage/clear`）。
- `materials/magpie/internal/gui/context.go`：`contextRoutesAPI`（`/api/context`、`/api/context/session`、`/api/context/text`）、`contextOfRecsFor`、`scoreAgent`、`defaultWindow = 200000`。
- `materials/magpie/internal/gui/gatewaypause.go`、`gateway_takeover.go`、`gatewaymode.go`：`POST /api/gateway/pause`、`/take-over`、`/restart`、`/api/settings/gateway-mode`。
- `materials/magpie/internal/gui/assets/plugins/sessions/client.js`：`magpie.plugin("sessions", ...)`、`head`、`body`、`item`、`details`、`drawTalk`、`talkSheet`、`subagentsBox`、`folder`、`recordingCard`、`consentCard`、`trash`。
- `materials/magpie/internal/gui/assets/plugins/usage/page.js`：`loadUsage`、`renderUsage`、`loadLedger`、`renderLedgerDash`、`renderLedger`、`ledDetail`、`loadSessions`、`renderSessions`、`sessSpent`、`sessionItem`、`renderSessChart`、`renderSessTools`。
- `materials/magpie/internal/gui/assets/plugins/usage/client.js`：Usage 插件的页内 DOM（`#usageTab`、`#period`、`#ledgerPane`、`#sessionsPane`、`#contextPane` 等；外壳 `#view-usage` 由 shell/app 提供）。
- `materials/magpie/internal/gateway/trace.go`、`internal/gateway/history.go`、`internal/gateway/ttft.go`、`internal/gateway/classify.go`、`internal/gateway/conversation_kind.go`、`internal/gateway/prompt.go`、`internal/gateway/session_parent.go`。
- `materials/magpie/internal/usage/purpose.go`、`internal/usage/usage.go`、`internal/usage/extra.go`（`AppendWith`）、`internal/usage/observe.go`（`observeLedger`）、`internal/usage/ledger.go`、`internal/usage/request_page.go`、`internal/usage/log_index.go`、`internal/usage/feed.go`、`internal/usageapi/usageapi.go`、`internal/usageapi/page_cache.go`。
- `materials/magpie/internal/sessions/gateway.go`、`internal/sessions/gateway_delete.go`（`DeleteGateway`）、`internal/sessions/transcript.go`、`internal/sessions/search_typed.go`、`internal/sessions/manage.go`、`internal/sessions/external.go`（`MergeExternal`、`MergeExternalStats`）。
- `materials/magpie/docs/subsystems/gateway-routing.md`、`gateway-sessions.md`、`gateway-middleware.md`。

### CrewRouter 关键路径/模块（均已实际存在）

- `public/js/app/sessions.js`：`loadSessions()`、`renderSessionCard()`、`showSessionDetail()`、`loadSessionMessages()`、`_renderTimelineRecord()`、`renderTimelineEvent()`、`renderToolSummaryRow()`、`renderThinkingSummaryRow()`、`_renderSafeMarkdown()`。
- `public/js/app/session-summary.js`：`generateSessionSummary()`、`openSessionSummaryModal()`、`regenerateSessionSummary()`、`_probeSessionSummaryCache()`。
- `public/js/session-tool-groups.js`：`groupToolRuns()`、`summarySentence()`、`classifyToolEvent()`。
- `public/js/features/usage-logs/index.js`：`loadUsageLogs()`、`buildMarkup()`、`showUsageDetail()`、`rateLimitSummary()`、`typeBadge()`。
- `public/js/app/usage-logs.js`：`_usageRequestSourceMeta()`、`_harnessIconHtml()`、`_usageRequestSourceBadge()`。
- `public/js/shared/api-client.js`：`usageLogs.list`、`usageLogs.detail`、`usageLogs.exportUrl`。
- `public/js/admin/gateway-editor.js`：`showAddGatewayWizard()`、`_openGatewayEditor()`、`syncGateway()`、`toggleGateway()`、`deleteGateway()`。
- `public/js/app/client-config.js`：`generateToolConfig()`、`_setConfigOutputMode()`、`writeDesktopClientConfig()` 相关流程。
- `public/pages/console.html`（`#sessionsPage`、`#sessionDetailWrap`、`#sessionTimeline`、`#sessionSummaryInline`、`#apiKeysPage`、调用记录嵌入点）；`public/pages/admin.html`（“添加网关系统”入口、管理端调用记录/错误日志/系统设置）。
- `server/routes/gateway/handler-chat.js`：`handleChatCompletion()`；`bridge-usage.js`：`recordBridgeUsage()`、`runBridgeModelQueue()`；`handler-messages.js`、`handler-responses.js`、`gemini.js`。
- `server/routes/gateway/auth.js`、`model-queue.js`（`resolveModelQueue`、`refreshApiUserModelAuthorization`、`resolveModelQueueForRequest`）、`model-resolution.js`、`key-fallback.js`（`runWithProviderKeyFallback`、`runWithEndpointFallback`）、`rate-limit.js`（`createModelRateLimitCheck`）、`plugin-pipeline.js`、`billing-hook.js`、`upstream.js`。
- `server/routes/gateway/providers.js`：`getProviderForRequest()`、`buildUsagePluginMeta()`、`pluginMetaFrom()`。
- `server/routes/gateway/bridge-anthropic.js`、`bridge-responses.js`、`proxy-openai.js`、`proxy-anthropic.js`、`proxy-bridge.js`、`native-responses.js`、`responses-usage.js`。
- `server/utils/request-metrics.js`：`AttemptMetrics`、`RequestMetrics.beginAttempt()`、`finish()`、`USAGE_METRIC_COLUMNS`；`server/utils/token-normalize.js`：`normalizeUsageTokens()`、`mergeOpenAIUsageSnapshot()`、`mergeAnthropicUsageSnapshot()`。
- `server/utils/session-identity.js`：`sessionKeyFor()`、`extractRequestIdentity()`、`buildIdentity()`；`server/utils/attribution.js`：`parseClaudeUserId()`、`classifyCompaction()`、`extractAttribution()`；`server/utils/request-semantics.js`：`classifyRequestSemantics()`；`server/utils/usage-session-sql.js`：`sessionKeySql()`、`sessionVisibleFilter()`、`sessionVisibleFilterSql()`。
- `server/routes/sessions-view.js`、`listing.js`、`listing-queries.js`、`details.js`、`detail-queries.js`、`search.js`、`search-queries.js`、`summary.js`、`summary-records.js`；`server/routes/sessions-view-data.js`：`parseMessagesToEvents()`、`pressureLevel()`、`buildDetailRecords()`。
- `server/routes/user/usage-logs.js`（`GET /usage-logs`、`GET /usage-logs/:id`、`GET /usage-logs/export`）；`server/routes/admin/usage-logs.js`；`server/utils/usage-logs-filter.js`；`server/utils/usage-logs-export.js`；`server/utils/policy/hit-recorder.js`、`server/utils/policy/schema.js`。
- `server/routes/admin/gateways.js`（`POST /gateways/preview`、`POST /gateways`、`GET /gateways`、`POST /gateways/:id/sync`）；`server/utils/gateway-adapters/magpie.js`；`server/utils/gateway-sync.js`（`applyCatalog()`、`syncGateway()`、`runDueGatewaySyncs()`、`startGatewaySyncScheduler()`）。
- `public/js/api-key-permissions.json`；`server/utils/api-key-permissions.js`（`validateGrant()`、`matchPermission()`）；`server/db/migrations/usage.js`、`server/db/migrations/api-keys.js`、`server/db/migrations/base.js`（`session_summaries`）、`server/db/migrations/gateways.js`。

---

## 八、边界与未验证事项

1. 本文没有启动 magpie GUI / Tauri 窗口，也没有做点击式浏览器端到端测试；对 CSS 精确断点、动画与跨浏览器呈现不做断言。
2. magpie 的 Vendor 协议边缘格式（各家 SSE 变体、Gemini/Responses 的极端事件）只追到统一入口和关键解析函数，未逐厂商穷举。
3. CrewRouter 的 `usage_records` 是否在所有旧部署中都带有最新列，取决于迁移是否已运行；本文以当前仓库迁移与代码读取为准。
4. 既有 `docs/research/magpie-session-classification-comparison.md` 对会话身份的细节分析仍然有效；本文更新了两点现状：当前 `extractRequestIdentity`/`extractAttribution` 已补齐更多 header 与 Claude body metadata，`sessionVisibleFilterSql` 已排除 `unknown-v2` 及内部调用，避免与新代码冲突。
