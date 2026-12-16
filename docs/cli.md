# CrewRouter CLI (`cr`)

CrewRouter CLI 是 GPL-3.0 终端客户端，包含非交互式命令和全屏 TUI。独立 npm Beta 包已发布到 `beta` 标签：

```bash
npm install -g @bloret-crew/crewrouter@beta
cr --help
```

本仓库源码可通过根目录 `npm link` 激活 `cr`。Standalone npm CLI 只包含客户端程序；本机 `start` / `serve` 需要另行安装兼容的 CrewRouter Server。

## 源码开发

在仓库根目录执行 `npm link`，可在源码开发时同时创建 `cr` 和 `crewrouter` 两个入口。Standalone npm CLI 只包含 CLI 客户端，不嵌入 CrewRouter Server；其本机 `start` / `serve` 需另行安装 compatible 的 CrewRouter Server。

## 首次使用

### 连接远程实例

```bash
cr connect https://router.example.com
cr login
```

`cr connect` 会保存 profile，并校验 `/api/instance`。`cr login` 支持：

- 用户名/邮箱 + 密码（可用 `--password-stdin` 从管道读取，不会保存密码）；
- TOTP 2FA；
- API Key 登录（`cr login --api-key-stdin`）；
- OAuth 设备码登录（`cr login --oauth --url https://router.example.com --profile prod`，也可用 `--method oauth`）。OAuth 登录会打开或提示访问设备验证页，展示用户码并轮询等待用户批准。

OAuth 设备码登录要求命名 profile（已有当前 profile 时可省略 `--profile`）。`cr login --oauth` 请求账户角色可委托的 CLI 业务权限，网页会列出实际权限；批准高权限须重新验证 Passkey 或 TOTP。`cr login --oauth-low-scope` 仅申请模型网关权限，无需强化验证。账号安全操作继续使用浏览器会话。

访问令牌和轮换用的刷新令牌按 profile 保存在 `0600` 权限的 `sessions.json` 中。`cr status` 显示 OAuth 账户与实际权限；到期时 CLI 自动刷新。`cr logout` 撤销当前设备；要同时撤销该应用的全部设备，请打开网页「API 密钥 → 授权应用」。

### 从本机启动服务

本机服务依赖 PostgreSQL，需要已有 `config.json` 或 `CR_DB_*` 环境变量：

```bash
cp config.example.json config.json   # 填写 database
cr start
cr status
```

默认只绑定 `127.0.0.1:20003`，不会暴露到所有网卡。`cr start` 会写 PID/日志状态，`cr stop` 在停止前校验进程归属。

开发环境可用 `cr start --demo` 无数据库试用；已有服务会校验健康状态并复用，`cr serve` 在前台运行。

## 命令

```text
cr status [--json]
cr connect <URL> [--name NAME]
cr login [--url URL] [--profile NAME] [--oauth|--oauth-low-scope] [--username U] [--password-stdin|--api-key-stdin]
cr logout
cr profiles [--json]
cr use <NAME>

cr start [--port N] [--config PATH] [--demo]
cr stop [--force]
cr restart [--force]
cr logs [--lines N] [-f]
cr serve [--port N] [--config PATH] [--demo]

cr overview [--days N] [--json]
cr providers [--json]
cr providers ping <ID>
cr providers toggle <ID> --enabled|--disabled
cr models [--search Q] [--json]
cr models test <ID>
cr keys list|create|enable|disable|rename|delete|config ...
cr usage [--days N] [--json]
cr sessions [--days N] [--page N] [--json]
cr sessions messages <KEY> [--page N] [--json]

cr notify status [--json]
cr notify bark --enabled|--disabled [--key KEY|--key-stdin] [--clear-key] [--endpoint URL] [--quota on|off] [--errors on|off] [--json]
cr notify events --enabled|--disabled [--harnesses LIST|all] [--event-types LIST|all] [--json]
cr notify test [--json]
cr notify list [--limit N] [--json]
cr notify clear --yes
cr notify hooks status|install|uninstall|flush ...

cr doctor [--json]
cr hooks status [--json]
cr hooks install <ID> [--dry-run] [--yes]
cr hooks uninstall <ID> [--dry-run] [--yes]
cr hooks flush [--json]
cr hook --harness <ID>
cr dsh-plugin status
cr dsh-plugin install --profile <名称>
cr dsh-plugin uninstall --profile <名称> [--yes]
cr version
cr help
```

读命令支持 `--json`，输出 `{"ok":true,"profile":"...","data":...}`；错误写 stderr，退出码：`1` API/网络错误、`2` 参数错误、`3` 未登录/权限不足、`4` 本地服务错误。

## 认证与权限

