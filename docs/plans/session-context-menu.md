# TUI 会话右键菜单计划

## 结论

- **能识别右键。** 主 TUI 在 `TerminalSession::enter` 中已执行 `EnableMouseCapture`（crossterm 0.28.1 会开启 `?1000h ?1002h ?1003h ?1015h ?1006h`），Unix 下 SGR 鼠标的右键会被解析为 `MouseEventKind::Down(MouseButton::Right)`（crossterm `event/sys/unix/parse.rs` 中 `(2, false) => Down(Right)`）。
- **当前没有接。** `crates/blora-tui/src/lib.rs` 的鼠标分支只处理 Scroll、左键 Down/Drag/Up 和 Moved，右键落到 `_ => {}`，所以事件被丢弃。
- **daemon viewer 例外。** `TerminalSession::enter_daemon()` 没有开启鼠标捕获，`blora` 附着 daemon 时的精简 viewer 收不到任何鼠标事件。本计划第一阶段只覆盖本地 Runtime 主 TUI。
- **“会话 tab”现状。** TUI 没有横向会话标签栏；会话入口实际有三处：左侧栏「最近会话」行、顶栏会话名称（点开是会话窗口）、会话窗口内的行。计划让这三处统一支持右键；如果目标其实是新增一排会话标签栏，那属于另一个布局功能，需另行设计。

## 交互设计

右键命中会话条目时，在该位置附近弹出一个轻量菜单，不改变当前选中会话，动作作用于被右键的那一条。

菜单项（第一阶段）：

| 菜单项 | 条件 | 行为 |
| --- | --- | --- |
| 切换到此会话 | 目标不是当前会话 | 切换到目标会话 |
| 分叉会话 | 总是 | `Runtime::fork_session(target)`，刷新列表并选中新会话 |
| 归档会话 | 目标未归档 | `Runtime::archive_session(target)`，刷新列表 |
| 恢复会话 | 目标已归档 | `Runtime::resume_session(target)`，刷新列表 |
| 复制会话 ID | 总是 | 写入剪贴板，状态栏提示 |

第二阶段再考虑：重命名（需要文本输入弹窗，`Runtime::set_session_title` 已存在）、导出事件日志（现有 `/export` 只返回事件数，价值有限）、daemon viewer 支持。

交互细节：

- `↑` / `↓` 移动高亮，`Enter` 执行，`Esc` 关闭；鼠标悬停高亮，左键点击菜单项执行。
- 点击菜单外部、滚轮、终端缩放、切换会话时关闭菜单；这些输入不穿透到后台。
- 菜单自动避让终端右边缘和下边缘，空间不足时向左/向上翻转。
- 菜单不做背景变暗、不带窗口标题栏和红绿灯按钮，也不参与弹窗淡入淡出，避免点击后还要等待关闭屏障。

## 实现方案

### 1. 右键事件接入

在 `crates/blora-tui/src/lib.rs` 主循环的鼠标 `match` 中新增：

- `MouseEventKind::Down(MouseButton::Right)`：用 `hits.hit(col, row)` 判断是否命中会话条目；命中则打开菜单。
- `Up(Right)` / `Drag(Right)` 忽略；现有 Moved 合并逻辑不受影响。
- 有弹窗时默认不打开菜单；例外是会话窗口已经打开，此时允许在其上再叠一层菜单。

打开条件：

- `Hit::SidebarSession(row)`：`sessions[row]`。
- `Hit::SessionPickerRow(row)`：`session_picker.rows[row].id`，再回查 `sessions`。
- `Hit::SessionPicker`：顶栏会话名称，目标为当前会话。
- 其他命中（空白、输入框、项目行等）：不做任何事。

### 2. 菜单状态与弹层归属

新增 `view/session_menu.rs`：

```rust
pub struct SessionMenu {
    pub target: SessionId,
    pub anchor: (u16, u16),
    pub selected: usize,
    pub items: Vec<SessionMenuAction>,
}

pub enum SessionMenuAction {
    Open,
    Fork,
    Archive,
    Resume,
    CopyId,
}
```

把菜单作为 `DialogId::SessionMenu` 放进现有 `DialogStack`，复用它的输入隔离和栈顶仲裁，而不是再做一套并行弹层：

