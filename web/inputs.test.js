// SPDX-License-Identifier: GPL-3.0-or-later
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const source = require('node:fs').readFileSync(`${__dirname}/app.js`, 'utf8');
function block(start, end) {
  const offset = source.indexOf(start);
  assert.ok(offset >= 0 && source.indexOf(end, offset) > offset);
  return source.slice(offset, source.indexOf(end, offset));
}
function node(id) {
  return { id, value: '', style: {}, dataset: {}, children: [], hidden: true,
    focus() {}, setAttribute() {}, append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; }, addEventListener(name, fn) { this[name] = fn; } };
}
function harness() {
  const nodes = {};
  const get = key => nodes[key] ||= node(key.slice(1));
  const requests = [];
  const state = { sessionId: 'A', running: true, history: [], view: 'session', pendingAttachments: [] };
  const box = get('#prompt');
  const context = vm.createContext({ state, prompt: box, crypto: webcrypto,
    document: { createElement: node, querySelector: get, addEventListener() {} },
    window: { confirm: () => true, BloraDialogs: { open: () => ({ body: get('#editor'), close() {} }) } },
    fieldInput: get, setInterval(fn) { context.poll = fn; }, currentPermission: () => 'default',
    readFileBase64: async () => 'abc', hideSlash() {}, hideMentions() {}, renderPendingAttachments() {},
    applySubagentEvent: () => false, resetStreamingState() {}, appendBubble(...args) { context.bubble = args; },
    hideAlert() {}, showAlert(message) { context.error = message; }, currentRunMode: () => 'code',
    stored: () => '', isChecked: () => false, setWorkOrb() {}, selectSession() {},
    async api(url, options = {}) {
      if (!options.method) return context.read ? context.read(url) : { inputs: [], paused: false };
      const req = { url, method: options.method, body: options.body && JSON.parse(options.body) };
      requests.push(req);
      if (url.endsWith('/attachments')) return { path: 'file', name: req.body.name };
      return context.respond?.(req);
    },
  });
  vm.runInContext(block('const inputQueueHost =', 'let workOrbHandle') +
    block('function agentButton(', 'function renderAgentPanel(') +
    block('const promptBox =', 'function currentPermission(') +
    block('function setRunning(', 'function renderSubagents(') +
    block('async function handleSessionEvent(', 'function renderSessionSnapshot(') +
    block('document.querySelector("#chat-stop").onclick', 'document.querySelector("#session-details").addEventListener') +
    block('document.querySelector("#cancel-run").addEventListener', 'document.querySelector("#fork").addEventListener') +
    block('function paintComposer(', 'function paintStudio('), context);
  const submit = (submitter = get('#send')) => get('#composer').submit({ submitter, preventDefault() {} });
  get('#composer').requestSubmit = button => { context.sent = submit(button); };
  async function enter(event = {}) {
    context.sent = null;
    box.keydown({ key: 'Enter', preventDefault() {}, ...event });
    await context.sent;
  }
  return { get, state, requests, context, box, submit, enter };
}

test('Enter steers; Alt+Enter and the touch button queue; idle keeps the original run path', async () => {
  const { context, get, box, requests, enter, submit } = harness();
  context.setRunning(true);
  assert.equal(get('#chat-stop').hidden, false);
  assert.equal(get('#follow-up').hidden, false);
  box.value = 'now';
  await enter({ isComposing: true });
  await enter({ shiftKey: true });
  assert.equal(requests.length, 0);
  await enter();
  box.value = 'next';
  await enter({ altKey: true });
  box.value = 'touch';
  await submit(get('#follow-up'));
  assert.deepEqual(requests.map(req => req.body.mode), ['steer', 'follow_up', 'follow_up']);
  assert.equal(new Set(requests.map(req => req.body.client_message_id)).size, 3);
  context.setRunning(false);
  assert.ok(get('#chat-stop').hidden && get('#follow-up').hidden);
  box.value = 'idle';
  await enter({ altKey: true });
  assert.equal(requests[3].url, '/api/sessions/A/run');
  assert.equal(requests[3].body.prompt, 'idle');
  assert.equal(requests[3].body.confirmed, false);
});

