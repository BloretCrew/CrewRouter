# 04 治理、安全与合规

> 权限：`policy:modify`、`ratelimit:modify`、`masking:modify`、`apikey:modify`、`notifications:send`、`events:subscribe`

治理类插件在请求/响应链路中做准入、限流、隐私保护和审计通知。安全能力优先 fail-closed（尤其是脱敏）；策略、限流、通知为可观测/可拒绝扩展，插件异常不影响主流程，但插件可返回明确的拒绝决策。

## 策略扩展（`policy:modify`）

```js
ctx.on('policy:preCheck', async (payload, meta) => ({
  blocked: true, status: 403, action: 'block', code: 'team_blocked', reason: '团队策略禁止该模型',
  extraSignals: { risk: 'high' },
}));

ctx.on('policy:ruleProvider', async () => ({
  rules: [{ name: 'block-shadow', action: 'block', statusCode: 403, message: '...' }],
}));

ctx.on('policy:action', async (action, meta) => ({ handled: false }));
```

- `policy:preCheck` 只接收脱敏后的信号摘要（身份、模型、消息数、工具名、会话、actor、网络），不含 prompt 正文/密钥。
- `extraSignals` 键名和值受白名单限制（键≤64 字符，字符串≤256 字符）。
- `policy:ruleProvider` 最多采纳 20 条规则；动作必须在既有策略动作集合内。
- 策略命中会记录审计与 `policy.hit.v1` 事件。

## 限流扩展（`ratelimit:modify`）

```js
ctx.on('rateLimit:check', async (payload, meta) => {
  // 返回非空即表示拒绝；status/retryAfter 用于响应
  if (overBudget(meta)) return { reason: '插件自定义限流', status: 429, retryAfter: 30 };
  return null;
});
```

宿主在原有用户/Key/模型 RPM/TPM 限流之外调用插件检查；插件拒绝时返回 429/自定义状态，不影响既有 `Retry-After` 语义。

## 脱敏扩展（`masking:modify`）

```js
ctx.registerMaskingRule({
  name: 'internal-token',
  kind: 'custom_secret',
  prefix: 'INT-TOKEN-',
});
```

- 插件只能新增/选择规则，不能读取原始 Key/凭证；规则缓存注册/注销时即时失效。
- 隐私脱敏是 **fail-closed**：启用脱敏但配置读取/处理失败时返回 503，请求不会按原文发送；命中 `block` 规则返回 400 且不回显原值。
- 脱敏在网关入口执行，覆盖 Chat、Messages、Responses、Gemini、Interactions 等入口；规则仅按字段/内容匹配，不暴露原文给插件。

## API Key 生命周期（`apikey:modify`）

可用钩子：

- `apikey:validate`：查询数据库前的预校验。
- `apikey:authenticated`：得到 `apiUser` 后执行，meta 包含脱敏 Key 前缀、用户/团队/模型元数据和请求信息；可 `reject` 拒绝或通过 `attributes` 附加只读属性（`apiUser.pluginAttributes`）。
- `apikey:created` / `updated` / `deleted` / `revoked` / `rotated`：Key 生命周期通知；payload 只含白名单字段，不含明文 Key。

```js
ctx.on('apikey:authenticated', async (payload, meta) => {
  if (meta.teamId === 99) return { reject: true, status: 403, reason: '团队已停用' };
  return { reject: false, attributes: { plan: 'enterprise' } };
});
```

## 通知渠道（`notifications:send`）

```js
ctx.registerNotificationChannel({
  name: 'feishu',
  label: '飞书机器人',
  send: async ({ userId, type, title, body, metadata }) => {
    await fetch(webhookUrl, { method: 'POST', body: JSON.stringify({ title, body }) });
  },
});
await ctx.notify(userId, 'balance.low', '余额不足', { remaining: 5 });
```

通知能力可接入策略命中、余额/额度预警、任务失败等事件；插件负责外部渠道失败隔离，宿主通知仍是 best-effort。

## 安全边界

- 插件不会拿到原始 API Key、Cookie、session、数据库连接、`fs`/`child_process`/`net`。
- `ctx.fetch` 只允许声明 `network` 权限，并经 SSRF 校验 + 10s 超时。
- 只有管理员显式审查并设置 `CR_TRUST_IN_PROCESS_PLUGINS=1` 后后端插件才加载；VM 不是恶意代码沙箱。强隔离场景使用 `isolated-hooks` / `isolated-task` / `isolated-routes`。
- 审计与事件只记录字段白名单，禁止写入请求/响应正文与凭证。

## 自测建议

- preCheck 返回 block 时请求被拒绝且错误形状符合对应协议。
- 脱敏规则注册后立即命中，卸载后立即失效。
- `apikey:authenticated` 返回 reject 时请求 403，attributes 只在白名单键值内生效。
- 通知渠道抛错不影响主请求。