- 密码登录使用 `POST /auth/login`，2FA 使用 `POST /auth/login/2fa`；登录会重建会话，CLI 会自动刷新 CSRF token。
- API Key 通过 `x-api-key` 发送，跳过 CSRF。默认 Key 只有 gateway 权限，管理命令可能需要 `keys.read`、`usage.read`、`models.read`、`providers.read` 等权限。
- API Key 模式无法调用 `/auth/me`；CLI 用 `/api/user/balance` 验证，并通过 `/api/admin/providers` 的 200/403 结果推断管理员身份，因此管理员状态可能是“未知”。
- Personal/Desktop Local 实例可能禁用密码登录；此时使用 API Key，或先在浏览器登录。
- 账户级 OAuth `crh_...` 按授权范围和当前账户角色访问网关或控制台；旧版绑定 API Key 的令牌仍沿用原有网关和事件上报权限。
- 远程管理请使用 HTTPS；HTTP 仅建议用于本机或受信内网测试，密码和会话 Cookie 在 HTTP 下不会被加密。

## 配置与凭证

默认目录（可用 `CR_CLI_HOME` 覆盖）：

```text
~/.config/crewrouter/
├── cli.json          # profiles、当前 profile、TUI 设置（无 secret）
├── sessions.json     # Cookie/CSRF 或 API Key（0600）
├── service.json      # cr 启动的本机服务 PID/端口/日志（0600）
└── logs/             # 本机服务日志（0600）
```

相关环境变量：

```text
CR_CLI_HOME
CREWROUTER_URL / CR_URL
CREWROUTER_API_KEY / CR_API_KEY
CR_CONFIG_PATH
CR_THEME / CR_PALETTE / CR_COLOR_SCHEME
```

仅日志命令可使用 `-f` 跟随；删除/变更命令默认需要 `--yes`。全屏 TUI 支持键盘、方向键、鼠标、`q` 退出；非 TTY 默认退化为 JSON 状态查询。TUI 顶部设“控制台/管理后台”双Tab，按网页对应区域切换左侧子导航；“管理后台”仅在登录状态确认具有管理员权限后显示；网页 `home` 旧入口映射到模型库，管理员策略下的成员/审批/客户端/通知/设置作为策略子页呈现。当前覆盖模型库/模型、上游、API Key、用量、项目、排行榜、积分/余额与限额、操作日志、提示词、会话、Agent 管理历史（只读）、用户与 Team、安全策略、错误日志及部分设置。已提供的主要交互包括搜索/筛选/分页、Key 模型队列与标签管理、OAuth 授权吊销、项目和排行榜筛选、用量延迟/消息分析/调用记录/实时活动快照、提示词历史详情与注入条目启停/Key 绑定、缓存会话摘要查看、错误详情、Team 成员/限额/模型授权、策略设置/成员/审批/通知渠道、邀请列表与确认撤销、个人通知和安全设置入口；有副作用的写操作会显示确认。管理员页面要求 CLI 已确认管理员身份，最终权限仍由服务端端点校验。策略页含成员、审批、客户端统计、通知渠道和策略设置等子页；客户端拦截快捷写入和紧急停止未开放，避免误改实时流量规则。API Key 支持定时启停、Fusion 配置、完整明文查看与多客户端配置生成；策略支持作用域选择、版本回滚、导入导出与分组；统计支持调用记录 CSV、聚合 JSON 与额度周期报告导出；模型库支持供应商/模型隐藏、系列图标、24 小时在线率与按参考价批量调价；用量表支持列排序，日志详情展示模型身份核验与自定义提示词；OAuth 应用支持图标路径，插件私有数据可逐键删除；供应商页支持批量同步上游模型、默认/CPA 额度脚本以及 Codex/SuperGrok/OpenCode 配置导入；跟踪报告可查看并导出 JSON/CSV。终端按列宽自适应信息层级，不追求浏览器像素级效果。我的上游供应商支持编辑（API Key 留空保留已有密钥）；“我的模型”支持完整表单编辑、确认删除及批量启停/编辑/删除，批量选择使用 TUI 多选对话框。仍未等价移植的网页能力包括一键更新安装/重启、头像上传与 Passkey 注册等浏览器专属流程、模型指纹归因检测的发起（仅提供网页入口），以及 Liquid Glass 的像素级视觉细节。本机服务和 profile 管理为 CLI 专属页面。

### 通知设置

通知相关的服务端设置可以直接在 `cr` 中修改，不必打开网页。`cr settings` 是 `cr notify` 的别名。

```bash
cr notify status                      # Bark、事件推送、本地 Hook 与最近上报
cr notify bark --enabled --key-stdin < key.txt
cr notify bark --quota off --errors off
cr notify bark --endpoint https://api.day.app
cr notify bark --disabled --clear-key # 关闭并删除已保存的 Server Key
cr notify events --enabled --harnesses claude-code,codex --event-types tool_use,session_start
cr notify events --event-types all    # 清空选择表示全部事件
cr notify test                        # 发送 Bark 测试通知
cr notify list --limit 20
cr notify clear --yes
```

