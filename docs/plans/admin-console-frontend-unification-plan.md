# 管理后台与用户控制台前端统一规划

> 状态：进行中（已落地：共享基础层；提示词列表/详情、操作日志、调用记录、延迟分析子页签统一为共享 feature；设置中心分栏壳控制器双端共用）。
> 日期：2026-12-24（最近更新：2026-12-24 实施记录见 §7）。
> 范围：前端（`public/pages`、`public/js/app`、`public/js/admin`、`public/js/shared` 及对应 CSS）。服务端 API 合并列为可选收尾项。

## 1. 背景与现状

管理后台（`/admin`，`public/pages/admin.html` + `public/js/admin/*`）与用户控制台（`/console`，`public/pages/console.html` + `public/js/app/*`）目前是两套独立实现，但目标用户看到的很多页面其实是同一件事的两个视角：

- 两个独立 HTML 壳：`console.html` 约 3870 行、`admin.html` 约 4704 行，各自维护导航、页面骨架和脚本清单。
- 两套入口类与两套脚本：`app.js` + `window.__CR_CONSOLE_PARTS`（`public/js/app/*` 约 2.47 万行）与 `admin.js` + `window.__CR_ADMIN_PARTS`（`public/js/admin/*` 约 1.77 万行）。
- 功能成对存在、各自实现：统计（`app/stats-*` 与 `admin/stats-*`）、用量日志/错误日志、模型库与模型管理、设置中心、提示词、审计日志、策略中心、快捷指令。
- 服务端也成对存在：`/api/admin/*` 与 `/api/user/*` 下的 `stats`、`usage-logs`、`models`、`library` 等路由，分别用 `requireAdmin` 与 `requireAuth`（按当前用户过滤）。
- 已经存在少量共享文件（`shared/model-multiplier.js`、`shared/model-library-filter-bar.js`、`provider-model-picker.js`、`stats-bento-desktop.js`、`stats-mobile-ios27.js` 等），说明共享是可行的，但缺少统一约定，共享与否靠人记。

直接后果：同一个功能两端长得不一样、交互不一样、数据口径可能不一样；修一个 bug 要改两遍；新功能往往只做一端，另一端的用户"用不来"。

## 2. 目标与约束

目标：

1. **单应用**：一个前端壳 + 一份导航清单，按登录用户的角色与 capability 渲染管理视角（team）或个人视角（personal）页面，同一功能只有一份实现。
2. **差异显式化**：admin 与 personal 的差别（数据范围、可见列、可执行操作、筛选项）在 feature 的 manifest 中声明，而不是复制页面。
3. **渐进迁移**：不引入打包器和框架，现有页面可以一页一页迁入，每阶段可独立上线、可回退。
4. **体验不回退**：保留现有 Blora 设计系统、主题皮肤、i18n（`lang/zh.json`、`lang/en.json`），桌面端与移动端同时验收。

约束：

- 无构建：`public/` 静态文件直接由 Node 服务提供，不增加 Node 构建步骤，不依赖外部 CDN。
- 保持现有视觉与 i18n 键值。
- 桌面端、移动端都要照顾。

## 3. 目标架构

### 3.1 分层

1. **壳层 Shell（单入口、路由、导航）**
   - 最终只有一份应用壳（`public/pages/app.html`，阶段 5 落地；之前先在两个现有壳里挂载 feature）。
   - 启动时读取 `/auth/me` 得到 role 与 capabilities，由导航 manifest 生成导航项。
   - 路由继续用 hash，但收敛为 feature 路由；老 hash（`adminUsers`、`apiKeys` 等）通过 alias 表兼容。
   - `/console` 与 `/admin` 服务同一份页面，区别只有默认首页与初始视角参数；管理员可以同时看到个人视角与团队视角两组导航。

2. **Feature 注册表与统一上下文**
   - 每个功能一个目录 `public/js/features/<name>/`，导出一个 manifest 与 `create(ctx)`。
   - 生命周期固定：`mount(el, ctx)` / `onShow(params)` / `onHide()` / `destroy()`。
   - `ctx` 提供：`scope`（`team` / `personal`）、`capabilities`、`api`（统一数据层）、`route`、`i18n`、`ui`（Blora dialog/toast/loading 等）、`user`。
   - feature 不依赖 `AdminApp` / `ConsoleApp` 实例，不读全局页面状态，不往 `window` 挂函数。

