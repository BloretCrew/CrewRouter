// SPDX-License-Identifier: GPL-3.0-or-later
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const tick = () => new Promise(resolve => setImmediate(resolve));

function element(tag) {
  return {
    tag, style: {}, dataset: {}, children: [],
    set innerHTML(_) { this.children = []; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(event, fn) { this[event] = fn; },
    querySelectorAll(selector) { return selector === 'button' ? this.children.flatMap(node => [node, ...(node.querySelectorAll?.('button') || [])]).filter(node => node.tag === 'button') : []; }, setAttribute() {},
  };
}

test('workspace revision, session-scoped output and canonical side messages', async () => {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element(id));
    return nodes.get(id);
  };
  const calls = [];
  let main = 'ses_main';
  const window = { addEventListener() {}, BloraWeb: {
    currentSessionId: () => main,
    getState: () => ({ session: { id: main, workspace_path: '/project' } }),
    async api(path, options) {
      calls.push([path, options.body && JSON.parse(options.body)]);
      if (path.includes('/workspace/directory')) return { entries: [{ name: 'a.txt', directory: false }] };
      if (path.includes('editable=true')) return { contents: 'first', revision: 'r1' };
      if (path === '/api/workspace/file') return { written: true, revision: 'r2' };
      if (path.endsWith('/processes')) return { processes: [{ id: 'proc_x', command: 'job' }] };
      if (path.endsWith('/output')) return { output: 'result' };
      if (path === '/api/sessions') return { id: 'ses_side' };
      if (path.endsWith('/runs')) return { status: 'accepted' };
      if (path.endsWith('/runs/request')) return { status: 'succeeded' };
      if (path.endsWith('/agents')) return { agents: [{ id: 'agt_worker', role: 'worker', status: 'running' }] };
      if (path.includes('/messages?limit=20')) return { messages: [{ id: 4, status: 'delivered', message_kind: 'task', text: '<script>private task</script>' }] };
      if (path.includes('/events/history')) return { events: ['user.input', 'assistant.delta', 'assistant.message.completed'].map((type, i) => ({ type, sequence: i + 1, payload: { text: ['hi', 'he', 'hello'][i] } })) };
      throw new Error(path);
    },
  } };
  vm.runInNewContext(fs.readFileSync(`${__dirname}/right-panel.js`, 'utf8'), {
    window, document: { getElementById: get, createElement: element }, URLSearchParams, crypto: { randomUUID: () => 'request' },
  });
  const panel = window.BloraRightPanel;
  panel.openFile('a.txt');
  await tick();
  const files = get('rp-pane-files');
  const editor = files.children.at(-1);
  assert.equal(editor.value, 'first');
  editor.value = 'second';
  editor.input();
  await files.children.at(-2).children[1].click();
  assert.deepEqual(calls.at(-1)[1], { session: main, path: 'a.txt', contents: 'second', expected_revision: 'r1' });
  panel.open('terminal');
  await tick();
  assert.equal(calls.at(-1)[0], '/api/sessions/ses_main/processes/proc_x/output');
  panel.open('chat');
  const chat = get('rp-pane-chat');
  const form = chat.children.at(-1);
  form.children[0].value = 'hi';
  form.submit({ preventDefault() {} });
  await tick();
  assert.equal(calls.find(([url]) => url === '/api/sessions')[1].workspace, '/project');
  assert.deepEqual(chat.children[1].children.map(n => n.textContent), ['你: hi', 'Blora: hello']);
  main = 'ses_other';
  panel.refresh();
  assert.equal(chat.children[1].children.length, 1);
});

test('agent inbox is owner-scoped, marks delivered messages read and renders bodies as text', async () => {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element(id));
    return nodes.get(id);
  };
  const calls = [];
  const window = { addEventListener() {}, BloraWeb: {
    currentSessionId: () => 'ses_owner',
    getState: () => ({ session: { id: 'ses_owner', workspace_path: '/project' } }),
    async api(path, options = {}) {
      calls.push([path, options.body && JSON.parse(options.body)]);
      if (path.endsWith('/agents')) return { agents: [{ id: 'agt_worker', role: 'worker', status: 'running' }] };
      if (path.includes('/messages?limit=20')) return { messages: [{ id: 4, status: 'delivered', message_kind: 'task', text: '<script>private task</script>' }] };
      return {};
    },
  } };
  vm.runInNewContext(fs.readFileSync(`${__dirname}/right-panel.js`, 'utf8'), {
    window, document: { readyState: 'complete', getElementById: get, createElement: element },
    URLSearchParams, crypto: { randomUUID: () => 'request' },
  });
  window.BloraRightPanel.open('agents');
  await tick();
  assert.ok(calls.some(([path]) => path === '/api/sessions/ses_owner/agents'));
  const agentPane = get('rp-pane-agents');
  const buttons = agentPane.querySelectorAll('button');
  const messageButton = buttons.find(button => button.textContent === '消息');
  assert.ok(messageButton);
  await messageButton.click();
  assert.ok(calls.some(([path]) => path === '/api/agents/agt_worker/messages?limit=20'));
  const serialized = JSON.stringify(agentPane.children);
  assert.ok(serialized.includes('<script>private task</script>'));
  const source = fs.readFileSync(`${__dirname}/right-panel.js`, 'utf8');
  assert.match(source, /body.textContent = message.text/);
  assert.doesNotMatch(source, /body.innerHTML = message.text/);
});
