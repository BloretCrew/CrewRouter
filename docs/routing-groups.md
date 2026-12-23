# 路由组（Routing Groups）

路由组把一个或多个模型组合成一个**可被 API Key 当作单一模型请求**的虚拟模型，对外请求名为 `group/<id>`。
组内带成员顺序、路由策略（顺序 / 速度优先 / 轮流 / 权重）、条件规则（压缩、图片、推理强度、token、来源客户端、时间窗口、意图）与六个模板（按模型目录生成成员、随目录变化自动跟随）。

## 为什么

- **一个请求名背后多模型回退**：把 `group/task-split` 放进 API Key 的模型队列或请求名映射，即可获得组内的有序失败回退，不需要客户端感知。
- **按请求特征分流**：压缩请求走便宜模型、带图片或高推理强度走强模型、按时间段或来源客户端切换模型。
- **按目录生成**：模板从用户可用的模型目录（价格、发布日期、命名特征）推导“强模型 / 便宜模型”，模型上新或下架后组会跟着变化。

## 数据模型

`routing_groups` 表（`server/utils/routing-group-schema.js`，随 `init-db` 建立）：

| 列 | 说明 |
| --- | --- |
| `id` | 组 id，对外请求名 `group/<id>` |
| `user_id` | 所属用户；`NULL` 预留给管理员全局组（本期仅只读） |
| `name` / `note` / `enabled` | 名称、备注、启停 |
| `routing` | `order` / `fastest` / `rotate` / `weighted` |
| `members` | 有序数组 `[{model_id, enabled, weight}]` |
| `rules` | 规则数组，见下 |
| `classifier_model_id` | 意图分类器模型 |
| `template` | 模板 kind；非空表示跟随模板，空为用户手动组 |
| `rotate_cursor` | rotate 策略的轮询游标 |

同一 schema 模块还负责：
- `providers.billing_kind`（`''` 自动 / `'plan'` 订阅或 Token 套餐 / `'payg'` 按量付费）
- `models.release_date` / `reasoning` / `supports_images`（目录元数据，同步自 models.dev）
- 移除 `api_key_models` / `api_key_harness_models` / `api_key_request_model_bindings` 的 `model_id` 外键，使队列/绑定可以指向 `group/<id>`（删除模型时仍由清理逻辑处理）。

## 模板（`server/utils/routing-group-templates.js`）

| kind | 卡片文案 | 成员与策略 |
| --- | --- | --- |
| `smart` | 任务难度分流 | `[强, 便宜]`，order；规则：compact→便宜、强支持图片而便宜不支持时 images→强、意图 hard→强 / easy→便宜；带分类器 |
| `thrifty` | 低成本优先 | `[便宜1, 另一供应商的便宜2(可选), 强]`，order；规则：effort=high→强，按需 images→强 |
| `steady` | 多供应商备用 | 每供应商最强，最多 3 家，order |
| `plan` | 套餐供应商优先 | 同 steady，`billing_kind='plan'` 的供应商排前，order |
| `fast` | 响应速度排序 | 同 steady 成员，routing=fastest |
| `even` | 同模型轮询 | 同一最强模型在至少两家供应商/账号间各取一份（最多 4 个），routing=rotate；不足两家供应商时提示 `providers` |

判定口径：
- 非聊天模型正则剔除（embed / rerank / image / tts / whisper / audio / ocr 等）。
- 输出价按 `output_price_per_1k_tokens × 1000` 换算每百万 token，实际价缺失时用参考价；`frontierOut = 10`，`tooDear = 100`（超过剔除）。
- 小/极小模型词（mini / nano / flash / haiku / lite / small / air / turbo / fast / instant / tiny / highspeed）与参数量（如 `8b` ≤72 小模型，≤15b 极小）。
- 强模型排序：已知厂商优先 → 旗舰价（≥10）优先 → 非小模型优先 → 发布更新优先 → 价格更高优先。
- 便宜候选：排除强模型；双方有价时 `≤ strong/4`，或更便宜且便宜是小而强不是；双方无价时看 small 词。排序：已知厂商优先 → 非 tiny 优先 → 发布更新 → 价格更高。
- 分类器：优先非推理、非 tiny、有价格的最便宜模型；否则用模板的便宜模型。
- 缺项 `need`：`provider`（先接入供应商）/ `providers`（需要至少两家供应商，含 `{name}`）/ `cheap`（需要价格更低的模型，含 `{name}`）/ `plan`（需要订阅或 Token 套餐供应商）。前端按 `template_needs` 翻译。

模板跟随：读组时按当前目录重算有效视图（无法生成时保留原挑选）；保存时用 `picksOf` 比对提交的 members/routing/rules/classifier/weights/启用状态，一致则保持跟随，改动任一 pick 即脱离为手动组；只改 name/note 不脱离。

## 解析引擎（`server/utils/routing-groups.js`、`routing-group-rules.js`、`routing-group-classifier.js`）

- 可用成员：组内启用 + 用户当前目录可用（`team_models` 授权）。
- 策略：
  - `order` 按列表顺序；
  - `fastest` 取 `usage_records` 最近 1 小时 `ttft_ms` / `output_tps` 估算“首 token + 200 token 回复”耗时排序，1.1 倍以内视为同档保持原顺序；未测速成员排在后面，每 5 次请求让一个未测速成员排第一（探针）；
  - `rotate` 按进程内游标 + DB `rotate_cursor` 轮转；
  - `weighted` 按权重选首位，其余保持顺序。