3. **统一数据访问层 api-client**
   - 提供逻辑资源 API，例如 `api.stats.overview()`、`api.stats.trend()`、`api.usageLogs.list()`、`api.models.list()`、`api.prompts.list()`。
   - 根据 `ctx.scope` 映射到 `/api/admin/*` 或 `/api/user/*`，并把两端返回结构（字段名、分页结构、错误码）归一化成同一份 view model。
   - 服务端暂不强制改造；后续可以把成对路由合并为共享 handler（按 scope 决定过滤），作为可选收尾项，前端不需要感知。

4. **Manifest 与差异声明**
   - 每个 feature 声明：id、导航项（i18n key、图标、排序、capability）、路由与 scope、默认权限。
   - 差异化配置（列、筛选项、操作按钮、批量操作、空状态、权限）按 scope 在 manifest 或 feature 内的 `scopes.js` 中集中声明，禁止在视图中散落 `if (isAdmin)`。
   - 导航是否出现、管理员按钮是否显示，统一由 capability 计算。

### 3.2 建议目录结构

```text
public/
  pages/
    app.html                    # 阶段 5：唯一应用壳
  js/
    shell/                      # 壳：启动、路由、导航、懒加载
      bootstrap.js  router.js  nav.js
    shared/
      feature-registry.js       # CrewFeatures 注册表
      api-client.js             # 统一数据层（scope → /api/admin 或 /api/user）
      ui/                       # 共享 UI 原语：表格、筛选条、表单控件、dialog、toast
    features/
      stats/      manifest.js  api.js  view.js  charts.js  stats.css
      model-library/ ...
      settings/   ...
      prompts/    ...
      audit/      ...
      policies/   ...
      shortcuts/  ...
    admin/  app/                # 只保留尚未迁移的页面，迁完逐步清空
```

### 3.3 Feature 契约示例

```js
// public/js/features/prompts/index.js
CrewFeatures.define('prompts', {
  manifest: {
    id: 'prompts',
    title: 'features.prompts.title',
    nav: [{ id: 'prompts', label: 'nav.prompts', icon: 'prompt', order: 80, capability: null }],
    routes: [
      { path: 'prompts', scope: 'personal' },
      { path: 'admin/prompts', scope: 'team' }
    ]
  },
  scopes: {
    personal: { api: 'prompts', columns: ['name', 'content', 'actions'] },
    team:     { api: 'adminPrompts', columns: ['name', 'owner', 'enabled', 'actions'] }
  },
  create(ctx) {
    const { scope, api, i18n, ui } = ctx;
    return {
      mount(el) { /* 渲染骨架 */ },
      onShow() { /* 拉数据、绑定事件 */ },
      onHide() { /* 暂停轮询等 */ },
      destroy() { /* 解绑事件、释放资源 */ }
    };
  }
});
```

### 3.4 对齐规则（防止再次分叉）

- 新功能只允许写在 `features/` 下；禁止在 `js/admin`、`js/app` 新增页面逻辑。
- 两端都有的页面只能有一份实现 + manifest 差异；不允许"先复制再改"。
- 共享 UI 原语沉淀到 `shared/ui/`；feature 样式放在 feature 自己的 CSS 中，不再新增 `admin-*` / `console-*` 成对样式。
- i18n 只使用 `data-i18n` 与 `lang/*.json` 的 key；两端共用同一 key，避免同一文案两份翻译。
- 移动端样式由 feature 自己按现有断点与 `mobile-tabbar` / `mobile-pages` 约定适配。
- feature 脚本按路由懒加载（沿用 `console-startup.js` 动态加载 Chart 的方式），顺带减少首屏脚本体积。

## 4. 迁移阶段

### 阶段 0：基础层（不改变任何现有行为）

