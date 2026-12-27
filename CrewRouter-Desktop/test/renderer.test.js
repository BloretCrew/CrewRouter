'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', 'src', 'renderer');
const packageRoot = path.join(__dirname, '..', 'node_modules', '@bloret-crew', 'blora-design');
const vendorRoot = path.join(rendererDir, 'vendor', 'blora-design');
const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(rendererDir, 'styles.css'), 'utf8');
const liquidCss = fs.readFileSync(path.join(rendererDir, 'desktop-liquid.css'), 'utf8');
const js = fs.readFileSync(path.join(rendererDir, 'launcher.js'), 'utf8');
const chromeSource = fs.readFileSync(path.join(rendererDir, 'liquid-chrome.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(rendererDir, 'i18n.js'), 'utf8');
const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');

function loadI18n() {
  const sandbox = { window: {}, document: { documentElement: {}, querySelectorAll: () => [] } };
  new Function('window', 'document', i18nSource)(sandbox.window, sandbox.document);
  return sandbox.window.CrewRouterDesktopI18n;
}

function loadChrome({ storageValue = null, withLiquidApi = true } = {}) {
  const nodes = [];
  function makeNode(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      ns: null,
      attributes: {},
      children: [],
      firstChild: null,
      set innerHTML(_) { throw new Error('innerHTML is forbidden'); },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; },
      appendChild(child) { this.children.push(child); this.firstChild = this.children[0] || null; return child; },
      removeChild(child) { this.children = this.children.filter((item) => item !== child); this.firstChild = this.children[0] || null; },
    };
    nodes.push(node);
    return node;
  }
  const documentMock = {
    readyState: 'loading',
    documentElement: { dataset: {} },
    addEventListener() {},
    querySelectorAll() { return []; },
    createElementNS(ns, tag) { const node = makeNode(tag); node.ns = ns; return node; },
  };
  const stored = [];
  const windowMock = {
    localStorage: {
      getItem: (key) => (key === 'crewrouter-liquid-appearance' ? storageValue : null),
      setItem: (key, value) => stored.push([key, value]),
    },
  };
  if (withLiquidApi) {
    const calls = [];
    windowMock.CrewRouterLiquid = { setAppearance: (patch) => calls.push(patch) };
    windowMock.__setAppearanceCalls = calls;
  }
  const sandbox = { window: windowMock, document: documentMock, MutationObserver: undefined, globalThis: windowMock };
  vm.runInNewContext(chromeSource, sandbox, { filename: 'liquid-chrome.js' });
  return { chrome: windowMock.CrewRouterDesktopChrome, nodes, windowMock, documentMock, stored };
}

test('launcher applies theme state consistently without reloading', () => {
  for (const token of ['root.classList.toggle', 'root.style.colorScheme', 'root.dataset.theme', 'root.dataset.bloraColorScheme']) assert.ok(js.includes(token), `launcher.js missing ${token}`);
});

test('launcher resolves the published Blora 2 package and loads vendored CSS only', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.match(packageJson.version, /^2\./);
  for (const link of html.match(/href="vendor\/blora-design\/[^"]+"/g) || []) {
    const file = link.slice('href="vendor/blora-design/'.length, -1);
    assert.equal(fs.existsSync(path.join(vendorRoot, file)), true, `vendor/${file} 缺失`);
    assert.equal(fs.existsSync(path.join(packageRoot, 'dist', file)), true, `dist/${file} 缺失`);
  }
  assert.match(html, /vendor\/blora-design\/blora\.global\.js/);
  for (const reference of html.match(/(?:src|href)="([^"]+)"/g)) assert.doesNotMatch(reference, /https?:/, `启动页不加载远程资源：${reference}`);
  assert.doesNotMatch(`${html}${css}${js}`, /blora-btn|Blora\.init|blora\.js"/);
  assert.doesNotMatch(css, /--blora-[a-z-]+\s*:/, '页面样式不得声明自己的 token');
});

