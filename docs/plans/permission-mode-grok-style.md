# 权限模式重设计:学习 Grok Build 的进入体验,补齐允许编辑

2026-12-14 · 实施记录。权限模式、偏好持久化、Auto 独立审查、显式权限规则、TUI 切换体验和 API 安全门已实现。审批仍仅支持单次允许或拒绝。

## 0. 决定事项

| 事项 | 决定 |
|---|---|
| 进入全自动的方式 | TUI 主界面显式选择后立即生效,并显示一次非阻塞的 ⚠ 警告 |
| 用户选择是否记住 | 主界面的权限模式持久化,下次启动恢复上次成功保存的选择,无偏好时默认为 `auto` |
| 确认的语义 | 服务端 API 的 `confirmed: true` 门槛保留(`blora-server/src/session_controls.rs:92`),TUI 显式选择即视为授权——与 CLI `--yes`/`--permission` 同口径,确认从"每次弹窗"改为"显式选择" |
| 允许编辑 | `acceptEdits` 档已存在(`blora-policy` 的 `AutoEdit`);本轮改为用户可见名称“允许编辑”,加入 Shift+Tab 循环及持久化 |
| 审批快捷项 | “本会话允许所有编辑”与“总是允许并进入全自动”需审批协议支持授权范围;不纳入本轮,后续独立设计,避免现有 bool allow 误扩权 |
| 自动模式 | `auto` 的用户可见名称统一为“自动模式”;所有未显式指定模式的运行入口(新安装/无偏好、CLI、API/SDK)都以 `auto` 为默认;用户显式选择并持久化的其他模式继续优先 |
| 升级旧用户 | 已有明确保存的权限模式保留,不因升级被覆盖;此前未保存权限偏好的用户首次启动采用 `auto` |
| 兼容性 | 内部规范值 `auto` 不改,只改显示名称与默认值;旧配置/CLI 的 `auto` 无需迁移 |

## 1. 目标体验(用户视角)

- 启动 ba:直接是上次选择的权限模式;若没有保存过用户选择,默认进入**自动模式**(`auto`,由独立审核器审查符合条件的操作,不确定时转人工)。不弹启动确认框。
- 权限面板显示`计划(只读)` / `默认确认` / `允许编辑` / `自动模式` / `全自动`;其中"自动模式"是新默认,`auto` 内部标识和 CLI 值保持兼容。
- Shift+Tab 循环为 `自动模式 → 允许编辑 → 默认确认 → 计划（只读） → 全自动 → 自动模式`;切入全自动立即生效并显示一次非阻塞警告。
- 切到全自动(权限面板 / `/yes`)时不再弹 y 确认,状态栏出现一次 `⚠ 全自动已开启:跳过审批` 式警告,继续操作即可。
- 审批框保留现有“允许一次/拒绝”语义；模式面板提供“允许编辑”档(`acceptEdits`)，本轮不把单次审批扩展为会话级或永久编辑授权。
- 未知/损坏的持久化值一律回退到新默认**自动模式**(fail-safe:独立审核器不可用时转人工或拒绝,不自动放行);环境变量不得把启动模式带入 bypass(CLI 显式参数仍可)。

## 2. 改动点(文件映射)

### P0 模式持久化（已完成）

存储通道复用 TUI preferences(与 `reduce_motion` / `message_roles` 同路):保存**显式选择的模式**;默认 `auto` 是缺省值,不能写成用户偏好。由此,旧用户升级时保留已经保存的显式模式,无显式偏好者自然落到新默认 `auto`。

1. `crates/blora-tui/src/display_preferences.rs`:trait 增加 `permission_mode() -> Result<Option<PermissionMode>, String>` 与 `set_permission_mode(&PermissionMode)`;两个默认实现(Runtime 走 `blora-runtime` 的 TUI 偏好存储,daemon 走 `/api/tui/preferences`)。
2. `crates/blora-server/src/client_state_api.rs` + `crates/blora-tui/src/daemon_client.rs`:`/api/tui/preferences` GET/POST 增加 `permission_mode` 字段(daemon 无存储能力时返回 None,读取失败不阻塞启动)。
3. `crates/blora-tui/src/lib.rs`:TUI 启动优先级为**已保存的用户选择 > 自动模式**;CLI/API 运行由会话显式权限或请求中的显式权限优先于新默认 `auto`;偏好损坏/未知时回退 `PermissionMode::Auto`。
4. 所有模式切换点统一写盘(经 `DisplayPreferencesBackend::set_permission_mode`);运行时失败只提示一次,当前模式仍生效。
5. 写盘失败:模式仍在当前进程生效,状态栏提示"权限模式已切换但保存失败";重启后回到上次成功保存值或 Auto 缺省。
6. 用户可见文案全部称 `auto` 为“自动模式”;帮助说明其含义是“符合条件的操作由独立审核器判断,不确定时转人工,审核器不可用时不自动放行”。

