# 剩余拆分任务清单（拒绝 god file）

> 基线：`00ab10f6 refactor: 按领域拆分前后端 god file，便于多人协作编辑`
> 统计时间：2026-11-29 · 统计口径：`public/js` + `server`（排除 `vendor/`、`node_modules/`）

## 当前状态

第一轮已完成 4 个超大文件的拆分，入口文件只保留装配逻辑：

| 入口 | 行数 | 实现目录 |
|---|---|---|
| `public/js/app.js` | 184 | `public/js/app/`（16 个领域文件） |
| `public/js/admin.js` | 263 | `public/js/admin/`（13 个领域文件） |
| `server/routes/api.js` | 约 220 | `server/routes/gateway/`（23 个模块） |
| `server/routes/user.js` | 27 | `server/routes/user/`（14 个模块） |
| `server/routes/admin.js` | 约 42 | `server/routes/admin/`（23 个模块） |
| `server/index.js` | 990 | `server/db/migrations/`（7 个迁移文件 + 有序清单） |

剩余分布（产品代码 639 文件 / 162,863 行）：

| 规模档 | 文件数 | 行数 |
|---|---|---|
| ≥2000 行 | 6 | 17,731 |
| 1000–1999 行 | 10 | 12,275 |
| 800–999 行 | 20 | 17,909 |
| <800 行 | 603 | 114,948 |

目标：全部处理完 P1 + P2 后，最大的产品文件降到约 1000 行，≥1000 行的文件从 16 个降到 0 个。

---

## P1 · ≥2000 行（6 个 / 17,731 行）

### [ ] P1-1 `public/js/admin-policies.js`（2114 行，73 方法）

现有分区已可直接作为拆分轴：

| 分区 | 行范围 | 行数 |
|---|---|---|
| 数据加载 | 136–672 | 537 |
| 编辑器 | 673–1000 | 328 |
| 模板 | 1001–1070 | 70 |
| 成员 | 1071–1412 | 342 |
| 例外与申诉 | 1413–1524 | 112 |
| 审批中心 | 1525–1566 | 42 |
| 通知与分析 | 1567–1804 | 238 |
| 客户端 | 1805–1888 | 84 |
| 命中记录 | 1889–1972 | 84 |
| 设置 | 1973–2064 | 92 |
| 模拟器 | 2065–2115 | 51 |

建议目标文件：`policies-data`、`policies-editor`、`policies-members`、`policies-exceptions`、`policies-notify`（含通知/客户端/命中/设置/模拟器小分区）、`policies-utils`。
注意：这是独立脚本（非原型合并），需按现有 IIFE 形式拆分并在 `public/pages/admin.html` 按顺序加载。测试引用 1 处。

### [ ] P1-2 `server/routes/admin-policies.js`（2095 行，72 路由）

按路径前缀分组，先建 `server/routes/admin-policies/` 子路由目录，入口保留 middleware 与 `router.use(...)`：

| 前缀 | 路由数 |
|---|---|
| `policies` | 28 |
| `policy-members` | 7 |
| `policy-channels` | 5 |
| `policy-groups` | 4 |
| `policy-exemptions` | 4 |
| `policy-alert-rules` | 4 |
| `policy-settings` / `policy-hits` | 3 / 3 |
| `policy-approvals` / `policy-appeals` | 2 / 2 |
| `policy-users`、`policy-teams`、`policy-tags`、`policy-login-events`、`policy-clients` | 各 1 |

建议 5–6 个文件：`policies.js`、`members.js`、`channels.js`、`exceptions.js`（含审批/申诉）、`groups.js`（含 groups/alert-rules）、`shared.js`。
必须配套：`_split.json` 清单 + `router-source.js` 还原支持（否则 `test-policy-routes-static.js` 失败）。

### [ ] P1-3 `public/js/app/model-library.js`（4040 行，150 方法）

按方法名业务词根拆分（模型 36 / 供应商 32 / Key 28 / 筛选 13 / 可用率 12）：

