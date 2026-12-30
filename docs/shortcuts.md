# 快捷指令（Shortcuts）与虚拟模型

## 概念

快捷指令用「触发器 → 动作链 → 输出」描述自动化流程，取代原「路由组 / 模型包」页面。原路由组能力保留为快捷指令里的 **路由 / 模型包** 动作，旧数据会在 `ensureShortcutSchema` 中自动迁移。

能力元数据统一维护在 `server/utils/shortcut-registry.js`：校验、`GET /api/user/shortcuts`、AI 草稿生成、MCP 工具、文档与契约测试都从同一注册表派生。

## 触发器

| 类型 | 说明 |
| --- | --- |
| `manual` | 控制台「运行」按钮或 `POST /api/user/shortcuts/:id/run`；支持输入字段 Schema（`input_schema`）与手动运行表单 |
| `schedule` | 间隔 / 每天 / 每周 / 每月 / cron / 单次时间，带 IANA 时区、随机抖动与错过策略（`skip` / `run_once`）；服务端调度器原子认领到期触发器 |
| `webhook` | `POST /api/shortcuts/hooks/:shortcutId/:token`（公共路由，令牌可轮换）；支持同步/异步响应、自定义响应模板与状态码、HMAC 签名校验、每分钟限流与调用日志 |
| `gateway` | 按请求模型、来源客户端、关键词、请求头、API Key、协议、流式、工具声明、`response_format`、模型前缀/正则、是否新一轮、系统提示词关键词、compact/images/effort/tokens/意图等条件匹配当前用户自己的快捷指令；可同步返回、改写请求、直接响应，或 `delivery: sidecar` 旁路异步执行 |
| `virtual_model` | 发布为虚拟模型 `virtual/<id>`，仅创建者本人在个人 Team 可见可用；支持别名、可见范围、能力标签与配额；旧 `group/<id>` 作为兼容别名解析 |
| `form` | 生成公开表单链接，`GET/POST /api/shortcuts/forms/:shortcutId/:token`；提交表单即触发 |
| `event` | 订阅站内事件：`usage.threshold`、`balance.low`、`quota.exhausted`、`model.failure`、`model.recovered`、`model.added`、`model.removed`、`shortcut.failed`；按事件键幂等去重 |
| `rss` | 定时轮询 RSS/Atom，发现新条目时触发；按 GUID 去重并保存游标 |
| `subflow` | 作为可被其他快捷指令通过 `call_shortcut` 调用的子流程入口 |
| `chat_command` | 在对话请求中以斜杠指令（如 `/translate`）触发 |
| `email` | 接收邮件触发，可按发件人、主题与收件地址过滤 |
| `file_watch` | 监听用户上传/产物目录变化后触发 |

## 动作

动作类型共 51 种，按注册表分组：

- **模型与网关**：`route`（成员过滤、预算、6 种策略、条件规则、意图分类器、模板跟随、会话保持）、`generate`（结构化 JSON、工具、图片、模型回退）、`modify_request`（模型/系统提示词/推理强度/温度/max_tokens/消息裁剪/脱敏/tools/tool_choice/response_format/stop/top_p/metadata/headers）、`respond`、`reject`、`quota_guard`、`rate_limit`、`cache`、`rewrite_response`
- **AI**：`classify`、`extract`、`summarize`、`translate`、`embed`、`compare`、`image_generate`、`speech`
- **数据与文本**：`json_extract`、`text_transform`、`date_time`、`array_ops`、`math`、`encode_hash`、`document_extract`、`read_url`、`artifact_write`
- **流程控制**：`if`（AND/OR 条件组）、`switch`、`loop`（并发、最大次数）、`parallel`、`retry`、`try_catch`、`call_shortcut`（递归深度与环保护）、`return`、`wait_until`、`delay`
- **集成与通知**：`http`（认证预设、查询参数、响应取值）、`notify`（渠道/严重级别）、`email`、`rss`、`mcp_tool`、`connector`、`plugin_tool`
- **状态与变量**：`set_variable`、`format_text`、`variable_ops`、`secret_read`、`storage_set`、`storage_get`、`storage_delete`、`storage_incr`

