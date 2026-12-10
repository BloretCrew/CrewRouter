'use strict';

// Contract for the Blora Agent run-location selector.
//
// The console's `blora-select` control emits native `input`/`change` events.
// `blora-change` is only emitted by tabs, segmented controls and similar
// components. Binding the run-location selector to `blora-change` silently
// leaves the page on the previous location, so messages keep going to the
// cloud (or the previously selected machine). Keep the listener and the
// vendored component contract in lockstep here as a fast regression check.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const agentSource = fs.readFileSync(path.join(root, 'public/js/blora-agent.js'), 'utf8');
const consoleHtml = fs.readFileSync(path.join(root, 'public/pages/console.html'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

assert.match(consoleHtml, /<blora-select id="baRunLocation"/, 'run location must be a blora-select');
const bindings = [...agentSource.matchAll(/getElementById\('baRunLocation'\)\?\.addEventListener\('([^']+)'([^\n]*)/g)];
assert.equal(bindings.length, 1, 'expected exactly one baRunLocation listener');
assert.equal(bindings[0][1], 'change', 'blora-select emits native change, not blora-change');
assert.match(bindings[0][2], /selectRunLocation\(event\.currentTarget\.value\)/,
  'the listener must forward the select value');

const designVersion = pkg.dependencies?.['@bloret-crew/blora-design'];
assert.ok(designVersion, 'blora-design dependency is missing');
const selectPath = path.join(root, 'public/vendor', `blora-${designVersion}`, 'components/select/index.js');
const selectSource = fs.readFileSync(selectPath, 'utf8');
assert.match(selectSource, /dispatchEvent\(new Event\("change"/,
  'vendored blora-select must still dispatch native change');
assert.doesNotMatch(selectSource, /blora-change/,
  'vendored blora-select unexpectedly dispatches blora-change; update the listener');

console.log('Agent run-location UI contract: blora-select native change wiring verified.');