- 实现 `feature-registry.js`、`app-context`、`api-client.js` 骨架与 nav manifest 格式。
- 写 feature 契约说明与一个示例 feature。
- 建立验证方式：同一个 feature 可以分别挂到 console 壳和 admin 壳；沿用 `scripts/test-*-browser.js` 的浏览器用例做回归。
- 验收：现有测试全部通过，页面无视觉变化。

### 阶段 1：试点（提示词 / 审计日志 / 策略中心 / 快捷指令）

- 选择原因：结构相对独立、差异点清楚，适合先把契约跑通。
- 做法：以一端现有实现为基准抽出 feature，用 manifest 声明 scope 差异；挂到两端后逐项对比原实现，验收后删除旧文件。
- 验收：两端同功能的入口、布局、i18n、移动端表现一致；旧脚本删除，无保留两份实现。

### 阶段 2：统计与用量（stats / 用量日志 / 错误日志 / 多维分析）

- 这是重复最多、差异也最大的部分：先统一 view model（概览卡片、趋势、排行榜、多维筛选、延迟），图表引擎与 bento/移动布局沿用已有共享脚本。
- personal 隐藏全局维度（按用户/团队/供应商的全局视角）与导出；team 增加全站筛选、供应商额度与导出。
- 验收：相同筛选条件下两端数据口径一致；桌面与移动端图表回归通过。

### 阶段 3：模型库与模型选择

- 体积最大（两端合计约 9000 行）：先抽共享模型卡片、筛选条（已有 `shared/model-library-filter-bar.js`）、模型选择器（已有 `provider-model-picker.js`）、倍率与用量展示（已有 `shared/model-multiplier.js`）。
- 列表页做成一个 feature 的两个 scope：personal = 我的可用模型与 API Key 绑定；team = 全站模型管理、同步、批量操作。
- 验收：两端使用同一套卡片与筛选组件；批量/管理类操作由 capability 控制显隐；删除重复的 render 代码。

### 阶段 4：设置中心

- 抽取设置面板骨架（分类侧栏、dirty 状态、保存/重置、校验）与统一表单控件。
- 个人设置分类与后台系统设置分类由 manifest 声明，共用面板渲染器。
- 验收：两端表单交互、提示、保存行为一致，主题与 i18n 无缺口。

### 阶段 5：单壳收尾

- 落单 `pages/app.html`，`/console` 与 `/admin` 服务同一壳，导航完全由 manifest 生成；老 hash 经 alias 表兼容。
- 清理 `js/admin`、`js/app` 残留脚本与两份 HTML 中重复的页面骨架，更新脚本清单。
- 可选：服务端合并 `/api/admin` 与 `/api/user` 下成对的 stats / usage-logs / models handler，共享查询逻辑、由 scope 决定过滤范围，消除后端两套口径的风险。
- 验收：单入口 + 角色导航；旧深层链接可用；不再使用的文件已删除。

## 5. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 全局脚本命名冲突、DOM id 冲突 | feature 用 IIFE + 唯一命名空间；新增 id 加 feature 前缀；迁移期保留旧 id 兼容现有 CSS |
| 旧 App 类状态耦合严重 | feature 只通过 `ctx` 交互；迁移时参考旧实现但不引用 `this` / 实例字段 |
| 两端视觉本来就已漂移 | 以两端中较新的实现为基准；每阶段对桌面端和移动端做截图对比后再删旧代码 |
| 一次改动面过大 | 每阶段独立交付、可回退；旧文件验收通过后才删除 |
| URL / 书签兼容 | 保留 `/admin`、`/console` 与旧 hash alias 映射（成本很低） |
| 测试覆盖不足 | 沿用浏览器测试脚本，补充 feature 挂载、权限可见性、数据口径三类用例 |

## 6. 待确认事项

1. 试点顺序是否按「阶段 1 提示词/审计/策略/快捷指令 → 阶段 2 统计 → 阶段 3 模型库 → 阶段 4 设置」推进？
2. `/admin` 与 `/console` 是否都保留（老书签与外部链接），还是最后收敛为一个 `/console`？
3. 服务端 API 是否跟随合并（统一 scope 中间件），还是只做前端适配层？
4. 模型库的 team / personal 是最终合成一个页面按 scope 渲染，还是各自独立视图但复用组件（可先复用组件，组件稳定后再合并页面）？