### P1 移除模态确认（已完成）

1. 移除旧的全自动确认弹窗状态;主循环只记录是否需要显示一次非阻塞警示,不再恢复权限模式。
2. `view/permission_dialog.rs`:全自动行选择后直接 `Apply`,不要求额外按 y。
3. 从主界面切入全自动时显示一次 ⚠ 状态文案(非阻塞);启动恢复全自动时也显示一次。
4. TUI 对服务端的 bypass 设置请求统一带 `confirmed: true`(显式选择即授权);服务端拒绝未带 `confirmed` 的行为不变(防外部程序静默抬权)。
5. 文案与文档同步,说明显式选择全自动后立即生效,API bypass 仍要求 `confirmed: true`。

### P2 允许编辑模式（已完成）

1. 将 `acceptEdits` 的用户可见名称统一为“允许编辑”,并纳入全局偏好持久化。
2. `acceptEdits` 现有策略边界不扩大:仅工作区文件编辑免确认;Shell 改动命令、密钥文件和硬性拒绝仍按原策略处理。
3. “本会话允许所有编辑”与“总是允许(进入 bypass)”审批快捷项暂不改审批 bool 协议;需单独设计 outcome、scope、持久化和无人值守约束后再实现。

### P3 收尾（已完成）

回归测试 + 文档(见 §4/§5)。

## 3. 分阶段验收

| 阶段 | 验收 |
|---|---|
| P0 | 切模式 → 退出 → 重启,模式保持;未知持久化值回退 `auto`;未保存过模式时默认 `auto`;运行请求的显式模式优先于会话保存值;daemon 与本地两种后端 round-trip;`cargo test -p blora-tui -p blora-server` |
| P1 | 面板/`/yes`/Shift+Tab(可达路径)进入 bypass 无弹窗,状态栏出现 ⚠ 警告;服务端仍拒绝未带 `confirmed` 的 API 调用;新增/修改的行为测试更新 |
| P2 | 权限模式显示“允许编辑”;仅文件编辑使用 acceptEdits 放行,Shell 改动命令和敏感路径不受影响 |
| P3 | `docs/architecture/execution-and-permissions.md` 与 TUI 帮助文案一致 |

## 4. 回归场景(建议新增测试)

| 场景 | 期望 |
|---|---|
| 全自动模式下退出重启 | 仍是全自动,有一次 ⚠ 提示 |
| 持久化值为乱码/未知枚举值 | TUI 回退 `auto`,不 panic |
| 选择 `acceptEdits` 并请求修改工作区文件 | 自动放行；请求普通 shell 改动或编辑 `.env` 仍按原审批策略处理 |
| API 请求全自动但 `confirmed: false` | 拒绝(现状保持) |

## 5. 风险与取舍

- **安全权衡**:grok 无模态确认的前提是其硬地板(保护文件恒问、管理 deny 恒胜、环境变量防注入)。ba 已有硬性 Deny + 网络门 + 沙盒;移除模态确认后,最后一道软门槛只剩"显式选择"本身——服务端 `confirmed` 门槛保留即是为此。
- **`confirmed_permission` 的语义变化**:不再阻止全自动切换,仅记住本次进程是否已显示切入全自动的单次警示;持久化全自动在启动时也显示一次警示。
- **权限规则**:用户级规则通过 `permissions.json` 和 CLI 管理;项目级规则只允许 Ask/Deny。规则按 `deny > ask > allow` 决议，并受 Plan、宿主硬限制和 Auto 高影响人工确认约束。
- **保留五种 `PermissionMode`**:标准名称和旧别名继续可解析,旧会话配置不因升级失效。

## 6. 本轮边界

审批接口目前只表达单次 allow/deny，因此本轮不增加会话级或永久授权快捷项。Web/SDK 通过请求字段选择权限模式，未传时使用 Auto；bypass 仍需 `confirmed: true`。独立审查沿用当前 provider 配置，不增加额外首次使用确认。
