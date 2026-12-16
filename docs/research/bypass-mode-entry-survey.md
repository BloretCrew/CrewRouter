# Bypass 模式的进入确认与持久化：Claude Code / Codex / Grok Build 三家对照

2026-12-13 · 调研文档,基于 `materials/` 下三家源码快照逐行核实。补充 `harness-runtime-permissions.md`(2026-12-12,八家横向)未覆盖的角度:**进入最宽松模式的确认时机、确认状态是否跨会话记住、非交互授权**。

调研时的动因:当时 ba 每次启动都强制重新确认 bypassPermissions(`blora-tui/src/lib.rs:230` 把 `permission_mode` / `confirmed_permission` 硬编码重置为 `Ask`,确认状态只活在内存)。2026-12-14 的权限模式实施已改变这一行为，当前状态见 `docs/plans/blora-permission-model.md`。

---

## 1. 三家核心事实(逐行核实)

### 1.1 Claude Code(`materials/claude-code-source-code`)

- 模式:`default` / `acceptEdits` / `plan` / `bypassPermissions` / `dontAsk`(未预授权直接拒绝,主要给子代理),内部另有特性门控的 `auto`。`src/types/permissions.ts:16-38`。
- **bypass 确认弹窗只在启动 setup 流程出现一次,接受即永久持久化**:`src/entrypoints/interactiveHelpers.tsx:219-223` 触发条件是 `!hasSkipDangerousModePermissionPrompt()`;接受时写用户级 settings(`src/components/BypassPermissionsModeDialog.tsx:31-36` → `updateSettingsForSource("userSettings", { skipDangerousModePermissionPrompt: true })`)。此后每次以 bypass 启动都不再弹。
- **会话中途 Shift+Tab 切入 bypass 不弹任何确认**(`BypassPermissionsModeDialog` 全库仅一处引用),只有状态栏红色标识。`auto` 模式反而有首次 opt-in 弹窗(`PromptInput.tsx:1452-1493`)。
- Shift+Tab 只在会话以 bypass 或 `--allow-dangerously-skip-permissions` 启动时才轮换得进 bypass(`permissionSetup.ts:939-943`)——"进入授权"前移到启动参数。
- 防滥用三重门:环境硬门(root/sudo 直接 `exit(1)`,无网沙箱例外,`setup.ts:397-440`)→ 组织级远程 killswitch(可中途把 bypass 压回 default,`bypassPermissionsKillswitch.ts:19-47`)→ 一次性弹窗且**接受状态刻意排除项目级 settings**(`settings.ts:876-877`:"a malicious project could otherwise auto-bypass the dialog (RCE risk)")。
- bypass 非"全放行":deny 规则、内容级 ask 规则、安全路径检查(`.git/`、`.claude/`、shell 配置)与 `requiresUserInteraction` 工具均 bypass-immune(`permissions.ts:1098-1282`)。
- 非交互(`-p`/CI)整个 setup 弹窗流程不跑,授权全靠 flag/settings;`--permission-prompt-tool` 可把 ask 决策转交宿主程序。
- 模式本身不自动持久化;持久途径是 `permissions.defaultMode`(user < project < local < flag < policy 五级)或启动 flag。

### 1.2 Codex(`materials/codex`,codex-rs)

- 两正交轴:`AskForApproval`(`untrusted` / `on-request` / `granular` / `never`,`protocol/src/protocol.rs:1163-1204`)× `SandboxMode`(`read-only` / `workspace-write` / `danger-full-access`,`protocol/src/config_types.rs:116-126`);UI 预设 Read Only / Default / Full Access 把两轴打包(`utils/approval-presets/src/lib.rs:28-61`)。
- **TUI 里选 Full Access 预设每次都弹确认,且仅会话生效**(`chatwidget/permission_popups.rs:340-365` `requires_confirmation = preset.id == "full-access"`;描述明说 "Apply full access for this session"),无"不再询问"记忆,无非交互旁路。
- **但旗标/配置直接进入完全无确认**:`--dangerously-bypass-approvals-and-sandbox`(alias `yolo`)启动时直接映射 danger-full-access + never(`tui/src/startup_orchestration.rs:49-59`),与 ba 的 CLI 路径同一口径。
- **TUI 的模式选择不持久化**:只发会话级 override,全库无写回 config 的路径;持久化的是**工作区信任**(`$CODEX_HOME/config.toml` 的 `[projects."<git 根>"] trust_level`,交互与 exec 共用,`--trust` 非交互持久)。受信任目录无显式 sandbox 时默认落到 workspace-write(`config_toml.rs:911-919`)。
- 值得注意的强立场:即使 `Never`(full access),被判定危险的命令给 `Decision::Forbidden` 而非静默放行(`core/src/exec_policy.rs:884-946`:"If the command is flagged as dangerous or we have no sandbox protection, we should never allow it to run without approval")。ba 的 bypassPermissions 目前对危险命令是静默放行,这是明显分歧点。
- 非交互 `codex exec` 线程若仍配置问人,启动即 stderr 警告并建议 `--config 'approval_policy="never"'`(`exec/src/approval_warning.rs:6-29`)。

### 1.3 Grok Build(`materials/grok-build`)

