# Agent 运行权限：八个 harness 的差异与 Blora 改造建议

2026-12-12 · 静态源码对照与设计建议，不是已实现的功能。Blora 基于 `703ba2d` 加调研时工作区，特别是 Web 权限相关代码尚有未提交改动。外部路径相对 `materials/`，仅描述本地快照；不运行第三方代码，不把产品名称当成版本保证。后续 Blora 权限设计与实施记录见 `docs/plans/blora-permission-model.md`。

**当时的结论：先把「能做什么」「谁能批准」「实际在哪执行」拆开，再加自动审核。** 用户选择少弹窗不代表同意在宿主机执行任意代码；批准一次工具也不代表批准工具内部的所有操作。当前实施以 Auto 为未指定模式时的默认，继续保留 Plan、单次授权和执行隔离边界。

## 横向对照

同一个问题最容易看出差异：**没人在场时，遇到尚未授权的操作，谁来决定？** Codex 的 never 不产生新同意，Qwen 的 dontAsk 拒绝剩余询问，OpenCode 非交互默认拒绝待询，Kimi print 却进入自动批准。Pi 则未必会产生审批请求。因此 Blora 的 `interactive=false` 应只表示没有人工通道，自动化要另外声明授权范围。

### Claude Code：Auto 审查的是上下文中的动作，不是跳过权限

