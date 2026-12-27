#!/usr/bin/env node
'use strict';

/**
 * Build the client-side Fluent icon runtime from the explicit manifest.
 *
 * The app is plain HTML/JS, so @fluentui/svg-icons is consumed at build time:
 * only the manifest entries are inlined into public/js/vendor/fluent-icons.js.
 * Runtime code must never import the whole icon package.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'node_modules', '@fluentui', 'svg-icons', 'icons');
const MANIFEST = require('./fluent-icons.manifest.js');
const OUT_JS = path.join(ROOT, 'public', 'js', 'vendor', 'fluent-icons.js');
const OUT_CSS = path.join(ROOT, 'public', 'css', 'fluent-icons.css');
const DESKTOP_JS = path.join(ROOT, 'CrewRouter-Desktop', 'src', 'renderer', 'vendor', 'fluent-icons.js');
const DESKTOP_CSS = path.join(ROOT, 'CrewRouter-Desktop', 'src', 'renderer', 'vendor', 'fluent-icons.css');

function pascal(name) {
  return name.split('_').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
}

function readIcon(name, size, variant) {
  const file = path.join(SRC, `${name}_${size}_${variant}.svg`);
  if (!fs.existsSync(file)) {
    throw new Error(`Missing Fluent icon source: ${path.relative(ROOT, file)}`);
  }
  const source = fs.readFileSync(file, 'utf8');
  const viewBox = (source.match(/\bviewBox="([^"]+)"/) || [])[1];
  if (!viewBox) throw new Error(`Missing viewBox in ${file}`);
  const body = source
    .replace(/<svg\b[^>]*>/i, '')
    .replace(/<\/svg>\s*$/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (!body) throw new Error(`Empty icon body in ${file}`);
  return { viewBox, body };
}

const icons = {};
for (const [name, size, variant] of MANIFEST) {
  const key = `${name.replace(/_/g, '-')}-${size}-${variant}`;
  if (icons[key]) throw new Error(`Duplicate Fluent icon key: ${key}`);
  const { viewBox, body } = readIcon(name, size, variant);
  icons[key] = {
    v: viewBox,
    b: body,
    s: size,
    react: `${pascal(name)}${size}${variant === 'filled' ? 'Filled' : 'Regular'}`,
  };
}

const SF_ALIASES = {
  'globe': ['globe', 'regular'],
  'desktopcomputer': ['desktop', 'regular'],
  'chevron.left': ['chevron-left', 'regular'],
  'chevron.down': ['chevron-down', 'regular'],
  'chevron.right': ['chevron-right', 'regular'],
  'sun.max': ['weather-sunny', 'regular'],
  'moon': ['weather-moon', 'regular'],
  'person.2': ['people', 'regular'],
  'person.2.badge.plus': ['person-add', 'regular'],
  'magnifyingglass': ['search', 'regular'],
  'gearshape': ['settings', 'regular'],
  'gearshape.fill': ['settings', 'regular'],
  'clock': ['clock', 'regular'],
  'xmark': ['dismiss', 'regular'],
  'text.quote': ['text-quote', 'regular'],
  'sparkles': ['sparkle', 'regular'],
  'shield': ['shield', 'regular'],
  'shield.lefthalf.filled': ['shield', 'regular'],
  'puzzlepiece': ['puzzle-piece', 'regular'],
  'puzzlepiece.extension': ['puzzle-piece', 'regular'],
  'plus.circle': ['add-circle', 'regular'],
  'plus': ['add', 'regular'],
  'message': ['chat', 'regular'],
  'bubble.left': ['chat', 'regular'],
  'text.bubble': ['chat', 'regular'],
  'list.bullet.clipboard': ['clipboard-task-list-ltr', 'regular'],
  'list.bullet': ['list', 'regular'],
  'cube': ['cube', 'regular'],
  'chart.bar': ['data-bar-vertical', 'regular'],
  'bell': ['alert', 'regular'],
  'arrow.clockwise': ['arrow-clockwise', 'regular'],
  'arrow.backward': ['arrow-left', 'regular'],
  'arrow.right': ['arrow-right', 'regular'],
  'arrow.turn.down.right': ['arrow-down-right', 'regular'],
  'trophy': ['trophy', 'regular'],
  'stop.circle': ['record-stop', 'regular'],
  'star.fill': ['star', 'filled'],
  'star': ['star', 'regular'],
  'signature': ['signature', 'regular'],
  'photo': ['image', 'regular'],
  'person.crop.circle': ['person-circle', 'regular'],
  'person.badge.key': ['person-key', 'regular'],
  'paperplane': ['send', 'regular'],
  'paintpalette': ['color', 'regular'],
  'paintbrush': ['paint-brush', 'regular'],
  'lock.shield': ['shield-lock', 'regular'],
  'lock.fill': ['lock-closed', 'regular'],
  'line.3.horizontal': ['line-horizontal-3', 'regular'],
  'key': ['key', 'regular'],
  'folder': ['folder', 'regular'],
  'folder.fill': ['folder', 'regular'],
  'exclamationmark.triangle': ['warning', 'regular'],
  'dollarsign.circle': ['money', 'regular'],
  'cylinder': ['database', 'regular'],
  'cpu': ['developer-board', 'regular'],
  'checkmark.seal': ['certificate', 'regular'],
  'checkmark': ['checkmark', 'regular'],
  'books.vertical': ['library', 'regular'],
  'bolt.fill': ['flash', 'regular'],
  'bag': ['shopping-bag', 'regular'],
  'archivebox': ['archive', 'regular'],
  'antenna.radiowaves.left.and.right': ['server', 'regular'],
  'brain.head.profile': ['brain', 'regular'],
  'circle.fill': ['circle', 'filled'],
  'hammer.fill': ['wrench', 'regular'],
  'document.on.document': ['copy', 'regular'],
  'eye': ['eye', 'regular'],
  'eye-off': ['eye-off', 'regular'],
};

function snapSize(value) {
  var n = Number(value) || 0;
  if (n <= 16) return 16;
  if (n <= 20) return 20;
  if (n <= 28) return 24;
  return 32;
}

const runtime = `/* Generated by scripts/build-fluent-icons.js — do not edit by hand. */
/* Fluent UI System Icons © Microsoft, MIT License. */
(function (global) {
  'use strict';
  var ICONS = ${JSON.stringify(icons)};
  var SF_ALIASES = ${JSON.stringify(SF_ALIASES)};
  function snapSize(value) { var n = Number(value) || 0; if (n <= 16) return 16; if (n <= 20) return 20; if (n <= 28) return 24; return 32; }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function svg(key, size, className, style) {
    var icon = ICONS[key];
    if (!icon) {
      if (global.console && global.console.warn) global.console.warn('[FluentIcons] unknown key:', key);
      return '';
    }
    var px = Number(size) || icon.s;
    var cls = 'fluent-icon' + (className ? ' ' + className : '');
    var styleAttr = style ? ' style="' + esc(style) + '"' : '';
    return '<svg class="' + cls + '" width="' + px + '" height="' + px +
      '" viewBox="' + icon.v + '" fill="currentColor" aria-hidden="true" focusable="false"' +
      styleAttr + '>' + icon.b + '</svg>';
  }

  function create(key, size, className, style) {
    var markup = svg(key, size, className, style);
    if (!markup) return null;
    var template = global.document.createElement('template');
    template.innerHTML = markup;
    return template.content.firstElementChild;
  }

  function sf(name, size, className) {
    var alias = SF_ALIASES[name] || SF_ALIASES[String(name || '').replace(/\./g, '-')];
    if (!alias) {
      if (global.console && global.console.warn) global.console.warn('[FluentIcons] unknown SF alias:', name);
      return '';
    }
    var base = alias[0], variant = alias[1];
    var wanted = snapSize(size);
    var key = base + '-' + wanted + '-' + variant;
    if (!ICONS[key]) {
      var sizes = [16, 20, 24, 32];
      var available = sizes.filter(function (s) { return !!ICONS[base + '-' + s + '-' + variant]; });
      if (!available.length) {
        if (global.console && global.console.warn) global.console.warn('[FluentIcons] no size for:', name);
        return '';
      }
      var chosen = available.find(function (s) { return s >= wanted; }) || available[available.length - 1];
      key = base + '-' + chosen + '-' + variant;
    }
    return svg(key, Number(key.split('-').slice(-2)[0]) || wanted, className);
  }

  function renderHost(host) {
    if (!host || !host.getAttribute) return;
    var key = host.getAttribute('data-fluent-icon');
    if (!key) return;
    var existing = host.querySelector(':scope > svg[data-fluent-rendered]');
    if (existing && existing.getAttribute('data-fluent-rendered') === key
      && existing.getAttribute('data-fluent-size') === (host.getAttribute('data-fluent-size') || '')
      && existing.getAttribute('data-fluent-class') === (host.getAttribute('data-fluent-class') || '')
      && existing.getAttribute('data-fluent-color') === (host.getAttribute('data-fluent-color') || '')
      && existing.getAttribute('data-fluent-position') === (host.getAttribute('data-fluent-position') || '')) return;
    if (existing) existing.remove();
    var size = Number(host.getAttribute('data-fluent-size')) || 0;
    var className = host.getAttribute('data-fluent-class') || '';
    var color = host.getAttribute('data-fluent-color') || '';
    var icon = create(key, size, className, color ? 'color:' + color : '');
    if (!icon) return;
    icon.setAttribute('data-fluent-rendered', key);
    icon.setAttribute('data-fluent-size', host.getAttribute('data-fluent-size') || '');
    icon.setAttribute('data-fluent-class', className);
    icon.setAttribute('data-fluent-color', color);
    icon.setAttribute('data-fluent-position', host.getAttribute('data-fluent-position') || '');
    if (host.getAttribute('data-fluent-position') === 'end') host.appendChild(icon);
    else host.insertBefore(icon, host.firstChild);
    host.setAttribute('aria-hidden', 'true');
  }

  function mount(root) {
    if (!global.document) return;
    var scope = root && root.querySelectorAll ? root : global.document;
    if (scope.nodeType === 1 && scope.matches && scope.matches('[data-fluent-icon]')) renderHost(scope);
    var list = scope.querySelectorAll ? scope.querySelectorAll('[data-fluent-icon]') : [];
    for (var i = 0; i < list.length; i++) renderHost(list[i]);
  }

  function observe(doc) {
    if (!global.MutationObserver || !doc || !doc.documentElement) return function () {};
    var scheduled = false;
    var batch = new Set();
    function addRoot(node) {
      if (!node || node.nodeType !== 1) return;
      if (node.matches && node.matches('svg[data-fluent-rendered]')) return;
      batch.add(node);
    }
    function flush() {
      scheduled = false;
      var roots = [];
      batch.forEach(function (node) {
        if (!node.isConnected) return;
        for (var parent = node.parentElement; parent; parent = parent.parentElement) {
          if (batch.has(parent)) return;
        }
        roots.push(node);
      });
      batch.clear();
      roots.forEach(function (node) { mount(node); });
    }
    var observer = new global.MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (record.type === 'attributes' && record.target && record.target.getAttribute
          && record.target.getAttribute('data-fluent-icon')) {
          batch.add(record.target);
          continue;
        }
        for (var j = 0; j < record.addedNodes.length; j++) {
          addRoot(record.addedNodes[j]);
        }
      }
      if (batch.size && !scheduled) {
        scheduled = true;
        if (global.requestAnimationFrame) global.requestAnimationFrame(flush);
        else setTimeout(flush, 0);
      }
    });
    observer.observe(doc.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-fluent-icon', 'data-fluent-size', 'data-fluent-class', 'data-fluent-color'],
    });
    return function () { observer.disconnect(); };
  }

  global.FluentIcons = {
    icons: ICONS,
    svg: svg,
    html: svg,
    sf: sf,
    create: create,
    mount: mount,
    observe: observe,
    keys: Object.keys(ICONS),
  };

  function mountVisibleFirst() {
    var doc = global.document;
    if (!doc) return;
    var shellRoots = doc.querySelectorAll('.mobile-topbar, .sidebar, .content-header, .main-content > .page.active, .mobile-bottom-tabbar');
    if (!shellRoots.length) {
      mount(doc);
      return;
    }
    for (var i = 0; i < shellRoots.length; i++) mount(shellRoots[i]);
    var flushRest = function () { mount(doc); };
    if (typeof global.requestIdleCallback === 'function') {
      global.requestIdleCallback(flushRest, { timeout: 600 });
    } else {
      setTimeout(flushRest, 120);
    }
    global.addEventListener && global.addEventListener('crewrouter:page', function () {
      var active = doc.querySelector('.main-content > .page.active');
      if (active) mount(active);
    });
  }

  if (global.document) {
    var start = function () { mountVisibleFirst(); observe(global.document); };
    if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
`;

const css = `/* Generated by scripts/build-fluent-icons.js — do not edit by hand. */
.fluent-icon{display:block;flex:none;color:currentColor;overflow:visible}
[data-fluent-icon]{display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:0;vertical-align:middle}
[data-fluent-icon][data-fluent-block]{display:flex}
`;

const check = process.argv.includes('--check');
if (check) {
  const stale = [];
  for (const [file, content] of [[OUT_JS, runtime], [OUT_CSS, css], [DESKTOP_JS, runtime], [DESKTOP_CSS, css]]) {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) stale.push(path.relative(ROOT, file));
  }
  if (stale.length) {
    console.error('[fluent-icons] stale generated files:\n  ' + stale.join('\n  '));
    process.exit(1);
  }
  console.log(`[fluent-icons] up to date (${MANIFEST.length} icons)`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(OUT_JS), { recursive: true });
fs.writeFileSync(OUT_JS, runtime);
fs.writeFileSync(OUT_CSS, css);
fs.mkdirSync(path.dirname(DESKTOP_JS), { recursive: true });
fs.writeFileSync(DESKTOP_JS, runtime);
fs.writeFileSync(DESKTOP_CSS, css);

console.log(`[fluent-icons] ${MANIFEST.length} icons`);
console.log(`[fluent-icons] ${path.relative(ROOT, OUT_JS)}`);
console.log(`[fluent-icons] ${path.relative(ROOT, OUT_CSS)}`);
console.log(`[fluent-icons] ${path.relative(ROOT, DESKTOP_JS)}`);
console.log(`[fluent-icons] ${path.relative(ROOT, DESKTOP_CSS)}`);
