'use strict';

/**
 * Build compressed, content-hashed frontend assets for /console and /admin.
 *
 * The existing HTML and classic scripts share top-level lexical bindings
 * (`escapeHtml`, `ConsoleApp`, `AdminApp`, ...). The build therefore keeps
 * classic-script semantics, concatenates homogeneous files in source order,
 * and only minifies after the concatenation. It never emits ES modules except
 * for the existing model-trace module.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_OUT_DIR = path.join(ROOT, '.cache', 'frontend');
const LOADER_FILE = path.join(ROOT, 'server', 'frontend-loader.js');

// Route-specific extensions. The page shells are rendered immediately; these
// bundles are fetched only when their owning route is entered (or preloaded
// on idle once the core is ready).
const CONSOLE_ROUTES = Object.freeze({
  modelLibrary: ['console-stats-bento'],
  shortcuts: ['console-shortcuts'],
  myUpstream: [],
  apiKeys: [],
  stats: ['console-stats-ui'],
  projectWork: ['console-stats-ui'],
  leaderboard: ['console-stats-ui'],
  balance: ['console-stats-ui'],
  auditLogs: ['console-sessions'],
  prompts: [],
  suites: [],
  sessions: ['console-sessions'],
  bloraAgent: ['console-agent', 'console-sessions'],
  policyCenter: [],
  settings: []
});

const ADMIN_ROUTES = Object.freeze({
  adminStats: ['admin-stats-ui', 'admin-model-trace'],
  adminUsers: [],
  adminPolicies: ['admin-policy'],
  adminModels: ['admin-library-ui', 'admin-stats-bento', 'admin-model-trace'],
  adminProviders: ['admin-library-ui', 'admin-stats-bento'],
  adminSettings: [],
  adminTeams: ['admin-library-ui', 'admin-stats-bento', 'admin-model-trace'],
  adminUserGroups: ['admin-library-ui', 'admin-stats-bento', 'admin-model-trace'],
  adminErrorLogs: ['admin-stats-ui'],
  adminAuditLogs: ['admin-stats-ui'],
  adminPrompts: ['admin-stats-ui'],
  adminPlugins: [],
  adminModelLibrary: ['admin-library-ui', 'admin-stats-bento', 'admin-model-trace']
});

// Shared runtime used by both pages. The original pages load these files in
// different relative positions, so the builder derives the exact page order
// from each HTML document and only uses this list to classify core files.
const SHARED_RUNTIME_JS = Object.freeze([
  '/vendor/blora-2.1.0/blora.global.js',
  '/js/model-series-rules.js',
  '/js/model-icon.js',
  '/js/blora-select-icons.js',
  '/js/blora-foundation.js',
  '/js/blora-dialog.js',
  '/js/theme-runtime.js',
  '/js/liquid-optics.js',
  '/js/liquid-switch.js',
  '/js/liquid-glass.js',
  '/js/i18n.js',
  '/js/shared/model-multiplier.js',
  '/js/oauth-client-icon.js',
  '/js/vendor/fluent-icons.js',
  '/js/theme.js',
  '/js/dom.js',
  '/js/popup-notices.js',
  '/js/edition-badge.js',
  '/js/model-identity.js',
  '/js/provider-model-picker.js',
  '/js/time-format.js',
  '/js/suspension-banner.js',
  '/js/session-tool-groups.js',
  '/js/plugin-runtime.js'
]);

const CONSOLE_LAZY_URLS = new Set([
  '/js/stats-bento-desktop.js',
  '/js/stats-mobile-ios27.js',
  '/js/multi-dimension-chart.js',
  '/js/provider-quota-overview.js',
  '/js/provider-quota-stats.js',
  '/js/quota-cycle-report.js',
  '/js/vendor/marked.min.js',
  '/js/blora-step-up.js',
  '/js/ba-pty.js',
  '/js/ba-right-panel.js',
  '/js/blora-agent.js',
  '/js/blora-agent-watch.js',
  '/js/model-trace.js',
  '/js/app/shortcuts-00-core.js',
  '/js/app/shortcuts-01-editor.js',
  '/js/app/shortcuts-02-route-action.js',
  '/js/app/shortcuts-03-runs.js'
]);

const ADMIN_LAZY_URLS = new Set([
  '/js/stats-bento-desktop.js',
  '/js/stats-mobile-ios27.js',
  '/js/multi-dimension-chart.js',
  '/js/provider-quota-overview.js',
  '/js/provider-quota-stats.js',
  '/js/quota-cycle-report.js',
  '/js/admin-policies.js',
  '/js/admin-policies-data.js',
  '/js/admin-policies-editor.js',
  '/js/admin-policies-members.js',
  '/js/admin-policies-exceptions.js',
  '/js/admin-policies-notify.js',
  '/js/admin-library-i18n.js',
  '/js/shared/model-library-filter-bar.js',
  '/js/admin-library-console-view.js',
  '/js/admin-model-library.js',
  '/js/admin-library-team-rules.js',
  '/js/model-trace.js'
]);

const CONSOLE_LAZY_CSS = new Set([
  '/css/model-library-console.css',
  '/css/model-library-filter.css',
  '/css/config-dialog-blora.css',
  '/css/stats-blora.css',
  '/css/stats-bento-desktop.css',
  '/css/multi-dimension-chart.css',
  '/css/project-work.css',
  '/css/project-work-blora.css',
  '/css/leaderboard-blora.css',
  '/css/balance-blora.css',
  '/css/suites-blora.css',
  '/css/shortcuts.css',
  '/css/audit-logs-blora.css',
  '/css/settings.css',
  '/css/settings-blora.css',
  '/css/sessions-blora.css',
  '/vendor/xterm-5.5.0/xterm.css',
  '/css/blora-agent.css',
  '/css/blora-agent-watch.css',
  '/css/prompts-blora.css',
  '/css/provider-quota-stats.css',
  '/css/quota-cycle-report.css'
]);

const ADMIN_LAZY_CSS = new Set([
  '/css/model-library-blora.css',
  '/css/model-trace.css',
  '/css/admin-model-library-base.css',
  '/css/retention-settings.css',
  '/css/admin-stats-blora.css',
  '/css/stats-bento-desktop.css',
  '/css/multi-dimension-chart.css',
  '/css/admin-users-blora.css',
  '/css/admin-teams-blora.css',
  '/css/admin-models-blora.css',
  '/css/admin-providers-blora.css',
  '/css/admin-error-logs-blora.css',
  '/css/admin-audit-logs-blora.css',
  '/css/admin-prompts-blora.css',
  '/css/admin-settings-blora.css',
  '/css/admin-plugins-blora.css',
  '/css/admin-dialogs-blora.css',
  '/css/admin-model-library-console.css',
  '/css/model-library-filter.css',
  '/css/admin-model-library.css',
  '/css/admin-policies-blora.css',
  '/css/provider-quota-stats.css',
  '/css/quota-cycle-report.css'
]);

const CONSOLE_LAZY_GROUPS = Object.freeze([
  { name: 'console-stats-bento', kind: 'js', urls: ['/js/stats-bento-desktop.js'], deps: ['console-core'] },
  { name: 'console-stats-ui', kind: 'js', urls: ['/js/stats-mobile-ios27.js', '/js/multi-dimension-chart.js', '/js/provider-quota-overview.js', '/js/provider-quota-stats.js', '/js/quota-cycle-report.js'], deps: ['console-core', 'console-stats-bento'] },
  { name: 'console-sessions', kind: 'js', urls: ['/js/vendor/marked.min.js'], deps: ['console-core'] },
  { name: 'console-agent', kind: 'js', urls: ['/js/blora-step-up.js', '/js/ba-pty.js', '/js/ba-right-panel.js', '/js/blora-agent.js', '/js/blora-agent-watch.js'], deps: ['console-core'] },
  { name: 'console-shortcuts', kind: 'js', urls: ['/js/app/shortcuts-00-core.js', '/js/app/shortcuts-01-editor.js', '/js/app/shortcuts-02-route-action.js', '/js/app/shortcuts-03-runs.js'], deps: ['console-core'] },
  { name: 'console-model-trace', kind: 'js', urls: ['/js/model-trace.js'], deps: ['console-core'], module: true }
]);

const ADMIN_LAZY_GROUPS = Object.freeze([
  { name: 'admin-stats-bento', kind: 'js', urls: ['/js/stats-bento-desktop.js'], deps: ['admin-core'] },
  { name: 'admin-stats-ui', kind: 'js', urls: ['/js/stats-mobile-ios27.js', '/js/multi-dimension-chart.js', '/js/provider-quota-overview.js', '/js/provider-quota-stats.js', '/js/quota-cycle-report.js'], deps: ['admin-core', 'admin-stats-bento'] },
  { name: 'admin-policy', kind: 'js', urls: ['/js/admin-policies.js', '/js/admin-policies-data.js', '/js/admin-policies-editor.js', '/js/admin-policies-members.js', '/js/admin-policies-exceptions.js', '/js/admin-policies-notify.js'], deps: ['admin-core'] },
  { name: 'admin-library-ui', kind: 'js', urls: ['/js/admin-library-i18n.js', '/js/shared/model-library-filter-bar.js', '/js/admin-library-console-view.js', '/js/admin-model-library.js', '/js/admin-library-team-rules.js'], deps: ['admin-core'] },
  { name: 'admin-model-trace', kind: 'js', urls: ['/js/model-trace.js'], deps: ['admin-core'], module: true }
]);

function normalizeUrl(url) {
  return String(url || '').split('?')[0].split('#')[0];
}

function publicPath(publicDir, url) {
  const clean = normalizeUrl(url);
  if (!clean.startsWith('/')) throw new Error(`前端资源必须使用站点绝对路径: ${url}`);
  const target = path.resolve(publicDir, `.${clean}`);
  const root = path.resolve(publicDir);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`非法前端资源路径: ${url}`);
  }
  return target;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`无法读取前端源文件 ${path.relative(ROOT, file)}: ${error.message}`);
  }
}

function hashContent(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
}

function minifyJs(source, esbuild, label) {
  try {
    // Do not enable esbuild's identifier mangling for classic multi-file
    // bundles: top-level function/class names are part of the page contract.
    return esbuild.transformSync(source, {
      loader: 'js',
      target: 'es2020',
      minify: true,
      keepNames: true,
      legalComments: 'none',
      sourcefile: label
    }).code;
  } catch (error) {
    throw new Error(`JS 压缩失败 (${label}): ${error.message}`);
  }
}

function minifyCss(source, esbuild, label) {
  try {
    return esbuild.transformSync(source, {
      loader: 'css',
      target: 'es2020',
      minify: true,
      legalComments: 'none',
      sourcefile: label
    }).code;
  } catch (error) {
    throw new Error(`CSS 压缩失败 (${label}): ${error.message}`);
  }
}

function collectTags(html, kind) {
  const tags = [];
  const pattern = kind === 'css'
    ? /<link\b([^>]*\brel=["']stylesheet["'][^>]*)>/gi
    : /<script\b([^>]*\bsrc=["'][^"']+["'][^>]*)>\s*<\/script>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const attrs = match[1];
    const urlMatch = attrs.match(kind === 'css' ? /\bhref=["']([^"']+)["']/i : /\bsrc=["']([^"']+)["']/i);
    if (!urlMatch) continue;
    tags.push({
      raw: match[0],
      attrs,
      url: urlMatch[1],
      path: normalizeUrl(urlMatch[1]),
      start: match.index,
      end: match.index + match[0].length,
      defer: /\bdefer\b/i.test(attrs),
      async: /\basync\b/i.test(attrs),
      module: /\btype=["']module["']/i.test(attrs),
      liquid: /\bdata-crewrouter-skin=["']liquid["']/i.test(attrs)
    });
  }
  return tags;
}

function makeGroup(name, kind, urls, options = {}) {
  return {
    name,
    kind,
    urls,
    deps: options.deps || [],
    module: options.module || false,
    sync: options.sync || false,
    liquid: options.liquid || false,
    bootstrap: options.bootstrap || false
  };
}

function renderStartupAnchor(url, source) {
  if (url === '/js/app.js') {
    const marker = 'const app = new ConsoleApp();';
    if (!source.includes(`${marker}\nwindow.app = app;`)) {
      throw new Error('public/js/app.js 缺少应用初始化锚点，无法生成延迟启动入口');
    }
    return source.replace(
      `${marker}\nwindow.app = app;`,
      `window.__CR_FRONTEND_CREATE_APP__ = function () {\n  const instance = new ConsoleApp();\n  window.app = instance;\n  return instance;\n};`
    );
  }
  if (url === '/js/admin.js') {
    const marker = "document.addEventListener('DOMContentLoaded', () => {\n  adminApp = new AdminApp();\n});";
    if (!source.includes(marker)) {
      throw new Error('public/js/admin.js 缺少管理端初始化锚点，无法生成延迟启动入口');
    }
    return source.replace(
      marker,
      `window.__CR_FRONTEND_CREATE_ADMIN_APP__ = function () {\n  adminApp = new AdminApp();\n  window.adminApp = adminApp;\n  return adminApp;\n};`
    );
  }
  return source;
}

function classifyPage(definitions, page) {
  const { groups, corePaths, shellCssPath, bootstrapJsPath, standalone } = definitions[page];
  const byUrl = new Map();
  for (const group of groups) for (const url of group.urls) byUrl.set(url, group);
  return {
    groups,
    corePaths,
    shellCssPath,
    bootstrapJsPath,
    standalone,
    groupFor(url) { return byUrl.get(url) || null; }
  };
}

function buildDefinitions(publicDir) {
  const consoleHtml = readText(path.join(publicDir, 'pages/console.html'));
  const adminHtml = readText(path.join(publicDir, 'pages/admin.html'));
  const pages = {};
  for (const page of ['console', 'admin']) {
    const html = page === 'console' ? consoleHtml : adminHtml;
    const jsTags = collectTags(html, 'js');
    const cssTags = collectTags(html, 'css');
    const isAdmin = page === 'admin';
    const lazyJs = isAdmin ? ADMIN_LAZY_URLS : CONSOLE_LAZY_URLS;
    const lazyCss = isAdmin ? ADMIN_LAZY_CSS : CONSOLE_LAZY_CSS;
    const lazyGroups = (isAdmin ? ADMIN_LAZY_GROUPS : CONSOLE_LAZY_GROUPS).map(group => makeGroup(group.name, group.kind, group.urls, {
      deps: group.deps,
      module: group.module
    }));
    const standalonePaths = new Set(['/js/liquid-boot.js', '/js/console-startup.js']);
    const coreSource = jsTags.map(tag => tag.path).filter(url => !lazyJs.has(url) && !standalonePaths.has(url));
    const coreGroup = makeGroup(isAdmin ? 'admin-core' : 'console-core', 'js', coreSource, { bootstrap: true });
    const shellCssSource = cssTags.map(tag => tag.path).filter(url => !lazyCss.has(url) && url !== '/css/console-startup.css');
    const shellCssGroup = makeGroup(isAdmin ? 'admin-shell-css' : 'console-shell-css', 'css', shellCssSource, {
      liquid: cssTags.some(tag => tag.liquid)
    });
    const sectionCssGroup = makeGroup(isAdmin ? 'admin-section-css' : 'console-section-css', 'css', cssTags.map(tag => tag.path).filter(url => lazyCss.has(url)));
    const groups = [coreGroup, ...lazyGroups, shellCssGroup, sectionCssGroup];
    const standalone = [
      makeGroup(`${page}-liquid-boot`, 'js', ['/js/liquid-boot.js'], { sync: true }),
      makeGroup(`${page}-startup-css`, 'css', ['/css/console-startup.css'], { sync: true }),
      makeGroup(`${page}-startup-js`, 'js', ['/js/console-startup.js'], { sync: true })
    ];
    const paths = new Set([...jsTags, ...cssTags].map(tag => tag.path));
    for (const group of groups) {
      for (const url of group.urls) {
        if (!paths.has(url)) throw new Error(`${page} 分组包含页面未引用的资源: ${url}`);
      }
    }
    const assigned = [...standalone, ...groups].flatMap(group => group.urls);
    const counts = new Map();
    for (const url of assigned) counts.set(url, (counts.get(url) || 0) + 1);
    for (const url of paths) {
      if (!counts.has(url)) throw new Error(`${page} 页面存在未归组的前端资源: ${url}`);
      if (counts.get(url) !== 1) throw new Error(`${page} 页面前端资源被重复归组: ${url}`);
    }
    pages[page] = {
      groups,
      standalone,
      routes: isAdmin ? ADMIN_ROUTES : CONSOLE_ROUTES,
      corePaths: coreSource,
      shellCssPath: shellCssSource,
      bootstrapJsPath: coreSource,
      sectionCssPath: sectionCssGroup.urls,
      jsTags,
      cssTags
    };
  }
  pages.console.standalone = pages.console.standalone;
  return {
    console: { ...pages.console, groupDefs: pages.console.groups, routes: pages.console.routes },
    admin: { ...pages.admin, groupDefs: pages.admin.groups, routes: pages.admin.routes }
  };
}

function routeClosure(groups, routes) {
  const byName = new Map(groups.map(group => [group.name, group]));
  const result = {};
  for (const [route, names] of Object.entries(routes)) {
    const ordered = [];
    const visit = (name, stack = new Set()) => {
      if (ordered.includes(name)) return;
      if (stack.has(name)) throw new Error(`前端资源组存在循环依赖: ${name}`);
      const group = byName.get(name);
      if (!group) throw new Error(`未知前端资源组: ${name}`);
      stack.add(name);
      for (const dep of group.deps) visit(dep, stack);
      stack.delete(name);
      ordered.push(name);
    };
    for (const name of names) visit(name);
    result[route] = ordered;
  }
  return result;
}

function renderHtml(sourceHtml, page, pageManifest, definitions, state) {
  const def = definitions[page];
  const allTags = [...def.jsTags, ...def.cssTags].sort((a, b) => a.start - b.start);
  if (!allTags.length) throw new Error(`${page} 页面没有可优化的外部资源`);
  const groupByUrl = new Map();
  for (const group of def.groups) for (const url of group.urls) groupByUrl.set(url, group);
  const coreGroup = def.groups.find(group => group.bootstrap);
  const shellCssGroup = def.groups.find(group => group.name.endsWith('-shell-css'));
  const sectionCssGroup = def.groups.find(group => group.name.endsWith('-section-css'));
  const sectionCssUrls = new Set(sectionCssGroup?.urls || []);
  const shellCssUrls = new Set(shellCssGroup?.urls || []);
  const emitted = new Set();
  const replacements = [];
  const standaloneFiles = new Map([
    ['/js/liquid-boot.js', `${page}-liquid-boot`],
    ['/js/console-startup.js', `${page}-startup-js`],
    ['/css/console-startup.css', `${page}-startup-css`]
  ]);
  const tagFor = (name, kind, entry) => {
    if (kind === 'css') {
      return `<link rel="stylesheet" href="${entry.file}" data-crewrouter-group="${name}"${entry.liquid ? ' data-crewrouter-skin="liquid"' : ''}>`;
    }
    return `<script src="${entry.file}" data-crewrouter-group="${name}"${entry.module ? ' type="module"' : ''}${entry.module ? '' : ' defer'}></script>`;
  };
  const emitGroup = (group) => {
    if (!group || emitted.has(group.name)) return '';
    emitted.add(group.name);
    const entry = pageManifest.groups[group.name];
    if (!entry) throw new Error(`${page} 缺少资源组: ${group.name}`);
    return tagFor(group.name, group.kind, entry);
  };

  for (const tag of allTags) {
    const standaloneName = standaloneFiles.get(tag.path);
    if (standaloneName) {
      const entry = pageManifest.standalone[standaloneName];
      if (tag.path.endsWith('.css')) {
        replacements.push({ ...tag, html: `<link rel="stylesheet" href="${entry.file}" data-crewrouter-standalone="startup-css">` });
      } else {
        const kind = tag.path.endsWith('liquid-boot.js') ? 'liquid-boot' : 'startup-js';
        replacements.push({ ...tag, html: `<script src="${entry.file}" data-crewrouter-standalone="${kind}"></script>` });
      }
      continue;
    }
    const group = groupByUrl.get(tag.path);
    if (!group) {
      // A static resource (run icon, etc.) is intentionally left alone.
      replacements.push({ ...tag, html: tag.raw });
      continue;
    }
    // Keep original CSS order exact: shell CSS is emitted at its first
    // position, while route CSS is emitted as a merged lazy block at its own
    // first position so cascade semantics remain identical.
    if (group.name === shellCssGroup?.name && sectionCssGroup) {
      const firstShell = def.cssTags.find(item => shellCssUrls.has(item.path));
      const firstSection = def.cssTags.find(item => sectionCssUrls.has(item.path));
      if (firstSection && firstShell && firstSection.start < firstShell.start && tag === firstSection) {
        const section = emitGroup(sectionCssGroup);
        const shell = emitGroup(shellCssGroup);
        replacements.push({ ...tag, html: `${section}\n  ${shell}` });
        continue;
      }
    }
    if (group.kind === 'css' && (group.name === shellCssGroup?.name || group.name === sectionCssGroup?.name)) {
      const first = def.cssTags.find(item => (group.urls || []).includes(item.path));
      if (tag !== first) {
        replacements.push({ ...tag, html: '' });
        continue;
      }
      replacements.push({ ...tag, html: emitGroup(group) });
      continue;
    }
    if (group.kind === 'js') {
      if (group.bootstrap || group.name === coreGroup?.name) {
        const first = def.jsTags.find(item => group.urls.includes(item.path));
        if (tag !== first) {
          replacements.push({ ...tag, html: '' });
          continue;
        }
        replacements.push({ ...tag, html: emitGroup(group) });
        continue;
      }
      const first = def.jsTags.find(item => group.urls.includes(item.path));
      if (tag !== first) {
        replacements.push({ ...tag, html: '' });
        continue;
      }
      replacements.push({ ...tag, html: '' });
      continue;
    }
    replacements.push({ ...tag, html: '' });
  }

  // Ensure both core CSS and core JS exist even if a future page reorder moves
  // the first occurrence after an inline script.
  if (!emitted.has(shellCssGroup.name)) {
    const target = replacements.find(item => item.html.includes('data-crewrouter-standalone="startup-js"'));
    if (!target) throw new Error(`${page} 缺少样式插入点`);
    target.html += `\n  ${emitGroup(shellCssGroup)}`;
  }
  if (!emitted.has(coreGroup.name)) {
    const target = replacements.find(item => item.html.includes(`data-crewrouter-group="${shellCssGroup.name}"`));
    if (!target) throw new Error(`${page} 缺少脚本插入点`);
    target.html += `\n  ${emitGroup(coreGroup)}`;
  }
  const loader = `<script>${state.loader}</script>`;
  const coreTarget = replacements.find(item => item.html.includes(`data-crewrouter-group="${coreGroup.name}"`));
  if (!coreTarget) throw new Error(`${page} 缺少脚本核心组`);
  coreTarget.html += `\n  <script>window.__CR_FRONTEND_STATE__=${JSON.stringify(state.frontendState)};</script>\n  ${loader}`;

  let html = '';
  let cursor = 0;
  for (const item of replacements) {
    html += sourceHtml.slice(cursor, item.start);
    html += item.html;
    cursor = item.end;
  }
  html += sourceHtml.slice(cursor);
  html = html.replace('</head>', `  <meta name="crewrouter-frontend" content="${hashContent(html)}">\n</head>`);
  return html;
}

function buildAssets({ publicDir = DEFAULT_PUBLIC_DIR, outDir = DEFAULT_OUT_DIR, label = 'frontend' } = {}) {
  const esbuild = require('esbuild');
  const definitions = buildDefinitions(publicDir);
  const oldManifestPath = path.join(outDir, 'manifest.json');
  const oldManifest = fs.existsSync(oldManifestPath) ? (() => {
    try { return JSON.parse(fs.readFileSync(oldManifestPath, 'utf8')); } catch { return null; }
  })() : null;
  fs.mkdirSync(outDir, { recursive: true });
  const nextFiles = new Set();
  const manifest = { version: 3, generatedAt: new Date().toISOString(), assets: {}, pages: {} };

  const emit = (name, kind, source, options = {}) => {
    const code = kind === 'css' ? minifyCss(source, esbuild, name) : minifyJs(source, esbuild, name);
    const hash = hashContent(code);
    const extension = kind === 'css' ? 'css' : 'js';
    const filename = `${name}.${hash}.${extension}`;
    fs.writeFileSync(path.join(outDir, filename), code);
    nextFiles.add(filename);
    const record = {
      file: `/frontend/${filename}`,
      bytes: Buffer.byteLength(code),
      brotliBytes: zlib.brotliCompressSync(code, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }).length,
      hash,
      ...(options.module ? { module: true } : {})
    };
    manifest.assets[name] = record;
    return record;
  };

  for (const page of ['console', 'admin']) {
    const def = definitions[page];
    for (const standalone of def.standalone) {
      const source = readText(publicPath(publicDir, standalone.urls[0]));
      emit(standalone.name, standalone.kind, source, { module: standalone.module });
    }
    for (const group of def.groups) {
      const parts = group.urls.map(url => {
        const source = readText(publicPath(publicDir, url));
        // In-page startup markers are in the core bundles; css order is kept
        // by concatenating source files in their original HTML order below.
        return { url, source };
      });
      parts.sort((a, b) => {
        const sourceOrder = page === 'console' ? def.jsTags.concat(def.cssTags) : def.jsTags.concat(def.cssTags);
        const ai = sourceOrder.findIndex(tag => tag.path === a.url);
        const bi = sourceOrder.findIndex(tag => tag.path === b.url);
        return ai - bi;
      });
      const transformed = parts.map(part => renderStartupAnchor(part.url, part.source));
      const source = group.kind === 'css'
        ? transformed.map((part, index) => `/* ${parts[index].url} */\n${part}`).join('\n')
        : transformed.map((part, index) => `/* ${parts[index].url} */\n${part}`).join('\n;\n');
      emit(group.name, group.kind, source, { module: group.module, liquid: group.liquid });
    }
  }

  for (const page of ['console', 'admin']) {
    const def = definitions[page];
    const groups = def.groups;
    const routes = routeClosure(groups, def.routes);
    manifest.pages[page] = {
      groups: Object.fromEntries(groups.map(group => {
        const asset = manifest.assets[group.name];
        return [group.name, {
          kind: group.kind,
          file: asset.file,
          hash: asset.hash,
          bytes: asset.bytes,
          brotliBytes: asset.brotliBytes,
          deps: group.deps,
          ...(group.module ? { module: true } : {}),
          ...(group.liquid ? { liquid: true } : {}),
          ...(group.bootstrap ? { bootstrap: true } : {})
        }];
      })),
      routes,
      standalone: Object.fromEntries(def.standalone.map(group => {
        const asset = manifest.assets[group.name];
        return [group.name, {
          kind: group.kind,
          file: asset.file,
          hash: asset.hash,
          bytes: asset.bytes,
          brotliBytes: asset.brotliBytes,
          ...(group.sync ? { sync: true } : {})
        }];
      })),
      bootstrapGroups: {
        css: def.groups.find(group => group.name.endsWith('-shell-css'))?.name || '',
        js: def.groups.find(group => group.bootstrap)?.name || ''
      }
    };
  }
  const loader = minifyJs(readText(LOADER_FILE), esbuild, 'frontend-loader');
  const sourceHtml = {
    console: readText(path.join(publicDir, 'pages/console.html')),
    admin: readText(path.join(publicDir, 'pages/admin.html'))
  };
  const htmlOutput = {};
  for (const page of ['console', 'admin']) {
    const state = { loader, frontendState: { page, manifest } };
    htmlOutput[page] = renderHtml(sourceHtml[page], page, manifest.pages[page], definitions, state);
    fs.writeFileSync(path.join(outDir, `${page}.html`), htmlOutput[page]);
    nextFiles.add(`${page}.html`);
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  for (const filename of fs.readdirSync(outDir)) {
    if (!nextFiles.has(filename) && filename !== 'manifest.json') {
      try { fs.unlinkSync(path.join(outDir, filename)); } catch (_) {}
    }
  }
  return { manifest, manifestText: JSON.stringify(manifest, null, 2) + '\n', outDir, publicDir, label, oldManifest, definitions, html: htmlOutput };
}

function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  const publicDir = path.resolve(option('--public-dir', DEFAULT_PUBLIC_DIR));
  const outDir = path.resolve(option('--out-dir', DEFAULT_OUT_DIR));
  const result = buildAssets({ publicDir, outDir });
  const groups = Object.values(result.manifest.pages).flatMap(page => Object.values(page.groups));
  const totalRaw = groups.reduce((sum, group) => sum + (group.bytes || 0), 0);
  const totalBrotli = groups.reduce((sum, group) => sum + (group.brotliBytes || 0), 0);
  console.log(`[frontend] 构建完成: ${outDir}`);
  console.log(`[frontend] ${Object.keys(result.manifest.assets).length} 个哈希资源，页面组 ${totalRaw} B / Brotli ${totalBrotli} B`);
}

if (require.main === module) main();

module.exports = {
  buildAssets,
  buildDefinitions,
  collectTags,
  normalizeUrl,
  hashContent,
  CONSOLE_ROUTES,
  ADMIN_ROUTES,
  DEFAULT_PUBLIC_DIR,
  DEFAULT_OUT_DIR,
  LOADER_FILE
};
