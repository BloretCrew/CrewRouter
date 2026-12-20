#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
const render = source('public/js/app/model-library-04-render-1.js');
const bulk = source('public/js/app/model-library-05-provider-key-picker.js');
const animation = source('public/css/model-library-console.css');
assert.match(render, /class="model-library-provider collapsed/);
assert.doesNotMatch(render, /this\._expandLibraryProvidersInitial\(container\)/);
assert.match(animation, /@keyframes ml-content-enter/);
assert.match(animation, /@keyframes ml-content-exit/);
assert.match(animation, /model-library-team\.collapsing:not\(\.collapsed\).*display: flex; opacity: 0/s);
assert.match(animation, /model-library-starred\.collapsing:not\(\.collapsed\).*display: grid/s);
assert.match(animation, /model-library-item\.ml-content-removing[\s\S]*?animation: ml-content-exit[^;]*!important/);
assert.match(animation, /collapsing \.model-library-list/);
assert.match(animation, /prefers-reduced-motion/);
const context = { t: value => value, fetch: async () => ({ ok: true, json: async () => ({ models: [], pagination: {} }) }), window: { __CR_CONSOLE_PARTS: {}, matchMedia: () => ({ matches: false }) }, document: { querySelectorAll: () => [] }, setTimeout, clearTimeout, CSS: { escape: s => s }, URLSearchParams, console, requestAnimationFrame: fn => setTimeout(fn, 0) };
vm.runInNewContext(bulk, context);
const events = [];
const providers = ['upper', 'lower'].map(id => ({ provider_id: id, models_loaded: false }));
const team = { team_id: 'team', providers };
const els = providers.map(provider => ({ classList: { remove() {}, contains: () => false }, getAttribute: key => key === 'data-team-id' ? 'team' : provider.provider_id, querySelector: () => ({ removeAttribute() {} }) }));
const app = Object.assign({
  _libraryData: { teams: [team] }, _libraryLoadingProviderPromises: new Map(), _libraryLoadingProviders: new Set(), _libraryProviderPageSize: 50,
  librarySearch: '', librarySeriesFilter: 'all', libraryTestFilter: 'all', librarySort: 'default', libraryShowHidden: false,
  _findLibraryTeamProvider: (_teamId, providerId) => ({ team, provider: providers.find(p => p.provider_id === providerId) }),
  _getProviderModelsQueryKey: () => 'key', _buildProviderModelsUrl: (_team, provider) => `/${provider.provider_id}`,
  _findProviderEl: (_teamId, providerId) => els.find(el => el.getAttribute('data-provider-id') === providerId),
  _renderProviderModelsInto() {}, _refreshProviderTestSummary: (_team, provider) => events.push(provider.provider_id),
  _rebuildSeriesFilter() {}, _updateLibraryProviderFilterOptions() {}, closeLibraryMoreDropdown() {},
}, context.window.__CR_CONSOLE_PARTS);
context.document.querySelectorAll = () => els;
(async () => {
  await app.expandAllProviders();
  assert.deepEqual(events, ['upper', 'lower']);
  console.log('model-library loading regression: passed (default folded markup, lazy initial render, reduced motion, top-to-bottom actual loads)');
})().catch(error => { console.error(error); process.exitCode = 1; });
