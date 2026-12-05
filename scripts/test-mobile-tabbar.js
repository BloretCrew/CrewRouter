const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/pages/console.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/mobile-tabbar.css'), 'utf8');

// 1. CSS contract
assert.ok(css.includes('@media (max-width: 640px)'), 'mobile media query present');
assert.ok(css.includes('.blora-page #sidebarToggle') && css.includes('display: none !important;'), 'mobile hides hamburger & drawer');
assert.ok(css.includes('.mobile-bottom-tabbar__indicator'), 'sliding glass pill indicator defined');
assert.ok(css.includes('--tab-index'), 'indicator uses --tab-index transform');
assert.ok(css.includes('.mobile-browse-page'), 'mobile browse page styled');

const openBraces = (css.match(/\{/g) || []).length;
const closeBraces = (css.match(/\}/g) || []).length;
assert.strictEqual(openBraces, closeBraces, 'CSS braces balanced');

// 2. HTML structure contract
for (const id of ['mobileBottomTabBar', 'mobileBrowsePage', 'mobileBrowseGroups', 'mobileBackBtn', 'mobileTopbarAvatar']) {
  assert.ok(html.includes(`id="${id}"`), `console.html contains #${id}`);
}
assert.ok(html.includes('mobile-bottom-tabbar__indicator'), 'console.html contains sliding indicator element');
assert.ok(html.includes('data-tab-page="modelLibrary"'), 'Tab 1 modelLibrary present');
assert.ok(html.includes('data-tab-page="apiKeys"'), 'Tab 2 apiKeys present');
assert.ok(html.includes('data-tab-page="stats"'), 'Tab 3 stats present');
assert.ok(html.includes('data-tab-action="browse"'), 'Tab 4 browse present');

// 3. Inline script syntax validation
const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let match;
let scriptCount = 0;
while ((match = scriptRegex.exec(html)) !== null) {
  const code = match[1].trim();
  if (!code) continue;
  new vm.Script(code, { filename: `console.html#inline-${++scriptCount}` });
}
assert.ok(scriptCount >= 3, 'validated inline scripts in console.html');

console.log(`Mobile tabbar contract: PASS (${scriptCount} inline scripts verified)`);
