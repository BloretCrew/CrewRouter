# 执行与权限

所有工具通过 `ExecutionBackend`，禁止在业务代码里直接 `std::process`。

## 后端

- `LocalBackend`：本机文件、搜索、shell、git 只读子集、apply_patch、后台进程登记。
- `WorktreeHandle`：在 `{workspace}/.blora/worktrees/{session}` 创建分离的 git worktree；`BLORA_WORKTREE=1` 或 `--worktree` 启用。
- `BLORA_EXEC=sandbox`：清空环境，并在可用时用 `unshare -n` 去掉网络。
- `BLORA_EXEC=bwrap`：bubblewrap 沙箱，根文件系统只读、工作区可写、私有 `/tmp`、无网络、独立 PID 命名空间；`BLORA_BWRAP_RW` 可追加可写路径（冒号分隔）。
- `BLORA_EXEC=container`：`docker run --rm --network=none` 挂载工作区；镜像由 `BLORA_CONTAINER_IMAGE` 指定。
- `BLORA_EXEC=pty` 或工具参数 `pty: true`：通过 `script(1)` 分配伪终端。
- `BLORA_EXEC=remote`：`ssh $BLORA_REMOTE` 在 `BLORA_REMOTE_ROOT` 执行。

## 工具

`read_file`（可选 offset/limit 行范围；图片文件会作为图像内容返回给支持视觉的模型，其他非 UTF-8 文件返回类型、字节数和能解析到的宽高）、`view_image`（显式查看图片，`detail` 可选 auto/low/high）、`write_file`（新建或整体替换）、`list_dir`、`glob`（按文件名模式找文件，最新的在前；`*.rs` 匹配任意层级，`src/**/*.ts` 相对 path 匹配）、`search`（正则逐行匹配，`include` 用 glob 限定文件，`max_results` 封顶）、`grep`（正则/固定串、上下文行、smart case、multiline、类型过滤、content/files_with_matches/count 输出）、`lsp`（diagnostics/hover/definition/references/symbols，按语言与项目根惰性启动服务器）、`notebook_edit`（读写 .ipynb 单元格，编辑时清空输出）、`artifact`（创建/读取/更新/删除/列出/展示用户可见产物）、`schedule`（定时任务 create/list/get/update/pause/resume/delete/run_now）、`shell`（可 `cwd`、background、pty、timeout_seconds ≤ 600）、`process`（list/output/wait/stdin/kill；后台 shell 的 stdout/stderr 写入 `.blora/processes/<id>.log`，output 按 cursor 增量读取）、`tool_search`（搜索并按需启用 MCP/插件/延迟工具，下一轮生效）、`skill`（按名字加载 `.blora/skills` 里的全文）、`apply_patch`（old_string 必须唯一匹配，或 replace_all）、`git_status`、`git_diff`、`git_log`、`git_branch`、`git_worktree`、`schedule_task`、`goal`（目标 propose/get/list/update/approve/reject）、`team`/`team_task`（工作区 Kanban 与后台派发）、`workflow`（显式多步流程 create/start/status/advance/cancel/delete）、`execute_code`（Python/JS 脚本通过 loopback 桥调用白名单工具）、`browser`（原生 CDP：导航/快照/点击/输入/截图）、`computer`（桌面截图/点击/输入，默认关闭）、`edit_image`/`generate_video`/`text_to_speech`/`vision_analyze`（媒体端点）、`delegate`、`subagent`（后台 spawn/list/send/wait/close/status）、`handoff`、`remember`、`recall`、`forget`、`update_plan`。MCP 工具以 `mcp__{server}__` 前缀接入（单服务器兼容 `mcp__`），插件以 `plugin__` 前缀接入；`mcp_list_resources`、`mcp_read_resource`、`mcp_list_prompts`、`mcp_get_prompt` 访问 MCP resources/prompts。MCP 与插件工具默认延迟到 `tool_search` 后才声明。

`shell` 的工作目录按会话记住。省略 `cwd` 时从上次的目录开始（默认工作区根）。传入 `cwd`，或成功执行一条单独的 `cd`（可带一个路径），都会把新目录写成 `session.cwd.changed`。`cd` 和 `cd ~` 回到工作区根，不进入账户家目录；目标必须是工作区里已存在的目录。带 `&&`、管道或其他命令的 `cd` 不会被改写，也不更新会话目录。投影字段是 `shell_cwd`，Web 会话 JSON 同样带上它。