test('failed input retains draft and uploaded attachments; retries reuse the idempotency key', async () => {
  const { context, box, state, requests, submit } = harness();
  state.pendingAttachments.push({ type: 'image/png', name: 'a.png' });
  box.value = 'look';
  context.respond = () => { throw new Error('offline'); };
  await submit();
  assert.equal(context.error, 'offline');
  assert.equal(box.value, 'look');
  assert.equal(state.pendingAttachments.length, 1);
  context.respond = null;
  context.setRunning(false);
  await submit();
  assert.equal(requests.length, 3);
  assert.equal(requests[1].url, '/api/sessions/A/inputs');
  assert.deepEqual(requests[1].body, requests[2].body);
  assert.deepEqual(requests[2].body.attachments, [{ path: 'file', name: 'a.png' }]);
  assert.equal(box.value, '');
  assert.equal(state.pendingAttachments.length, 0);
});

test('in-flight input cannot be submitted twice or erase a newer draft or another session', async () => {
  const { context, box, state, requests, submit } = harness();
  let resolve;
  context.respond = () => new Promise(done => { resolve = done; });
  box.value = 'one';
  const posting = submit();
  await submit();
  box.value = 'two';
  state.inputQueue.select('A', 'B'); state.sessionId = 'B';
  box.value = 'three';
  resolve(); await posting;
  assert.equal(box.value, 'three');
  state.inputQueue.select('B', 'A'); state.sessionId = 'A';
  assert.equal(box.value, 'two');
  assert.equal(requests.length, 1);
});

test('last read wins and queue actions target pending items, not claimed items', async () => {
  const { state, context, get, requests } = harness();
  let resolve;
  context.read = () => new Promise(done => { resolve = done; });
  const old = state.inputQueue.refresh();
  context.read = () => ({ paused: true, inputs: [
    { id: 5, text: 'later', status: 'pending', mode: 'follow_up', attachments: [{ name: 'a.jpg' }] },
    { id: 6, text: 'now', status: 'claimed', mode: 'steer' },
  ] });
  await state.inputQueue.refresh();
  resolve({ inputs: [] }); await old;
  const queue = get('#input-queue');
  assert.equal(queue.hidden, false);
  assert.match(queue.children[1].children[0].textContent, /a.jpg/);
  assert.equal(queue.children[2].children.length, 1);
  const action = name => queue.children.flatMap(row => row.children).find(el => el.textContent === name).click();
  action('编辑');
  get('#editor').children[0].value = 'edited';
  await get('#editor').children[1].click();
  await action('提升为引导'); await action('撤回'); await action('清空'); await action('恢复发送');
  assert.deepEqual(requests.map(req => `${req.method} ${req.url.split('/inputs/')[1]}`),
    ['PATCH 5', 'POST 5/promote', 'DELETE 5', 'POST clear', 'POST resume']);
  assert.deepEqual(requests[0].body, { text: 'edited' });
  context.read = () => ({ inputs: [], paused: false });
  context.poll(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.hidden, true);
});

test('bypass requires explicit confirmation before a queue submission', async () => {
  const { box, context, submit, requests } = harness();
  context.currentPermission = () => 'bypassPermissions';
  context.window.confirm = () => false;
  box.value = 'check'; await submit();
  assert.equal(requests.length, 0);
  assert.equal(box.value, 'check');
  context.window.confirm = () => true;
  await submit();
  assert.equal(requests[0].body.confirmed, true);
});

test('stop requests cancellation; user.input refreshes the queue and renders attachments', async () => {
  const { get, requests, context } = harness();
  context.read = () => ({ paused: true, inputs: [] });
  await get('#chat-stop').onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests[0].url, '/api/sessions/A/cancel');
  assert.equal(requests[0].method, 'POST');
  assert.match(get('#input-queue').children[0].children[0].textContent, /暂停/);
  const attachments = [{ name: 'sent.jpg' }];
  context.read = () => ({ paused: false, inputs: [] });
  await context.handleSessionEvent('A', { type: 'user.input', sequence: 3, payload: { text: 'sent', attachments } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(context.bubble, ['user', 'sent', attachments]);
  assert.ok(get('#input-queue').hidden);
});

test('queue command validates ids and preserves whitespace in edits', async () => {
  const { context, requests } = harness();
  for (const args of ['cancel -1', 'edit 2', 'promote 2 3', 'clear 1']) {
    await context.queueCommand('A', args);
    assert.match(context.error, /queue/);
  }
  await context.queueCommand('A', 'edit 12 keep  spaces');
  assert.deepEqual(requests, [{ method: 'PATCH', url: '/api/sessions/A/inputs/12', body: { text: 'keep  spaces' } }]);
});