## 7. 实施进展记录（2026-12-24）

已完成：

- 阶段 0 基础层：
  - `public/js/shared/feature-registry.js`：`CrewFeatures` 注册表、生命周期（`mount / onShow / onHide / destroy`）、多宿主与显式 scope 管理、prototype 兼容桥（`installBridge`）。
  - `public/js/shared/api-client.js`：`CrewApiClient.forScope(scope)`，统一请求 `prompts`、`audit`、`usageLogs` 资源并归一化 `items` / `logs` 分页返回。
  - `public/js/shared/ui.js` 与 `public/css/features-shared.css`：共享转义、加载占位、相对时间、来源徽章、分页 HTML 与弹窗控制，以及两端一致的筛选/详情样式。
- 阶段 1 试点（部分）与调用记录：
  - `features/prompts`：统一个人/管理端「历史自定义提示词」列表与三页详情弹窗（team 显示「关联用户」与用户列，personal 只显示自身字段）。个人端「注入提示词」管理保留在 `js/app/prompts.js`（个人 Key 专属能力）。
  - `features/audit`：统一个人/管理端「操作日志」，含资源类型筛选、搜索、刷新、分页与详情展开（personal 原先隐藏 `section-header` 中的筛选行，现已统一为独立可见筛选条）。
  - `features/usage-logs`：统一统计页「调用记录」子页签（列表、筛选、分页、CSV 导出、详情弹窗、脱敏与自定义提示词片段）。team 显示用户/供应商/延迟列与用户筛选，personal 显示系列/API Key/缓存命中列。
- 旧实现清理：删除 `js/admin/logs-01-usage-logs.js`、`js/admin/logs-02-audit.js`、`js/admin/logs-03-custom-prompts.js`；精简 `js/app/usage-logs.js` 与 `js/app/prompts.js`，保留个人专属注入提示词与客户端来源元数据方法。
- 测试：
  - `scripts/test-feature-registry.js`（node:test 单元测试）
  - `scripts/test-shared-features-prompts-audit-browser.js`
  - `scripts/test-shared-usage-logs-browser.js`
  - 既有 `test-model-identity-browser.js`（214 项断言）、`test-prompts-audit-browser.js`、`test-console-prompt-filters-browser.js`、`test-admin-prompt-detail-pages-browser.js`、`test-admin-audit-resource-filter-browser.js` 全部通过。
  - 注：`scripts/test-admin-audit-log-responsive-browser.js` 在改动前的基线代码上同样失败（测试字符串嵌套转义与 `pre` 文本断言存在固有竞争/缺陷），未作为回归门槛。

实施中验证的重要经验：

1. 本项目静态文件响应头为 `Cache-Control: max-age=31536000, immutable`，修改任何已有 JS/CSS 文件都必须同步更新 HTML 中的 `?v=` 参数，否则浏览器继续使用缓存旧版。
2. 顶部 `const` 声明的脚本变量（如 `ModelIdentity`）不在 `window` 上，共享脚本中不能直接写 `window.ModelIdentity`，需用 `typeof ModelIdentity !== 'undefined'` 引用。
3. feature 内部不要依赖 HTML 静态 `onclick` 之外的隐式绑定；若保留 `onclick` 属性做旧测试/书签兼容，请通过宿主 prototype 桥（`installBridge`）调用 feature 实例方法。
4. `features/prompts` 与 `features/audit` 曾在 `mount` 返回 Promise 时与宿主启动期 hash 重入产生重复加载，已在 registry 中改为同步执行 DOM mount 并对已可见实例去重。

未完成（后续阶段）：