- 规则条件：`compact`（复用 `attribution.classifyCompaction`）、`images`（扫描 messages/input/contents 图片块）、`effort`（`reasoning_effort` / `thinking` / Responses reasoning）、`tokens`（估算或已知 prompt tokens）、`agents`（harness 来源）、`time`（IANA 时区、星期、支持跨午夜）、`intent`（分类器）。规则按顺序取**第一条完整匹配**；`use` 提到最前，`more` 紧随，其余成员保持策略顺序作回退。每条规则可带 `useEffort` 改写请求的推理强度。
- 轮内锁定（turn lock）：新用户轮次评估规则与意图后，把选择缓存到进程内 LRU（`apiKeyId:logicalSessionKey`，TTL 30 分钟）；同一轮的工具回调请求沿用同一选择，不重复分类；组修改/删除时失效。
- 分类器（`routing-group-classifier.js`）：向所选分类器模型发一次极短请求（要求只回编号），6 秒超时、失败放行（按策略顺序）；结果按模型+意图清单+用户消息缓存 30 分钟；用量以 `request_type='routing_group_classifier'` 落库并在 `plugin_meta.routing_group` 标记。
- 展开：`expandGroup({db, group, userId, requestBody, agent, apiKeyId, sessionKey, classify, dryRun})` → `{members: [modelId...], meta: {groupId, strategy, rule, useEffort, intent, classifierUsed}}`。

## 网关集成

- `server/routes/gateway/routing-group-queue.js` 的 `resolveRoutingGroupsForRequest(req, resolved)` 遍历 `resolved.queue`，把 `group/<id>` 展开为成员模型 id 并并入队列（去重），写 `req._routingGroupMeta` 与 `req._routingGroupMemberMeta`。
- 所有队列消费入口都已接入：`handler-chat.js`、`handler-messages.js`、`handler-responses.js`、`bridge-usage.js`（涵盖 interactions / gemini 等桥接协议）、`gemini.js`。
- `model-queue.js` 的 `refreshApiUserModelAuthorization` 对 `group/<id>` 按 `routing_groups` 归属与启停判定可用性，避免授权误报。
- 用量：`providers.js` 的 `buildUsagePluginMeta` 写入 `plugin_meta.routing_group = {groupId, strategy, rule, useEffort, intent, classifierUsed, requested_ref, requestedMember}`；`requested_model` 保留原始请求名，`resolved_model` 为实际模型。
- `/v1/models`（`server/routes/api.js`）以 `group/<id>` 形式列出当前用户的启用组，描述含名称与成员数。
- API Key：`GET /api/user/api-keys/:id/models` 的候选与队列结果、`GET /api/user/api-keys/:id/request-model-bindings` 的目标模型都包含带 `is_routing_group` 标记的路由组选项；`PUT` 校验接受 `group/<id>`。请求名不能以 `group/` 开头（保留前缀）。

## 后端 API（`server/routes/user/routing-groups.js`，挂载于 `server/routes/user.js`）

统一 `requireAuth`，写操作带 `auditMiddleware`（`routing_group.create/update/delete`）。

- `GET /api/user/routing-groups` → `groups`（有效视图）、`templates`（六个模板，含成员名称/供应商/图标）、`template_needs`、`strategies`、`classifier_options`、`catalog`（成员选择用）、`agents`、`intents`。
- `POST /api/user/routing-groups`：`{fromTemplate: kind}` 从模板创建（自动生成唯一 id/名称）；或 `{group: {...}}` 直接保存。若带 `template` 但 picks 与模板推导不一致则按手动组保存。
- `PUT /api/user/routing-groups/:id`：保存（`followsAfter` 判定模板跟随/脱离；全局组不可改）。
- `DELETE /api/user/routing-groups/:id`。
- `POST /api/user/routing-groups/preview`：对草稿 dry-run（不移动游标、不写锁定、不调分类器），返回成员顺序、展示名/系列与命中规则。

## Console 界面

- 侧边导航“路由组”（`#routingGroups`）：`public/pages/console.html` + `public/js/app/core.js`。
- `public/js/app/routing-groups-00-core.js`：加载、模板卡片（含缺项提示与成员链）、组列表、搜索、启用/停用、删除、模板新建对话框、请求名复制、空态使用步骤。
- `public/js/app/routing-groups-01-editor.js`：组编辑器（名称/备注、成员增删排序启停权重、路由策略、条件规则、分类器、成员展示名与规则摘要的顺序预览）、成员选择对话框。
- 样式 `public/css/routing-groups.css`；文案在 `lang/zh.json` 与 `lang/en.json`。
- 构建登记：`deploy/build/build-frontend.js`（`CONSOLE_ROUTES.routingGroups`、`CONSOLE_LAZY_GROUP` `console-routing-groups`、`CONSOLE_LAZY_URLS`、`CONSOLE_LAZY_CSS`）与 `server/frontend-loader.js` 的 `routeNeedsGroups`。
- API Key 模型选择器与请求名映射选择器显示带“路由组”徽标的组选项；模型选择器供应商筛选提供“路由组”项；API Key 列表与当前模型接口能解析路由组名称与系列。
- 供应商表单（管理端与用户端）新增“计费方式”（自动 / 订阅或 Token 套餐 / 按量付费），保存到 `providers.billing_kind`。

## 测试

- `server/scripts/test-routing-group-templates.js`：强弱/便宜排序、nonChat 过滤、六模板与缺项原因。
- `server/scripts/test-routing-groups.js`：入口解析、成员校验、规则匹配、时间窗口、上下文识别、策略排序、模板跟随、展开（规则置前、分类器 fail-open、轮内锁定、dryRun）。
- `server/scripts/test-routing-group-queue.js`：网关队列展开（含请求名映射、rotate、权限、禁用组）。
- `server/scripts/test-routing-groups-routes.js`：用户路由 CRUD / 模板 / 校验 / 预览（隔离 mock）。
- `server/scripts/test-routing-group-schema.js`：隔离 PostgreSQL 上验证 schema 幂等、外键移除与级联删除。
