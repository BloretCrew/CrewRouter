#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pagesDir = path.join(root, 'public/pages');
const desktopDir = path.join(root, 'CrewRouter-Desktop');
const pages = fs.readdirSync(pagesDir).filter(name => name.endsWith('.html')).sort();
const assets = [
  'js/liquid-boot.js',
  'js/theme-runtime.js',
  'js/liquid-optics.js',
  'js/liquid-switch.js',
  'js/liquid-glass.js',
  'css/liquid-glass.css',
  'css/liquid-material.css',
];

const shellPages = new Set(['app.html']);
for (const name of pages) {
  const file = path.join(pagesDir, name);
  const html = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(html, /<body[^>]*>>/, `${name}: malformed body close`);
  assert.match(html, /<script src="\/js\/liquid-boot\.js\?v=cr-liquid-52"><\/script>/, `${name}: missing current synchronous appearance boot`);
  const bootIndex = html.indexOf('liquid-boot.js');
  assert.ok(bootIndex >= 0 && bootIndex < html.search(/<link[^>]+rel=["']stylesheet["']|<style(?:\s|>)/i), `${name}: appearance boot must precede all stylesheets`);
  assert.match(html, /<body\b[^>]*class=["'][^"']*\bblora-page\b/, `${name}: missing Blora page scope`);
  if (shellPages.has(name)) continue;
  const pageSheet = html.match(/liquid-glass-pages\.css\?v=cr-liquid-(\d+)/);
  if (pageSheet) assert.equal(pageSheet[1], '52', `${name}: stale cache version for liquid-glass-pages.css`);
  for (const [asset, selector, expected] of [
    ['theme-runtime.js', /theme-runtime\.js\?v=([^"']+)/, 'cr-liquid-52'],
    ['liquid-optics.js', /liquid-optics\.js\?v=([^"']+)/, 'cr-liquid-52'],
    ['liquid-switch.js', /liquid-switch\.js\?v=([^"']+)/, 'cr-liquid-52'],
    ['liquid-glass.js', /liquid-glass\.js\?v=([^"']+)/, 'cr-liquid-56'],
    ['liquid-glass.css', /liquid-glass\.css\?v=([^"']+)/, null],
    ['liquid-material.css', /liquid-material\.css\?v=([^"']+)/, null],
  ]) {
    const version = html.match(selector)?.[1];
    assert.ok(version, `${name}: missing ${asset}`);
    if (expected) assert.equal(version, expected, `${name}: stale cache version for ${asset}`);
  }
}

// app.html loads the unified shell; its liquid scripts live in templates.js and must carry the shell cache version.
const appHtml = fs.readFileSync(path.join(pagesDir, 'app.html'), 'utf8');
const templatesJs = fs.readFileSync(path.join(root, 'public/js/shell/templates.js'), 'utf8');
const shellVersion = appHtml.match(/\/js\/shell\/templates\.js\?v=([^"']+)/)?.[1];
assert.ok(shellVersion, 'app.html: missing shell templates version');
for (const asset of ['theme-runtime.js', 'liquid-optics.js', 'liquid-switch.js', 'liquid-glass.js']) {
  assert.ok(templatesJs.includes(`/${asset}?v=${shellVersion}`), `templates.js: stale cache version for ${asset}`);
}
for (const asset of ['liquid-glass.css', 'liquid-material.css']) {
  assert.ok(appHtml.includes(`/css/${asset}?v=${shellVersion}`), `app.html: stale cache version for ${asset}`);
}

const boot = fs.readFileSync(path.join(root, 'public/js/liquid-boot.js'), 'utf8');
assert.match(boot, /'mineral'/);
assert.doesNotMatch(boot, /data-palette="crimson"/);
assert.match(boot, /prefers-reduced-motion/);
assert.match(boot, /prefers-reduced-transparency/);
const css = fs.readFileSync(path.join(root, 'public/css/liquid-glass.css'), 'utf8');
assert.match(css, /:root, :root\[data-palette="mineral"\]/);
assert.doesNotMatch(css, /data-palette="crimson"/);

for (const name of ['index.html']) {
  const html = fs.readFileSync(path.join(desktopDir, 'src/renderer', name), 'utf8');
  assert.match(html, /theme-assets\/js\/liquid-boot\.js/);
  assert.ok(html.indexOf('liquid-boot.js') < html.indexOf('theme-assets/css/liquid-glass.css'), `${name}: early boot must precede glass CSS`);
  assert.ok(html.indexOf('liquid-boot.js') < html.indexOf('rel="stylesheet"'), `${name}: boot must precede all stylesheets to avoid first-paint flash`);
}
const prepare = fs.readFileSync(path.join(desktopDir, 'scripts/prepare-theme-assets.js'), 'utf8');
for (const asset of assets) assert.ok(prepare.includes(asset), `Desktop prepare script missing ${asset}`);

console.log(`Liquid consistency audit passed for ${pages.length} web pages and Desktop.`);