- 阶段 1 剩余：策略中心（`adminPolicies` 管理策略 vs 个人端 `policyCenter` 安全与策略视图，二者定位不完全相同，需先对齐信息架构）。
- 阶段 2 剩余：统计概览卡片、每日/模型/成员等趋势图表页签（延迟分析子页签已由 `features/stats-latency` 统一；多维自选分析面板已由 `public/js/multi-dimension-chart.js` 共享，管理端专属多维组合面板仍保留在 admin）。
- 阶段 3：模型库（卡片与筛选器部分共享，列表与绑定逻辑仍分两套）。
- 阶段 4 剩余：设置分类表单控件与保存流程统一（设置分栏壳控制器 `SettingsShellController` 已抽成 `features/settings/shell-controller.js`，两端概览/详情切换、移动端返回、URL query 同步已共用）。
- ~~阶段 5：单壳 `pages/app.html` 与 `/console`、`/admin` 统一入口。~~（已完成，详见文末第三次提交记录；`js/admin` 与 `js/app` 脚本及原 HTML 暂保留以兼容直接读取 `console.html`/`admin.html` 或自建 mock server 加载原页面的既有测试。）

补充完成（第二次提交）：
- `features/stats-latency`：两端统计页「延迟分析」子页签统一实现（8 项概览卡、TTFT/TPS 图表、模型与供应商延迟表、限流状态表；供应商表两端均可显示）。
- `features/settings/shell-controller.js`（`SettingsShellController`）：两端设置中心分栏导航统一控制，保留各自分类内容加载逻辑。

补充完成（第三次提交 · 阶段 5 单壳合并落地）：

- **统一单壳页面 `public/pages/app.html`**：
  - 生产与 demo 服务的 `/console`、`/admin` 路由均已改为发送同一个 `pages/app.html`；原 URL、`hash` 书签与 `?settings` / `?adminSettings` query 全部保留。
  - 生成器：`scripts/build-unified-shell.py` 从保留的 `console.html` / `admin.html` 提取两端模板、样式分组与原始顺序脚本清单，生成 `pages/app.html` 与 `public/js/shell/templates.js`。`console.html` 与 `admin.html` 保留在仓库中，兼容直接读取文件或自建 mock server 的测试。
- **壳运行时**（`public/js/shell/`）：
  - `early.js`：在全部业务脚本之前同步执行，按入口路径与 hash 解析初始作用域，挂载初始作用域的页面/弹窗子树与样式分组，并以同步流方式注入该作用域原始脚本序列（保证首屏脚本集合与顺序与原页面一致，避免加载另一作用域特有副作用脚本）。
  - `navigation.js`（`CrewShellNav`）：统一桌面 Blora 侧边栏、移动抽屉、底部悬浮 Tab、「更多」浏览页与手势；跨作用域入口（「管理后台」/「返回用户控制台」）改为 SPA 内切换不刷新页面；保留隐藏源菜单节点与控制器事件绑定。
  - `app.js`（`CrewShell`）：惰性实例化 `ConsoleApp`（`app`）与 `AdminApp`（`adminApp`），来回切换时复用原控制器；切换作用域时关闭弹窗、停用上一作用域 DOM 子树与专属样式表并缓存复用、切换 `body.blora-admin-page` 与导航；跨作用域 hash 自动切换到对应作用域。
  - 非激活控制器守卫：`app/core.js` 与 `admin/core.js` 的 `navigateTo`、`loadPage`、hash 写入、`hashchange`、`resize`、共享按钮点击均忽略非激活控制器调用；切离作用域时停止轮询定时器。
  - `app.js` 与 `admin.js` 中全局变量 `app` / `adminApp` 改为 `var` 声明并暴露 `window.__CR_createConsoleApp` / `window.__CR_createAdminApp` 工厂（单壳下不自动实例化，保证词法全局与 `window` 属性一致）。
  - `Settings` 配置模块（脱敏、请求额度、Agent 资料、榜单配置）事件绑定改为幂等并提供补绑接口；`theme.js` 主题按钮改为事件委托，避免切换子树后失效。
  - CSS：个人与管理专属样式表分组启停，共享样式只加载一次（保留 `data-crewrouter-skin` 等属性）。
- **本轮顺手修复的基线问题**：
  - 底部 Tab `pointerdown` 即 `setPointerCapture` 导致普通点击无法派发 `click` 到按钮（在 `pointerdown` 改为只记录拖动起点，真正拖动超过阈值才捕获指针）。
  - `mountForPage` 在 `app/core.js` 与 `admin/core.js` 中补齐 `hostTag: 'app' | 'admin'`，避免与 prototype 桥实例 key 不一致导致重复挂载两个实例。
