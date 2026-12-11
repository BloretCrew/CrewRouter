'use strict';

// The console sidebar footer exposes a collapse toggle instead of logout.
// Keep the markup, styles and behavior in lockstep.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const html = fs.readFileSync(path.join(root, 'public/pages/console.html'), 'utf8');
const core = fs.readFileSync(path.join(root, 'public/js/app/core.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/console-blora.css'), 'utf8');

assert.doesNotMatch(html, /id="logoutBtn"/, 'console sidebar should not keep the logout button');
assert.match(html, /id="sidebarCollapseBtn"/, 'console sidebar collapse button is missing');
assert.match(html, /data-fluent-icon="arrow-left-20-regular"/, 'collapse button icon is missing');
assert.match(core, /toggleSidebarCollapse\(\)/, 'sidebar collapse handler is missing');
assert.match(core, /sidebar-collapsed/, 'collapse state class is not applied');
assert.match(core, /crSidebarCollapsed/, 'collapse state should persist');
assert.match(css, /\.blora-page\.sidebar-collapsed \.sidebar\s*\{[^}]*width:\s*4\.375rem/s,
  'collapsed sidebar rail width is missing');
assert.match(css, /\.blora-page\.sidebar-collapsed \.main-content\s*\{[^}]*margin-left/s,
  'collapsed main content offset is missing');
// Logout remains reachable from the mobile browse menu.
assert.match(html, /mobileBrowseLogoutBtn[\s\S]{0,200}window\.app\?\.logout\?\.\(\)/,
  'mobile logout action should remain available');

console.log('Console sidebar collapse contract: PASS');