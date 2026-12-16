# 三家 harness 的权限控制体系:Claude Code / Codex / Grok Build 完整对照

2026-12-13 · 调研文档,基于 `materials/` 下三家源码快照两轮逐行核实。上游调研:`harness-runtime-permissions.md`(2026-12-12,八家横向)、`bypass-mode-entry-survey.md`(2026-12-13,进入 bypass 的确认与持久化)。本文补足纵深:**规则系统、求值顺序、审批与授权记忆、网络/沙箱交互、子代理继承、非交互授权**。

---

## 1. 架构哲学:三种不同的拆法

| | Claude Code | Codex | Grok Build |
|---|---|---|---|
| 模式轴 | 单轴 5 档:`default` / `acceptEdits` / `plan` / `bypassPermissions` / `dontAsk`(+特性门控 `auto`) | 双轴:`AskForApproval`(`untrusted`/`on-request`/`granular`/`never`)× `SandboxMode`(`read-only`/`workspace-write`/`danger-full-access`),UI 预设打包 | 单轴:`default` / `ask` / `auto`(LLM 分类器)/ `always-approve`;plan 会话模式正交 |
| 规则语言 | 统一字符串 `Tool(content)`,内容语义按工具定制 | Starlark DSL:`prefix_rule` / `network_rule` / `host_executable`,文件 `rules/*.rules` | 兼容 Claude 的 `Tool(pattern)` 字符串(解析时改写),pattern 按 glob/domain/前缀三分 |
| 规则层位置 | settings 五级(user < project < local < flag < policy)+ cliArg + session | config 层级逐层追加,`requirements.toml` merge_overlay 覆盖 | requirements(系统)→ managed → 全局 config → git 根→cwd 各层 `.grok/config.toml` |
| 审批授权记忆 | PermissionUpdate:some 写盘、session 级仅内存 | ApprovalStore 会话缓存(按文件粒度)+ config.toml 持久 MCP 审批 + amendment 固化规则 | `PermissionState` TOML,按 repo scope root 存 `~/.grok/sessions/<scope>/` |
| 特殊决胜 | 管线步骤顺序天然保证 deny > ask > allow | 多段命令取最严(Allow < Prompt < PromptUser < Forbidden) | 显式声明"deny > ask > allow,与文件顺序无关" |

三家在同一个抽象位上都有"**规则 → 模式/审批 → 执行**"三层,且都遵守:**规则层先于模式层,deny 不可被任何模式(含 bypass)放宽**。

## 2. 规则系统对照

### 2.1 语法与匹配