- **测试**：
  - 新增 `scripts/test-unified-shell-browser.js`（跨作用域切换、侧边栏真实点击入口、hash 兼容、控制器复用、CSS/弹窗隔离、桌面/移动端布局与底部 Tab、零未捕获异常）全部通过。
  - 通过：既有 `test-model-identity-browser.js`（214 项断言）、`test-liquid-wallpaper-browser.js`（含 admin#settings 壁纸）、`test-prompts-audit-browser.js`、`test-console-prompt-filters-browser.js`、`test-admin-prompt-detail-pages-browser.js`、`test-admin-audit-resource-filter-browser.js`、`test-admin-model-filters-browser.js`、`test-admin-provider-controls-browser.js`、`test-admin-error-detail-browser.js`、`test-admin-report-granularity-select-browser.js`、`test-admin-users-teams-layout-browser.js`、`test-admin-invite-team-select-browser.js`、`test-blora-plugin-bootstrap.js` 及全部共享 feature 测试。
  - 已知基线同样失败的测试（经 A/B 对比基线 `/pages/*.html` 确认非本次回归）：`test-sidebar-regression-browser.js`（基线在底部 Tab 点击与 `admin 390px` 汉堡断言上失败，单壳已修复底部 Tab 切换）、`test-admin-stats-range-browser.js`（390px 下 `adminStatsDays` 在两基线中均为 0×0 不可见）、`test-admin-multi-filters-browser.js`、`test-api-keys-desktop-layout-browser.js`、`test-api-key-search-browser.js`、`test-balance-leaderboard-browser.js`、`test-client-config-browser.js`。

补充完成（第四次提交 · 插件运行时跨作用域适配）：

- `public/js/plugin-runtime.js` 支持单壳双控制器：启动时收集两端作用域的插件页面，分别 patch 懒加载出来的 `app` 与 `adminApp`（含各自 hash 白名单与 `navigateTo` 后插件页/插槽渲染）；
- 新增 `CrewPluginRuntime.patchShellControllers()` 与 `syncShellScope()`，壳在每次切换作用域后调用，清理旧作用域插件菜单与页面容器并注入当前作用域插件入口、主题选择器与插槽；
- 已通过 `test-blora-plugin-bootstrap.js`、单测（feature-registry、nav-manifest）与 `test-unified-shell-browser.js` 回归。

补充完成（第五次提交 · 模型库页面本身统一）：

- **样式统一（单一来源）**：
  - 将个人端 `public/css/model-library-console.css` 的作用域选择器泛化为 `:is(#modelLibraryPage, #adminModelLibraryPage)`（`:is()` 取最高特异性，与原先单 ID 权重一致，不改变个人端任何样式优先级），并在 `scripts/build-unified-shell.py` 中强制归入 `cssShared`，两端作用域同时启用；`public/pages/admin.html` 也直接引用该文件，替代原先只作用于 `.blora-model-library` 的 `model-library-blora.css`。
  - 精简 `public/css/admin-model-library-console.css`（原为个人端样式的过时复制件）为仅保留网关分组卡片与 `#adminModelsPage`/`#adminTeamsPage` 等页面外规则，不再覆盖模型库页面样式。
  - `public/css/mobile-pages.css` 中 `.ml-model-detail-card` 的 4 条移动端规则补上 `#adminModelLibraryPage`。
  - 管理端容器去掉 `blora-model-library` 旧皮肤类，避免旧 `.blora-model-library` 规则混入。