每个动作可附加：

- `retry: { max_attempts, backoff_ms }`：动作级重试；
- `on_error: "continue" | "fallback"` 与 `fallback: [...]`：错误处理；
- `timeout_ms`：动作超时提示。

模板变量：`{{input.text}}`、`{{vars.name}}`、`{{steps.<id>.text}}`、`{{last}}`、`{{trigger.type}}`、`{{now}}`、`{{today}}`；支持管道过滤器，例如 `{{input.text | trim | truncate:200}}`、`{{vars.items | length}}`、`{{vars.items | sum}}`。

## 执行模型

- **类型化值**：精确的单个 `{{expr}}` 保留原始类型（数字/数组/对象），嵌入文本时转为字符串。
- **统一预算**：步骤数（默认 100）、总时长（默认 120 秒）、循环次数、并行分支、模型调用次数统一记账；可在 `config.limits` 中下调。
- **递归保护**：`call_shortcut` 限制最大深度（默认 4）并检测调用环。
- **干跑**：`dryRun` 不写运行记录、不移动游标、不写持久状态、不发送通知/邮件、不发起外部 HTTP/AI/插件副作用，返回可读预览。
- **密钥与脱敏**：`secret_read` 从 `shortcut_secrets` 读取加密值并写入变量，步骤日志、运行输出、预览与导出自动脱敏。
- **持久状态**：`storage_*` 使用 `shortcut_state` 表，按快捷指令命名空间读写，支持 TTL。
- **产物**：`artifact_write`、`image_generate`、`speech` 可产生 `file` 产物，写入 `shortcut_run_artifacts` 并可在运行记录下载。

## 模板库

模板库共 38 个模板，分四类：

- **模型路由**（6 个目录推导模板）：`task-split`、`low-cost`、`provider-fallback`、`plan-preferred`、`speed-sorted`、`same-model-rotate`；
- **自动化**：每日/每周用量报告、余额不足/用量阈值/模型失败/恢复/快捷指令失败/模型上架/下线通知、网关关键词旁路通知、请求归档、对话总结/翻译/提示词增强指令；
- **集成**：飞书/钉钉/企业微信/Telegram/Discord 通知、GitHub 事件通知、发送邮件、网页抓取摘要、RSS 摘要推送、表单收集、文件变化通知、定时抓取 RSS；
- **运维**：额度耗尽告警、模型健康检查、运行失败告警、每日产物导出、每周运维报告、导出快捷指令快照。

每个模板包含分类、前置条件、预览（触发器与步骤）、配置与一键实例化；可通过 `POST /api/user/shortcuts` 传 `fromTemplate` 创建，或在编辑器中「编辑后添加」。

## 输出与运行记录

运行历史保存在 `shortcut_runs`、步骤日志在 `shortcut_run_steps`，文件产物在 `shortcut_run_artifacts`（可下载），Webhook 调用日志在 `shortcut_webhook_logs`，事件去重记录在 `shortcut_events`，版本快照在 `shortcut_versions`，密钥在 `shortcut_secrets`，持久状态在 `shortcut_state`。预览（`POST /api/user/shortcuts/preview`）为 dry-run。

## 接口

