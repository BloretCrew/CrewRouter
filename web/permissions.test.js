// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = name => readFileSync(`${__dirname}/${name}.js`, 'utf8');

function commands() {
  const window = {};
  vm.runInNewContext(source('commands'), { window });
  const state = { permission: 'default', sessionId: 'test' };
  const requests = [];
  const bridge = {
    getState: () => state,
    showNotice() {},
    showAlert(message) { assert.fail(message); },
    requestPermission: async mode => mode !== 'bypassPermissions',
    applyPermission(mode) { state.permission = mode; },
    async api(path, options) { requests.push(JSON.parse(options.body)); return { id: 'task' }; },
  };
  return { state, requests, bridge, run: text => window.BloraCommands.execute(text, bridge) };
}

test('auto enables review and never approves a background task', async () => {
  const { state, requests, run } = commands();
  for (const text of ['/auto', '/auto on', '/permission auto', '/settings permission=auto']) {
    await run(text);
    assert.equal(state.permission, 'auto');
    await run('/auto off');
    assert.equal(state.permission, 'default');
  }
  await run('/settings auto=on');
  assert.equal(state.permission, 'default');
  await run('/auto');
  await run('/task review');
  assert.equal(requests[0].auto_approve, false);
  assert.equal(requests[0].confirmed, false);
});

test('bypass aliases and settings require explicit approval', async () => {
  const { state, run, bridge } = commands();
  await run('/auto');
  for (const text of ['/yes', '/yolo', '/full-access', '/permissions bypassPermissions', '/settings auto-approve=true']) {
    await run(text);
    assert.equal(state.permission, 'auto');
  }
  bridge.requestPermission = async () => true;
  await run('/yes');
  assert.equal(state.permission, 'bypassPermissions');
  await run('/plan');
  assert.equal(state.permission, 'plan');
});

test('Shift+Tab cycles only daily modes and bypass is not stored', () => {
  const app = source('app');
  const block = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));
  const context = vm.createContext({
    state: {}, document: { querySelector: () => null }, window: {}, autoApprove: null,
    event: { shiftKey: true, key: 'Tab', preventDefault() {} },
    store(key, value) { context.saved = value; },
  });
  vm.runInContext(block('function currentPermission()', 'let syncingPermission') +
    block('function canonicalPermission(', 'function slashToken(') +
    'function cycle() {\n' + block('if (event.shiftKey && event.key === "Tab")', 'if (event.key === "Escape")') + '}', context);
  for (const start of ['plan', 'yolo', 'bypassPermissions']) {
    context.applyPermission(start);
    assert.notEqual(context.saved, 'bypassPermissions');
    for (const expected of ['default', 'acceptEdits', 'auto', 'default']) {
      context.cycle();
      assert.equal(context.currentPermission(), expected);
      assert.equal(context.saved, expected);
    }
  }
});