- **卡片与目录组件统一**：
  - `public/js/admin-library-console-view.js` 的 `provider()` 与 `card()` 改为复用控制台 DOM 骨架：供应商面板恢复全宽纵向排列（`renderDirectory` 外层用 `.aml-directory-providers` 垂直列表，不再误用 `.model-library-list` 模型网格类导致 220px 列宽挤压），模型卡采用 `model-library-item ml-model-detail-card` 结构（倍率胶囊 `ml-mult-value` + 悬浮气泡、测试状态徽章、描述、基准排名、24h 可用率时间线、延迟/吞吐指标 `ml-card-test-metrics`），管理端动作（批量勾选框、系统/TEAM 开关、编辑按钮、4 项「更多操作」菜单、系统关闭时的「前往系统启用」入口）嵌入同一卡片右侧动作区，不暴露 Key 绑定。
  - 管理端菜单触发器补齐 `.ml-more-ellipsis`（移动端收缩为圆点 `⋯` 按钮），与管理端/控制台共用 `_renderLibraryMoreMenu` 形态。
  - 管理端新增 `refreshVisibleUptime()` 复用 `AdminApp._loadModelUptimeForIds` 填充卡片可用率时间线；`AdminLibraryConsoleView` 导出 `uptimeHtml`。
  - 管理端页头对齐控制台：去掉说明文案占位，直接呈现「供应商管理 / 添加供应商（primary）/ 更多」，网关与模型/TEAM 管理入口保留在「更多」中。
  - `public/css/admin-model-library.css` 追加管理端增量（`.aml-directory-providers` 垂直布局、`.aml-flat-grid` 网格、勾选框位置、移除个人端「已绑定当前模型」勾选对勾、隐藏参考价格行等）。
- **demo 数据修复**：`server/demo/routes.js` 的 `/model-library` 按 `req.baseUrl === '/api/admin'` 返回真实管理端契约（`items`、`providers`、`stats`、`provider_options`、`series_options`、`gateways`，支持 `view=providers|models`、过滤与排序），并新增 demo 内存态 `/api/admin/models/batch-update`、`/api/admin/teams/:teamId/models/:modelId`、`/api/admin/teams/:teamId/models/batch`，修复 demo 模式管理端模型库此前显示 0 个供应商的问题。
- **测试**：新增 `scripts/test-shared-model-library-shell-browser.js`（桌面 1440 / 移动 390：两端卡片骨架一致、筛选胶囊样式、管理端开关交互、卡片布局无溢出、跨作用域来回切换、零未捕获异常）。

补充修复（单壳 hash 归一化）：
- `public/js/shell/app.js` 的 `_onHashChange` 在单壳内处理已移除/别名路由（如 `#docs`、`#home`）时，原先直接以 `skipHash: true` 调用控制器，导致地址栏停留在失效 hash；现已按别名所属作用域与 `normalizePageForScope` 归一化目标页面，并在同作用域时用 `_writeHashFor` 回写规范 hash。`test-console-removed-pages-browser.js` 1440px 恢复通过（390px `#sidebarToggle` 隐藏为基线既有问题）。

补充完成（第六次提交 · 模型库在当前最新个人端渲染上的二次对齐）：

