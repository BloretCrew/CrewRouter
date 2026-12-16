# 团队任务板

`team` / `team_task` 提供工作区级 Kanban。团队按 workspace 隔离，并记录创建团队的 owner session。认证 API 只允许该 session 的 owner 访问 board 和 task mutation。任务可被后台子代理认领。

## 看板

`team create` 会自动创建六列：Backlog、Ready、In Progress、Review、Blocked、Done。`team board` 按列输出任务 JSON。

状态与列的对应通过 `status` 推导（例如 `in_progress` ↔ In Progress）。任务记录同时保存 `column_id`，便于 UI 拖拽。

## 任务字段

- `title`、`description`、`priority`
- `status`：`backlog`、`ready`、`in_progress`、`review`、`blocked`、`done`、`failed`、`cancelled`、`interrupted`
- `assignee`：后台子代理 id
- `depends_on`：前置任务 id 数组；未全部 `done` 时 `claim` 会拒绝
- `review_state`：`requested`、`changes_requested`、`approved`
- `heartbeat_at`：认领者心跳时间
- 评论、附件、链接

## 动作

`team`：create / list / board / dispatch / delete。

`team_task`：

- 生命周期：create / get / list / claim / complete / block / unblock / update / delete
- 评审：request_review / request_changes / approve
- 协作：comment / comments / attach / attachments / link / links
- 心跳：heartbeat

`team dispatch` 会把 `ready` 任务派给后台 worker 子代理，并自动 claim。`depends_on` 未完成的任务不会被派发或认领。

HTTP 看板为 `GET /api/teams/{id}/board`。任务可以通过 `POST /api/teams/{id}/tasks/{task}/move`、`cancel`、`retry` 操作。team create 时记录 owner session，因此同一 workspace 的其他用户不能通过创建自己的 session 获得团队访问权。旧数据库中 owner 为空的团队仅保留本地未认证模式的兼容访问。每个任务有 `attempt` 与 `max_attempts`，claim 使用 compare-and-set，retry 受重试上限约束。

## 事件

`team.created`、`team.task.updated` 记录团队和任务状态变化。任务 dispatch event 带 task/agent/session、attempt 与发生时间，worker 结束 event 带结果摘要。旧事件缺少这些可选字段时仍可 replay。dispatch reservation、worker result、API move/cancel/retry 的 task projection mutation 与 canonical event append 在 SQLite 单事务提交。任务评论/附件/链接保存在 SQLite。

## 存储

- `teams`、`team_columns`、`team_tasks`
- `team_task_comments`、`team_task_attachments`、`team_task_links`
- 当前存储版本 30。SQLite `teams.owner_session_id` 记录 owner session，任务表保存重试预算。
