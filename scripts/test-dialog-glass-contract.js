#!/usr/bin/env node
'use strict';
/*
 * Static glass contract for CrewRouter dialogs.
 * Complements scripts/test-dialog-glass-browser.js by asserting every shipped
 * static Blora dialog host, custom overlay selector and shared lifecycle hook
 * has an explicit liquid-glass owner.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function dialogTags(html) {
  return [...html.matchAll(/<blora-dialog\b([^>]*)>/g)].map(match => match[1]);
}
function assertHosts(html, source) {
  const tags = dialogTags(html);
  for (const attrs of tags) {
    const id = attrs.match(/\bid="([^"]+)"/)?.[1] || '(dynamic)';
    assert.match(attrs, /\bclass="[^"]*\blg-scope\b/, `${source} #${id}: static blora-dialog must carry lg-scope`);
  }
  return tags.length;
}

let staticCount = 0;
for (const page of fs.readdirSync(path.join(ROOT, 'public/pages')).filter(file => file.endsWith('.html')).sort()) {
  staticCount += assertHosts(read(`public/pages/${page}`), `public/pages/${page}`);
}
const sandbox = { window: {} };
vm.runInNewContext(read('public/js/shell/templates.js'), sandbox);
for (const [group, tpl] of Object.entries(sandbox.window.__CR_SHELL_TEMPLATES__ || {})) {
  for (const key of ['pagesHtml', 'mainChromeHtml']) {
    if (typeof tpl[key] === 'string') staticCount += assertHosts(tpl[key], `templates.js:${group}.${key}`);
  }
}
assert.ok(staticCount >= 55, `expected the full static dialog inventory, found ${staticCount}`);

const liquidGlassCss = read('public/css/liquid-glass.css');
const liquidMaterialCss = read('public/css/liquid-material.css');
const liquidGlassJs = read('public/js/liquid-glass.js');
const dialogJs = read('public/js/blora-dialog.js');

for (const selector of [
  'blora-dialog.lg-scope::part(panel)',
  'blora-dialog.lg-scope > .modal-content',
  '.trace-report-dialog',
  '#scriptAiModelPickerOverlay > [role="dialog"]',
  '.script-ai-model-picker',
  '.admin-library-manager-panel',
  '.cr-pn-card.is-active',
  '.modal .modal-content'
]) assert.ok(liquidGlassCss.includes(selector), `liquid-glass.css must own dialog surface: ${selector}`);
assert.ok(liquidGlassJs.includes("'.cr-custom-dialog'"), 'liquid-glass.js must register the customize dialog lens target');

assert.match(liquidGlassJs, /scope\.listen\(document, 'blora-open'/, 'liquid-glass must scan dynamic dialogs on blora-open');
assert.match(liquidGlassJs, /scope\.listen\(document, 'blora-close'/, 'liquid-glass must release dialog lenses on blora-close');
assert.match(liquidGlassJs, /function neutralizeDialogMask/, 'liquid-glass must remove the vendor dialog mask blur');
assert.match(liquidGlassJs, /neutralizeDialogMask\(el\)/, 'lens registration must neutralize the shadow mask blur');
assert.match(dialogJs, /CrewRouterLiquid\?\.scan\?\.\(dialog\)/, 'Dialog adapter must scan dynamically mounted dialogs');
assert.match(liquidMaterialCss, /:is\(blora-dialog\.lg-scope, \.modal\) :is\(\.modal-header, \.modal-footer/, 'shared dialog chrome must stay transparent');
assert.match(liquidMaterialCss, /#addProviderModal \.provider-editor-pages/, 'provider editor nav must use the glass inset token');
assert.match(liquidMaterialCss, /#addProviderModal :is\(\.provider-form-basics/, 'provider editor form cards must use the glass inset token');

const configCss = read('public/css/config-dialog-blora.css');
assert.match(configCss, /backdrop-filter: var\(--lens, var\(--g-fallback-menu\)\)/, 'config dialogs must use the shared lens variable');
assert.doesNotMatch(configCss, /backdrop-filter: var\(--g-fallback-menu, blur/, 'config dialogs must not hard-code a fallback blur');

const apiKeysCss = read('public/css/api-keys.css');
const signatureBlock = apiKeysCss.slice(apiKeysCss.indexOf('/* 签名模板是阅读'), apiKeysCss.indexOf('/* 新建 / 编辑标签弹窗 */'));
assert.match(signatureBlock, /--g-tint-menu-dense/, 'signature dialog must use dense glass tint');
const signaturePanel = signatureBlock.slice(signatureBlock.indexOf('#keySignatureModal::part(panel)'), signatureBlock.indexOf('#keySignatureModal::part(backdrop)'));
assert.match(signaturePanel, /backdrop-filter: var\(--lens, var\(--g-fallback-menu\)\)/, 'signature dialog must keep the liquid lens');
assert.doesNotMatch(signaturePanel, /backdrop-filter: none/, 'signature dialog must not disable backdrop filtering');

