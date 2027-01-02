'use strict';

// Blora Agent 群聊（第一期）静态契约测试：页面挂载、路由分类、文案与前后端接口一致性。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { SESSION_ONLY, matches } = require('../constants/route-access');

const ROOT = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');

test('console.html 注册了群聊导航项、页面容器、脚本与样式', () => {
  const html = read('public/pages/console.html');
  assert.match(html, /data-page="bloraGroups"/);
  assert.match(html, /id="bloraGroupsPage"/);
  assert.match(html, /<script src="\/js\/blora-groups\.js\?v=/);
  assert.match(html, /<link rel="stylesheet" href="\/css\/blora-groups\.css\?v=/);
  for (const id of ['bgGroupList', 'bgMessages', 'bgEmpty', 'bgComposer', 'bgInput', 'bgSend', 'bgModel', 'bgRunStatus', 'bgNewGroupDialog', 'bgInviteDialog', 'bgSettingsDialog', 'bgInviteBody', 'bgSettingsBody', 'bgGroupName', 'bgGroupMeta', 'bgInviteBtn', 'bgSettingsBtn', 'bgJoinForm', 'bgJoinCode']) {
    assert.match(html, new RegExp(`id="${id}"`), `console.html 缺少 #${id}`);
  }
});

test('app/core.js 路由注册 bloraGroups 页面与 groupExtra hash', () => {
  const source = read('public/js/app/core.js');
  assert.match(source, /'bloraGroups'/);
  assert.match(source, /case 'bloraGroups':/);
  assert.match(source, /window\.BloraGroupsPage\.open\(this\._groupExtra/);
  assert.match(source, /window\.BloraGroupsPage\?\.close\?\.\(\)/);
  assert.match(source, /groupExtra/);
  assert.match(source, /#bloraGroups/);
});

test('blora-groups.js 使用的元素 id 与接口路径和后端一致', () => {
  const js = read('public/js/blora-groups.js');
  const html = read('public/pages/console.html');
  const ids = new Set([...js.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)].map(match => match[1]));
  for (const id of ids) {
    const declared = html.includes(`id="${id}"`) || js.includes(`id="${id}"`);
    assert.ok(declared, `blora-groups.js 引用的 #${id} 在 console.html 或动态模板中不存在`);
  }
  assert.match(js, /\/api\/agent\/groups/);
  assert.match(js, /\/events\?after=/);
  assert.match(js, /\/messages\?after=/);
  assert.match(js, /\/invites\//);
  assert.match(js, /\/join'/);
  assert.match(js, /\/members\//);
  assert.match(js, /\/owner`/);
  assert.match(js, /\/leave`/);
  assert.match(js, /\/runs\/\$\{Number\(runId\)\}\/cancel/);
  assert.match(js, /\/read`/);
  assert.match(js, /_writeConsoleHash\?\.\('bloraGroups', \{ groupExtra:/);
});

test('后端路由已挂载且群聊接口为 session-only（API Key 不可访问）', () => {
  const mounts = read('server/routes/mounts.js');
  assert.match(mounts, /mount: '\/api\/agent\/groups', module: '\.\/agent-groups'/);
  assert.match(read('server/routes/mount-loader.js'), /'\.\/agent-groups': \(\) => require\('\.\/agent-groups'\)/);
  for (const url of ['/api/agent/groups', '/api/agent/groups/1', '/api/agent/groups/1/events', '/api/agent/groups/1/messages']) {
    assert.ok(SESSION_ONLY.some(regex => regex.test(url)), `${url} 必须归类为 session-only`);
    assert.ok(matches(SESSION_ONLY, url));
  }
  assert.doesNotMatch(read('public/js/api-key-permissions.json'), /\/api\/agent\/groups/);
});

test('群聊模型调用记录类型在用量筛选白名单内，迁移已注册', () => {
  assert.match(read('server/utils/usage-logs-filter.js'), /'agent_group'/);
  const migrations = read('server/db/migrations/index.js');
  assert.match(migrations, /ensureAgentGroupSchema/);
  const connectors = read('server/db/migrations/connectors.js');
  assert.match(connectors, /ensureAgentGroupSchema/);
  assert.match(read('server/index.js'), /recoverAgentGroupRuns/);
});

test('群聊界面文案已写入中英文语言包', () => {
  for (const file of ['lang/zh.json', 'lang/en.json']) {
    const catalog = JSON.parse(read(file));
    for (const key of ['群聊', '新建群聊', '邀请成员', '群设置', 'Blora 正在回复…', '仅 @Blora 时回复', '退出群聊', '删除群聊']) {
      assert.ok(Object.hasOwn(catalog, key), `${file} 缺少文案：${key}`);
    }
  }
  const en = JSON.parse(read('lang/en.json'));
  assert.notEqual(en['群聊'], '群聊');
});

test('第二期：前端具备群内 Agent 管理、审批与工具状态界面', () => {
  const js = read('public/js/blora-groups.js');
  for (const pattern of [
    /\/agents`/, /\/approvals`/, /data-approval-decision/, /bgAddAgentForm/,
    /agent\.tool/, /agent\.approval/, /agents\.changed/, /refreshApprovals/,
    /data-agent-policy/, /loadConnectors/
  ]) {
    assert.match(js, pattern, `blora-groups.js 缺少第二期界面逻辑：${pattern}`);
  }
  const css = read('public/css/blora-groups.css');
  assert.match(css, /\.bg-approval\b/);
  assert.match(css, /\.bg-agent-row\b/);
  const route = read('server/routes/agent-groups.js');
  assert.match(route, /router\.post\('\/:id\/agents'/);
  assert.match(route, /router\.post\('\/:id\/approvals\/:approvalId'/);
  const schema = read('server/utils/agent-group-schema.js');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS agent_group_agents/);
  assert.match(schema, /ADD COLUMN IF NOT EXISTS trigger_user_id/);
  const bridge = read('server/utils/agent-group-connector.js');
  assert.match(bridge, /startConnectorGroupRun/);
  assert.match(bridge, /approval\.resolve/);
  for (const file of ['lang/zh.json', 'lang/en.json']) {
    const catalog = JSON.parse(read(file));
    for (const key of ['连接器 Agent', '审批策略', '添加 Agent', '请求审批', '允许', '拒绝']) {
      assert.ok(Object.hasOwn(catalog, key), `${file} 缺少第二期文案：${key}`);
    }
  }
});