只读工具（read_file、view_image、list_dir、glob、search、git 只读、recall、handoff、update_plan）在同一批次内并发执行；只读角色的子代理只能看到只读工具。工具结果超过 24k 字符时头尾截断并在事件里标记 `truncated`，同时把全文写到 `{workspace}/.blora/tool-output/{call_id}.txt`（最多保留 50 份），截断文本末尾告诉模型可用 `read_file` 的 offset/limit 分页读取。图片和文件附件不受 24k 文本截断影响，最多 8 个，写入 `.blora/attachments/<session>/`，事件只记录引用。

`update_plan` 让模型维护一份清单（`steps[{title,status}]`，status 为 `pending` / `in_progress` / `done`，可附 `note`）。每次调用整体替换，落为 `plan.updated` 事件；投影里保留最新一份（`projection.plan` / `plan_note`），CLI `session show` 打印，Web API 的会话 JSON 带 `plan` / `plan_note`。

## 权限模式

`PermissionMode` 有五档，按用途区分如下：

| 模式 | 文件写入 | 只读命令 | 改动状态的命令 | 危险命令 | 网络 |
|---|---|---|---|---|---|
| `plan` | 只允许 `.blora/plan.md`，其余 Deny | Allow | Deny | Deny | Deny |
| `auto`（默认，自动模式） | 普通工作区编辑 Allow；密钥和受保护路径 Ask | 有限检查 Allow；未分类命令 Ask | 限定范围的本地检查交独立审核，其余 Ask | 高影响操作需人工确认，硬性策略拒绝优先 | 网络宿主开关及 Web 域规则判定，未获允许时 Ask |
| `acceptEdits`（允许编辑） | 普通工作区编辑 Allow；密钥和受保护路径 Ask | 有限检查 Allow | Ask | Ask | Web 搜索/读取按网络宿主开关与域规则判定；Shell 网络需宿主开启并审批 |
| `default`（默认确认） | Ask | Ask | Ask | Ask | Web 搜索/读取 Ask；Shell 网络需宿主开启并审批 |
| `bypassPermissions`（全自动） | Allow，仍受路径边界及硬性策略约束 | Allow | Allow | Allow，受宿主硬限制约束 | Web 工具仍受宿主网络开关和域规则约束；Shell 网络需宿主开启 |

`auto` 是新安装及未指定模式时的默认值。普通工作区文件编辑按策略放行，但密钥文件、`.git`、`.github`、`.blora`、`.ssh`、`.claude` 等受保护路径需审批；工作区外路径始终拒绝。前台 Web 搜索和读取按网络宿主开关及 Web 域规则判定，未获允许时进入审批。对前台 Shell，只把限定语法内的本地 `cargo test/check/build/clippy/fmt/bench`、`npm/pnpm/yarn/bun test/build/lint`、`go test/build/vet` 和 `pytest` 命令交给独立审查模型，审查器没有工具调用权限。命令长度须不超过 1024 字节，只允许 ASCII 字母数字、空格、下划线、连字符和点，不接受复合命令、路径穿越或包含凭据/密钥标记的命令；后台、PTY 和远程执行不参与自动审查。审查请求使用最近的用户请求和待执行命令，不发送工具输出或任意工具参数；包含敏感标记的请求、工作目录或命令，以及无法解析的审查请求转人工。审查模型只返回 ALLOW、DENY 或 ASK，只有明确 ALLOW 才放行，DENY 会拒绝，ASK、超时、错误或无可用模型都会回到人工审批，非交互任务因没有人工审批通道而失败关闭。连续 3 次拒绝或累计 20 次拒绝后暂停当前会话自动审查，后续转人工；未匹配审查范围的工具也直接转人工。显式配置的会话模式优先于缺省值。`--yes` 等价于显式选择 `--permission bypassPermissions`；`--permission` 显式指定时覆盖 `--yes`。Web API 未指定模式时默认 `auto`，bypass 请求仍需 `confirmed: true`。只读角色的子代理固定为 `plan`。运行时把模式写进 `run.created.permission_mode`、投影的 `permission_mode` 和 `<environment_context>`，让模型知道当前能做什么。用户批准一次后，重试用的 `Policy::granting()` 只把 Ask 变 Allow，Deny 仍是 Deny。

