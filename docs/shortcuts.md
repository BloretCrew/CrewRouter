# 快捷指令（Shortcuts）与虚拟模型

## 概念

快捷指令用「触发器 → 动作链 → 输出」描述自动化流程，取代原「路由组 / 模型包」页面。原路由组能力保留为快捷指令里的 **路由 / 模型包** 动作，旧数据会在 `ensureShortcutSchema` 中自动迁移。

## 触发器

| 类型 | 说明 |
| --- | --- |
| `manual` | 控制台「运行」按钮或 `POST /api/user/shortcuts/:id/run` |
| `schedule` | 间隔 / 每天 / 每周 / 每月，带 IANA 时区；服务端调度器原子认领到期触发器 |
| `webhook` | `POST /api/shortcuts/hooks/:shortcutId/:token`（公共路由，令牌可轮换）；支持 `?async=1` |
| `gateway` | 按请求模型、来源客户端、关键词、compact/images/effort/tokens/意图等条件匹配当前用户自己的快捷指令；可同步返回队列、改写请求、直接返回响应，或 `delivery: sidecar` 旁路异步执行 |
| `virtual_model` | 发布为虚拟模型 `virtual/<shortcutId>`，仅创建者本人在个人 Team 可见可用；旧 `group/<id>` 作为兼容别名解析 |

## 动作

- `route`：路由 / 模型包。复用原路由组能力：成员顺序/权重、策略 `order / fastest / rotate / weighted`、条件规则、意图分类器、模板跟随、轮次锁定。
- `generate`：调用用户可用模型生成内容（内部 OAuth 令牌走本地网关，记录用量与积分）。拒绝调用虚拟模型以避免递归。
- `if` / `set_variable` / `format_text` / `delay`：条件分支、变量、文本格式化、有限延迟。
- `http`：受控外呼，校验公网地址（SSRF 防护）、不跟随重定向、响应与超时限制。
- `notify`：站内通知、Bark、插件通知渠道。
- `plugin_tool`：调用用户可用插件工具，非管理员不能调用 `adminOnly` 工具。
- `modify_request`：网关 / 虚拟模型触发时改写请求白名单字段；模型改写必须属于用户可用模型且不能指向虚拟模型。

模板变量：`{{input.text}}`、`{{vars.name}}`、`{{steps.<id>.text}}`、`{{last}}`、`{{trigger.type}}`。

## 输出与运行记录

运行历史保存在 `shortcut_runs`、步骤日志在 `shortcut_run_steps`，文件产物在 `shortcut_run_artifacts`（可下载）。预览（`POST /api/user/shortcuts/preview`）为 dry-run：不写记录、不移动游标、不执行副作用。

## 接口

- `GET /api/user/shortcuts`：列表、模板、模型目录、动作/触发器元数据与插件工具
- `POST /api/user/shortcuts`、`GET/PUT/DELETE /api/user/shortcuts/:id`
- `POST /api/user/shortcuts/preview`、`POST /api/user/shortcuts/generate`
- `POST /api/user/shortcuts/:id/run`
- `GET /api/user/shortcuts/:id/runs`、`GET /api/user/shortcuts/runs/:runId`
- `GET /api/user/shortcuts/runs/:runId/artifacts/:artifactId`
- `POST /api/user/shortcuts/:id/triggers/:triggerId/rotate-webhook`
- 公共 Webhook：`POST /api/shortcuts/hooks/:shortcutId/:token`

MCP 工具：`cr_list_shortcuts`、`cr_get_shortcut`、`cr_preview_shortcut`、`cr_create_shortcut`、`cr_update_shortcut`、`cr_run_shortcut`、`cr_generate_shortcut`、`cr_list_virtual_models`。读取需要 `console:read`，写操作与运行需要 `shortcuts:manage`。

## 权限边界

- 网关与虚拟模型触发只匹配请求所属用户自己的启用快捷指令，按本人权限执行；
- 虚拟模型仅出现在创建者个人 Team 模型库与 `/v1/models`，他人不可见、不可绑定、不可解析；
- 路由队列与改写后的模型均按用户可用模型目录校验；
- 内部模型调用使用用户自己的 API Key 令牌，不绕过授权、积分与用量记录。

## 迁移说明

旧 `routing_groups` 每行迁移为一条快捷指令（保留 id）、一个 `virtual_model` 触发器与一个 `route` 动作；`rotate_cursor` 写入 `shortcut_runtime_state`；`api_keys` / `api_key_models` / `api_key_harness_models` / `api_key_request_model_bindings` 中的 `group/<id>` 改写为 `virtual/<id>`，随后删除旧表。全新安装不再创建 `routing_groups`。