- `GET /api/user/shortcuts`：列表、完整模板库、模板分类、动作/触发器元数据（含 `config_schema`、默认值、分组、干跑与副作用标记）、模型目录、事件类型与插件工具
- `GET /api/user/shortcuts/capabilities`：能力注册表元数据
- `GET /api/user/shortcuts/templates`、`GET /api/user/shortcuts/templates/:templateId`
- `POST /api/user/shortcuts`、`GET/PUT/DELETE /api/user/shortcuts/:id`
- `POST /api/user/shortcuts/preview`、`POST /api/user/shortcuts/generate`
- `POST /api/user/shortcuts/:id/run`、`POST /api/user/shortcuts/:id/replay`
- `GET /api/user/shortcuts/:id/runs`、`GET /api/user/shortcuts/runs/:runId`、`POST /api/user/shortcuts/runs/:runId/cancel`
- `GET /api/user/shortcuts/runs/:runId/artifacts/:artifactId`
- `POST /api/user/shortcuts/:id/triggers/:triggerId/rotate-webhook`
- `GET /api/user/shortcuts/:id/webhook-logs`
- `GET /api/user/shortcuts/:id/export`、`POST /api/user/shortcuts/import`
- `POST /api/user/shortcuts/:id/duplicate`、`PATCH /api/user/shortcuts/:id/meta`
- `GET/POST/PATCH/DELETE /api/user/shortcuts/folders`、`POST /api/user/shortcuts/bulk`
- `GET/POST/DELETE /api/user/shortcuts/:id/secrets`
- `GET /api/user/shortcuts/:id/versions`、`POST /api/user/shortcuts/:id/versions/:version/restore`
- `GET /api/user/shortcuts/events/types`、`POST /api/user/shortcuts/events/emit`
- `POST /api/user/shortcuts/triggers/incoming`：分发邮件 / 文件监听等推送式触发器
- 公共 Webhook：`POST /api/shortcuts/hooks/:shortcutId/:token`
- 公共表单：`GET/POST /api/shortcuts/forms/:shortcutId/:token`

MCP 工具：`cr_list_shortcuts`、`cr_get_shortcut`、`cr_preview_shortcut`、`cr_create_shortcut`、`cr_update_shortcut`、`cr_run_shortcut`、`cr_generate_shortcut`、`cr_list_virtual_models`、`cr_list_shortcut_capabilities`、`cr_list_shortcut_templates`、`cr_validate_shortcut`、`cr_export_shortcut`、`cr_import_shortcut`、`cr_get_run`、`cr_cancel_run`、`cr_list_events`、`cr_emit_event`。读取需要 `console:read`，写操作与运行需要 `shortcuts:manage`。

## 编辑器

- 模板中心：分类筛选、搜索、前置条件、预览、添加与编辑后添加；
- 可视化分支/循环：`if` 条件组与 then/else、`switch` 分支、`loop` 循环体、`parallel` 分支、`retry` / `try_catch` 嵌套动作卡片编辑；
- 变量选择器：输入字段、变量、步骤输出、系统变量与过滤器一键插入；
- 操作库：按 AI / 数据 / 流程 / 模型 / 集成 / 状态 / 触发器分组，支持搜索与最近使用；
- 运行时间线：步骤输入/输出/耗时/错误，支持单步干跑、重放运行与取消运行；
- 增强触发器配置：cron、单次、抖动、错过策略、Webhook 签名/响应模板/限流/测试、表单、事件、RSS、子流程、对话指令、邮件与文件监听；
- 组织能力：文件夹、标签、收藏、批量启停/移动/打标签/删除、复制、导入导出、分享、版本历史、密钥管理；
- 移动端适配：组织栏、模板分类、嵌套编辑、变量选择器与运行时间线在窄屏下自动换行/滚动。

## 权限边界

- 网关与虚拟模型触发只匹配请求所属用户自己的启用快捷指令，按本人权限执行；
- 虚拟模型仅出现在创建者个人 Team 模型库与 `/v1/models`，他人不可见、不可绑定、不可解析；
- 路由队列与改写后的模型均按用户可用模型目录校验；
- 内部模型调用使用用户自己的 API Key 令牌，不绕过授权、积分与用量记录；
- 密钥加密保存，运行日志、步骤输入输出、预览与导出默认脱敏；导出不包含签名密钥。

## 迁移说明

旧 `routing_groups` 每行迁移为一条快捷指令（保留 id）、一个 `virtual_model` 触发器与一个 `route` 动作；`rotate_cursor` 写入 `shortcut_runtime_state`；`api_keys` / `api_key_models` / `api_key_harness_models` / `api_key_request_model_bindings` 中的 `group/<id>` 改写为 `virtual/<id>`，随后删除旧表。全新安装不再创建 `routing_groups`。新增字段全部可选，旧快捷指令 JSON 与旧 `group/<id>` 引用继续有效。
