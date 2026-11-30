'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../public/js/plugin-runtime.js'), 'utf8');
const classStart = source.indexOf('  let activeThemeClass');
const classEnd = source.indexOf('\n  function applyThemeStyle', classStart);
const classes = new Set();
const classContext = vm.createContext({
  document: { documentElement: { classList: { add: value => classes.add(value), remove: value => classes.delete(value) } } },
});
vm.runInContext(source.slice(classStart, classEnd) + '\nthis.applyThemeClass = applyThemeClass;', classContext);
classContext.applyThemeClass('example-theme/ocean');
assert.ok(classes.has('theme-example-theme__ocean'));
classContext.applyThemeClass('theme-linear/linear');
assert.ok(classes.has('theme-theme-linear__linear'));
assert.ok(!classes.has('theme-example-theme__ocean'));
classContext.applyThemeClass('');
assert.equal(classes.size, 0);
const start = source.indexOf('  async function waitForApp');
const end = source.indexOf('\n  async function init()', start);
const context = vm.createContext({ window: {}, adminApp: { ready: true }, setTimeout });
vm.runInContext(source.slice(start, end) + "\nthis.result = waitForApp(() => window.adminApp || (typeof adminApp !== 'undefined' ? adminApp : null));", context);
context.result.then(value => {
  assert.equal(value.ready, true);
  assert.match(source, /waitForApp\(\(\) => window\.adminApp \|\| \(typeof adminApp !== 'undefined' \? adminApp : null\)/);
  assert.match(source, /area === 'admin' && \(window\.adminApp \|\| \(typeof adminApp !== 'undefined' && adminApp\)\)/);
  assert.match(source, /const hashPage = location\.hash\.replace/);
  assert.match(source, /hashPage === 'adminPlugins'/);
  assert.match(source, /renderPluginsAdmin\(document\.getElementById\('adminPluginsContent'\)\)/);
  assert.match(source, /const initialPage = cur === 'adminPlugins'/);
  assert.match(fs.readFileSync(path.join(__dirname, 'verify-blora-correction-browser.js'), 'utf8'), /filter\(row=>!row\.error&&!row\.cleanupError&&row\.assertions\?\.every\(assertion=>assertion\.status==='passed'\)\)/);
  assert.match(fs.readFileSync(path.join(__dirname, 'verify-blora-correction-browser.js'), 'utf8'), /const routeFilterArg = process\.argv\.find\(arg => arg\.startsWith\('--routes='\)\)/);
  console.log('Plugin bootstrap resolves adminApp and applies/removes qualified theme scope classes.');
}).catch(error => { console.error(error); process.exitCode = 1; });