const quotaCss = read('public/css/provider-quota-stats.css');
assert.match(quotaCss, /#quotaHistoryDialog \.modal-header \{[^}]*background: transparent/, 'quota history header must be transparent over glass');
assert.match(quotaCss, /#quotaHistoryDialog \.quota-status \{[^}]*--lg-group-bg/, 'quota status must use a glass inset token');

const playgroundCss = read('public/css/playground.css');
assert.doesNotMatch(playgroundCss, /\.pg-history-modal-overlay\b/, 'legacy playground dialog overlay must be removed');
assert.doesNotMatch(playgroundCss, /\.pg-history-modal-content\b/, 'legacy opaque playground dialog content must be removed');
assert.match(playgroundCss, /\.pg-history-modal::part\(panel\)\s*\{[^}]*backdrop-filter: var\(--lens, var\(--g-fallback-menu\)\)/, 'playground history dialog must keep the liquid lens');

const mobilePages = read('public/css/mobile-pages.css');
assert.match(mobilePages, /blora-dialog:not\(#addProviderModal\) \.modal-content \{[^}]*border-radius: 32px !important/, 'mobile admin dialogs must use the standard 32px radius');
const mobileTabbar = read('public/css/mobile-tabbar.css');
assert.match(mobileTabbar, /blora-dialog\.lg-scope:not\(:has\(> \.modal-content\)\)::part\(panel\) \{[^}]*border-radius: 32px/, 'mobile bottom-sheet dialogs must use the standard 32px radius');
assert.match(liquidGlassCss, /blora-dialog\.lg-scope::part\(panel\),\s*blora-dialog\.lg-scope > \.modal-content \{[^}]*border-radius: 32px/, 'narrow-screen liquid dialogs must use the standard 32px radius');

assert.match(read('public/js/admin-library-integration.js'), /window\.CrewRouterLiquid\?\.scan\?\.\(dialog\)/, 'admin library drawer must scan on open');
assert.match(read('public/js/admin-library-integration.js'), /dialog\.hidden = true;[\s\S]*?window\.CrewRouterLiquid\?\.scan\?\.\(\)/, 'admin library drawer must clean up on close');
assert.match(read('public/js/admin/script-ai.js'), /overlay\.remove\(\); window\.CrewRouterLiquid\?\.scan\?\.\(\)/, 'script AI picker must clean up on close');
assert.match(read('public/js/app/model-library-00-core.js'), /appendChild\(detail\);\s*window\.CrewRouterLiquid\?\.scan\?\.\(detail\)/, 'trace report must scan on open');
assert.match(read('public/js/popup-notices.js'), /removeChild\(dialog\);\s*refreshLiquidGlass\(\)/, 'native popup notices must clean up on teardown');

console.log(`Dialog glass contract: PASS; ${staticCount} static Blora dialog hosts, shared shell/lifecycle hooks, custom overlays, config/signature/quota/provider/playground/mobile rules.`);
