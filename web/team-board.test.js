// SPDX-License-Identifier: GPL-3.0-or-later
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function element(tag) {
  const listeners = {};
  return { tag, style: {}, dataset: {}, children: [], listeners,
    classList: { add() {}, remove() {} },
    append(...nodes) { this.children.push(...nodes); },
    addEventListener(name, callback) { listeners[name] = callback; } };
}

test('team board task actions follow status and retry limits', async () => {
  const source = fs.readFileSync(__dirname + '/app.js', 'utf8');
  const start = source.indexOf('async function teamBoardPanel(team) {');
  const end = source.indexOf('function agentActivityPanel', start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const script = [
    'async function api(path, options = {}) {',
    '  calls.push([path, options]);',
    "  if (path.endsWith('/board')) return { columns: [{ id: 'doing', name: 'Doing' }], tasks: [",
    "    { id: 'running', title: 'Running', status: 'in_progress', column_id: 'doing', attempt: 1, max_attempts: 3 },",
    "    { id: 'failed', title: 'Failed', status: 'failed', column_id: 'doing', attempt: 1, max_attempts: 3 },",
    "    { id: 'exhausted', title: 'Exhausted', status: 'failed', column_id: 'doing', attempt: 3, max_attempts: 3 },",
    "    { id: 'done', title: 'Done', status: 'done', column_id: 'doing', attempt: 1, max_attempts: 3 },",
        "    { id: 'interrupted', title: 'Interrupted', status: 'interrupted', column_id: 'doing', attempt: 1, max_attempts: 3 },",
        "    { id: 'cancelled', title: 'Cancelled', status: 'cancelled', column_id: 'doing', attempt: 1, max_attempts: 3 },",
    '  ] };',
    '  return {};',
    '}',
    'async function refreshWorkPanels() { calls.push(["refresh"]); }',
    source.slice(start, end),
    "teamBoardPanel({ id: 'team_a', name: 'Research' });",
  ].join('\n');
  const context = vm.createContext({ calls, element, encodeURIComponent, confirm: () => true,
    document: { createElement: element }, window: { confirm: () => true } });
  const section = await vm.runInContext(script, context);
  const cards = section.children[1].children[0].children.slice(1);
  const buttonsFor = card => card.children[2].children;
  assert.deepEqual(buttonsFor(cards[0]).map(button => button.textContent), ['取消']);
  assert.deepEqual(buttonsFor(cards[1]).map(button => button.textContent), ['重试']);
  assert.deepEqual(buttonsFor(cards[2]).map(button => button.textContent), []);
  assert.deepEqual(buttonsFor(cards[3]).map(button => button.textContent), []);
  assert.deepEqual(buttonsFor(cards[4]).map(button => button.textContent), ['取消', '重试']);
  assert.deepEqual(buttonsFor(cards[5]).map(button => button.textContent), ['重试']);
  await buttonsFor(cards[1])[0].listeners.click({ stopPropagation() {} });
  assert.deepEqual(calls.filter(([path]) => path.includes('/tasks/')).map(([path, options]) => [path, options.method, options.body]), [
    ['/api/teams/team_a/tasks/failed/retry', 'POST', '{}'],
  ]);
  await buttonsFor(cards[4])[0].listeners.click({ stopPropagation() {} });
  await buttonsFor(cards[4])[1].listeners.click({ stopPropagation() {} });
  await buttonsFor(cards[5])[0].listeners.click({ stopPropagation() {} });
  assert.deepEqual(calls.filter(([path]) => path.includes('/tasks/')).map(([path, options]) => [path, options.method, options.body]), [
    ['/api/teams/team_a/tasks/failed/retry', 'POST', '{}'],
    ['/api/teams/team_a/tasks/interrupted/cancel', 'POST', '{}'],
    ['/api/teams/team_a/tasks/interrupted/retry', 'POST', '{}'],
    ['/api/teams/team_a/tasks/cancelled/retry', 'POST', '{}'],
  ]);
});