| 分区 | 行范围 | 行数 |
|---|---|---|
| 主模型库（加载/排序/筛选/显隐/星标/拖拽） | 12–2645 | 2634 |
| 展开折叠 | 2646–2699 | 54 |
| Key 选择器 | 2700–3313 | 614 |
| 悬浮顶栏 | 3314–4041 | 728 |

建议目标文件：`model-library/core`、`model-library/filters`、`model-library/order`（拖拽/排序/显隐/星标）、`model-library/key-picker`、`model-library/sticky`、`model-library/quota`（供应商配额与可用率）。
约束：`frontend-source.js` 按文件名 `sort()` 拼接，新增子目录后需保证拼接顺序与原型成员顺序一致（必要时改为按显式清单排序）。

### [ ] P1-4 `public/js/admin/providers.js`（3763 行，153 方法）

现有 4 个分区：

| 分区 | 行范围 | 行数 |
|---|---|---|
| 供应商管理悬浮顶栏 | 368–809 | 442 |
| 供应商多 API Key 编辑 | 810–1372 | 563 |
| 供应商多选 / 批量同步模型 | 1373–2659 | 1287 |
| 系统代理 / 全局代理池管理 | 2660–3764 | 1105 |

建议：`admin/providers-form`、`admin/providers-keys`、`admin/providers-batch`、`admin/providers-proxy`、`admin/providers-sticky`。测试引用 0 处，改动面小。

### [ ] P1-5 `public/js/app/api-keys.js`（3509 行，153 方法）

| 分区 | 行范围 | 行数 |
|---|---|---|
| OAuth 授权管理 | 90–164 | 75 |
| 卡片渲染 | 165–494 | 330 |
| 标签系统 | 495–669 | 175 |
| 悬浮顶栏 | 670–1190 | 521 |
| 卡片拖拽排序 | 1191–3510 | 2320 |

最后一段 2320 行需再切：卡片内联编辑 / 批量操作 / 拖拽排序 / 权限与成员。建议 `api-keys/cards`、`api-keys/tags`、`api-keys/sticky`、`api-keys/oauth`、`api-keys/order`、`api-keys/members`。

### [ ] P1-6 `public/js/admin/models.js`（2210 行，90 方法）

2 个分区（427 行起为悬浮顶栏，1835 行起为批量修改说明）。建议按 列表/编辑/批量/悬浮顶栏 拆 3–4 个文件，与 `admin/providers.js` 使用同一套结构，便于对照维护。

---

## P2 · 1000–1999 行（10 个 / 12,275 行）

### 前端

- [ ] `public/js/admin/stats.js`（1619 行，44 方法）→ 多维统计 / 概览与趋势 / 消息统计 / 延迟统计 / 图表主题 5 个文件
- [ ] `public/js/app/stats.js`（1475 行，51 方法）→ 项目工作 / 概览 / 趋势 / 排行榜 / 图表 5 个文件
- [ ] `public/js/playground.js`（1400 行，80 成员，11 个已有分区）→ 会话 / 对话 / 渲染 / Markdown / 右键菜单 / 历史。**测试引用 3 处**，拆分后需同步 `scripts/test-playground-markdown*.js` 的源码读取路径
- [ ] `public/js/admin/teams.js`（1179 行，49 方法）→ 团队列表 / 成员 / 模型授权
- [ ] `public/js/admin/logs.js`（1018 行，29 方法）→ 调用错误 / 操作日志 / 审计

### 后端

- [ ] `server/routes/user/library.js`（1262 行，12 路由）→ 模型库列表 / 排序与显隐 / 标签 / 模型详情
- [ ] `server/routes/user/providers.js`（1012 行，17 路由）→ 供应商 CRUD / 配额 / 模型同步 / 当前模型
- [ ] `server/routes/gateway/handler-responses.js`（1007 行，无路由）→ 按「透传 / 转换 / 回退」三段拆
- [ ] `server/routes/sessions-view.js`（1120 行，5 路由 + 30 顶层函数）→ 会话列表与搜索 / 消息详情 / 总结生成。测试引用 1 处
- [ ] `server/store/store.js`（1183 行，44 顶层函数）→ 商品 / 订单 / 兑换 / 库存