test('launcher markup exposes one section per state and the controls the main process expects', () => {
  const views = [...html.matchAll(/<section class="launcher__view" data-view="([a-z-]+)"/g)].map((match) => match[1]);
  assert.deepEqual(views, ['welcome', 'local-name', 'remote-method', 'custom-url', 'progress', 'error', 'settings']);
  for (const id of ['choose-local', 'choose-remote', 'profile-list', 'saved-panel', 'local-profile-form', 'local-username-field', 'connection-form', 'custom-url-field', 'official-remote', 'custom-remote', 'progress-bar', 'official-wait', 'reopen-login', 'cancel-pending', 'error-result', 'retry', 'error-open-logs', 'dismiss-error', 'open-settings', 'pref-autoConnect', 'pref-theme', 'pref-language', 'local-restart', 'local-stop', 'copy-diagnostics', 'restart-app', 'quit-app', 'confirm-dialog', 'rename-dialog', 'inline-alert', 'local-chip', 'pref-notifications', 'pref-updateChecks']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(html, /<blora-progress id="progress-bar"/);
  assert.match(html, /<blora-result id="error-result" variant="error"/);
  assert.match(html, /<blora-dialog id="confirm-dialog"[^>]*close-on-outside-click="false"/);
  assert.match(html, /<blora-switch id="pref-autoConnect"/);
  assert.match(html, /<blora-select id="pref-theme"/);
  assert.match(html, /class="blora-descriptions/);
  assert.doesNotMatch(html, /⌘Q|settings\.html|desktop-settings"/);
  assert.equal((html.match(/type="submit"/g) || []).length, 2);
  for (const button of html.match(/<button[^>]*>/g)) assert.match(button, /type="(button|submit)"/, `按钮缺少 type: ${button}`);
});

test('launcher script renders from status snapshots and never writes HTML strings', () => {
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.match(js, /api\.onStatus\(render\)/);
  for (const method of ['startLocal', 'connectCustomRemote', 'openOfficialLogin', 'reopenOfficialLogin', 'cancelPending', 'clearError', 'retry', 'openLogs', 'listProfiles', 'switchProfile', 'renameProfile', 'deleteProfile', 'getDesktopSettings', 'saveDesktopSettings', 'restartLocal', 'stopLocal', 'getDiagnostics', 'restartApp', 'quit']) {
    assert.match(js, new RegExp(`api\\.${method}\\(`), `launcher 未使用 ${method}`);
    assert.match(preload, new RegExp(`\\b${method}:`), `preload 未暴露 ${method}`);
  }
  // Native Tauri confirm bridge is optional at runtime (falls back to blora-dialog); the legacy
  // Electron preload does not declare it, so verify the guarded call contract directly here.
  assert.doesNotMatch(preload, /\bconfirmAction\s*:/, '旧 Electron preload 不承担 confirmAction，避免与 Tauri 原生确认混淆');
  assert.match(js, /typeof api\.confirmAction === 'function'/);
  assert.match(js, /api\.confirmAction\(\{\s*title:/);
  assert.doesNotMatch(preload, /chooseMode|connectRemote|openSettings|setupLocalProfile|openOfficialDemo/);
  assert.match(js, /awaiting-official-login/);
  assert.match(js, /status\.prefill\?\.serverUrl/);
  assert.match(js, /Error invoking remote method/);
  assert.match(js, /confirmDialog\(/);
  assert.doesNotMatch(js, /window\.confirm|window\.prompt|\balert\(/);
});

test('i18n dictionaries are complete for both languages and switch the document language', () => {
  const i18n = loadI18n();
  const zhKeys = i18n.keys;
  assert.ok(zhKeys.length > 60);
  assert.equal(i18n.t('nav.back'), '返回');
  assert.equal(i18n.setLanguage('en'), 'en');
  for (const key of zhKeys) assert.ok(i18n.has('en', key), `en 缺少 ${key}`);
  assert.equal(i18n.t('saved.lastConnected', { time: 'now' }), 'Last connected now');
  assert.equal(i18n.setLanguage('fr'), 'zh');
  for (const key of html.match(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g).map((item) => item.replace(/.*="([^"]+)"/, '$1'))) assert.ok(zhKeys.includes(key), `HTML 引用了未定义的文案 ${key}`);
});

test('launcher styles keep the two-column choice grid responsive and hidden views collapsed', () => {
  assert.match(css, /\[hidden\] \{ display: none !important; \}/);
  assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 700px\)/);
  assert.match(css, /overflow-wrap: anywhere/);
});

test('desktop renderer uses shared Liquid theme sources unchanged and stacks desktop-liquid last', () => {
  const publicRoot = path.resolve(__dirname, '..', '..', 'public');
  const assetRoot = path.join(rendererDir, 'theme-assets');
  const files = [
    'js/liquid-boot.js', 'js/theme-runtime.js', 'js/liquid-optics.js', 'js/liquid-switch.js', 'js/liquid-glass.js',
    'css/liquid-glass.css', 'css/liquid-material.css',
  ];
  for (const relative of files) {
    assert.equal(
      fs.readFileSync(path.join(assetRoot, relative), 'utf8'),
      fs.readFileSync(path.join(publicRoot, relative), 'utf8'),
      `Desktop theme asset is stale: ${relative}`,
    );
  }
  const page = html;
  assert.match(page, /theme-assets\/js\/liquid-boot\.js/);
  assert.ok(page.indexOf('liquid-boot.js') < page.indexOf('theme-assets/css/liquid-glass.css'));
  assert.ok(page.indexOf('liquid-boot.js') < page.indexOf('rel="stylesheet"'));
  const glassIdx = page.indexOf('theme-assets/css/liquid-glass.css');
  const materialIdx = page.indexOf('theme-assets/css/liquid-material.css');
  const desktopIdx = page.indexOf('desktop-liquid.css');
  assert.ok(glassIdx > 0 && materialIdx > glassIdx && desktopIdx > materialIdx, 'desktop-liquid.css 必须排在 liquid-material.css 之后');
  assert.ok(page.indexOf('liquid-chrome.js') < page.indexOf('src="launcher.js"'), 'liquid-chrome.js 必须先于 launcher.js 加载');
  assert.ok(page.indexOf('id="pref-language"') > 0);
  assert.match(page, /<div data-skin-picker hidden><\/div>/);
  assert.match(page, /<div data-liquid-settings><\/div>/, '外观面板直接挂载 data-liquid-settings，且不隐藏');
  assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).scripts['prepare:themes'], 'node scripts/prepare-theme-assets.js');
});

test('desktop-liquid.css matches archive tokens, concentric corners and flat primary contract', () => {
  assert.match(liquidCss, /--g-tint-menu:\s*oklch\(\.99 \.005 var\(--hue\) \/ \.58\)/);
  assert.match(liquidCss, /--g-tint-menu:\s*oklch\(\.23 \.015 var\(--hue\) \/ \.62\)/);
  assert.match(liquidCss, /--g-depth:\s*inset 0 1px 1\.5px oklch\(1 0 0 \/ \.55\)/);
  assert.match(liquidCss, /--g-fallback:\s*blur\(16px\) saturate\(1\.9\) brightness\(1\.04\)/);
  assert.match(liquidCss, /--g-fallback-menu:\s*blur\(10px\) saturate\(2\) brightness\(1\.04\)/);
  assert.match(liquidCss, /--sheet:\s*oklch\(\.996 \.002 var\(--hue\) \/ \.97\)/);
  assert.match(liquidCss, /border-radius:\s*20px/);
  assert.match(liquidCss, /border-radius:\s*18px/);
  assert.match(liquidCss, /border-radius:\s*12px/);
  assert.match(liquidCss, /border-radius:\s*999px/);
  assert.match(liquidCss, /:root\[data-skin="liquid"\] \.lg-desktop/);
  assert.match(liquidCss, /\[data-indicator\]/);
  assert.match(liquidCss, /@supports \(transition-timing-function: linear\(0, 1\)\)/);
  assert.match(liquidCss, /var\(--drop-clear, 0\)/);
  // Every .blora-button rule block must stay gradient-free; primary must explicitly clear background-image.
  for (const match of liquidCss.matchAll(/([^{}]*\.blora-button[^{}]*)\{([^{}]*)\}/g)) {
    assert.doesNotMatch(match[2], /linear-gradient\(/, `按钮不得使用渐变: ${match[1].trim()}`);
  }
  const primaryBlocks = [...liquidCss.matchAll(/([^{}]*\.blora-button\[data-variant="primary"\][^{}]*)\{([^{}]*)\}/g)].map((m) => m[2]);
  assert.ok(primaryBlocks.length >= 2, '缺少 primary 按钮覆盖规则');
  for (const body of primaryBlocks) {
    assert.match(body, /background-image:\s*none\s*!important/);
    assert.match(body, /background(?:-color)?:\s*var\(--accent\)\s*!important/);
  }
  // Settings sidebar is a real engine droplet box (.settings-nav-list + .sidebar-list + data-indicator + .indicator).
  assert.match(html, /class="launcher__settings-nav settings-nav-list sidebar-list" data-indicator/);
  assert.match(html, /<span class="indicator" aria-hidden="true"><\/span>/);
  const tabs = [...html.matchAll(/data-settings-tab="([a-z]+)"/g)].map((m) => m[1]);
  const panels = [...html.matchAll(/data-settings-panel="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs, ['general', 'appearance', 'local', 'system']);
  assert.deepEqual(panels, tabs, '每个设置侧栏分类都必须对应唯一纸面分组');
});

test('liquid-chrome.js exposes archive palettes and DOM-built icons without HTML strings', () => {
  assert.doesNotMatch(chromeSource, /innerHTML|outerHTML|insertAdjacentHTML/);
  const { chrome } = loadChrome();
  assert.ok(chrome);
  assert.deepEqual([...chrome.PALETTES], ['mineral', 'ice', 'sand', 'sage', 'iris', 'rose']);
  assert.equal(chrome.isSupportedPalette('mineral'), true);
  assert.equal(chrome.isSupportedPalette('rose'), true);
  assert.equal(chrome.isSupportedPalette('crimson'), false);
  assert.equal(chrome.isSupportedPalette('unknown'), false);
  assert.ok(chrome.ICON_NAMES.length >= 20);
  for (const name of chrome.ICON_NAMES) assert.ok(chrome.iconSpec(name).length > 0, `缺少图标 ${name}`);
  const svg = chrome.icon('home', 20);
  assert.equal(svg.ns, 'http://www.w3.org/2000/svg');
  assert.equal(svg.tagName, 'SVG');
  assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(svg.getAttribute('stroke'), 'currentColor');
  assert.equal(svg.getAttribute('stroke-width'), '1.75');
  assert.equal(svg.getAttribute('stroke-linecap'), 'round');
  assert.equal(svg.getAttribute('stroke-linejoin'), 'round');
  assert.equal(svg.getAttribute('width'), '20');
  assert.ok(svg.children.length > 0, '图标应包含矢量节点');
});

test('liquid-chrome.js sets mineral only on first launch and respects saved appearance', () => {
  const fresh = loadChrome({ storageValue: null, withLiquidApi: true });
  assert.equal(fresh.chrome.applyInitialPalette(), true);
  assert.equal(JSON.stringify(fresh.windowMock.__setAppearanceCalls), JSON.stringify([{ palette: 'mineral' }]));

  const savedJson = JSON.stringify({ v: 3, palette: 'iris' });
  const returning = loadChrome({ storageValue: savedJson, withLiquidApi: true });
  assert.equal(returning.chrome.applyInitialPalette(), false);
  assert.equal(returning.windowMock.__setAppearanceCalls.length, 0);
});