`--key` 会在进程参数中暴露密钥，推荐用 `--key-stdin`。输出不会回显 Server Key。`--enabled` / `--disabled` 也可写作 `--enable` / `--disable`；`--harnesses` 接受 CLI ID（如 `claude-code`）或服务端 ID（如 `claude_code`），`all` 表示全部。事件类型支持 `session_start`、`session_end`、`prompt_submit`、`tool_use`、`tool_use_failure`、`permission_denied`、`notification`、`response_stop`、`response_stop_failure`、`subagent_start`、`subagent_stop`、`pre_compact`、`post_compact`。

### Harness Hook 上报

`cr` 可以为本地 Harness 安装轻量 Hook。Hook 只把原生事件 JSON 通过 stdin 交给 `cr hook`；`cr` 负责事件名映射、脱敏、稳定 `event_id`、离线 spool 和上报到 `/api/client-events`。服务端仍负责订阅规则与通知发送。

支持的 P1 客户端：`claude-code`、`codex`、`qwen-code`、`grok`、`opencode`。

```bash
cr hooks status
cr hooks install claude-code --dry-run   # 默认就是 dry-run，不写文件
cr hooks install claude-code --yes       # 合并已有 Hook，必要时备份
cr hooks uninstall claude-code --yes     # 只移除 CrewRouter 条目
cr hooks flush                           # 补发离线 spool
```

安装会保留用户已有的其他 Hook。JSON 配置写入前会创建 `*.bak.<时间戳>` 备份，文件权限为 `0600`；OpenCode 使用受托管标记的 `plugins/crewrouter.js`。`cr hook` 始终退出 `0`，即使未登录或服务器不可达；事件会留在 `~/.cache/crewrouter/hook-spool/`（目录 `0700`、文件 `0600`，最多 500 条或 5 MiB），并由后台补发 worker 继续重试，也可手动执行 `cr hooks flush`。`CR_HOOK_HOME` 可替换探测的用户主目录，`CR_HOOK_SPOOL_DIR` 可替换 spool 目录。

Codex 0.174+ 的 `~/.codex/hooks.json` 会加载，但非托管 Hook 首次运行前必须由用户在 Codex 的 `/hooks` 审核并信任；安装器不能替用户完成该安全确认。未信任时可用单次 `--dangerously-bypass-hook-trust` 验证，或重新安装到新路径（命令变化会使旧信任记录失效）。`cr hooks status --json` 中 `command_matches` 表示配置与当前安装器命令一致，`last_event_at` 表示本地 Hook 最近一次收到 Codex 事件。事件上报遇到 408、425、429、502、503、504 或常见连接中断错误时会先做有限短重试，失败后保留在 spool，并由 Hook 自动启动的后台补发 worker 继续重试；也可手动执行 `cr hooks flush`。设置 `CR_HOOK_AUTO_FLUSH=0` 可关闭后台补发。

### DSH 插件自动安装

CLI 在首次交互运行命令（状态、帮助、版本命令除外）时若检测到 PATH 中存在 DSH，会询问是否为某个 DSH profile 安装 CrewRouter 插件；只有回答确认并指定 profile 后才执行，非交互模式不自动改动。CLI 包安装阶段不会运行安装脚本或修改 DSH profile。也可手动执行：

```bash
cr dsh-plugin status
cr dsh-plugin install --profile standard
cr dsh-plugin uninstall --profile standard
```

安装使用 DSH 官方 `dsh plugin --profile <profile> add`，插件包随 CLI 一同分发。若指定 profile 尚未初始化，只有内置 profile（web/headless/acp/sdk/sdk-minimal）才会由 DSH 按模板初始化；不会自动创造任意 profile，也不会覆盖 profile 数据。升级 DSH 或 CLI 不会覆盖/自动升级插件。插件配置需设置 CrewRouter 根 URL，并在 DSH credentials 中设置 CrewRouter API Key；远端地址要求 HTTPS、本机 loopback 可用 HTTP。只读用量/模型/会话能力与 Key 权限说明见随包 `dsh-plugin/README.md`。拒绝首次安装后可选择永久记住设置，不再自动询问；之后可用 `cr dsh-plugin install --profile <名称>` 手动安装。`CR_DSH_PLUGIN_SKIP=1` 可跳过单次提示，或在普通 CLI 命令后加 `--skip-dsh-plugin`。

## 版本

CLI 预发布版本使用年号版本 **27.0 Beta**。独立 npm 包 `@bloret-crew/crewrouter@27.0.0-beta.6` 已发布到 `beta` 标签。可执行 `npm install -g @bloret-crew/crewrouter@27.0.0-beta.6` 固定安装已发布版。