- `dialogs.rs`：新增 `DialogId::SessionMenu`、`DialogPresence.session_menu`、`live_dialogs` 条目、`blocks_transcript_selection` 条目；`retain_after_session_change` 中关闭菜单。
- `view/frame_model.rs`：增加 `session_menu: Option<&SessionMenu>`。
- `view/dialog_dispatch.rs`：新增 `render_session_menu` 分支。
- `view/modal_stack.rs`：对 `DialogId::SessionMenu` 跳过整屏 `dim_region`，也不生成窗口淡入淡出层。
- `view/hit.rs` / `view/hit_map.rs`：新增 `Hit::SessionMenuRow(usize)` 与 `session_menu_rows: Vec<(Rect, usize)>`；命中优先级放在弹层最前面。
- `input_routing.rs::dialog_accepts_hit`：栈顶为 `SessionMenu` 时只接受 `SessionMenuRow`。
- `main_keyboard.rs`：弹窗分派最前面增加菜单分支，吞掉除 `↑` / `↓` / `Enter` / `Esc` 外的所有按键。
- `main_pointer.rs`：`PointerContext` 增加 `session_menu`；栈顶为菜单时，命中菜单行则执行，未命中则关闭菜单并消费这次点击，不穿透到后台。

### 3. 目标与动作

动作实现放在 `session_lifecycle.rs`（或单独的 `session_menu_action.rs`），键盘与鼠标共用同一个入口，避免两套逻辑：

- 打开：复用 `commit_visible_session_selection` + 现有投影刷新逻辑；移动端抽屉打开时同步触发抽屉关闭动画。
- 分叉：`runtime.fork_session(&target)` → `refresh_sessions_from(runtime, ...)` → `select_created_session`。
- 归档/恢复：`runtime.archive_session(&target)` / `resume_session(&target)` → 刷新列表；如果归档的是当前会话，选择下一个未归档会话，没有则保持索引边界。
- 复制 ID：`copy_text_to_clipboard(target.as_str())`。
- 失败统一写入状态栏，不弹错误窗口。

现有的 `/fork`、`/archive`、`/resume` 只作用于当前会话；菜单需要按任意目标 ID 执行，因此把可复用部分抽成接收 `SessionId` 的函数，slash 命令也改为调用同一函数。

### 4. 渲染

- 菜单宽度取最长菜单项显示宽度 + 左右内边距，最小约 22 列；高度为菜单项数 + 边框。
- 使用带边框的 `Block`，先 `Clear` 目标区域，避免透出下层文字。
- 选中/悬停行使用现有 `theme.bg_select`，文字使用 `theme.text`；禁用项（如果后续加入）使用 `theme.mute()`。
- 菜单标题可省略；底部不需要提示行，保持紧凑。

### 5. 文案与文档

- `crates/blora-tui/i18n/zh-CN.json`、`en.json` 增加菜单项文案，代码中继续使用 `i18n::tr(key, fallback)`。
- `docs/operations/tui.md` 增加「鼠标右键」小节，说明：
  - 主 TUI 需要终端支持 SGR 鼠标；tmux 下需 `set -g mouse on`。
  - 某些终端会自己占用右键（上下文菜单/粘贴），此时应用收不到事件；需要关闭终端自身的右键行为。
  - daemon viewer 第一阶段不支持鼠标。

## 测试与验收

单元测试：

- 目标解析：侧栏行、会话窗口行、顶栏会话名称、空白区域。
- 菜单项条件：当前/非当前会话、已归档/未归档。
- 几何：右边缘、下边缘、极小终端下的菜单矩形不越界。
- 命中优先级：菜单行覆盖同坐标的侧栏行。
- 键盘：`↑` / `↓` 边界钳制、`Enter` 执行、`Esc` 关闭、其他按键被吞掉。
- 动作：用内存 SQLite Runtime 验证 fork/archive/resume 后列表刷新与选中状态。

集成测试：

- 在 `crates/blora-tui/tests/` 增加 PTY 用例，向终端写入 SGR 右键序列（如 `\x1b[<2;{col};{row}M`），断言菜单出现；再点击菜单项断言会话切换或状态栏变化。
- 手工矩阵：普通终端、tmux、窄终端、移动抽屉、会话窗口打开时右键。

验收命令：

```bash
cargo check -p blora-tui
cargo test -p blora-tui
cargo fmt --check
```

## 分期

1. **第一阶段（本计划）**：本地 Runtime 主 TUI；侧栏、顶栏、会话窗口三处入口；切换/分叉/归档/恢复/复制 ID。
2. **第二阶段**：重命名（文本输入弹窗）、导出到文件、`Shift+F10` 等键盘等价入口。
3. **第三阶段**：daemon viewer 开启鼠标捕获并复用同一菜单模型，通过 `DaemonClient` 的 fork/archive/resume 接口执行。

## 风险

- 终端兼容性是这个功能最大的不确定项：能否收到右键取决于终端/复用器是否转发，不是代码内能完全解决的；需要文档和键盘等价入口兜底。
- 菜单作为 `DialogId` 进入弹窗栈可以复用输入隔离，但必须显式跳过暗化和淡入淡出，否则交互会变得迟钝。
- 右键目标在菜单打开期间可能因列表刷新而变化，因此菜单只存 `SessionId`，执行时再回查索引，不存裸下标。