- 模式:`default` / `ask` / `auto`(UI 名 auto-review,LLM 分类器)/ `always-approve`;plan 会话模式正交,Shift+Tab 环统一轮换(`codegen/xai-grok-pager/src/app/dispatch/modes.rs:903-919`)。
- **进入 always-approve 没有任何模态确认框**:键位 Ctrl+O 元数据 `requires_confirmation: false`(`actions/defaults.rs:746`),切换只发事后警告 toast(`⚠ Always-approve ON: all tool actions auto-run`,`modes.rs:511-520`)。
- 替代性"确认"**前置到每条权限提示的第 0 个选项**:`Yes, and don't ask again for anything (always-approve mode)`(`codegen/xai-grok-workspace/src/permission/prompter.rs:27-45`)——在审批某次操作时顺路勾选,一步进入并持久化。
- **模式是全局用户偏好,每次切换即写盘**:`~/.grok/config.toml` 的 `[ui] permission_mode`,带回滚语义(磁盘写失败回滚内存态,`app/effects/helpers.rs:1414-1440`);启动优先级 CLI > TOML > 远程设置 > 默认 Ask。
- 环境变量被刻意拒绝带入 always-approve("so bypass cannot inherit from the process environment");未知/损坏值一律回退 Ask(fail-safe 方向)。
- 硬闸门是管理策略 pin(root 所有权 `requirements.toml` 的 `disable_bypass_permissions_mode = true`),不是确认框;被 pin 时所有开启路径拒绝且不持久化。
- 逐工具 "Always allow" 按工作区存(`~/.grok/sessions/<scope-root>/` TOML),key 从提示内容重新推导防伪造;保护文件(.env、.ssh、shell rc)恒弹询问,管理 deny 恒胜 bypass;沙箱与权限模式并行,always-approve 不等于关沙箱。

---

## 2. 三家共性(与 ba 的差距所在)

| 维度 | Claude Code | Codex | Grok Build | ba 调研时快照（2026-12-13） |
|---|---|---|---|---|
| 进入 bypass 的模态确认 | 启动流程一次,接受永久记住 | TUI 预设路径每次,旗标路径无 | 无(确认前置到权限提示) | 每次进入都弹 |
| 确认/模式跨会话记忆 | 接受状态 + 可选 defaultMode | 模式不持久(持久化的是信任) | 模式每次切换写全局配置 | 完全不持久 |
| 会话中途切入 bypass | 不弹,仅状态栏标识 | 弹(仅预设路径) | 不弹,仅 toast | 弹 |
| 非 TUI 授权 | flag/settings | flag(`--yolo`)/config | flag/config | flag(已一致) |
| bypass-immune 保护层 | deny/ask 规则 + 安全路径 | 危险命令 Forbidden | 保护文件恒询问 + 管理 deny | 硬性 Deny + 网络 + 沙盒 |
| bypass 硬闸门 | root/沙箱硬门 + 组织 killswitch | 危险命令裁决 | 策略 pin + 环境变量防注入 | `confirmed: true` 每次强制 |
| 工作区信任门 | TrustDialog(正交) | directory trust(正交) | folder trust(正交) | 无 |

调研结论:**没有任何一家在"每次启动"时强制重新确认 bypass**。风险沟通被拆成了三个独立的位置:一次性持久化决定(Claude)、启动参数即授权(三家 CLI 一致)、权限提示里的顺路升级选项(grok)。同时三家的 bypass 都不是"跳过一切",恒有不可放宽的保护地板。Blora 当时的状态及建议均为 2026-12-13 快照，不代表 2026-12-14 起的实现。

---

## 3. 对 ba 的具体建议

1. **持久化模式本身**(解决"每次运行都要确认"的根源):把会话权限模式的恢复来源补上——服务端已存(`set_permission_mode`,来源 user),TUI 启动/切回会话时读回并同步 `confirmed_permission`。参考 grok:模式即用户偏好,切换即写盘,fail-safe 方向解析(未知值回退 `default`)。
2. **确认从"每次弹窗"改为"首次持久化决定"**:仿 Claude Code,风险提示 y 确认后把"已确认"状态持久化到用户级(如 `~/.blora/config` 或用户级 permissions 配置),此后不再弹;项目级配置不得替用户预确认(防恶意仓库,参考 Claude 的 RCE 注释)。
3. **可选吸收 grok 的顺路确认**:在现有审批提示里增加 `总是允许(进入 bypass)` 类选项,让用户在自然审批流中一步升级,替代独立的仪式性弹窗。
4. **考虑 Codex 的强立场**:bypassPermissions 对"危险命令"是否真的静默放行,还是降级为记录后放行/仍询问,值得重审——至少在文档里把这个分歧写成有意决策。
5. **工作区信任门是共同缺失**:三家都有独立的信任引导且与权限模式正交;`blora-permission-model.md` 的 Managed 作用域与之互补,可一并规划。
6. **文档漂移**:`docs/architecture/execution-and-permissions.md:27` 仍写"四档",与 `blora-policy` 实际五档(缺 `auto`)不一致,实现重设计时先修正。

与 `docs/plans/blora-permission-model.md` 的关系:该文档已定的规则模型(effect/target/scope、冲突解决、hard deny 不可放宽)与本调研不冲突;本调研补充的正是它未覆盖的**模式进入 UX 与持久化**维度,建议并入其"待确认 5"(审批 UI 交互形式)的讨论。
