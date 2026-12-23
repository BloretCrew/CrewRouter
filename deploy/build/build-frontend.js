'use strict';

/**
 * Build compressed, content-hashed frontend assets for /console and /admin.
 *
 * The existing HTML and classic scripts share top-level lexical bindings
 * (`escapeHtml`, `ConsoleApp`, `AdminApp`, ...).  The build therefore keeps
 * classic-script semantics, concatenates homogeneous files in source order,
 * and only minifies whitespace/syntax.  It never emits ES modules.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_OUT_DIR = path.join(ROOT, '.cache', 'frontend');

const CONSOLE_ROUTES = Object.freeze({
  modelLibrary: ['console-model'],
  myUpstream: ['console-upstream'],
  apiKeys: ['console-api'],
  stats: ['console-stats'],
  projectWork: ['console-stats'],
  leaderboard: ['console-stats'],
  balance: ['console-stats'],
  auditLogs: ['console-policy'],
  prompts: ['console-policy'],
  suites: ['console-policy'],
  sessions: ['console-sessions'],
  bloraAgent: ['console-agent'],
  policyCenter: ['console-settings'],
  settings: ['console-settings']
});

const ADMIN_ROUTES = Object.freeze({
  adminStats: ['admin-stats'],
  adminUsers: ['admin-users'],
  adminPolicies: ['admin-policy'],
  adminModels: ['admin-models'],
  adminProviders: ['admin-providers'],
  adminSettings: ['admin-settings'],
  adminTeams: ['admin-teams'],
  adminUserGroups: ['admin-teams'],
  adminErrorLogs: ['admin-logs'],
  adminAuditLogs: ['admin-logs'],
  adminPrompts: ['admin-logs'],
  adminPlugins: ['admin-bootstrap'],
  adminModelLibrary: ['admin-bootstrap']
});

// The loader itself is generated into the HTML from this stable file.  Keeping
// it outside the bundle makes the bootstrap contract explicit and testable.
const LOADER_FILE = path.join(ROOT, 'server', 'frontend-loader.js');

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
    return esbuild.transformSync(source, {
      loader: 'js',
      target: 'es2020',
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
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
    loader: options.loader || false,
    sync: options.sync || false,
    liquid: options.liquid || false
  };
}

function buildDefinitions(publicDir) {
  const consoleHtml = readText(path.join(publicDir, 'pages/console.html'));
  const adminHtml = readText(path.join(publicDir, 'pages/admin.html'));
  const consoleTagSet = new Set([...collectTags(consoleHtml, 'js'), ...collectTags(consoleHtml, 'css')].map(tag => tag.path));
  const adminTagSet = new Set([...collectTags(adminHtml, 'js'), ...collectTags(adminHtml, 'css')].map(tag => tag.path));

  const consoleGroups = [
    makeGroup('console-shell-js', 'js', [
      '/vendor/blora-2.1.0/blora.global.js',
      '/js/model-icon.js',
      '/js/blora-select-icons.js',
      '/js/blora-foundation.js',
      '/js/blora-dialog.js',
      '/js/theme-runtime.js',
      '/js/liquid-optics.js',
      '/js/liquid-switch.js',
      '/js/liquid-glass.js',
      '/js/theme.js',
      '/js/i18n.js',
      '/js/shared/model-multiplier.js',
      '/js/dom.js',
      '/js/popup-notices.js',
      '/js/edition-badge.js',
      '/js/oauth-client-icon.js',
      '/js/vendor/fluent-icons.js',
      '/js/model-identity.js',
      '/js/provider-model-picker.js',
      '/js/time-format.js',
      '/js/suspension-banner.js',
      '/js/plugin-runtime.js'
    ]),
    makeGroup('console-shell-css', 'css', [
      '/vendor/blora-2.1.0/blora.flat.css',
      '/vendor/blora-2.1.0/tokens.dark.css',
      '/css/themes.css',
      '/css/model-identity.css',
      '/css/model-trace.css',
      '/css/provider-model-picker.css',
      '/css/main.css',
      '/css/sidebar-blora.css',
      '/css/console-blora.css',
      '/css/badges-blora.css',
      '/css/progress-blora.css',
      '/css/sliders-blora.css',
      '/css/toggles-blora.css',
      '/css/liquid-glass.css',
      '/css/popup-notices.css',
      '/css/edition-badge.css',
      '/css/fluent-icons.css',
      '/css/harness-icons.css',
      '/css/mobile-tabbar.css',
      '/css/mobile-pages.css',
      '/css/liquid-material.css'
    ], { liquid: true }),
    makeGroup('console-core', 'js', ['/js/app/core.js'], { deps: ['console-shell-js'] }),
    makeGroup('console-model', 'js', [
      '/js/app/model-library-00-core.js',
      '/js/app/model-library-01-filters.js',
      '/js/app/model-library-02-order.js',
      '/js/app/model-library-03-quota.js',
      '/js/app/model-library-04-render.js',
      '/js/app/model-library-04-render-1.js',
      '/js/app/model-library-04-render-2.js',
      '/js/app/model-library-04-render-3.js',
      '/js/app/model-library-05-provider-key-picker.js',
      '/js/app/model-library-06-key-binding.js',
      '/js/app/model-library-07-sticky-selection.js',
      '/js/app/model-library-08-batch-bind.js',
      '/js/app/year-recap.js',
      '/js/shared/model-library-filter-bar.js',
      '/js/shared/benchmark-rankings.js',
      '/js/shared/harness-icons.js',
      '/js/client-config.js',
      '/js/app/client-config.js',
      '/js/app/usage-logs.js',
      '/js/app/testing.js',
      '/js/app/model-test-tasks.js',
      '/js/app/api-keys-01-tags.js',
      '/js/app/api-keys-02-sort-model-picker.js',
      '/js/app/api-keys-02-sort-model-picker-1.js',
      '/js/app/api-keys-02-sort-model-picker-2.js',
      '/js/app/api-keys-02-sort-model-picker-3.js',
      '/js/app/api-keys-02-sort-model-picker-4.js',
      '/js/app/api-keys-02-sort-model-picker-5.js',
      '/js/app/api-keys-03-options-permissions.js',
      '/js/app/api-keys-04-members.js',
      '/js/app/api-keys-05-inline-rename.js',
      '/js/app/settings.js'
    ], { deps: ['console-core'] }),
    makeGroup('console-model-css', 'css', [
      '/css/my-upstream.css',
      '/css/model-library-console.css',
      '/css/year-recap-card.css',
      '/css/model-library-filter.css',
      '/css/config-dialog-blora.css',
      '/css/provider-quota-stats.css',
      '/css/quota-cycle-report.css',
      '/css/blora-agent.css',
      '/css/blora-agent-watch.css'
    ]),
    makeGroup('console-api', 'js', [
      '/js/app/api-keys-00-oauth-cards.js'
    ], { deps: ['console-core', 'console-model'] }),
    makeGroup('console-api-css', 'css', ['/css/api-keys.css']),
    makeGroup('console-upstream', 'js', [
      '/js/app/my-upstream.js',
      '/js/app/my-team-models.js'
    ], { deps: ['console-core', 'console-model'] }),
    makeGroup('console-stats', 'js', [
      '/js/app/stats-00-project-work.js',
      '/js/app/stats-01-overview.js',
      '/js/app/stats-02-trends-leaderboard.js',
      '/js/app/stats-03-chart-engine.js',
      '/js/app/stats-04-charts-tables.js',
      '/js/app/usage-logs.js',
      '/js/app/balance.js',
      '/js/stats-bento-desktop.js',
      '/js/stats-mobile-ios27.js',
      '/js/multi-dimension-chart.js',
      '/js/provider-quota-stats.js',
      '/js/quota-cycle-report.js'
    ], { deps: ['console-core', 'console-model'] }),
    makeGroup('console-stats-css', 'css', [
      '/css/stats-blora.css',
      '/css/stats-bento-desktop.css',
      '/css/multi-dimension-chart.css',
      '/css/project-work.css',
      '/css/project-work-blora.css',
      '/css/leaderboard-blora.css',
      '/css/balance-blora.css'
    ]),
    makeGroup('console-sessions', 'js', [
      '/js/vendor/marked.min.js',
      '/js/app/sessions.js',
      '/js/app/session-summary.js'
    ], { deps: ['console-core', 'console-model', 'console-stats'] }),
    makeGroup('console-sessions-css', 'css', ['/css/sessions-blora.css']),
    makeGroup('console-settings', 'js', [
      '/js/app/security.js',
      '/js/app/policy-audit.js'
    ], { deps: ['console-core', 'console-model'] }),
    makeGroup('console-settings-css', 'css', [
      '/css/settings.css',
      '/css/admin-policies-blora.css',
      '/css/settings-blora.css'
    ]),
    makeGroup('console-policy', 'js', [
      '/js/app/prompts.js',
      '/js/app/suites.js',
      '/js/app/policy-audit.js'
    ], { deps: ['console-core', 'console-model'] }),
    makeGroup('console-policy-css', 'css', [
      '/css/suites-blora.css',
      '/css/audit-logs-blora.css',
      '/css/prompts-blora.css'
    ]),
    makeGroup('console-agent', 'js', [
      '/js/blora-step-up.js',
      '/js/ba-pty.js',
      '/js/ba-right-panel.js',
      '/js/blora-agent.js',
      '/js/blora-agent-watch.js'
    ], { deps: ['console-core', 'console-model'] }),
    makeGroup('console-agent-css', 'css', [
      '/vendor/xterm-5.5.0/xterm.css',
      '/css/blora-agent.css',
      '/css/blora-agent-watch.css'
    ])
  ];

  const adminGroups = [
    makeGroup('admin-shell-js', 'js', [
      '/vendor/blora-2.1.0/blora.global.js',
      '/js/model-icon.js',
      '/js/blora-select-icons.js',
      '/js/blora-foundation.js',
      '/js/blora-dialog.js',
      '/js/theme-runtime.js',
      '/js/liquid-optics.js',
      '/js/liquid-switch.js',
      '/js/liquid-glass.js',
      '/js/theme.js',
      '/js/i18n.js',
      '/js/shared/model-multiplier.js',
      '/js/dom.js',
      '/js/popup-notices.js',
      '/js/edition-badge.js',
      '/js/oauth-client-icon.js',
      '/js/vendor/fluent-icons.js',
      '/js/model-identity.js',
      '/js/provider-model-picker.js',
      '/js/time-format.js',
      '/js/suspension-banner.js',
      '/js/plugin-runtime.js'
    ]),
    makeGroup('admin-shell-css', 'css', [
      '/vendor/blora-2.1.0/blora.flat.css',
      '/vendor/blora-2.1.0/tokens.dark.css',
      '/css/themes.css',
      '/css/model-identity.css',
      '/css/model-library-blora.css',
      '/css/admin-library-manager.css',
      '/css/model-trace.css',
      '/css/provider-model-picker.css',
      '/css/main.css',
      '/css/admin-model-library-base.css',
      '/css/settings.css',
      '/css/retention-settings.css',
      '/css/edition-badge.css',
      '/css/sidebar-blora.css',
      '/css/badges-blora.css',
      '/css/progress-blora.css',
      '/css/sliders-blora.css',
      '/css/toggles-blora.css',
      '/css/liquid-glass.css',
      '/css/popup-notices.css',
      '/css/provider-quota-stats.css',
      '/css/quota-cycle-report.css',
      '/css/fluent-icons.css',
      '/css/harness-icons.css',
      '/css/mobile-tabbar.css',
      '/css/mobile-pages.css',
      '/css/liquid-material.css'
    ], { liquid: true }),
    makeGroup('admin-bootstrap', 'js', [
      '/js/admin/core.js',
      '/js/admin/models-00-list.js',
      '/js/shared/benchmark-rankings.js',
      '/js/admin/models-01-editor.js',
      '/js/admin/models-02-batch.js',
      '/js/admin/models-03-sticky-series.js',
      '/js/admin/providers-00-sticky.js',
      '/js/admin/providers-01-form-keys.js',
      '/js/admin/providers-02-batch.js',
      '/js/admin/providers-02-batch-1.js',
      '/js/admin/providers-02-batch-2.js',
      '/js/admin/providers-02-batch-3.js',
      '/js/admin/providers-03-proxy.js',
      '/js/admin/providers-04-quota-import.js',
      '/js/admin/providers-04-quota-import-1.js',
      '/js/admin/providers-04-quota-import-2.js',
      '/js/admin/providers-04-quota-import-3.js',
      '/js/admin/providers-04-quota-import-4.js',
      '/js/admin/providers-04-quota-import-5.js',
      '/js/admin/provider-tags.js',
      '/js/admin/script-ai.js',
      '/js/admin/teams-00-list.js',
      '/js/admin/teams-01-members.js',
      '/js/admin/teams-02-models.js',
      '/js/admin/testing.js',
      '/js/admin/models-00-list.js',
      '/js/admin/settings.js',
      '/js/admin/oauth-clients.js',
      '/js/benchmark-ranking-config.js',
      '/js/request-quota-config.js',
      '/js/agent-web-config.js',
      '/js/admin/update.js',
      '/js/admin.js'
    ], { deps: ['admin-shell-js'] }),
    makeGroup('admin-bootstrap-css', 'css', [
      '/css/admin-teams-blora.css',
      '/css/admin-models-blora.css',
      '/css/admin-providers-blora.css',
      '/css/admin-settings-blora.css',
      '/css/admin-plugins-blora.css',
      '/css/admin-dialogs-blora.css',
      '/css/admin-model-library-console.css',
      '/css/model-library-filter.css',
      '/css/admin-model-library.css'
    ]),
    makeGroup('admin-stats', 'js', [
      '/js/admin/stats-00-multidimension.js',
      '/js/stats-bento-desktop.js',
      '/js/stats-mobile-ios27.js',
      '/js/admin/stats-01-overview.js',
      '/js/admin/stats-02-message-latency.js',
      '/js/admin/stats-03-chart-engine.js',
      '/js/admin/stats-04-chart-tables.js',
      '/js/multi-dimension-chart.js',
      '/js/provider-quota-stats.js',
      '/js/quota-cycle-report.js',
      '/js/admin/logs-01-usage-logs.js',
      '/js/admin/billing-data.js'
    ], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-stats-css', 'css', [
      '/css/admin-stats-blora.css',
      '/css/stats-bento-desktop.css',
      '/css/multi-dimension-chart.css'
    ]),
    makeGroup('admin-users', 'js', ['/js/admin/users.js'], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-users-css', 'css', ['/css/admin-users-blora.css']),
    makeGroup('admin-policy', 'js', [
      '/js/admin-policies.js',
      '/js/admin-policies-data.js',
      '/js/admin-policies-editor.js',
      '/js/admin-policies-members.js',
      '/js/admin-policies-exceptions.js',
      '/js/admin-policies-notify.js'
    ], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-policy-css', 'css', ['/css/admin-policies-blora.css']),
    makeGroup('admin-models', 'js', ['/js/shared/benchmark-rankings.js', '/js/admin/testing.js'], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-providers', 'js', [], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-teams', 'js', [], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-logs', 'js', [
      '/js/admin/logs-00-error-logs.js',
      '/js/admin/logs-02-audit.js',
      '/js/admin/logs-03-custom-prompts.js'
    ], { deps: ['admin-bootstrap', 'admin-stats'] }),
    makeGroup('admin-logs-css', 'css', [
      '/css/admin-error-logs-blora.css',
      '/css/admin-audit-logs-blora.css',
      '/css/admin-prompts-blora.css'
    ]),
    makeGroup('admin-settings', 'js', [
      '/js/admin/settings.js',
      '/js/admin/oauth-clients.js',
      '/js/benchmark-ranking-config.js',
      '/js/request-quota-config.js',
      '/js/agent-web-config.js',
      '/js/admin/update.js'
    ], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-settings-css', 'css', [
      '/css/admin-settings-blora.css',
      '/css/admin-dialogs-blora.css'
    ]),
    makeGroup('admin-library', 'js', [
      '/js/admin-library-i18n.js',
      '/js/shared/model-library-filter-bar.js',
      '/js/admin-library-console-view.js',
      '/js/admin-model-library.js',
      '/js/admin-library-team-rules.js',
      '/js/admin-library-integration.js'
    ], { deps: ['admin-bootstrap'] }),
    makeGroup('admin-library-css', 'css', [
      '/css/admin-model-library-console.css',
      '/css/model-library-filter.css',
      '/css/admin-model-library.css'
    ])
  ];

  // The loader and the startup scripts are intentionally kept outside the
  // deferred shell.  Their URLs also receive content hashes.
  const consoleStandalone = [
    { name: 'console-liquid-boot', kind: 'js', url: '/js/liquid-boot.js', sync: true },
    { name: 'console-startup', kind: 'js', url: '/js/console-startup.js', sync: true },
    { name: 'console-startup-css', kind: 'css', url: '/css/console-startup.css', sync: true },
    { name: 'console-module-trace', kind: 'js', url: '/js/model-trace.js', module: true }
  ];
  const adminStandalone = [
    { name: 'admin-liquid-boot', kind: 'js', url: '/js/liquid-boot.js', sync: true },
    { name: 'admin-startup', kind: 'js', url: '/js/console-startup.js', sync: true },
    { name: 'admin-startup-css', kind: 'css', url: '/css/console-startup.css', sync: true },
    { name: 'admin-module-trace', kind: 'js', url: '/js/model-trace.js', module: true }
  ];

  for (const group of [...consoleGroups, ...adminGroups]) {
    for (const url of group.urls) {
      const target = group.name.startsWith('console-')
        ? consoleTagSet
        : adminTagSet;
      if (!target.has(url)) {
        throw new Error(`分组 ${group.name} 包含页面未引用的资源: ${url}`);
      }
    }
  }

  return {
    console: { groups: consoleGroups, standalone: consoleStandalone, routes: CONSOLE_ROUTES },
    admin: { groups: adminGroups, standalone: adminStandalone, routes: ADMIN_ROUTES }
  };
}

function writeAsset(outDir, name, content) {
  const hash = hashContent(content);
  const filename = `${name}.${hash}.${name.endsWith('-css') || /css$/.test(name) ? 'css' : 'js'}`;
  const file = path.join(outDir, filename);
  fs.writeFileSync(file, content);
  return { file: `/frontend/${filename}`, bytes: Buffer.byteLength(content), hash };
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
  const manifest = { version: 1, generatedAt: new Date().toISOString(), assets: {}, pages: {} };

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
    const pageDef = definitions[page];
    for (const standalone of pageDef.standalone) {
      const file = publicPath(publicDir, standalone.url);
      const source = readText(file);
      emit(standalone.name, standalone.kind, source, { module: standalone.module });
    }
    for (const group of pageDef.groups) {
      if (!group.urls.length) continue;
      const parts = group.urls.map(url => readText(publicPath(publicDir, url)));
      const source = group.kind === 'css'
        ? parts.map((part, index) => `/* ${group.urls[index]} */\n${part}`).join('\n')
        : parts.map((part, index) => `/* ${group.urls[index]} */\n${part}`).join('\n;\n');
      emit(group.name, group.kind, source, { liquid: group.liquid });
    }
  }

  // The API/upstream alias groups share their canonical bundle.  Keep route
  // records explicit so the loader can resolve aliases without extra network
  // requests.
  for (const page of ['console', 'admin']) {
    const pageDef = definitions[page];
    const pageRoutes = {};
    for (const [route, groupNames] of Object.entries(pageDef.routes)) {
      const groups = [];
      const visit = (name) => {
        if (groups.includes(name)) return;
        const group = pageDef.groups.find(item => item.name === name);
        if (!group) return;
        for (const dep of group.deps) visit(dep);
        groups.push(name);
      };
      for (const name of groupNames) visit(name);
      pageRoutes[route] = groups;
    }
    manifest.pages[page] = {
      groups: Object.fromEntries(pageDef.groups.filter(group => group.urls.length).map(group => [group.name, {
        kind: group.kind,
        asset: group.name,
        deps: group.deps,
        ...(group.liquid ? { liquid: true } : {})
      }])),
      routes: pageRoutes
    };
  }

  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestText);
  for (const filename of fs.readdirSync(outDir)) {
    if (!nextFiles.has(filename) && filename !== 'manifest.json' && /\.(?:js|css)$/.test(filename)) {
      try { fs.unlinkSync(path.join(outDir, filename)); } catch {}
    }
  }
  const loader = readText(LOADER_FILE);
  fs.writeFileSync(path.join(outDir, 'loader.js'), minifyJs(loader, esbuild, 'frontend-loader'));

  return { manifest, manifestText, outDir, publicDir, label, oldManifest, definitions };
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
  const totalRaw = groups.reduce((sum, group) => sum + (result.manifest.assets[group.asset]?.bytes || 0), 0);
  const totalBrotli = groups.reduce((sum, group) => sum + (result.manifest.assets[group.asset]?.brotliBytes || 0), 0);
  console.log(`[frontend] 构建完成: ${outDir}`);
  console.log(`[frontend] ${Object.keys(result.manifest.assets).length} 个哈希资源，业务组 ${totalRaw} B / Brotli ${totalBrotli} B`);
}

if (require.main === module) main();

module.exports = { buildAssets, buildDefinitions, collectTags, normalizeUrl, hashContent, CONSOLE_ROUTES, ADMIN_ROUTES, DEFAULT_PUBLIC_DIR, DEFAULT_OUT_DIR };