- **用户反馈根因排查**：上一轮统一后，个人端又经历性能优化重构（卡片减少 `测试成功` 徽章与冗余节点、菜单触发器形态更新、倍率气泡结构更新、外层 `.model-library-team` 分组面板）；同时单壳把 CSS 按 `shared → personal → team` 分组排序，使原本在个人端共享样式之前加载的 `admin-model-library-base.css`（大量未加作用域的旧全局 `.model-library-*` 规则）排到后面压过了共享样式。叠加管理端自己的头部/筛选栏/页脚覆盖，导致两端首屏与卡片再次明显分叉。
- **根因级 CSS 隔离**：为 `admin-model-library-base.css` 中 57 个涉及 `.model-library-provider/list/item/team/header/grid` 的旧选择器统一追加零特异性后缀 `:where(:not(#adminModelLibraryPage, #adminModelLibraryPage *))`——不改任何声明值、不影响 `#adminModelsPage` / `#adminTeamsPage` 弹窗 / 模型选择器等原使用方，彻底隔离旧样式对统一模型库页的干扰。
- **视图 DOM 与控制台逐层对齐**（`public/js/admin-library-console-view.js`）：
  - 供应商块改为 `div.model-library-provider.aml-provider`，标题行使用与个人端一致的 `.ml-collapse-icon` + `renderProviderNameTag`（`.model-provider-name`，不再用 `<strong>` 900 字重）+ `.ml-provider-test-summary` 测试摘要胶囊（加载模型后由 `providerTestSummary` 计算更新）+ 网关/标签；右侧动作顺序对齐个人端（开关、连通性图标按钮、`更多操作`、`N 个模型` 末位）。
  - 卡片采用 `div.model-library-item.ml-model-detail-card.aml-card`：批量勾选框 `.aml-check` 放在星标按钮同一 28×28 槽位；徽章区只保留失败徽章（`测试失败`）与不可用状态/系列标签，移除成功模型「测试成功」徽章与单独的上游 ID 行、参考价格行（价格信息保留在倍率气泡）；`近 24 小时可用率` 时间线 + 单行页脚（左延迟/吞吐指标，右系统/TEAM 开关 + 更多操作），「编辑」「前往系统启用」收进「更多操作」菜单（菜单动作仍经 `blora-select` → `onSelect` → `onClick` 分发，逻辑不变）。菜单触发器统一为 `blora-button ml-library-more-trigger`（chevron 16px + `.ml-more-ellipsis`），与控制台 `_renderLibraryMoreMenu` 同形。
  - 页头对齐控制台结构：左侧隐藏标题 + 简短说明（去掉原先隐藏左侧导致的大片空白玻璃槽），右侧为 `供应商管理`（带 box 图标，对应控制台「我的上游」位）+ `添加供应商`（primary）+ `.model-library-header-more` 圆形 `⋯` 图标菜单（收纳添加网关/添加模型/模型管理/TEAM 入口/刷新）。
- **筛选栏与目录对齐**（`public/js/admin-model-library.js`）：筛选栏改为与个人端相同的单行主结构（搜索 + 排序 + 更多筛选 + 粘性右侧入口），去掉常驻 `quickChips` 行、`分组/平铺` 切换按钮与主行批量下拉（价格筛选并入高级面板 `free` 字段；批量范围菜单移入勾选后才出现的 `.aml-selection` 工具条）。目录外层包一层 `.model-library-team.aml-directory-providers`，桌面端呈现与控制台一致的玻璃分组面板与内边距（移动端 `.model-library-team` 本身为透明无内边距，仍保持纵向列表行）。
- **实测一致性**（主仓库最新 `public/` + Portal demo API 预览，1440px / 390px）：
  - 桌面：供应商块宽 `1041px`、网格列 `330.938px × 3`、卡片 `331×221`、标题行高 `28px`、描述 `13px`、页脚高 `49px`、菜单按钮宽 `92px` 两端完全一致。
  - 移动端：供应商块宽 `366px`、供应商标题字号 `17px`、卡片 `366×189`、页脚高 `49px`、更多按钮 `32px` 圆钮两端完全一致，卡片页脚不再折成两行，移动端卡片仍保留紧凑启用开关。
  - 保留的角色差异仅是有意的职责边界：批量勾选框（替代星标）、系统/TEAM 授权开关、TEAM 范围选择卡（对应用户端 Key 绑定卡位置）、角色化顶部 KPI 指标文案。
- **测试更新与通过**：同步更新 `test-admin-model-library-ui.js`（15/15）、`test-admin-library-console-view-browser.js`（1440/390）、`test-shared-model-library-shell-browser.js`（断言筛选主区无常驻快捷 chips，且模型开关切换恢复与跨作用域复用全部通过），并更新 `test-admin-model-library-browser.js` 的过期选择器以覆盖当前共享筛选栏与菜单动作。

补充（管理端初始展开状态对齐）：
- 管理端模型库首屏原先所有供应商默认折叠（只见几行灰条），而个人端初始自动加载并展开供应商模型卡；现改为初始把当前页供应商加入 `expanded`（记录到 `_autoExpandedIds`，手动折叠后或重新加载时不强制重开），复用 `load()` 既有 `Promise.all(expanded → loadProvider)` 流程拉取卡片。
- 外层分组面板补 `.model-library-team-header` 标题栏（chevron + 当前范围名称 + 右侧供应商数 + 点击折叠分组），与个人端团队分组卡 DOM 一致。
- 版本号统一升至 `ml-align-20261226d` 并重建 `app.html` / `templates.js`。
