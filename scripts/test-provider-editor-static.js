'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const bundleCtx = { window: {} };
vm.runInNewContext(read('public/js/shell/bundles.js'), bundleCtx);
const bundles = bundleCtx.window.__CR_SHELL_BUNDLES__;
assert(Array.isArray(bundles.pages.personal.providerEditor), 'personal shell bundle must expose providerEditor group');
assert(bundles.pages.personal.providerEditor.includes('/js/provider-editor/logic.js'));
assert(bundles.pages.personal.providerEditor.includes('/js/provider-editor/index.js'));
assert(!bundles.core.personal.includes('/js/provider-editor/logic.js'), 'provider editor logic must not load in core');
assert(!bundles.core.personal.includes('/js/provider-editor/index.js'), 'provider editor must not load in core');

const editor = read('public/js/provider-editor/index.js');
const logic = read('public/js/provider-editor/logic.js');
assert.match(editor, /systemProviderEditorModal/);
assert.doesNotMatch(editor, /getElementById\(['"]addProviderModal['"]\)/, 'shared editor must not use console user-provider modal id');
assert.doesNotMatch(editor, /\badminApp\b/, 'shared editor must not depend on adminApp');
assert.doesNotMatch(logic, /\badminApp\b/);
assert.match(editor, /type="password"/);
assert.match(editor, /clearSecrets\(/);
assert.match(editor, /Cache-Control|no-store/);
assert.match(editor, /X-CSRF-Token|_csrfHeaders/);
assert.match(editor, /onAuthError/);
assert.match(editor, /handleAuthError/);
assert.match(editor, /forceClose/);
assert.match(editor, /data-cr-slot="admin-providers:form"/);
for (const field of ['name', 'base_url', 'format', 'api_keys', 'key_mode', 'key_script', 'model_sync_enabled', 'quota_enabled', 'quota_mode', 'proxy_enabled', 'proxy_resolver', 'test_user_agent', 'content_type_mode', 'forward_headers', 'tags', 'endpoints', 'model_source', 'billing_rates_parser']) {
  assert(editor.includes(`data-pe-field="${field}"`) || editor.includes(`'${field}'`) || logic.includes(field), `editor missing field ${field}`);
}
assert(fs.existsSync(path.join(ROOT, 'public/css/provider-editor.css')));

const core = read('public/js/app/core.js');
assert.match(core, /_canManageSystemProviders\(\)/);
assert.match(core, /this\.user\?\.providerManager === true/);
assert.match(core, /quickAdd\.hidden = !this\._canManageSystemProviders\(\)/);

const teamModels = read('public/js/app/my-team-models.js');
assert.match(teamModels, /async openSystemProviderEditor\(/);
assert.match(teamModels, /_ensureProviderEditorAssets/);
assert.match(teamModels, /ensurePageAssets\('personal', 'providerEditor'\)/);
assert.match(teamModels, /\/api\/admin\/providers\/quick-add/);
assert.match(teamModels, /previewOnly: true/);
assert.match(teamModels, /\/api\/admin\/providers\/lookup-index/);
assert.match(teamModels, /data-qa-mode="manual"/);
assert.match(teamModels, /data-qa-mode="lookup"/);
assert.match(teamModels, /data-qa-mode="paste"/);
assert.match(teamModels, /data-qa-edit-existing/);
assert.match(teamModels, /uncertain/);
assert.match(teamModels, /AbortController/);
assert.match(teamModels, /showQuickAddedProviderModels\(data\.id, data\.name\)/);
assert.match(teamModels, /onEditProvider/);

const picker = read('public/js/provider-model-picker.js');
assert.match(picker, /onEditProvider/);
assert.match(picker, /data-edit-provider/);

const menu = read('public/js/app/model-library-05-provider-key-picker.js');
assert.match(menu, /编辑供应商/);
assert.match(menu, /openSystemProviderEditor/);
assert.match(menu, /_canManageSystemProviders/);

const upstream = read('public/js/app/my-upstream.js');
assert.match(upstream, /frame\.src = '\/admin\?providerManager=1#adminProviders'/);

const adminHtml = read('public/pages/admin.html');
assert.match(adminHtml, /id="addProviderModal"/, 'admin existing editor must remain');
assert.match(adminHtml, /id="providerSectionEndpoints"/);
assert.doesNotMatch(editor, /id="addProviderModal"/);

console.log('PASS provider editor static structure: lazy bundle, capability gating, dialog id isolation, fields, quick-add wizard, admin/personal regression anchors');