**调研时的现行文档**：[Auto mode 配置](https://code.claude.com/docs/en/auto-mode-config) 与 [Permission modes](https://code.claude.com/docs/en/permission-modes)。注意两层规则不是同一种语言：

- 工具权限规则先判定，`permissions.deny` 硬拦，内容型 `permissions.ask` 默认仍询问。分类器中的 `hard_deny` 不可豁免，`soft_deny` 可由明确具体的用户授权或 `allow` 豁免；`environment` 描述可信环境。自然语言规则不是操作系统强制限制。默认信任范围包含工作目录和仓库已配置的远端，不能把它理解成默认禁止向主分支推送。
- 自动审核配置读用户、托管和显式 settings/SDK 来源，不接受仓库项目及项目本地设置放宽。四组列表自定义时要用 `"$defaults"` 保留相应默认项。`classifyAllShell` 可让原本窄范围免审的 Shell 操作也送审。`claude auto-mode defaults` 与 `claude auto-mode config` 可对照默认值与生效配置，但不能据此看到所有服务端规则。
- 拒绝和没有得到裁决不同，后者也不执行。连续 3 次或累计 20 次阻断会触发回询机制；无审批宿主的 `-p` 可以继续做别的事，不是批准被挡动作。普通子代理有启动前任务审核、执行时沿用父规则、交接时检查工作与报告三个阶段；交接异常可带警告交付，团队成员另有例外。

**本地快照**：`claude-code-source-code/package.json:3` 为 2.1.88，以下路径相对其 `src/`。`utils/permissions/permissions.ts:480,593,1241` 先走普通权限，对待询问项保留必须交互和不可自动批准的检查，再尝试 acceptEdits、安全工具快速路径和分类器。`utils/permissions/permissionSetup.ts:510` 在模式切换时暂移、恢复危险的宽泛允许规则。

`utils/permissions/yoloClassifier.ts:302,445,1019,1314` 将启动指令、用户输入、历史工具动作和本次请求送审，而非直接采用助手的自我辩护或工具输出。存在结构化工具结果和分阶段复核分支。`:1202`、`utils/permissions/permissions.ts:818,1023`、`utils/permissions/denialTracking.ts:12` 区分结果无效、服务不可用、上下文过长和重复拒绝。不可用默认拒绝，特定开关下回普通权限；快照部分禁止提示场景会中止。

**不能照抄旧版本的三处**：`utils/settings/settings.ts:931`、`utils/permissions/yoloClassifier.ts:494` 仍读 local，且外部配置未呈现现行四组列表的完整合并语义；`tools/AgentTool/AgentTool.tsx:1284`、`tools/AgentTool/runAgent.ts:420`、`tools/AgentTool/agentToolUtils.ts:404` 的启动检查有内部版本分支，交接检查的是过滤后的轨迹；`utils/permissions/yoloClassifier.ts:47` 引用的提示文本不完整，无法由快照还原线上分类器。Blora 应借鉴授权来源隔离与失败处理，不宜照搬默认可信远端或依赖特定模型。

### Codex：什么时候问、问谁、在哪里跑是三个选择

路径相对 `codex/codex-rs/`。

- `protocol/src/protocol.rs:1181` 定义 untrusted、on-request（默认）、granular、never；此快照的 on-failure 是兼容别名。`protocol/src/config_types.rs:190` 另选 user 或 auto_review。never 并不扩大可写路径，也不意味着任意操作都能执行。
- `execpolicy-rules/src/decision.rs:9`、`execpolicy-rules/src/policy.rs:586` 对多个结果取最严：Allow、Prompt、PromptUser、Forbidden。`core/src/exec_policy.rs:424,732,868` 对未命中动作结合命令风险、审批配置和沙箱回退。只有所有分段都有显式允许才产生规则层的免沙箱标志；拒读约束另行保留。规则读取失败可能告警并退到强制规则或空策略，不能宣称所有配置错误都拒绝。
- `core/src/tools/approvals.rs:602,689` 保留强制人工，hook 允许和自动审核不能代替它。`ext/guardian-reviewer/src/routing.rs:100`、`ext/guardian-reviewer/src/completion.rs:113` 区分缓存、重新审核和人工；超时、解析错误、授权失效不放行。`core/src/tools/sandboxing.rs:92` 仅缓存会话级批准且要求所有键命中；持久前缀规则是另一种操作。
- `sandboxing/src/manager.rs:47,412` 有平台相关后端；`core/src/tools/orchestrator.rs:382,457` 区分一般失败与可申请放宽约束的沙箱拒绝。扩大权限不能把原自动批准直接拿来重试。`core/src/agent/child_config.rs:222`、`core/src/agent/control/spawn.rs:480` 传递审批策略、审核者与权限快照，环境权限受所有者上限约束。

**最值得借鉴的是 PromptUser。** 例如用户要求“每次发布都必须问我”，这不应与“未知命令可以请审核器判断”共用一个无差别的 Ask。

### Grok Build：把分类器失败和策略拒绝分开

路径相对 `grok-build/crates/codegen/`。这里不只有协议，还有管理器、分类服务和执行后端。

- `xai-grok-permission-rules/src/resolution.rs:278,488` 处理配置来源、信任与管理锁；`xai-grok-permission-rules/src/policy.rs:214,280` 按 deny、ask、allow 匹配，检查命令分段和原生路径的链接目标。`xai-grok-workspace/src/permission/manager/mod.rs:739,1275` 在 YOLO 前处理拒绝，Shell/hook 的强制确认有别于普通 ask。最终仍有 PromptPolicy。
- `xai-grok-workspace/src/permission/auto_mode/mod.rs:1085,1442` 有快速判断、启发式和独立模型。静态风险信号限制启发式放行；有风险信号且模型响应畸形，不能回落为启发式允许。`xai-grok-shell/src/session/acp_session_impl/sampler_turn.rs:806` 接入可指定模型的串行分类器，父子可共享。
- `xai-grok-workspace/src/permission/manager/mod.rs:1000`：分类器 Block 在可提示客户端可转人工，否则先拒绝并允许继续尝试，连续 3 次或累计 20 次后走提示路径；超时或不可用也走提示策略。阈值见 `xai-grok-workspace/src/permission/manager/request_classification.rs:7`。这不是给硬 deny 设重试次数。
- `xai-grok-config/src/sandbox_mode.rs:8,311` 默认 Off，Observe 观察网络，Enforce 才强制。`xai-grok-sandbox/src/command/detect.rs:211`、`xai-grok-sandbox/src/command/backend.rs:226` 此快照的命令后端只注册 macOS Seatbelt；缺后端时显式 Enforce 与远端灰度的降级处理不同。`xai-grok-workspace/src/permission/sandbox_gate.rs:244`、`xai-grok-workspace/src/sandbox/result_path.rs:201` 将例外绑定具体授权，命令最多重放一次。`xai-grok-shell/src/session/acp_session_impl/spawn.rs:364` 可复用父权限管理器与拒读规则。

### Qwen Code：先做工具检查，再对剩余询问应用模式

路径相对 `qwen-code/packages/harness/core/src/`。`tools/tool-checkers/rule-precedence.ts:9,452` 的整工具规则是 deny > ask > allow，参数由工具检查。`permissions/manager/permission-manager.ts:96`、`tools/tool-checkers/mode-layer.ts:24` 区分 default、acceptEdits、dontAsk、yolo、auto；托管 ask 可强制人工，yolo 仍有不可绕过项，auto 缺分类器拒绝。`permissions/ask-handler/ask-handler.ts:607` 裸无头模式普通 ask 可经 hook 决定，否则拒绝。`permissions/manager/tool-check.ts:145,198` 批准后复查。

`permissions/settings/persist-permission-update.ts:81,347` 将一次、会话、本地、用户和项目持久规则分开。`agents/run-subagent.ts:195,322` 父级非默认模式可动态生效，受限 fork 保留限制，计划状态独立。另见 `qwen-code/packages/core/src/sandbox/execute-sandbox.ts:29`：选择沙箱执行时再分派 bwrap/Landlock，有后端不代表默认启用。

### OpenCode：单个资源最后匹配，多资源取最严

路径相对 `opencode/packages/`。`schema/src/agent.ts:55` 基线宽松，敏感文件读另问；`core/src/plugin/plan.ts:33` 禁普通编辑后为计划目录开例外。`core/src/permission.ts:175,364`、`core/src/permission/policy.ts:66` 先 agent 后 session，同一资源最后匹配，未匹配 ask；一次操作涉及多个资源时才取 deny > ask > allow。配置拒绝短路，always 依据工具给出的保存模式记入项目，只补待询项。

`core/src/shell/permissions.ts:35` 分析命令和外部目录，解析失败且存在 Shell deny 时阻断，否则请求不可记忆的批准。`cli/src/run/noninteractive.ts:98` 无人默认拒绝待询，自动选项可逐次允许而不推翻已拒绝项。`core/src/session.ts:330` 继承父会话规则，不等于复制父 agent；`core/src/plugin/agent.ts:63` 的 Explore 允许 Shell，提示中的只读意图不等于执行隔离。

### Kimi CLI：授权记住的是动作，不一定是目标

路径相对 `kimi-cli/src/kimi_cli/`。`soul/approval.py:172,242,337` 先看 YOLO/AFK，再看会话动作缓存，再由人选择一次、会话或拒绝；同动作待审项可一起通过。`tools/shell/__init__.py:92` 前台命令共用 `run command`，因此批准本会话动作比批准当前命令宽。`tools/file/write.py:64,137` 将工作区内外编辑分开，外部须绝对路径，不是统一拒绝。`tools/file/plan_mode.py:25` 限制计划写入，不能代替 Shell 沙箱。

`cli/__init__.py:624` print 当次 AFK 自动批准；`soul/agent.py:277,354,447` 可恢复会话授权，子代理共享审批状态和队列，工具列表另筛。Blora 可以借鉴集中队列，但不宜用一个 `shell` 字符串作为整场会话的授权键。

### Hermes Agent：风险命中后才进入 smart

`hermes-agent/`：`hermes_cli/config_defaults.py:286,1620` 默认 local + smart。`tools/terminal_tool.py:1669` 在前后台命令执行前共用检查。`tools/approval.py:1303,1331,1440` 区分宿主挂载、硬限制、关闭审批、永久规则和风险匹配。普通宿主路径下，灾难性操作等硬限制先于 YOLO；smart 的批准仅限本次，升级后人工可选择一次、会话或永久（`:988,504`）。无宿主挂载的部分隔离后端跳过常规检查，仍检查用户 deny；Docker 默认联网，不能据此推断数据出不去。

`tools/approval.py:772,841,1461` 区分 quiet、cron、无人值守平台与普通无交互通道的本地调用，前者默认拒绝未获永久授权的危险命令，后者可能放行。`tools/code_execution_tool.py:778` 和 `tools/approval.py:1512` 还区分脚本整次审批与桥接命令检查。Blora 应显式标记后台策略，不能从是否有终端推断用户同意。

### Pi：先选择给哪些工具，再由扩展补充检查

`pi-mono/packages/coding-agent/`：`src/core/settings-manager.ts:86`、`src/main.ts:583` 默认提供 read/bash/edit/write；`src/core/agent-session.ts:745` 的 `tool_call` 扩展可拦截，没有扩展就没有这层确认。`src/core/tools/bash.ts:133,288` 默认本机执行，`src/core/tools/path-utils.ts:46` 允许绝对路径。`src/core/project-trust.ts:74` 的项目资源信任不等于工具授权。`examples/extensions/permission-gate.ts:10` 是示例，不是默认策略；`docs/security.md:3` 将强隔离交给外部环境。适合开放执行接口，不宜把可选扩展当作多用户环境的唯一防线。

其余两个目录不单列为执行引擎：`zcode-ai-connect/README.md:31`、`zcode-ai-connect/pi-connect-services/index.js:149` 是模型接入和服务启动；`BloraDesign3-ARCHIVE/original/Blora-Design-Reference/README.zh-CN.md:1` 是前端设计参考。

## Blora 今天实际怎么判

以下是策略函数的返回值，不等于工具一定对模型开放，也不表示操作系统已强制执行。见 `crates/blora-policy/src/lib.rs:28,229,281,307,340,420,920`。

| 请求 | default | acceptEdits | plan | bypassPermissions |
|---|---|---|---|---|
| 普通工作区文件读 | 放行 | 放行 | 放行 | 放行 |
| 普通源码写 | 询问 | 放行 | 拒绝，计划文件例外 | 放行 |
| 识别为敏感的文件读 | 询问 | 询问 | 询问 | 放行 |
| 只读 Shell，如 `ls` | 询问 | 放行 | 放行 | 放行 |
| 普通变更 Shell | 询问 | 询问 | 拒绝 | 放行 |
| 识别为联网的 Shell，未开网络 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |
| `code_exec`、桌面控制、进程控制策略 | 询问 | 放行 | 拒绝 | 放行 |
| Web 工具，宿主未设、无偏好、普通前台 | 询问 | 询问 | 拒绝 | 询问 |

1. **调研快照中的模式名称与实际决策。** 当时 `crates/blora-policy/src/lib.rs:58,74,92` 的 `auto` 是 Yolo 的别名，不是自动审核；Shift+Tab 不循环到 Yolo。后续策略已改为 Auto 独立审查窄范围本地检查命令，默认策略详见 `docs/architecture/execution-and-permissions.md`。
2. **入口与执行分开。** `crates/blora-runtime/src/run_options.rs:80` 先取显式模式，再看只读和旧 `auto_approve`；`coordinator_run_setup.rs:111` 还读取会话并持久化显式模式。`coordinator/permission.rs:146` 在调度时重读会话。`coordinator_tool_policy.rs:140` 检查启用范围、角色、只读及前置 hook；`coordinator_tool_lifecycle.rs:63` 在 Plan 隐藏 MCP/插件。`coordinator_tool_dispatch.rs:103,195` 的 MCP 调用和宿主工具另有路径，宿主判断用 `options.permission_mode()`。不要把目录隐藏或 `Policy::mcp_server` 的返回值直接当作逐次调用裁决。
3. **审批已有可复用入口。** `crates/blora-runtime/src/approvals.rs:38` 记录 pending、路由到父会话、发事件，再处理 Manual、AllowAll、DenyAll、AllowReadOnly、Auto(handler)。Auto 收到 ID、能力与摘要，可允许、拒绝、转人工；转人工等待上限 300 秒，不是分类器调用超时。`coordinator_tool_dispatch.rs:233,271` 的普通工具只在 interactive 时把 `ApprovalRequired` 送入该路径，批准后以 `Policy::granting()` 重试。`crates/blora-policy/src/lib.rs:192,428` 的布尔授权不覆盖 Deny，但对该副本上的 Ask 不区分目标。不能简单给后台任务配置 Auto 就假设所有询问会进入审核。
4. **Plan 退出需要独立信任来源。** `crates/blora-tools/src/interaction_schemas.rs:65` 暴露 `approve`，`crates/blora-runtime/src/coordinator/permission.rs:79` 只在交互且参数未批准时等待审批，随后恢复先前模式。工具参数是提议，不应充当用户对模式改变的授权。只读角色另受调度限制，不等同于普通 Plan 会话。
5. **执行环境不统一。** `crates/blora-exec/src/shell_api.rs:64` 检查命令后交给执行后端。`isolation.rs:45,57,88,126` 中 Local 直接使用宿主，Sandbox 在网络命名空间不可用时回到清理环境的宿主 Shell；Bwrap 只读映射宿主根、工作区可写且断网，不能承诺宿主文件不可读；Container 挂工作区且禁网。`crates/blora-runtime/src/coordinator_code_execution.rs:19,42` 检查代码能力后交给 `crates/blora-ptc/src/lib.rs:55,82,228`，后者直接启动 Python/Node，桥接工具过滤不等于解释器隔离。这些结论仅针对所列路径，不代表所有连接器都使用同一后端。
6. **保留已经做对的部分。** `crates/blora-runtime/src/agents/roles.rs:66` 对子角色取允许集合交集、拒绝集合并集，继承只读。工作区版本 `crates/blora-runtime/src/web_access.rs:320,369,394` 区分 search/fetch、后台与多用户上限，在等待前后复核快照、会话模式和取消状态。适合推广的是复核机制，而非把所有网络能力合成一个开关。

## 改造顺序与验收

### P0：先让现有模式名副其实

- Plan 退出分成「提交计划」和「批准切换」。仅可信 UI/SDK 的审批响应可恢复先前模式，绑定计划摘要与会话版本；无人值守缺授权就保留计划，不恢复更宽权限。只读角色不可通过切模式提升权限。
- `acceptEdits` 只自动批准工作区普通编辑及已确认安全的读取。脚本执行、桌面控制、进程输入、敏感配置和未知外部写操作独立询问。先给现有自动化提供明确的能力迁移清单；同步修正 CLI、TUI、Web 与 SDK 的模式说明。
- 新审核策略用 `reviewed`，不复用 `auto`。旧配置读到 `auto` 时提示其历史含义，迁移须显式选择；新输入拒绝歧义别名。已存规范值 `bypassPermissions` 不悄悄改义，不加入普通模式循环。
- 后端报告实际可强制的读写根、出网、环境继承和执行位置。要求强隔离却无法满足时停止，不静默降为 Local；脚本和后台进程也必须满足相同约束。未实现统一启动前，在强隔离配置禁用不符合要求的入口。

### P1：复用审批管线，改成按动作授权

`blora-policy` 负责纯决策，`blora-runtime` 负责取得同一份有效策略快照和审批，`blora-exec` 与各适配器负责落实。先接文件、Shell、Web，再接宿主工具、MCP、插件、脚本桥、工作流和子代理；并行预计算也要在实际访问之前检查，不能只在返回结果时检查。

1. 将请求规范化为主体、父链、工作区、会话、调用 ID、能力、目标、参数摘要、执行后端、策略版本。路径含真实父目录，命令含工作目录和完整操作，MCP 含服务身份与工具，网络含目的地与发送数据类别。未知效果不按只读处理。
2. 先取宿主、租户、角色、父任务、Plan、后端能力的交集。硬拒绝不可被白名单、hook、审批器或 Yolo 放宽。其余规则采用明确顺序：拒绝、强制人工、窄范围允许、模式默认；多目标逐项取最严格结果。把「必须人审」和「可自动审核」分成不同结果。
3. `approvals.rs` 保留记录、事件及父会话路由；用一次性、可原子消费的授权代替通用 granted。批准前展示目标与副作用，执行前重新比对身份、动作摘要、策略修订和隔离状态；变更即失效。优先支持一次，之后才做可撤销的会话规则。子任务只继承上限，不复制一次性授权。
4. 仅向审计事件写入脱敏目标、命中规则、决策来源、实际隔离、耗时和失效原因。不要将密钥、完整脚本或敏感 URL 当作可检索的审批日志。

### P2：调研建议增加可选自动审核，而非第二个全权模式

先用离线回放和只记录不执行的影子审核，对照人工结论。审核器只接收可审核请求、用户原始授权范围、必要的脱敏上下文和结构化动作；仓库内容与工具返回不是授权。审核器无工具、无写配置能力，外部模型须先获数据发送许可。结果为单次允许、拒绝或转人工；超时、无效输出、预算耗尽均不自动允许。连续拒绝停止自动重试，交互转人工，后台返回结构化阻塞原因。按能力统计误放、误拦、人工接管、延迟和成本，不以减少弹窗为唯一目标。

| 回归场景（建议新增） | 必须观察到的行为 |
|---|---|
| Plan 仅收到模型提交的批准字段 | 保存提议，不提升权限 |
| 普通编辑后请求执行项目脚本 | 文件授权不等于代码执行授权 |
| 沙箱不可用或脚本后端缺少网络隔离 | 强隔离任务在启动前失败 |
| 批准期间更换路径、工作区、MCP 实例或策略 | 旧授权失效；并发重复消费仅一次成功 |
| 子代理、脚本桥、延迟工具请求同一受限动作 | 与直接调用适用相同硬限制，父链可追溯 |
| 仅允许 Web 搜索，随后请求抓取或命令联网 | 分开判定，不传播授权 |
| 审核器超时、无交互、用户取消或模式收紧 | 不执行，不遗留可重放的 pending 授权 |

验证边界：`cargo test --offline --locked -p blora-policy --quiet` 通过 8 项；这不覆盖运行时、真实沙箱或上述拟新增场景。