### shell 命令分级

`blora-policy::classify_shell` 先按 `&&` / `||` / `;` / `|` / `&` / 换行拆段（引号内不拆，`2>&1` 与 `&>` 视为重定向），再逐段判定：

- **只读**：首词在只读清单里（ls / cat / grep / rg / find / git status|log|diff|show… / cargo check|test|build|clippy… / npm test|run… 等），且没有输出重定向（`2>&1`、`2>/dev/null` 除外）、没有 `find -exec` 或 `awk system()`。`git commit`、`cargo install`、`sed -i` 一律不算只读。
- **危险**：`rm -r`、`sudo` / `su` / `doas`、`dd` / `mkfs` / `shred`、`kill` / `pkill`、`chmod -R`、`git push --force|-d`、`git reset --hard`、`git clean`、`git branch -d`、`find -delete|-exec`、`xargs rm`、`eval` / `exec`、`crontab`（非 `-l`）、`| sh` / `| bash`、`> /dev/sd*`、fork bomb、含 `rm` 的命令替换。任一段危险即整条危险。
- **其余**为改动状态的命令。

危险命令除 bypassPermissions 外都不会静默放行（bypassPermissions 静默放行，plan 直接 Deny）。网络命令（curl / wget / ssh / scp / nc / rsync…）单独走 `network()` 判定。

## 审批

结果只有 `allow`、`deny`、`ask`。默认 fail-closed。`tool-before` hook 返回 `ask` 时同样进入审批（bypassPermissions 跳过），返回 `block` 直接拒绝。

能力：文件读取默认允许，`.env` / 密钥文件名需审批；Shell 网络在 `BLORA_NETWORK=1` 后仍按权限模式判定；Web 搜索/读取受权限策略、网络宿主开关和域规则共同约束，`BLORA_NETWORK=0` 硬性禁网。Auto 下策略识别的高影响 shell 命令及外部控制工具需要人工确认，具体边界见策略实现。自动审查产生 canonical `permission.reviewed` 事件，记录审查来源、决定、规则来源与命中效果、脱敏且限长的目标、执行后端、回退原因、耗时和策略版本。新字段可选，旧事件继续回放；会话 transcript 显示精简审查摘要，事件历史保留结构化详情。审批请求仍记录 capability、摘要和 `policy_version`（当前 7）。单次 run 还受 turn 上限、`BLORA_MAX_TOKENS`、`BLORA_MAX_WALL_SECS`（默认 900）约束；后台任务另有 180 秒硬上限。

标准名称为 `auto`、`acceptEdits`、`default`、`plan`、`bypassPermissions`；`auto` 是未指定模式时的新默认，对用户显示为“自动模式”，旧配置和 CLI 别名继续兼容。bypassPermissions 只跳过审批，不改变硬性 Deny、网络默认禁用、路径边界、沙盒或 hook block。TUI 中显式选择全自动后立即生效并显示一次风险提示，不再弹二次确认；CLI/API 的 bypass 仍要求显式参数，API 还要求 `confirmed: true`。

### 显式权限规则

用户级规则保存在 Blora home 的 `permissions.json`，项目级规则保存在 `{workspace}/.blora/permissions.json`。规则文件使用版本化 JSON，目标为工具名、完整命令 glob、工作区相对路径 glob 或 Web 域名。冲突固定为 `deny > ask > allow`。用户规则可用 `blora permissions list|add|remove` 管理。

项目配置来自仓库内容，只能包含 `ask` 和 `deny`，不能授予 Allow。规则文件或祖先目录为符号链接、格式损坏或版本不支持时，运行失败关闭并报告配置路径。宿主硬限制、路径检查、Plan 限制、网络上限和 Auto 高影响人工确认始终先于 Allow 规则。Web 域规则受 `BLORA_NETWORK=0` 等宿主禁网设置约束。规则只表达确定性决策，不保存审批授权；审批仍是单次 allow/deny。
