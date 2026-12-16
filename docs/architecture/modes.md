# 模式定位

Blora 的 Code、Work、Agent 三种模式共用一个 Runtime 和同一套事件模型。三种模式在提示词、工具集和默认行为上有区别。Imagine 是单独的图像生成模式，本文不展开。

| 模式 | 定位 | 设计参考 | 核心能力 |
|---|---|---|---|
| Code | 编码 | Claude Code、Codex、Grok Build | 读改代码、运行测试与构建、Git、代码审查、计划 |
| Work | 工作产出 | 办公与调研类代理 | 联网检索、读取 PDF/Office 文档、生成报告与表格文件、定时任务 |
| Agent | 长期自主助理 | Hermes Agent | 目标拆解、委派与定时、自我学习闭环（技能沉淀、记忆、跨会话检索） |

参考项目只用来对照设计思路。Blora 的实现全部从零编写，不复制其他 harness 的代码。

## 工具集

工具集由 `ToolRegistry::specs_for(mode)` 决定，提示词里的工具清单与实际下发的工具一致。

| 工具 | Code | Work | Agent |
|---|---|---|---|
| 文件、shell、Git、`apply_patch`、`update_plan`、`tool_search`、`skill`、`delegate`、`subagent`、记忆工具 | ✓ | ✓ | ✓ |
| `grep`、`artifact`、`structured_output` | ✓ | ✓ | ✓ |
| `notebook_edit`、`lsp` | ✓ | | ✓ |
| `view_image`；`read_file` 对图片文件直接返回图像 | ✓ | ✓ | ✓ |
| `ask_user` | ✓ | ✓ | ✓ |
| `enter_plan_mode` / `exit_plan_mode`（会话级 plan mode） | ✓ | ✓ | ✓ |
| `web_search`、`web_fetch`、`read_document` | ✓ | ✓ | ✓ |
| `schedule` / `schedule_task` | | ✓ | ✓ |
| `goal`、`team`、`team_task`、`workflow` | | ✓ | ✓ |
| `execute_code` | ✓ | | ✓ |
| `browser` | | ✓ | ✓ |
| `computer` | | | ✓ |
| `edit_image`、`generate_video`、`text_to_speech`（Imagine 也可用） | | ✓ | ✓ |
| `vision_analyze` | ✓ | ✓ | ✓ |
| `skill_manage`、`session_search` | | | ✓ |

子代理沿用父会话的模式。例如 Code 或 Work 会话派出的 research 子代理也能联网。只读角色（research、review、plan）只拿到只读工具。MCP 与插件工具默认由 `tool_search` 延迟启用；MCP 的 resources/prompts 通过 `mcp_list_*` 工具访问。

## 提示词

稳定 system 块的结构是“身份 + 模式策略 + 通用规则”。每种模式的内容字节稳定，可以命中前缀缓存。

- Code：先读后改，做最小改动，修根因；改完运行最相关的构建或测试，并用 `git_diff` 自查；不擅自 push 或改写历史；代码审查按严重度列出问题并给出 `path:line`。
- Work：先确定交付物和格式；较长的成果写成文件；先读用户提供的资料，再用 `web_search` 检索，用 `web_fetch` 阅读原文；非显而易见的事实要注明来源；数字用 shell 计算。
- Agent：用 `update_plan` 推进目标；能独立完成的部分用 `delegate` 委派，并给出完整说明；用户提到以前的工作时，先用 `session_search` 查历史；持久事实用 `remember` 保存；完成复杂任务后用 `skill_manage` 沉淀做法；只能根据本会话的亲身经验创建技能。

## 自我学习闭环（Agent）

- **技能**：`skill_manage` 可以创建、更新、删除 `.blora/skills/<name>.md`（`scope=workspace`）或 `$BLORA_HOME/skills/<name>.md`（`scope=global`），不需要确认。
  - 每次写入都记录 `skill.changed` 事件，事件中带有修改前的内容 `previous`，便于查看和撤销。
  - 名称只能使用小写字母、数字、`-` 和 `_`，内容最多 24 KB。
  - 新技能在下一轮请求中就会出现在技能列表里。
- **记忆**：`remember`、`forget` 会立即改写 `.blora/memory.md`；回复里以 `Remember:` 开头的行也会保存为记忆。会话摘要不再写入记忆，以免上下文越积越大。
- **历史检索**：`session_search` 查询 SQLite FTS5 全文索引（trigram 分词，支持中文）。索引覆盖用户消息、助手回复、问答和压缩摘要，不包括当前会话和子会话；登录用户只能检索自己的会话。

## 联网与文档（Code、Work、Agent）

- `web_search` 自动优先选择已配置后端：`SEARXNG_URL`、`BRAVE_SEARCH_API_KEY`、`TAVILY_API_KEY`、`EXA_API_KEY`。都未配置时轮换匿名 DuckDuckGo HTML、Exa MCP 和 Parallel MCP 搜索。匿名服务可能限流或拒绝请求，查询会发送给相应服务。
  - Blora 直接调用各服务公开的 HTTP 接口，没有引入任何 SDK。
  - 没有配置凭据时使用匿名搜索轮换。
- `web_fetch` 只抓取 http(s) 地址，HTML 转成可读文本。
  - 防护：拒绝私网、回环和链路本地地址，DNS 解析和每次重定向都会检查；最大 2 MB，超时 20 秒。
  - `BLORA_WEB_ALLOW_PRIVATE=1` 可以关闭私网拦截，只适合可信内网。
- 前台联网搜索和网页读取按权限策略、网络宿主开关及 Web 域规则判定。Auto 模式在宿主允许联网且域规则允许时放行，未获准时进入审批；`BLORA_NETWORK=0` 可由宿主硬性禁网，`BLORA_NETWORK=1` 只影响 Shell 网络命令。后台联网仍须在联网设置中显式开启。
- `read_document` 读取 `.pdf`（需要系统安装 `pdftotext`）、`.docx`、`.xlsx`、`.pptx`。Office 文件由内置的 zip 解析器加 `flate2` 解压读取，不依赖外部程序。

## 向用户提问

`ask_user` 会写入 `input.requested` 事件，运行状态变为 `waiting_input`。一次调用可以混合 1 到 6 道题：单选、多选、判断、主观、文件夹和文件。界面通过 `Runtime::answer_input` 或 `POST /api/sessions/:id/input` 写入 `input.provided`，运行随即继续。答案是一段文本，每题一行，形如 `1. 标题：内容`。

- 单选、多选和判断会自动附带「其他」。选中后才出现输入框，空内容不能提交。提交时输入的文字替换「其他」。
- 文件夹和文件题在提问对话框里选择工作区内的路径，不能跳出工作区。
- TUI：提问打开对话框。题目标题在顶部横向排列，点击或按 ← → 切换；在目录里 ← 返回上级、→ 进入文件夹。↑ ↓ 移动选项，到列表两端再按则换题。Space 选择，Enter 在全部答完后提交，Esc 跳过。文本框单独成行并带输入提示。打开时通过终端 OSC 通知一次。
- Web：提问打开标题为「Blora 提问」的对话框，并在浏览器允许时发一次通知。Esc 或关闭等于跳过。
- 无人值守的运行（CLI `--print`、后台任务、子代理）不会阻塞，不会打开对话框或发通知，会直接告诉模型“无法询问，请自行判断并说明假设”。
