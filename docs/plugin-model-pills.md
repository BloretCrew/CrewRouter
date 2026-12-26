# 插件自定义模型库徽章

插件可以向「模型库」顶部的徽章栏注册自定义徽章。用户可以在「自定义模型库徽章 / 自定义管理模型库徽章」对话框中开启、关闭或上下拖动调整它们的位置，与内置徽章完全同一套偏好与排序体验。

徽章偏好按徽章栏分别保存在用户浏览器 `localStorage`（键 `crewrouter.desktop.prefs.v1.userModelPills` / `adminModelPills`），卸载插件或插件停用后，对应徽章会自动从徽章栏和对话框中隐藏，不会留下空行。

## 徽章挂载位置（target）

| 目标 | 可选写法 | 对应徽章栏 / 对话框 |
| --- | --- | --- |
| 个人模型库 | `userModelPills`（默认）、`modelLibrary`、`user`、`console` | 控制台 → 模型库 |
| 管理模型库 | `adminModelPills`、`adminModelLibrary`、`admin` | 管理后台 → 模型库 |
| 两端同时注册 | `both` / `all` | 以上两个位置各一份（共享同一 id，偏好各自独立） |

插件徽章在对话框列表中的内部 ID 为 `plugin:<pluginId>:<本地 id>`，由系统自动加前缀，插件之间不会冲突。

## 方式一：在 `plugin.json` 用插槽声明（推荐）

在 `permissions` 中声明 `slots:register`（服务端 `getRuntimeManifest()` 只下发有该权限的插槽），并添加一个 `position: "pill"` 的 slot：

```jsonc
{
  "permissions": ["pages:register", "slots:register"],
  "pages": [
    { "area": "console", "id": "main", "title": "示例", "entry": "frontend/console.js", "render": "renderPage" }
  ],
  "slots": [
    { "page": "modelLibrary", "position": "pill", "render": "renderMyPill" },
    { "page": "adminModelLibrary", "position": "pill", "render": "renderAdminPill", "entry": "frontend/admin-pill.js" }
  ]
}
```

字段说明：
- `page`：`modelLibrary` 表示个人模型库徽章栏，`adminModelLibrary` 表示管理模型库徽章栏（也可用 `target` 字段显式指定目标）。
- `position`：`pill`（也兼容 `badge` / `model-pill`）。这类 slot 不会渲染进页面普通 DOM 插槽，因此不会被模型库列表重绘覆盖。
- `render`：在 `window.CrewPluginRegistry[<pluginId>].slots` 上对应的函数名。
- `entry`（可选）：该徽章渲染函数的入口脚本相对路径。未指定且函数尚未加载时，会尝试加载插件第一个带 `entry` 的 `pages` 页面脚本。

注意：插件同一前端入口的多个脚本往 `window.CrewPluginRegistry[id]` 挂载函数时，请使用合并写法（`Object.assign` 或先初始化 `slots: {}`），不要直接整体覆盖 `window.CrewPluginRegistry[id]`。

徽章渲染函数接收 `(container, helpers)`（`container` 为离屏占位节点，不要依赖它在页面上可见）。支持三种写法：
1. **返回描述对象**（或 Promise）：

```js
window.CrewPluginRegistry['my-plugin'] = {
  slots: {
    renderMyPill(container, helpers) {
      return {
        id: 'tokenQuota',
        label: '剩余额度',
        desc: '插件 API 统计的剩余额度',
        fluentIcon: 'shield-checkmark-20-regular',
        val: '加载中…',
        load: async () => {
          const d = await helpers.fetchJSON('/api/plugins/my-plugin/quota');
          return { val: String(d.remaining) };
        },
        onClick: () => window.CrewRouterModelPills.refresh('userModelPills', 'my-plugin')
      };
    }
  }
};
```

2. **直接调用 `helpers.registerModelPill(def)`**（`pluginId` 自动绑定当前插件）：

```js
renderMyPill(container, helpers) {
  helpers.registerModelPill({ id: 'p1', label: '同步状态', val: '正常', target: 'both' });
}
```

3. 返回描述对象数组一次注册多个徽章。若返回的是函数，则视为清理函数而不会注册。

## 方式二：通过 `CrewPluginRegistry` 直接声明

在插件入口脚本中给注册表附加 `modelPills`（数组或以 id 为键的对象映射），插件运行时就绪时会自动收割（仅一次）：

```js
window.CrewPluginRegistry['my-plugin'] = {
  modelPills: {
    queueDepth: { label: '队列深度', val: '12', target: 'adminModelPills' }
  }
};
```

## 方式三：全局运行时 API 动态注册与刷新

`stats-bento-desktop.js` 暴露全局 `window.CrewRouterModelPills`，插件脚本可在任意时机调用（插件页面、菜单、定时器等）：

- `CrewRouterModelPills.register(pluginId, def)`：注册或更新一个徽章，返回 `dispose()` 注销函数。若在模块加载前通过 `plugin-runtime` 的 `registerModelPill` 调用，会自动排队并在模块就绪后执行。
- `CrewRouterModelPills.unregister(pluginId, localId?, target?)`：不传 `localId` 时注销该插件全部徽章。
- `CrewRouterModelPills.refresh(target?, pluginId?)`：重置异步 `load` 状态并立即触发重新加载与徽章栏重绘（插件数据变化后主动调用它即可）。
- `CrewRouterModelPills.list(target?)`：返回当前已注册的插件徽章列表。

也可以通过 `plugin-runtime` 暴露的 `window.CrewPluginRuntime.registerModelPill(pluginId, def)` 调用（内部走同一套桥接，兼容先加载后加载两种顺序）。

## 徽章描述对象字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id`（必填） | string | 本地唯一 id，匹配 `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` |
| `target` / `key` | string | 目标徽章栏（见上表，默认个人模型库） |
| `label` | string | 徽章主标签（对话框内同步展示） |
| `val` / `value` | string | 徽章数值/摘要文本（`load` 返回值中的 `val` 或 `value` 会覆盖它） |
| `desc` | string | 自定义对话框中显示的一行说明；缺省为「插件扩展徽章」 |
| `fluentIcon` | string | Fluent 图标名（如 `puzzle-piece-20-regular`），通过项目内置 `FluentIcons` 渲染为 SVG |
| `icon` | string | 自定义图标 HTML（如内联 `<svg>` 字符串）；优先级高于 `fluentIcon` |
| `title` | string | 鼠标悬停提示（`iconOnly: true` 时建议填写） |
| `iconOnly` | boolean | 只显示图标的小圆胶囊样式，默认 false |
| `defaultHidden` | boolean | 默认隐藏（用户仍可在自定义对话框中开启），默认 false |
| `priority` / `order` | number | 插件徽章之间的默认排序权重（越小越靠前），最终仍以用户拖拽顺序为准 |
| `onClick` | Function | 点击回调 `function(event)`（优先推荐，不走内联 `onclick`） |
| `href` | string | 点击跳转地址（外链 `http(s)` 新开标签页，内部路径当前页跳转） |
| `load` | Function | 可选异步数据源 `async (ctx) => partial`，返回 `{ val, label, title, icon, ... }` 局部覆盖；首次显示自动拉取一次，之后只在 `refresh()` 时重拉，不会随重绘死循环 |

## 完整示例

可直接参考内置示例插件 `plugins/example-hello`：
- `plugin.json` 中声明 `{ "page": "modelLibrary", "position": "pill", "render": "renderModelLibraryPill" }` 与 `slots:register` 权限；
- `frontend/console.js` 中 `renderModelLibraryPill` 返回带异步 `load`（读取 `/api/plugins/example-hello/hello` 版本号）的描述对象。
