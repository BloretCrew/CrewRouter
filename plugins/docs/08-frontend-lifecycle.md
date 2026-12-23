# 08 前端、配置与生命周期

> 权限：`pages:register`、`slots:register`、`themes:register`、`routes:register`、`cron:register` 等

本类能力决定插件在管理端/控制台的呈现、配置表单、生命周期动作和隔离运行模式。

## 清单结构（`plugin.json`）

最小清单：

```json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "1.0.0",
  "permissions": ["slots:register", "storage"],
  "slots": [{ "name": "admin-providers:form", "render": "renderForm", "entry": "slot.js" }],
  "configSchema": {
    "endpoint": { "type": "string", "required": true, "label": "接口地址" },
    "token": { "type": "secret", "label": "访问令牌" }
  }
}
```

支持的声明式字段：

- `pages[]`：`{ path, title, entry, area? }`
- `slots[]`：`{ name? | page+position, render, entry?, priority?, when? }`
- `routes[]`：`{ method, path, auth: user/admin/none, handler }`
- `hooks{}`：hook 名 → `main.js` 中导出的处理器名（可选展示/清单校验）
- `menus[]`：`{ id, label, surface: admin/console/both, page?, render?, permission?, priority? }`
- `commands[]`：`{ id, title, description?, endpoint?, permission? }`
- `dependsOn[]`：`{ id, version? }`（依赖其他插件）
- `cron[]`：`{ expr, handler }`
- `themes[]`：`{ id, name, entry, js? }`
- `webhooks[]` / `allowedHosts[]`：出站 Webhook 声明与域名白名单
- `configSchema{}`：支持 `string`、`number`、`integer`、`boolean`、`secret`、`textarea`、`array`、`json`、`optionsFrom` 动态选项、`rows` 等

`validateManifest` 会校验 id/权限数组/slots/routes/hooks/menus/commands/dependsOn/cron/themes/executionMode 等结构；未知权限只告警不阻断，未知 hook 名/处理器名非法会拒绝。

## 前端插槽

```js
// slot.js（由 plugin-runtime 加载）
export function renderForm(container, helpers) {
  const { context, onCleanup } = helpers;
  container.innerHTML = `<div class="plugin-card">插件 ${context.pluginId}</div>`;
  const timer = setInterval(() => {}, 5000);
  onCleanup(() => clearInterval(timer));
}
```

- `helpers.context` 含 `pluginId/page/position/area/isAdmin`；不传敏感字段。
- 支持 `priority`（越小越靠前）与 `when`（`area === 'admin'`、`isAdmin` 或字段匹配）。
- `window.CrewPluginRuntime` 提供 `toast`、`confirm`、`modal`、`api(pluginId, path)`、`registerCommand`、`registerI18n`、`permissionLabel`、`refreshSlots`。
- 现有命名插槽：后台统计/模型/供应商/用量/插件页，控制台统计/模型/设置页等（见 README）。
- 插件页面与插槽脚本加载失败只影响自身，页面切换时执行 `onCleanup`。

## 插件自有路由

```js
ctx.expose('get', '/status', async (req, res) => {
  res.json({ ok: true, plugin: ctx.pluginId });
});
```

- 路由声明需 `routes:register` 权限；handler 可通过 `ctx.expose` 或清单 `routes[]` 注册。
- 路由在宿主鉴权后执行：`auth: user` 需要登录用户，`admin` 需要管理员；不暴露 Express 对象给隔离模式。
- 执行限时（约 10 秒），超时返回错误；异常不影响服务进程。

## 配置表单与热更新

- `configSchema` 由管理端自动渲染；保存时服务端按 schema 校验必填/类型/范围/选项。
- `secret` 字段不回显明文；日志/接口只返回隐藏标记。
- 插件重建 `ctx.config` 为冻结副本；插件应在 `onLifecycle('enable')` 后读取配置，或用 `ctx.config` 当前值。
- 配置读取失败不得回退到不安全的默认值（例如凭据为空时拒绝启用）。

## 生命周期

```js
ctx.onLifecycle('enable', async ({ action, pluginId, version, fromVersion }) => {});
ctx.onLifecycle('disable', async () => {});
```

- 支持 `install` / `enable` / `disable` / `upgrade` / `uninstall`（在插件加载/管理操作时由宿主触发）。
- 生命周期事件同步发布为 `plugin.lifecycle.v1`。
- 禁用/卸载时宿主注销该插件全部钩子、注册表条目和前端资源；插件应释放定时器/外部连接。

## 隔离运行模式

| 模式 | 能力 | 说明 |
|---|---|---|
| `trusted-in-process` | 全部 `ctx` 与钩子 | 默认信任管理员审查后的插件；Node VM 不是恶意代码边界 |
| `isolated-hooks` | 白名单 JSON 钩子 | 仅支持 `billing:calculate`、`stats:record`、`gateway:finalResponse`、`models:list`、`provider:select`、`apikey:validate` 等；bwrap worker 短命执行 |
| `isolated-task` | `taskHandlers` | Linux/bwrap 纯计算任务，不提供 storage/network/hooks/routes/cron |
| `isolated-routes` | 静态路径 JSON 路由 | 仅静态路径、user/admin 鉴权，无 Cookie/headers/session/Express 对象 |

隔离模式要求宿主配置 `CR_TRUST_IN_PROCESS_PLUGINS=1` 之外的显式 bwrap 开关与 preflight；不满足时拒绝加载，不降级为进程内执行。

## 自测建议

- 清单校验：缺 id、非法 slots、非法 menus、未知权限 warning。
- 前端：插槽渲染、`when`/`priority`、清理函数调用、移动端不溢出。
- 路由：未登录/非管理员被拒，超时返回错误。
- 生命周期：禁用后钩子/工具/注册表全部清理；升级事件带 `fromVersion`。