---

## P3 · 800–999 行（20 个 / 17,909 行，按需挑选）

这些多为单一职责工具或装配文件，拆开后每个只剩 200–400 行，维护收益递减。建议只在改动频繁时顺手拆：

`server/fusion/synthesizer.js`（994）、`server/demo/routes.js`（986）、`server/db/migrations/base.js`（983，已按 33 个迁移注释分段，可直接一拆多）、`public/js/blora-agent.js`（976）、`server/utils/crewrouter-command.js`（949）、`server/utils/usage-agg.js`（930）、`server/routes/oauth.js`（928）、`public/js/app/my-team-models.js`（900）、`server/routes/playground.js`（883）、`server/routes/gateway/bridge-responses.js`（852）、`server/utils/updater.js`（842）、`public/js/liquid-glass.js`（832）、`server/demo/data.js`（831）、`public/js/admin-model-library.js`（829）、`server/proxy-pool.js`（825）、`server/utils/agent-tools.js`（818）、`public/js/app/my-upstream.js`（816）、`public/js/plugin-runtime.js`（807）

`server/index.js`（990）剩余内容为中间件装配与静态路由，属于入口职责，建议保留不再拆。

---

## 范围外（需确认后再动）

- `cli/tui/pages-admin.js`（2865 行）、`cli/tui/engine.js`（1587 行）：TUI 客户端，不在本次前后端范围内。若确认要继续，预计 3–4 小时。

---

## 每个文件的固定动作清单

1. **拆分**：按上表分区生成子文件，保持成员/路由顺序与拆分前一致。
2. **装配**：前端在页面 HTML 按顺序插入 `<script>`（入口必须在最后）；后端入口保留 `router.use(require('./<area>/<module>'))`。
3. **清单**：后端路由拆分必须生成 `_split.json`（`[原始行号, 前导注释]` 逐语句记录）。
4. **还原器**：确认 `server/scripts/test-support/{frontend,gateway,migration,router}-source.js` 仍能拼回拆分前视图。
5. **测试**：`node --check` 全部新文件；跑受影响测试，并与 `git stash` 后的基线对比是否新增失败。
6. **构建**：`node sdk/codegen/generate.mjs --check` 输出不变；esbuild 打包包含新目录。
7. **浏览器**：用无头 Chrome 走 `/console`、`/admin` 全部导航项，确认点击、激活态、渲染与运行时无异常。
8. **文档**：更新 `docs/ARCHITECTURE.md` 目录树。
9. **提交**：中文 Conventional Commit，一次一个逻辑单元。

## 关键约束（踩过的坑）

- `frontend-source.js` 用 `readdirSync().sort()` 拼接，**文件名顺序即成员顺序**；新增子目录后必须改成显式顺序清单，否则静态断言会错位。
- `router-source.js` 依赖 `_split.json` 的原始行号排序，缺清单会导致拼接顺序错乱。
- 部分测试用 `require.resolve('../routes/admin')` 读取源码，拆分后必须改用 `router-source.read('routes/admin.js')`。
- 页面 `<script>` 顺序敏感：`core.js` 在最前，入口在最后。
- 无头 Chrome 的 `connect.sid` 按主机名共享，多实例会互相覆盖；浏览器验证要用独立 `--user-data-dir`。

## 预估

| 阶段 | 内容 | 预估 |
|---|---|---|
| P1 | 6 个文件 | 10–14 小时 |
| P2 | 10 个文件 | 5–8 小时 |
| P3 | 20 个文件（可选） | 4–8 小时 |
| 范围外 | CLI TUI | 3–4 小时 |
