# 会话消息队列（Session Inbox）

运行中的 Agent 收到用户新消息时，消息先进入会话收件箱，再由运行时在安全边界
投递给模型。收件箱属于运行时，不属于任何客户端，因此 TUI、Web、Daemon、SDK
共享同一份队列状态。

## 语义

| 模式 | 含义 | 送达时机 |
|---|---|---|
| `steer` | 引导当前任务 | 当前运行的下一次模型请求前（工具批次结束后） |
| `follow_up` | 后续独立任务 | 当前运行结束后，按提交顺序各自独立运行 |

取消（`/cancel`、`Esc`、停止按钮）会暂停剩余队列，消息保留且不丢失；用户用
`/queue resume` 恢复。

## 交互

| 入口 | 引导 | 后续 | 停止 |
|---|---|---|---|
| TUI | `Enter` | `Alt+Enter` | `Esc` |
| Web | `Enter` / 发送 | `Alt+Enter` / 排队按钮 | 停止按钮 / `Esc` |
| SDK | `Session::steer` | `Session::follow_up` | `RunHandle::cancel` |

队列管理命令：`/queue [edit ID 内容 | cancel ID | promote ID | clear | resume]`。

## HTTP 接口

```
POST   /api/sessions/{id}/inputs                    提交消息
GET    /api/sessions/{id}/inputs                    读取队列
PATCH  /api/sessions/{id}/inputs/{input_id}         修改待处理消息
DELETE /api/sessions/{id}/inputs/{input_id}         撤回待处理消息
POST   /api/sessions/{id}/inputs/{input_id}/promote 提升为引导
POST   /api/sessions/{id}/inputs/clear              清空队列
POST   /api/sessions/{id}/inputs/resume             恢复队列
```

提交体：

```json
{
  "text": "不要修改数据库",
  "mode": "steer",
  "client_message_id": "浏览器生成的幂等键",
  "attachments": [],
  "confirmed": false
}
```

`client_message_id` 在会话内唯一：相同键与相同内容视为重试，直接返回既有消息；
相同键但内容不同返回 `409 client_message_id was already used with a different input`。

绕过权限（`bypassPermissions`）下的追加、修改、提升与恢复需要
`confirmed: true`，与运行提交的确认规则一致。

`POST /api/sessions/{id}/steer` 保留兼容，等价于提交一条 `steer` 消息。

## 可靠性

- 消息与 `user.input` 事件在同一事务内落库：事件携带 `inbox_id`，写入时把队列
  条目标记为 `delivered`。写入失败则整体回滚，消息仍可重试。
- 队列按会话与消息 ID 顺序消费，同一时刻只有一条消息被认领（`claimed`）。
- 进程崩溃后，认领残留只在能确认持有进程已退出时回收；状态不明时保留原样。
- 运行结束时若还有待处理消息，运行不会直接进入空闲：运行时在释放执行权前
  再次检查队列并继续处理。取消、失败、等待审批时则暂停队列。

## 环境变量

`BLORA_INSTANT_STEER=1` 允许引导消息中断正在生成的模型响应，并在下一次请求
前重新注入。默认关闭：引导消息等待当前生成自然结束，避免半截上下文。
