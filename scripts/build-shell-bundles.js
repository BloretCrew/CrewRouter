#!/usr/bin/env node
'use strict';
/**
 * 生成统一单壳的分组加载清单 public/js/shell/bundles.js。
 *
 * 数据来源于 scripts/build-unified-shell.py 生成的 templates.js 脚本列表，
 * 保持原始脚本顺序；通过 acorn 解析各 parts 文件定义的方法名，
 * 输出：
 *   - core: 两个作用域各自启动必需的脚本（不含 vendor headDefer，由 early.js 拼接去重）；
 *   - pages: 每个路由页面对应的领域脚本包，在 navigateTo / loadPage 前按需加载；
 *   - lazyMethods: 方法名 -> 定义该方法的懒加载脚本列表，用于原型懒加载桩兜底
 *     （内联 onclick、跨页面弹窗方法、非当前页方法引用在首次调用时自动拉取脚本）。
 *
 * 运行方式：node scripts/build-shell-bundles.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const acorn = require('acorn');

const ROOT = path.resolve(__dirname, '..');
const tplPath = path.join(ROOT, 'public/js/shell/templates.js');
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(tplPath, 'utf8'), ctx);
const T = ctx.window.__CR_SHELL_TEMPLATES__;
if (!T) throw new Error('templates.js did not define __CR_SHELL_TEMPLATES__');

const cleanUrl = u => String(u).split('?')[0];
const pOrder = [...new Set(T.personalScripts.map(cleanUrl))];
const tOrder = [...new Set(T.teamScripts.map(cleanUrl))];
const pSet = new Set(pOrder);
const tSet = new Set(tOrder);

function readJs(urlPath) {
  const filePath = path.join(ROOT, 'public', urlPath);
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
}

const isPersonalPart = u => u.startsWith('/js/app/') && u !== '/js/app.js' || u === '/js/app.js';
const isTeamPart = u => (u.startsWith('/js/admin/') && u !== '/js/admin.js' || u === '/js/admin.js') || u.startsWith('/js/admin-policies');
const isPartsFile = code => code.includes('__CR_CONSOLE_PARTS') || code.includes('__CR_ADMIN_PARTS');

// 非 parts 中延后到具体页面按需加载的全局脚本
const LAZY_NON_PART_P = new Set([
  '/js/vendor/marked.min.js',
  '/js/blora-step-up.js',
  '/js/ba-pty.js',
  '/js/ba-right-panel.js',
  '/js/blora-agent.js',
  '/js/blora-agent-watch.js',
  '/js/quota-cycle-report.js',
  '/js/provider-quota-stats.js',
  '/js/multi-dimension-chart.js',
  '/js/stats-bento-desktop.js',
  '/js/stats-mobile-ios27.js',
  '/js/masking-config.js',
  '/js/client-config.js',
  '/js/shared/benchmark-rankings.js',
  '/js/provider-editor/logic.js',
  '/js/provider-editor/index.js',
]);
const LAZY_NON_PART_T = new Set([
  '/js/quota-cycle-report.js',
  '/js/provider-quota-stats.js',
  '/js/multi-dimension-chart.js',
  '/js/stats-bento-desktop.js',
  '/js/stats-mobile-ios27.js',
  '/js/masking-config.js',
  '/js/shared/benchmark-rankings.js',
  '/js/request-quota-config.js',
  '/js/agent-web-config.js',
  '/js/benchmark-ranking-config.js',
  // 策略页只在进入 adminPolicies 时挂载（tPages.adminPolicies 已包含全部 6 个脚本，主类在最前）
  '/js/admin-policies.js',
  '/js/admin-policies-data.js',
  '/js/admin-policies-editor.js',
  '/js/admin-policies-members.js',
  '/js/admin-policies-exceptions.js',
  '/js/admin-policies-notify.js',
]);

const P_CORE_EXTRA = new Set(['/js/app/core.js', '/js/app.js', '/js/app/model-test-tasks.js', '/js/app/testing.js']);
const T_CORE_EXTRA = new Set(['/js/admin/core.js', '/js/admin.js', '/js/admin/update.js', '/js/admin-library-integration.js']);

const pCore = pOrder.filter(u => {
  if (P_CORE_EXTRA.has(u)) return true;
  const code = readJs(u);
  if (isPartsFile(code)) return false; // 其余 parts 交给页面包或懒方法桩
  return !LAZY_NON_PART_P.has(u);
});
// app.js 必须在 core 的最后一位入口模块位置（原列表即如此）
const tCore = tOrder.filter(u => {
  if (T_CORE_EXTRA.has(u)) return true;
  const code = readJs(u);
  if (isPartsFile(code)) return false;
  return !LAZY_NON_PART_T.has(u);
});

function pick(orderSet, list) {
  const wanted = new Set(list);
  return [...orderSet].filter(u => wanted.has(u));
}

const pPages = {
  modelLibrary: pick(pSet, [
    ...pOrder.filter(u => /^\/js\/app\/model-library-\d+.*\.js$/.test(u)),
    '/js/app/testing.js', '/js/app/model-test-tasks.js',
    '/js/stats-bento-desktop.js', '/js/stats-mobile-ios27.js',
    '/js/quota-cycle-report.js', '/js/provider-quota-stats.js', '/js/multi-dimension-chart.js',
    '/js/shared/benchmark-rankings.js',
  ]),
  apiKeys: pick(pSet, pOrder.filter(u => /^\/js\/app\/api-keys-.*\.js$/.test(u))),
  shortcuts: pick(pSet, pOrder.filter(u => /^\/js\/app\/shortcuts-.*\.js$/.test(u))),
  myUpstream: pick(pSet, ['/js/app/my-upstream.js', '/js/app/my-team-models.js']),
  stats: pick(pSet, [
    '/js/app/stats-01-overview.js', '/js/app/stats-02-trends-leaderboard.js',
    '/js/app/stats-03-chart-engine.js', '/js/app/stats-04-charts-tables.js',
    '/js/stats-bento-desktop.js', '/js/stats-mobile-ios27.js', '/js/multi-dimension-chart.js', '/js/app/year-recap.js',
  ]),
  projectWork: pick(pSet, ['/js/app/stats-00-project-work.js']),
  leaderboard: pick(pSet, ['/js/app/stats-02-trends-leaderboard.js', '/js/app/stats-04-charts-tables.js']),
  balance: pick(pSet, ['/js/app/balance.js', '/js/quota-cycle-report.js', '/js/provider-quota-stats.js']),
  settings: pick(pSet, ['/js/app/settings.js', '/js/app/security.js', '/js/masking-config.js']),
  prompts: pick(pSet, ['/js/app/prompts.js', '/js/vendor/marked.min.js']),
  sessions: pick(pSet, ['/js/app/sessions.js', '/js/app/session-summary.js', '/js/app/session-manage.js', '/js/session-tool-groups.js', '/js/vendor/marked.min.js']),
  suites: pick(pSet, ['/js/app/suites.js']),
  bloraAgent: pick(pSet, [
    '/js/blora-step-up.js', '/js/ba-pty.js', '/js/ba-right-panel.js',
    '/js/blora-agent.js', '/js/blora-agent-watch.js', '/js/vendor/marked.min.js',
  ]),
  policyCenter: pick(pSet, ['/js/app/policy-audit.js']),
  auditLogs: pick(pSet, ['/js/app/usage-logs.js']),
  providerEditor: pick(pSet, ['/js/provider-editor/logic.js', '/js/provider-editor/index.js']),
};

const tPages = {
  adminStats: pick(tSet, [
    '/js/admin/stats-00-multidimension.js', '/js/admin/stats-01-overview.js',
    '/js/admin/stats-02-message-latency.js', '/js/admin/stats-03-chart-engine.js', '/js/admin/stats-04-chart-tables.js',
    '/js/stats-bento-desktop.js', '/js/stats-mobile-ios27.js', '/js/multi-dimension-chart.js', '/js/traffic.js',
  ]),
  adminModelLibrary: pick(tSet, ['/js/admin/testing.js', '/js/stats-bento-desktop.js', '/js/provider-quota-stats.js']),
  adminModels: pick(tSet, [
    '/js/admin/models-00-list.js', '/js/admin/models-01-editor.js',
    '/js/admin/models-02-batch.js', '/js/admin/models-03-sticky-series.js',
    '/js/shared/benchmark-rankings.js', '/js/admin/testing.js',
  ]),
  adminProviders: pick(tSet, [
    ...tOrder.filter(u => /^\/js\/admin\/providers-.*\.js$/.test(u)),
    '/js/admin/gateway-editor.js', '/js/admin/provider-tags.js', '/js/admin/script-ai.js',
    '/js/provider-quota-stats.js', '/js/quota-cycle-report.js',
  ]),
  adminUsers: pick(tSet, ['/js/admin/users.js']),
  adminTeams: pick(tSet, ['/js/admin/teams-00-list.js', '/js/admin/teams-01-members.js', '/js/admin/teams-02-models.js', '/js/shared/benchmark-rankings.js']),
  adminSettings: pick(tSet, [
    '/js/admin/settings.js', '/js/admin/billing-data.js', '/js/admin/cloud-agent-host.js',
    '/js/request-quota-config.js', '/js/agent-web-config.js', '/js/benchmark-ranking-config.js',
    '/js/admin/oauth-clients.js', '/js/admin/update.js', '/js/masking-config.js',
  ]),
  adminPolicies: pick(tSet, [
    '/js/admin-policies.js', '/js/admin-policies-data.js', '/js/admin-policies-editor.js',
    '/js/admin-policies-members.js', '/js/admin-policies-exceptions.js', '/js/admin-policies-notify.js',
  ]),
  adminGateway: pick(tSet, ['/js/admin/gateway-console.js']),
  adminErrorLogs: pick(tSet, ['/js/admin/logs-00-error-logs.js']),
};

// 当懒方法属于某脚本时，还需要连带加载的伴随非 parts 脚本（无幂等顺序依赖，随主脚本前插入）
const METHOD_FILE_DEPS = {
  '/js/app/client-config.js': ['/js/client-config.js'],
  '/js/app/settings.js': ['/js/masking-config.js'],
  '/js/app/sessions.js': ['/js/vendor/marked.min.js'],
  '/js/app/prompts.js': ['/js/vendor/marked.min.js'],
  '/js/admin/settings.js': ['/js/masking-config.js'],
};

function extractMethods(relUrl) {
  const code = readJs(relUrl);
  if (!isPartsFile(code)) return [];
  const ast = acorn.parse(code, { ecmaVersion: 'latest' });
  const names = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' &&
        n.callee.object?.name === 'Object' && n.callee.property?.name === 'assign') {
      const obj = n.arguments?.[1];
      if (obj?.type === 'ObjectExpression') {
        for (const p of obj.properties) {
          if (p.type === 'Property' && !p.computed) {
            const k = p.key.name || p.key.value;
            const isFn = p.method || p.value?.type === 'FunctionExpression' || p.value?.type === 'ArrowFunctionExpression';
            if (typeof k === 'string' && isFn) names.push(k);
          }
        }
      }
    }
    for (const k of Object.keys(n)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v?.type) walk(v);
    }
  })(ast);
  return names;
}

// 同步取值位置（模板字符串、+ 拼接、setAttribute 等函数实参）调用的 this.foo() 不能命中
// async 懒加载桩，否则页面会直接渲染出 [object Promise]。这里提取这类方法名。
function extractValuePositionCalls(relUrl) {
  const code = readJs(relUrl);
  const found = new Set();
  if (!code) return found;
  let ast;
  try { ast = acorn.parse(code, { ecmaVersion: 'latest' }); } catch { return found; }
  (function walk(n, stack) {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' &&
        n.callee.object?.type === 'ThisExpression' && typeof n.callee.property?.name === 'string') {
      let inValue = false;
      for (let i = stack.length - 1; i >= 0; i--) {
        const p = stack[i];
        if (p.type === 'AwaitExpression') break;
        if (p.type === 'FunctionExpression' || p.type === 'ArrowFunctionExpression') {
          if (p.async) break;
          continue;
        }
        if (p.type === 'TemplateLiteral' || (p.type === 'BinaryExpression' && p.operator === '+')) { inValue = true; break; }
        if (p.type === 'VariableDeclarator' && p.init === stack[i + 1]) { inValue = true; break; }
        if (['ConditionalExpression', 'LogicalExpression', 'ChainExpression', 'SequenceExpression'].includes(p.type)) continue;
        if (p.type === 'CallExpression') {
          const argNode = i === stack.length - 1 ? n : stack[i + 1];
          const isPromiseWrap = p.callee?.type === 'MemberExpression' && (p.callee.property?.name === 'then' || p.callee.object?.name === 'Promise');
          if (p.arguments?.includes(argNode) && !isPromiseWrap) inValue = true;
        }
        break;
      }
      if (inValue) found.add(n.callee.property.name);
    }
    for (const k of Object.keys(n)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(x => walk(x, [...stack, n]));
      else if (v?.type) walk(v, [...stack, n]);
    }
  })(ast, []);
  return found;
}

function closeSyncValueDeps(pageMap, order, scopePartsPred, coreList) {
  const coreSet = new Set(coreList.map(u => u.split('?')[0]));
  const partsSet = new Set(order.filter(u => scopePartsPred(u) && !coreSet.has(u) && isPartsFile(readJs(u))));
  const ownerOf = new Map();
  for (const u of order) {
    if (!partsSet.has(u)) continue;
    for (const m of extractMethods(u)) ownerOf.set(m, u);
  }
  const callsCache = new Map();
  const getCalls = u => {
    if (!callsCache.has(u)) callsCache.set(u, extractValuePositionCalls(u));
    return callsCache.get(u);
  };
  const out = {};
  for (const [page, list] of Object.entries(pageMap)) {
    const keep = new Set(list.map(u => u.split('?')[0]));
    const queue = [...keep].filter(u => partsSet.has(u));
    while (queue.length) {
      const u = queue.shift();
      for (const m of getCalls(u)) {
        const owner = ownerOf.get(m);
        if (owner && !keep.has(owner)) {
          keep.add(owner);
          queue.push(owner);
        }
      }
    }
    out[page] = order.filter(u => keep.has(u));
  }
  return out;
}

function optionalCoreMethods(fileRel) {
  const code = fs.readFileSync(path.join(ROOT, 'public/js', fileRel), 'utf8');
  const out = new Set();
  for (const m of code.matchAll(/this\.([A-Za-z_$][\w$]*)\?\.\(/g)) out.add(m[1]);
  return out;
}
const P_OPTIONAL_CORE = optionalCoreMethods('app/core.js');
const T_OPTIONAL_CORE = optionalCoreMethods('admin/core.js');

function bindEventsMethods(fileRel) {
  const code = fs.readFileSync(path.join(ROOT, 'public/js', fileRel), 'utf8');
  const ast = acorn.parse(code, { ecmaVersion: 'latest' });
  const found = new Set();
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'Property' && (n.key?.name || n.key?.value) === 'bindEvents' && n.value?.type === 'FunctionExpression' && n.value.body?.type === 'BlockStatement') {
      // 只检查 bindEvents 同步执行体中的 bind* 调用（不进入任何函数/箭头闭包）
      (function scanSync(node) {
        if (!node || typeof node !== 'object') return;
        if (node !== n.value && (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')) return;
        if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' &&
            node.callee.object?.type === 'ThisExpression') {
          const name = node.callee.property?.name || '';
          if (/^_?bind/i.test(name)) found.add(name);
        }
        for (const k of Object.keys(node)) { if (k === 'type' || k === 'start' || k === 'end') continue; const v = node[k]; if (Array.isArray(v)) v.forEach(scanSync); else if (v?.type) scanSync(v); }
      })(n.value.body);
    }
    for (const k of Object.keys(n)) { if (k === 'type' || k === 'start' || k === 'end') continue; const v = n[k]; if (Array.isArray(v)) v.forEach(walk); else if (v?.type) walk(v); }
  })(ast);
  return found;
}
const P_BIND_CALLS = bindEventsMethods('app/core.js');
const T_BIND_CALLS = bindEventsMethods('admin/core.js');
const NO_STUB_METHODS = new Set(['_loadSettingsCategory', '_loadAdminSettingsCategory', 'loadSettingsCategory']);

function buildLazyMethods(order, scopePartsPred, excludeSet = new Set()) {
  const map = {};
  for (const u of order) {
    if (!scopePartsPred(u)) continue;
    const methods = extractMethods(u);
    for (const m of methods) {
      if (excludeSet.has(m) || NO_STUB_METHODS.has(m)) continue;
      if (!map[m]) map[m] = new Set();
      map[m].add(u);
    }
  }
  const out = {};
  for (const [m, set] of Object.entries(map)) {
    const urls = [];
    for (const u of order) if (set.has(u)) urls.push(...(METHOD_FILE_DEPS[u] || []), u);
    out[m] = [...new Set(urls)];
  }
  return out;
}

function compressMethods(m) {
  const out = {};
  for (const [k, urls] of Object.entries(m)) out[k] = urls.map(u => lazyFiles.indexOf(u)).map((idx, i, arr) => { if (idx < 0) throw new Error('unindexed ' + urls[i]); return idx; });
  return out;
}
function lazyBindHooks(order, scopePartsPred, coreList, bindCalls) {
  const coreSet = new Set(coreList);
  const hooks = [];
  for (const u of order) {
    if (!scopePartsPred(u) || coreSet.has(u)) continue;
    for (const m of extractMethods(u)) if (bindCalls.has(m) && !hooks.includes(m)) hooks.push(m);
  }
  return hooks;
}
const pBindHooks = lazyBindHooks(pOrder, isPersonalPart, pCore, P_BIND_CALLS);
const tBindHooks = lazyBindHooks(tOrder, isTeamPart, tCore, T_BIND_CALLS);
const allMethodLists = [...Object.values(buildLazyMethods(pOrder, isPersonalPart, new Set([...P_OPTIONAL_CORE, ...pBindHooks]))), ...Object.values(buildLazyMethods(tOrder, isTeamPart, new Set([...T_OPTIONAL_CORE, ...tBindHooks])))];
const lazyFiles = [...new Set(allMethodLists.flat())];
// 重新计算一次 map，保证 lazyFiles 完整
const rawPLazy = buildLazyMethods(pOrder, isPersonalPart, new Set([...P_OPTIONAL_CORE, ...pBindHooks]));
const rawTLazy = buildLazyMethods(tOrder, isTeamPart, new Set([...T_OPTIONAL_CORE, ...tBindHooks]));
for (const u of [...Object.values(rawPLazy).flat(), ...Object.values(rawTLazy).flat()]) {
  if (!lazyFiles.includes(u)) lazyFiles.push(u);
}
const manifest = {
  bindHooks: {
    personal: pBindHooks,
    team: tBindHooks,
  },
  core: { personal: pCore, team: tCore },
  pages: {
    personal: closeSyncValueDeps(pPages, pOrder, isPersonalPart, pCore),
    team: closeSyncValueDeps(tPages, tOrder, isTeamPart, tCore),
  },
  lazyFiles,
  lazyMethods: {
    personal: compressMethods(rawPLazy),
    team: compressMethods(rawTLazy),
  },
};

const outPath = path.join(ROOT, 'public/js/shell/bundles.js');

async function buildCssBundles() {
  if (!process.env.CR_CSS_GROUPS) return;
  const esbuild = require('esbuild');
  const groups = JSON.parse(process.env.CR_CSS_GROUPS);
  for (const [group, urls] of Object.entries(groups)) {
    const combined = urls.map(u => {
      const fp = path.join(ROOT, 'public', u);
      return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
    }).join('\n');
    const result = await esbuild.transform(combined, { loader: 'css', minify: true, charset: 'utf8' });
    const outFile = path.join(ROOT, 'public/css', `shell-${group}.min.css`);
    fs.writeFileSync(outFile, result.code, 'utf8');
  }
}

buildCssBundles().then(() => {
  fs.writeFileSync(outPath, '/* 由 scripts/build-shell-bundles.js 自动生成，请勿手改。 */\n' +
    'window.__CR_SHELL_BUNDLES__ = ' + JSON.stringify(manifest) + ';\n', 'utf8');
  console.log(`Generated bundles.js: core personal=${pCore.length} team=${tCore.length}, lazy methods personal=${Object.keys(manifest.lazyMethods.personal).length} team=${Object.keys(manifest.lazyMethods.team).length}`);
}).catch(err => { console.error(err); process.exit(1); });
