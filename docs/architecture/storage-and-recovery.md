# 存储与恢复

SQLite 是第一版唯一存储。

- `events` 追加写，触发器禁止 UPDATE/DELETE。
- `sessions` / `runs` 是派生索引，projection 始终从事件重建。
- 崩溃恢复：重新打开数据库，按 `sequence` 重放事件。
- 压缩摘要等小产物存在 `artifacts` 表；大文件仍建议只存路径/哈希。
- `attachments` 表只存附件引用（mime、sha256、路径、尺寸），字节在 `.blora/attachments/<session>/`；`sessions.permission_mode` 持久化会话级权限模式，`session_tools` 记录 `tool_search` 发现的工具，`session_settings` 存放会话级键值。`artifacts` 表在迁移 15 中增加了 title/mime/size/sha256/version/软删除字段。当前存储版本为 31。迁移 31 增加 `agent_follow_up_tasks`，以 owner session/request key 唯一约束存储 follow-up 的 task、Agent、child session、run、输入 hash 和状态。
- 后台进程输出写入 `.blora/processes/<proc_id>.log`；进程注册表目前是进程内内存，重启后历史日志仍可读，但 `wait` 不再跟踪旧进程。
- `workspaces` 表记录工作区路径与最近会话。
- Unix 上数据目录权限为 `0700`。
- `blora backup` / `blora restore` 复制 SQLite 与 WAL。

环境变量 `BLORA_HOME` 覆盖数据目录，默认 `~/.blora`。

Subagent terminal completion and an active team-task dispatch completion commit
their Agent/team-task projections and canonical events in one SQLite transaction.
If either event cannot be appended, both projections roll back. Stale team
dispatches remain recoverable through interrupted-task reconciliation.
