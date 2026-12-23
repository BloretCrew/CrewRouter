# 09 开发、测试与发布检查

本页面向插件作者与宿主维护者，给出开发/验证流程和“新增能力时同步改哪里”的清单。

## 目录结构

```text
plugins/
  README.md                     # 能力快速参考（权限/事件/Webhook 等）
  docs/                         # 分类文档（本目录）
  plugin-api.d.ts               # 插件 ctx / 定义类型
  plugin-manifest.schema.json   # plugin.json JSON Schema
  all-capabilities/             # 全能力示例插件
  opencode-free/                # 另一个示例插件
```

插件运行时位于 `server/plugins/`（host/hooks/registry/events/task-sandbox 等），供应商扩展注册表在 `server/utils/provider-extension-registry.js`，提示词/上下文注册表在 `server/utils/plugin-prompt-registry.js`，MCP 提供者在 `server/mcp/plugin-mcp-providers.js`，路由策略在 `server/utils/provider-routing.js`。

## 本地开发

1. 确认分支为 `main`，工作树中的无关修改保留且不要提交。
2. 后端插件默认不执行：审查代码后本地设置 `CR_TRUST_IN_PROCESS_PLUGINS=1`。
3. 在 `plugins/<id>/plugin.json` 声明所需权限，运行 `node --check plugins/<id>/main.js`。
4. 用 `server/scripts/test-plugin-capability-v2.js` 或新增脚本验证注册表行为；启动服务后查看日志中的插件加载/拒绝信息。

## 测试脚本

- `npm run test:plugins`：运行全部插件契约测试，包含本轮的 `test-plugin-capability-v2.js`。
- 单独运行：
  - `node server/scripts/test-plugin-full-line.js`
  - `node server/scripts/test-plugin-provider-extensions.js`
  - `node server/scripts/test-plugin-capability-v2.js`
  - `node server/scripts/test-plugin-auth-compat.js`
  - `node server/scripts/test-plugin-manifest-schema.js`
  - `node server/scripts/test-plugin-trust-boundary.js`
- 网关/路由回归：
  - `node server/scripts/test-model-identity-data.js`
  - `node server/scripts/test-routing-group-queue.js`
  - `node server/scripts/test-session-summary-model-selection.js`
  - `node server/scripts/test-before-upstream-policy.js`
  - `node server/scripts/test-responses-compat.js`
  - `node server/scripts/test-plugin-events.js`

部分隔离模式测试依赖 bwrap 环境；不可用时按现有预期跳过/失败，不要改成降级执行。

## 新增扩展点的同步清单

添加权限或钩子时至少同步以下位置：

1. `server/plugins/host.js`：`KNOWN_PERMISSIONS`、`PERMISSION_LABELS`、`HOOK_PERMISSIONS`、`buildContext` 权限门控、相关注释。
2. `server/plugins/registry.js`：插件卸载/禁用时注销对应注册表（如提示词、MCP、工具、供应商扩展、额度方式、通知、命令、文档解析器）。
3. `server/plugins/isolated-hook-contract.js` / `task-sandbox.js`：若隔离模式支持该钩子，补充输入/结果白名单与权限；默认不开放新钩子。
4. `plugins/plugin-api.d.ts`：类型、定义接口、`PluginContext` 方法、钩子联合类型。
5. `plugins/plugin-manifest.schema.json`：新增清单字段/配置类型/权限说明。
6. `plugins/README.md` 与 `plugins/docs/`：权限表、能力说明、示例。
7. 示例插件 `plugins/all-capabilities/plugin.json` + `main.js`：声明权限并演示调用（manifest 测试会校验示例权限都在 host 清单内）。
8. 测试：新增/更新 `server/scripts/test-plugin-*.js` 并加入 `package.json` 的 `test:plugins`。
9. 前端若新增权限文案：同步 `plugin-runtime.js`、`plugin-install.html` 等权限释义来源。

## 权限与安全验收

- [ ] 未声明权限时 `ctx` API 不存在，注册钩子抛错。
- [ ] 钩子/提供者异常、超时、返回无效值时主流程不受影响（fail-open），且不泄露正文/密钥。
- [ ] 路由策略只能排序/裁剪原候选，不能新增模型或供应商。
- [ ] 观察者只能收到字段白名单摘要，不能拿到正文、Key、Cookie。
- [ ] 脱敏保持 fail-closed；`beforeUpstream` 仍执行授权/SSRF/body 校验。
- [ ] 工具遵守参数校验、超时/取消、Agent 可见性、写操作审批。
- [ ] MCP 资源/Prompt 位于插件命名空间，不能覆盖内置项。
- [ ] 卸载插件后钩子、注册表、前端资源全部清理。

## 外部兼容与隔离模式

- `manifest.compatibility: 'opencode'`：`main.js` 导出 OpenCode 风格 `(input, options) => hooks`，适配层映射 `tool`（命名空间 `<plugin>_<tool>`）、`auth`（登录方式元数据）、`event`（CrewRouter 事件订阅）到宿主能力。
- `manifest.compatibility: 'pi'`：`main.js` 导出 Pi 扩展 `(pi) => {}`，`pi.registerProvider(id, config)` 映射为 `pi_<id>` 上游格式与模型来源，`pi.registerTool` 映射为插件工具。
- 兼容模式仍要求插件声明 `trusted-in-process` 与所需权限；外部插件需自行声明来源/版本，不覆盖用户已有扩展文件。
- `executionMode: 'host-process'` 需要 `hook-entry.js` 工厂返回处理器映射，并在 `hooks` 中声明 hook -> handler；处理器结果为 JSON 对象（≤64KB），调用超时/子进程崩溃会被隔离并自动重启。

## 提交与文档要求

- 仅在任务范围内修改文件；不要把工作树中的无关改动带入提交。
- 文档按能力分类放在本目录，并在 `plugins/docs/README.md` 和 `plugins/README.md` 登记。
- 每项新能力至少有一个可运行测试；提交说明包含运行过的测试命令与结果。