**Claude Code**(`src/utils/permissions/permissionRuleParser.ts:93-133`):
- `ToolName(content)`,支持 `\(` `\)` `\\` 转义;`Bash()` / `Bash(*)` = 工具级规则。
- Bash 三分:`exact` 完全相等;`prefix`(`npm run:*`)匹配语义为 `prefix === cmd || cmd.startsWith(prefix + " ")`(词边界防 `ls:*` 匹配 `lsof`);`wildcard`(含 `*`,dotAll 正则)。**allow 前缀/通配规则禁止匹配复合命令**(防 `cd x && evil`),**deny/ask 刻意允许匹配复合命令**(防包裹绕过,`bashPermissions.ts:859-930`)。匹配前剥离重定向、safe wrapper(timeout/nohup 等)与环境变量前缀;deny 规则的环境变量剥离迭代到不动点(源自 HackerOne #3543050)。
- 路径规则(`Edit`/`Read`):**gitignore 语法**(ignore 库),四种根前缀:`~/`(home)、`/xxx`(规则所在 settings 文件的项目根)、`//xxx`(文件系统根)、无前缀(cwd);同时检查 symlink 解析路径;Read deny 规则还把被禁文件从 Glob/Grep 结果里隐藏。
- `WebFetch(domain:host)` 精确 hostname,**无子域通配**。MCP 三级:`mcp__server__tool` / `mcp__server`(服务器级)/ `mcp__server__*`(通配)。裸工具名;`Agent(type)` 可 deny 子代理类型。

**Codex**(`codex-rs/execpolicy/src/parser.rs:332-461`):
- `prefix_rule(pattern, decision)`:按 argv token 前缀,非首 token 支持 `Alts` 多选;`canonical_matching` 做 Unicode 大小写折叠;**禁止通配**。
- `network_rule(host, protocol, decision)`:host+协议(`http|https|socks5_tcp|socks5_udp`)精确小写匹配,禁止通配。
- 规则文件可自带 `match=`/`not_match=` 示例,解析时即校验。
- **BANNED_PREFIX_SUGGESTIONS**(`core/src/exec_policy.rs:64-153`):~80 组前缀(`bash -c`、`rm`、`sudo`、`powershell`…)禁止固化为 allow 规则;启动时还对历史违规做迁移清理。

**Grok Build**(`codegen/xai-grok-permission-rules/src/rules.rs:109-242`):
- 兼容 Claude 语法,解析时改写(`mcp__github` → `github__*`);不认识的前缀跳过并报错。
- Bash:`cmd:*` 转裸前缀(**无词边界检查**),其余按 glob;`WebFetch(domain:x)` 是"主机+子域"匹配(`domain == p || domain.ends_with(".p")`);Read/Edit/Grep 的 pattern 是 glob。
- defaultMode 不进模式枚举而**进规则层**:`bypassPermissions` = 追加 catch-all `Allow Any` 合成规则(`resolution.rs:28-69`)——bypass 被实现为"一条规则",这使 pin 直接跳过该合成即可锁死 bypass。

### 2.2 求值顺序

**Claude Code**(`permissions.ts:1158-1330`),步骤序即优先级:
```
1a 整工具 deny → 1b 整工具 ask → 1c 工具自身检查 → 1d 其 deny → 1e requiresUserInteraction
→ 1f 内容级 ask 规则(bypass-immune)→ 1g 安全检查(.git/.claude/shell rc,bypass-immune)
→ 2a bypass 判定 → 2b 整工具 allow → 3 passthrough 转 ask(→ dontAsk 变 deny / auto 进分类器)
```
- 工具内部同样先 deny 后 ask 后 allow;多子命令任一 deny 即 deny。
- **hook allow 不绕过规则**:hook 允许后仍跑 1a-1g 复核(`toolHooks.ts:321-435`:"hook 'allow' does NOT bypass settings.json deny/ask rules");hook deny 终局;hook ask 强制弹窗。PreToolUse 在权限判定之前;另有 PermissionRequest hook 可在弹窗出现前代答并可持久化规则。

**Codex**(`core/src/exec_policy.rs:366-517`),每段命令独立求值,聚合取最严:
```
命令解析展开 → execpolicy 规则命中(allow/prompt/PromptUser/forbidden 即出)
→ 未命中走 fallback:approval_policy × 沙箱状态合成
   (Never+危险命令 ⇒ Forbidden;OnRequest+沙箱兜底 ⇒ Allow,请求提权才 Prompt)
→ Granular 门控(关掉的 prompt 类别直接 Forbidden)
→ Skip 是否绕沙箱:仅"每段都被显式规则允许"才 bypass_sandbox
→ 沙箱兜底:NeedsApproval 先在沙箱内跑,失败才提权审批
```
- `PromptUser` 是规则可显式要求的"必须真人、无视配置的 reviewer"(`decision.rs:15-17`)。

**Grok Build**(`codegen/xai-grok-workspace/src/permission/manager/mod.rs:569-1450`),15 步判定链,关键短路:
```
磁盘授权热重载 → bash 预解析(tree-sitter 分段+危险评估+protected 路径)
→ GatePreflight(规则决策+bash 门+shell 文件门+symlink fail-closed,deny>ask>allow)
→ 策略 Deny(先于 YOLO)→ YOLO 快速放行(仅排除 shell/hook 强制询问)
→ grants 会话授权短路 → auto:规则 Allow 快速路径 → auto:fast-path/LLM 分类器
→ 沙盒 bash 自动放行 → 策略 Ask/Allow → pre_decision 层(各工具授权查表)
→ prompt_policy 兜底 → 最终弹询问
```
- auto 分类器输入:会话转录(user text + assistant tool_use)+ 项目 AGENTS.md + 安全发现集(非空发现强制走模型);输出严格 JSON `{thinking, shouldBlock, reason}`;连拒/总拒有预算上限,预算耗尽或超时回落到人工询问。

## 3. 审批 UI 与授权记忆

三家都提供 `一次 / 本会话 / 总是` 三档,但**"总是"的持久化落点按目标类型分化**,且都带防过宽/防伪造设计:

| | Claude Code | Codex | Grok Build |
|---|---|---|---|
| 命令前缀 | `Bash(prefix)` → localSettings 持久;可编辑前缀 | 会话级缓存按文件粒度(apply_patch 批量逐文件);持久化走 amendment 写 `default.rules` | `AllowAlwaysBashCommand`(词前缀)/ `AllowAlwaysBashGlob`(用户手写 glob,独立集合);危险动词/执行载体/sed 的 always **钉死为整条命令**;链式脚本段级 grant 上限 5 段,且危险动词永不生成段级 grant |
| 域名 | `WebFetch(domain:h)` → localSettings | `NetworkPolicyAmendment` 写 default.rules + 代理 allowlist 即时更新;批复 host 必须与请求 host 一致 | `AllowAlwaysDomain` per-project 持久;**deny 覆盖子域、allow 只精确**(deny fail-safe 故意比 allow 宽) |
| MCP | `mcp__server__tool` → localSettings | config.toml `plugins.<id>.mcp_servers…tools.<tool>.approval_mode="approve"`;会话缓存键 = (server, plugin, connector, link, tool) 五元组 | `AllowAlwaysMcpTool` 精确 / `AllowAlwaysMcpServer` 整服务器;deny 恒为工具级、无服务器级 deny |
| 编辑 | 越界读 → session 级规则;普通写 → session 级 `setMode acceptEdits`;`.claude/` **只接受 session 级** allow(防永久过宽) | — | `AllowEditsForSession` 显式不落盘;遗留 `edit_policy=Allow` 启动时迁回 Ask |
| 升级为 bypass | (无此选项) | (无此选项) | **每条提示第 0 位固定 `Yes, and don't ask again for anything (always-approve mode)`**,选中即进 bypass 并持久化 |

防伪造(三家都有的意识):
- Claude:deny 环境变量剥离到不动点、allow 禁匹配复合命令、`.claude/` 限 session 级。
- Codex:BANNED_PREFIX 禁固化危险前缀;"allow 规则不授予沙箱放宽"(Explicit escalation approval 才能 widen filesystem);amendment 仅在模型尊重前缀规则时才自动提议(Honor)。
- grok:客户端回传的 grant label **从提示内容重新推导校验**,伪造/收窄的危险标签不落盘;glob 必须覆盖脚本某非 setup 段且拒绝 catch-all。

## 4. 网络 / 沙箱与权限的交互

- **Claude**:网络权限 = WebFetch 域名规则 + WebSearch ask;沙箱(autoAllowBashIfSandboxed)可让"会被沙箱化的命令"跳过 ask 规则自动放行——沙箱是 ask 的替代保障,不是 bypass 的一部分。
- **Codex**:网络是独立子系统——受管网络走 `NetworkProxy` 代理拦截,未知 host 转审批;`Never`+Disabled profile 才算 full access(网络不受限);危险命令在 Never 下 Forbidden 而非放行;Windows 沙箱缺位时 managed 文件系统限制保守转 Forbidden。
- **grok**:SandboxMode 三档 Off/Observe/Enforce(默认 Off,env > rollout > workspaced.toml,项目层只能收紧);Enforce 下网络请求 hold-and-ask((call,host,port) 停驻卡片);沙盒激活 + AUTO_ALLOW_BASH 时 bash 自动放行(`sandbox_may_auto_allow_bash`)——**沙箱本身可以成为放行的理由**;授权库在沙盒开启时由 daemon 代管,被命令植入的授权文件不生效。

## 5. 子代理继承

- **Claude**:子代理 `permissionMode` 可覆盖父模式,但父处于 bypass/acceptEdits/auto 时不可覆盖;teammate 经 CLI flag 继承,planModeRequired 时不继承 bypass("Plan mode takes precedence over bypass permissions for safety");`Agent(type)` deny 规则过滤可用代理。
- **Codex**:子代理完全继承父**当前 turn 的实时运行时状态**(approval_policy + 权限档案快照),不用持久配置旧值;requirements 层可禁止放宽;execpolicy 有专门的 `InheritedExecPolicy` 搬运校验("inherited execution policy requires a managed-only destination")。
- **grok**:子代理 frontmatter `permissionMode` 仅 `BypassPermissions` 接线,实现为 OR 进父会话的 yolo 布尔——只能抬到与父同级,不能把问询会话变成静默;pin 下 bypass 降级为 Default;plugin 代理永远 Default;子代理工具请求的提示仍由父会话呈现。

## 6. 非 TUI / 非交互授权

- 三家口径一致:**显式参数即授权,无弹窗**。Claude `-p` 完全跳过 setup 弹窗,授权靠 flag/settings,`--permission-prompt-tool` 可把 ask 转交宿主 UI;Codex `--yolo` 直接映射 danger-full-access+never,线程若仍配置问人则启动即 stderr 警告并建议 `approval_policy="never"`;grok headless 同吃 `--yolo`/`--permission-mode`,无提示能力的客户端对 classifier Block **静默拒绝**(fail-closed)。
- 环境变量都被刻意排除在 bypass 之外:Claude 无 bypass 专用 env;grok `GROK_DEFAULT_PERMISSION_MODE` 只接受 auto/ask("so bypass cannot inherit from the process environment")。

## 7. bypass-immune 硬地板(三家清单合并)

1. 显式 deny 规则 / managed deny(三家恒胜模式)。
2. 危险命令:Codex 在 Never 下 Forbidden;grok 保护文件(hub 路径)恒询问;Claude 安全路径(`.git/`、`.claude/`、shell 配置)与 `requiresUserInteraction` 工具 bypass-immune。⚠ grok 的 TUI/manager 主路径 YOLO 快速放行**未排除 protected_edit**(只排 shell/hook 强制询问),hub 路径才先弹——这是对方实现的可疑点,ba 不应照抄,受保护文件地板应放在 bypass 之前。
3. 模式进入硬闸:Claude root/sudo exit(1)+ 组织 killswitch 可中途压回;Codex 危险命令裁决;grok 策略 pin(`disable_bypass_permissions_mode`)+ 环境变量防注入 + 非 trusted 层 catch-all Allow 在 pin 下被丢弃。
4. 信任门正交:untrusted 目录的项目配置/hooks/规则全部禁用(grok:"An untrusted clone must not contribute allow/deny/ask rules";Codex 项目 config/hooks/execpolicy 禁用;Claude bypass 弹窗接受状态排除 projectSettings,防 RCE)。
5. hook ask / shell 门 fail-closed:symlink 不可解析等分析失败一律询问,不默认放行。

## 8. 对 ba 的设计启示(与 `blora-permission-model.md` 衔接)

已定规则模型(effect/target/scope、hard deny 不可放宽)与三家全部兼容。本调研补充的增量要求:

1. **同层冲突序**:deny > ask > allow 不应依赖文件顺序——三家都显式声明求值序(管线步骤序 / Ord 最严 / 显式注释)。规则匹配按"目标类型"定制语义(命令前缀词边界、路径 gitignore+根前缀、域名精确 allow/子域 deny),ba 现有 `RuleTarget` 四类可对应补齐语义。
2. **deny 的防绕过细节**要进匹配器:deny/ask 匹配复合命令、allow 不匹配;环境变量/重定向剥离;symlink 解析路径双查;分析失败 fail-closed 转 ask。
3. **会话级授权档**是三家共有的中间层(AllowSession/ApprovedForSession/allow-edits-session),落 `blora-permission-model.md` §5.1 的 `AllowSession`,生命周期 = 会话内存,随会话销毁。
4. **"总是允许"按目标类型分化落点 + 防过宽**:危险前缀禁固化(Codex BANNED_PREFIX 思路)、危险命令 always 钉整条(grok)、deny 覆盖面故意比 allow 宽(grok 域名)、客户端回传 label 重推导(grok)。
5. **bypass 实现方式的取舍**:Claude 当作模式、Codex 当作轴、grok 当作一条 catch-all allow 合成规则——grok 的做法让"锁死 bypass"退化为"跳过一条规则",pin 机制简单;但 catch-all allow 会让其他规则层的表达复杂化。ba 若保持模式枚举,可参考 grok 把 defaultMode 编译进 resolution 的合成规则思路用于 auto/acceptEdits。
6. **分类器(auto)的失败语义**三家一致:超时/无效/预算耗尽 → 转人工或拒绝,绝不自动放行;连拒有预算上限。这与 `harness-runtime-permissions.md` P2 的影子审核结论互相印证。
7. **网络独立成子系统**(Codex 代理拦截+批复 host 一致性校验;grok 域名双层+egress 代理 hold-and-ask),不要合成进单一权限开关;沙箱激活可作为"自动放行的理由"(grok)或"ask 的替代保障"(Claude),两种语义需明确选择。
8. **grok 的 protected_edit 观察**(§7.2)作为反面教材:受保护路径的地板必须位于 bypass 判定之前,并配行为测试。

## 9. 三家快照的局限说明

- codex 快照明显新于公开"经典"版本:`--full-auto` 已移除、`PermissionProfile`/Granular/guardian 为新概念;`skill_approval` 字段未在 core 中找到强制执行点。
- claude-code 快照为反编译重建产物(2.1.88),`docs/` 无用户向权限文档;PowerShell 工具的安全检查是否与 Bash 逐项对齐未逐行核对。
- grok-build 快照的 `allow_bash_execute` 授予 UI、`ToolApprovalPolicy` 租户配置入口未追到来源。
- 以上"未找到"均已在各轮报告中如实标注,不作为设计依据。
