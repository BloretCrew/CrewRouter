'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const UI_FILES = [
  'public/js/app/shortcuts-00-core.js',
  'public/js/app/shortcuts-01-editor.js',
  'public/js/app/shortcuts-02-route-action.js',
  'public/js/app/shortcuts-03-runs.js',
  'public/js/app/shortcuts-04-expanded.js',
];

test('前端结构：扩展脚本已注册且语法检查通过', () => {
  for (const file of UI_FILES) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
    execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
  }
  const consoleHtml = read('public/pages/console.html');
  assert.ok(consoleHtml.includes('/js/app/shortcuts-04-expanded.js'));
  const bundles = read('public/js/shell/bundles.js');
  assert.ok(bundles.includes('shortcuts-04-expanded.js'));
  const css = read('public/css/shortcuts.css');
  assert.ok(css.includes('@media (max-width: 900px)'));
  assert.ok(css.includes('.sc-template-categories'));
  assert.ok(css.includes('.sc-nested-list'));
  assert.ok(css.includes('.sc-var-picker'));
  assert.ok(css.includes('.sc-timeline-step'));
});

test('前端结构：模板中心、可视化分支/循环、变量选择器、操作库、运行时间线、触发器、组织能力齐全', () => {
  const ui = read('public/js/app/shortcuts-04-expanded.js');
  const required = [
    '_scTemplateTileHtml', '_scOpenTemplatePreview', '_scCustomizeTemplate', '_scSetTemplateCategory',
    '_scNestedListHtml', '_scNestedActionBodyHtml', '_scAddNestedAction', '_scRemoveNestedAction', '_scMoveNestedAction', '_scSetNestedField',
    '_scConditionEditorHtml', '_scSetConditionMode', '_scAddConditionClause', '_scSetConditionClauseField',
    '_scAddSwitchCase', '_scAddParallelBranch', '_scSetActionJsonField', '_scSchemaFormHtml',
    '_scOpenVariablePicker', '_scInsertVariable', '_scFilterVariablePicker', '_scVariableCandidates',
    '_scLibraryCachedGroups', '_scLibraryItemsForCategory', '最近使用', 'AI', '数据', '流程', '模型', '集成', '状态', '触发器',
    '_scStepsHtml', '_scDryRunStep', '_scReplayRun', '_scCancelRun', '试跑此步', '重放运行',
    '_scTriggerBodyHtml', 'Cron 表达式', '单次执行时间', '随机抖动', '错过策略', '响应模板', 'Webhook 签名', '表单字段', '事件类型',
    '_scOpenFolderManager', '_scOpenTagDialog', '_scOpenBulkDialog', '_scOpenImportDialog', '_scSubmitImport',
    'exportShortcut', 'duplicateShortcut', 'shareShortcut', 'toggleShortcutFavorite', '_scOpenVersionHistory', '_scRestoreVersion',
    '_scOpenSecretManager', '_scSaveSecret', '_scDeleteSecret', '_scOrgBarHtml', '_scBulkAction',
  ];
  for (const token of required) assert.ok(ui.includes(token), `UI includes ${token}`);
  const editor = read('public/js/app/shortcuts-01-editor.js');
  assert.ok(editor.includes('sc-trigger-item'));
  const runs = read('public/js/app/shortcuts-03-runs.js');
  assert.ok(runs.includes('_scStepsHtml'));
});

test('前端文案：扩展脚本中的 t() 文案同时存在于 zh/en', () => {
  const ui = read('public/js/app/shortcuts-04-expanded.js');
  const keys = new Set();
  const re = /\bt\('([^'\\]+)'\)/g;
  let m;
  while ((m = re.exec(ui))) keys.add(m[1]);
  const zh = JSON.parse(read('lang/zh.json'));
  const en = JSON.parse(read('lang/en.json'));
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(zh, key), `zh missing ${key}`);
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), `en missing ${key}`);
  }
});

test('前端结构：移动端布局与模板分类样式存在', () => {
  const css = read('public/css/shortcuts.css');
  assert.ok(css.includes('@media (max-width: 600px)'));
  assert.ok(css.includes('.sc-org-bar'));
  assert.ok(css.includes('.sc-template-actions'));
});
