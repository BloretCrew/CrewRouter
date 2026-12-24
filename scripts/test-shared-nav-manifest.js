'use strict';
// 校验两端标题映射只来自共享 CrewNav，且两端侧边栏分组结构对齐。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const sb = { window: { t: k => k } };
vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/shared/nav-manifest.js'), 'utf8'), sb);
const CrewNav = sb.window.CrewNav;

test('CrewNav.titleFor maps personal and admin pages to consistent titles', () => {
  assert.equal(CrewNav.titleFor('stats'), '统计信息');
  assert.equal(CrewNav.titleFor('adminStats'), '统计信息');
  assert.equal(CrewNav.titleFor('prompts'), '提示词');
  assert.equal(CrewNav.titleFor('adminPrompts'), '提示词');
  assert.equal(CrewNav.titleFor('auditLogs'), '操作日志');
  assert.equal(CrewNav.titleFor('adminAuditLogs'), '操作日志');
});

test('Both HTML shells load nav-manifest.js and use grouped sidebar sections', () => {
  for (const name of ['console.html', 'admin.html']) {
    const html = fs.readFileSync(path.join(root, 'public/pages', name), 'utf8');
    assert.match(html, /\/js\/shared\/nav-manifest\.js\?v=/);
    assert.ok(html.includes('class="nav-section-title"'), `${name} has grouped section titles`);
  }
});

test('Core navigateTo implementations delegate titles to CrewNav.titleFor', () => {
  const appCore = fs.readFileSync(path.join(root, 'public/js/app/core.js'), 'utf8');
  const adminCore = fs.readFileSync(path.join(root, 'public/js/admin/core.js'), 'utf8');
  assert.match(appCore, /CrewNav\.titleFor\(targetPage, this\)/);
  assert.match(adminCore, /CrewNav\.titleFor\(page, this\)/);
});
