// SPDX-License-Identifier: GPL-3.0-or-later
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync('web/app.js', 'utf8');

function element(tag = 'div') {
  const node = {
    tag, children: [], dataset: {}, listeners: {}, hidden: false, disabled: false,
    className: '', textContent: '', value: '', title: '', href: '', type: '',
    focused: false,
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(name, value) { this[name] = String(value); },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    focus() { this.focused = true; },
    querySelectorAll(selector) {
      if (selector === 'button') return walk(this).filter(item => item.tag === 'button' && item !== this);
      if (selector === '.ba-subagent__notice') return walk(this).filter(item => item.className === selector);
      if (selector === '.ba-subagent__actions') return walk(this).filter(item => item.className === selector);
      return [];
    },
  };
  return node;
}

function loadApi(h, fetched) {
  const begin = source.indexOf('async function api(');
  const end = source.indexOf('\nfunction parseHash', begin);
  assert.ok(begin >= 0 && end > begin, 'API client source exists');
  h.context.fetch = path => fetched(path);
  h.context.localStorage = { getItem: () => '' };
  vm.runInContext(source.slice(begin, end), h.context);
}

function walk(node) {
  return [node, ...node.children.flatMap(child => child?.children ? walk(child) : [])];
}

function harness() {
  const state = {
    sessionId: 'ses_parent', agents: new Map(), agentsSessionId: null, agentsEpoch: 0,
    agentAnnouncement: '', agentActions: new Map(), eventCursor: 0,
  };
  const controls = {
    '#agents-count': element('span'), '#agents-capacity': element('span'),
    '#page-loading': element('blora-spinner'),
  };
  const subagents = element('section');
  const agentsList = element('div');
  const agentsLive = element('p');
  const document = {
    createElement: element,
    createTextNode: text => ({ tag: '#text', textContent: text }),
    querySelector: selector => selector === '#subagents' ? subagents
      : selector === '#agents-list' ? agentsList
      : selector === '#agents-live' ? agentsLive
      : controls[selector] || null,
  };
  const requests = [];
  const dialogs = [];
  const dialog = { open: (name, options) => {
    const win = { body: element('div'), closed: false, close(closed = true) { this.closed = closed; }, name, options };
    dialogs.push(win);
    return win;
  } };
  const window = {
    BloraDialogs: dialog,
    BloraWorkbench: { confirm: async () => true },
    confirm: () => true,
  };
  const context = vm.createContext({
    state, document, window, console, subagents, agentsList, agentsLive,
    stored: (key, fallback = '') => context.localStorage.getItem(key) || fallback,
    api: async (url, options = {}) => {
      requests.push({ url, body: options.body ? JSON.parse(options.body) : undefined, method: options.method });
      return {};
    },
    enhance() {},
    location: { hash: '' },
  });
  const begin = source.indexOf('const TERMINAL_AGENT_STATES');
  const end = source.indexOf('\nfunction listOrEmpty', begin);
  assert.ok(begin >= 0 && end > begin, 'agent reducer source exists');
  vm.runInContext(source.slice(begin, end), context);
  return { context, state, controls, subagents, agentsList, agentsLive, requests, window, dialogs };
}

function cardFor(h, agentId) {
  return h.agentsList.children.find(card => card.dataset.agentId === agentId);
}

function buttonNamed(node, label) {
  return walk(node).find(item => item.tag === 'button' && item.textContent === label);
}

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
}

test('agent snapshots cover empty, running and terminal states without terminal rollback', () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', []);
  assert.equal(h.subagents.hidden, true);
  assert.equal(h.state.agents.size, 0);

  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'review', status: 'running', child_session_id: 'ses_child' }]);
  assert.equal(h.state.agents.get('agt_1').status, 'running');
  assert.equal(h.subagents.hidden, false);

  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'review', status: 'completed', summary: 'done', child_session_id: 'ses_child' }]);
  h.context.applySubagentEvent({ sequence: 9, type: 'subagent.spawned', payload: { agent_id: 'agt_1', role: 'review' } });
  h.context.applySubagentEvent({ sequence: 10, type: 'subagent.message', payload: { agent_id: 'agt_1', text: 'late progress' } });
  assert.equal(h.state.agents.get('agt_1').status, 'completed');
  assert.equal(h.state.agents.get('agt_1').progress, '');
});

test('duplicate and late canonical events are ignored after the cursor advances', () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'code', status: 'running' }]);
  h.context.applySubagentEvent({ sequence: 4, type: 'subagent.message', payload: { agent_id: 'agt_1', text: 'first' } });
  h.context.applySubagentEvent({ sequence: 4, type: 'subagent.message', payload: { agent_id: 'agt_1', text: 'duplicate' } });
  h.context.applySubagentEvent({ sequence: 3, type: 'subagent.failed', payload: { agent_id: 'agt_1', error: 'cancelled' } });
  assert.equal(h.state.eventCursor, 4);
  assert.equal(h.state.agents.get('agt_1').progress, 'first');
  assert.equal(h.state.agents.get('agt_1').status, 'running');
});

test('steer, cancel and resume actions use scoped agent API shapes and block duplicates', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'code', status: 'running' }]);
  await h.context.runAgentAction('agt_1', 'steer', () => h.context.api('/api/agents/agt_1/steer', {
    method: 'POST', body: JSON.stringify({ message: 'check path' }),
  }));
  await h.context.runAgentAction('agt_1', 'resume', () => h.context.api('/api/agents/agt_1/resume', {
    method: 'POST', body: JSON.stringify({ prompt: 'continue' }),
  }));
  h.context.api = async (url, options = {}) => {
    h.requests.push({ url, body: options.body ? JSON.parse(options.body) : undefined, method: options.method });
    return { agent_id: 'agt_1', outcome: { status: 'requested', cancel_requested: true } };
  };
  await h.context.requestAgentCancel(h.state.agents.get('agt_1'));
  assert.deepEqual(h.requests[0], {
    url: '/api/agents/agt_1/steer', method: 'POST', body: { message: 'check path' },
  });
  assert.deepEqual(h.requests[1], {
    url: '/api/agents/agt_1/resume', method: 'POST', body: { prompt: 'continue' },
  });
  assert.deepEqual(h.requests[2], {
    url: '/api/agents/agt_1/cancel', method: 'POST', body: {},
  });
  assert.equal(h.state.agents.get('agt_1').status, 'running');
  assert.equal(h.state.agents.get('agt_1').cancel_requested, true);
});

test('cancel request remains distinct from the canonical terminal state', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'review', status: 'running' }]);
  h.context.api = async () => ({ agent_id: 'agt_1', outcome: { status: 'already_requested', cancel_requested: true } });
  await h.context.requestAgentCancel(h.state.agents.get('agt_1'));
  assert.equal(h.state.agents.get('agt_1').status, 'running');
  assert.equal(h.state.agents.get('agt_1').cancel_requested, true);

  h.context.applySubagentEvent({ sequence: 11, type: 'subagent.failed', payload: { agent_id: 'agt_1', error: 'cancelled' } });
  assert.equal(h.state.agents.get('agt_1').status, 'cancelled');
  assert.equal(h.state.agents.get('agt_1').cancel_requested, false);
});

test('a resumed attempt clears terminal state and rejects stale snapshots', () => {
  const h = harness();
  const completed = { id: 'agt_1', role: 'review', status: 'completed', summary: 'old result' };
  h.context.reconcileAgentSnapshot('ses_parent', [completed], { sequence: 10 });
  h.state.eventCursor = 10;
  h.context.applySubagentEvent({ sequence: 11, type: 'subagent.resumed', payload: { agent_id: 'agt_1' } });
  h.context.reconcileAgentSnapshot('ses_parent', [completed], { sequence: 10 });
  h.context.reconcileAgentSnapshot('ses_parent', [], { sequence: 9 });
  assert.equal(h.state.agents.get('agt_1').status, 'running');
  assert.equal(h.state.agents.get('agt_1').summary, null);
  h.context.applySubagentEvent({ sequence: 12, type: 'subagent.completed', payload: { agent_id: 'agt_1', summary: 'new result', turns: 2 } });
  assert.equal(h.state.agents.get('agt_1').summary, 'new result');
  assert.equal(h.state.agents.get('agt_1').turns, 2);
  h.context.reconcileAgentSnapshot('ses_parent', [{ ...completed, status: 'running', summary: null }], { sequence: 13 });
  assert.equal(h.state.agents.get('agt_1').status, 'running');
});

test('long summaries are rendered as text inside a disclosure', () => {
  const h = harness();
  const text = `<img src=x onerror=alert(1)> ${'长摘要'.repeat(200)}`;
  const summary = h.context.agentSummaryNode({ summary: text });
  assert.equal(summary.tag, 'details');
  assert.ok(summary.children.some(child => child.tag === 'p' && child.textContent === text));
  assert.equal(Object.hasOwn(summary, 'innerHTML'), false);
});

test('duration prefers the server metric in the card metadata', () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{
    id: 'agt_metrics', role: 'code', status: 'completed', duration_ms: 125000,
    input_tokens: 120, output_tokens: 30, turns: 4, created_at: '2020-01-01T00:00:00Z',
  }]);
  assert.equal(h.context.agentDurationText(h.state.agents.get('agt_metrics')), '2分5秒');
  assert.equal(h.state.agents.get('agt_metrics').input_tokens, 120);
  assert.equal(h.state.agents.get('agt_metrics').output_tokens, 30);
  assert.equal(h.state.agents.get('agt_metrics').turns, 4);
});

test('event stream reconnect uses the last snapshot or event cursor', () => {
  const h = harness();
  const streams = [];
  h.state.eventCursor = 17;
  h.context.EventSource = function EventSource(url) {
    this.url = url;
    this.close = () => { this.closed = true; };
    streams.push(this);
  };
  h.context.state.selectionVersion = 2;
  h.context.showAlert = () => {};
  h.context.handleSessionEvent = async () => {};
  const begin = source.indexOf('function connectSessionEvents');
  const end = source.indexOf('\nfunction scheduleSessionReconnect', begin);
  vm.runInContext(source.slice(begin, end), h.context);
  h.context.connectSessionEvents('ses_parent', 2);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, '/api/sessions/ses_parent/events?after=17');
});

test('stale reconnect snapshots keep terminal agent state and the newer cursor', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{
    id: 'agt_1', role: 'review', status: 'completed', summary: 'durable result',
  }], { sequence: 17 });
  h.state.eventCursor = 17;
  h.state.selectionVersion = 2;
  h.state.session = { id: 'ses_parent', last_sequence: 17 };
  h.context.setTimeout = fn => { fn(); return 1; };
  h.context.clearTimeout = () => {};
  h.context.api = async () => ({ id: 'ses_parent', last_sequence: 12, subagents: [], transcript: [] });
  const streams = [];
  h.context.EventSource = function EventSource(url) {
    this.url = url;
    this.close = () => {};
    streams.push(this);
  };
  h.context.renderSessionSnapshot = () => { throw new Error('stale snapshots must not render'); };
  const begin = source.indexOf('function connectSessionEvents');
  const end = source.indexOf('\n// Apply one live event', begin);
  vm.runInContext(source.slice(begin, end), h.context);
  h.context.scheduleSessionReconnect('ses_parent', 2);
  await settle();
  assert.equal(h.state.eventCursor, 17);
  assert.equal(h.state.agents.get('agt_1').status, 'completed');
  assert.equal(streams.at(-1).url, '/api/sessions/ses_parent/events?after=17');
});

test('pending steer requests block concurrent submits and expose disabled controls', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'review', status: 'running' }]);
  const response = deferred();
  let calls = 0;
  h.context.api = async () => { calls += 1; return response.promise; };

  buttonNamed(cardFor(h, 'agt_1'), '插话').listeners.click();
  const form = h.dialogs[0].body.children[0];
  const input = form.children.find(child => child.tag === 'label').children[0];
  input.value = 'check the failing test';
  const submit = buttonNamed(form, '发送');
  const first = form.listeners.submit({ preventDefault() {} });
  const second = form.listeners.submit({ preventDefault() {} });

  assert.equal(calls, 1);
  assert.equal(submit.disabled, true);
  const steer = buttonNamed(cardFor(h, 'agt_1'), '插话');
  assert.equal(steer.disabled, true, 'other control surfaces show the request as busy');

  response.resolve({ queued: true });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  await settle();
  assert.equal(buttonNamed(cardFor(h, 'agt_1'), '插话').disabled, false);
});

test('control request loading state is visible and cleared on success and failure', async () => {
  const h = harness();
  const fetches = [];
  loadApi(h, () => {
    const fetched = deferred();
    fetches.push(fetched);
    return fetched.promise;
  });
  const loading = h.controls['#page-loading'];

  const request = h.context.api('/api/agents/agt_1/steer', { method: 'POST', body: '{}' });
  assert.equal(loading.hidden, false);
  fetches[0].resolve({ ok: true, status: 200, json: async () => ({ queued: true }) });
  assert.deepEqual(await request, { queued: true });
  assert.equal(loading.hidden, true);

  const failure = h.context.api('/api/agents/agt_1/cancel', { method: 'POST', body: '{}' });
  assert.equal(loading.hidden, false);
  fetches[1].resolve({ ok: false, status: 403, text: async () => 'forbidden' });
  await assert.rejects(failure, error => error.status === 403 && error.message === 'forbidden');
  assert.equal(loading.hidden, true);
});

test('concurrent cancel requests share one pending action and disable card controls', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'code', status: 'running' }]);
  const response = deferred();
  let calls = 0;
  h.context.api = async () => { calls += 1; return response.promise; };
  const item = h.state.agents.get('agt_1');

  const first = h.context.requestAgentCancel(item);
  const second = h.context.requestAgentCancel(item);
  await settle();
  assert.equal(calls, 1);
  const card = cardFor(h, 'agt_1');
  assert.equal(buttonNamed(card, '插话').disabled, true, 'steer is disabled while cancel is pending');
  const cancel = walk(card).find(node => node.tag === 'button'
    && (node.textContent === '取消' || node.textContent === '取消请求已发出'));
  assert.equal(cancel.disabled, true, 'cancel control reflects the shared pending action');

  response.resolve({ outcome: { status: 'requested', cancel_requested: true } });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test('failed steer shows a retryable danger notice without a concurrent retry', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'review', status: 'running' }]);
  const retry = deferred();
  let calls = 0;
  h.context.api = async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('forbidden'), { status: 403 });
    return retry.promise;
  };
  buttonNamed(cardFor(h, 'agt_1'), '插话').listeners.click();
  const form = h.dialogs[0].body.children[0];
  const input = form.children.find(child => child.tag === 'label').children[0];
  input.value = 'retry this steer';
  const submit = buttonNamed(form, '发送');
  await form.listeners.submit({ preventDefault() {} });
  let card = cardFor(h, 'agt_1');
  const notice = walk(card).find(node => node.className === 'ba-subagent__notice');
  assert.equal(notice.dataset.variant, 'danger');
  assert.match(notice.textContent, /操作失败.*forbidden/);
  const retryButton = buttonNamed(card, '重试');
  assert.ok(retryButton);
  assert.equal(submit.disabled, false, 'the failed dialog can be submitted again');
  assert.equal(buttonNamed(card, '插话').disabled, false);

  const retryPending = retryButton.listeners.click();
  await settle();
  assert.equal(calls, 2, 'a retry uses the existing duplicate guard while pending');
  card = cardFor(h, 'agt_1');
  const cancelButton = walk(card).find(node => node.tag === 'button' && (node.textContent === '取消' || node.textContent === '取消请求已发出'));
  assert.equal(cancelButton.disabled, true);

  retry.resolve({ outcome: { status: 'requested', cancel_requested: true } });
  await retryPending;
  await settle();
  assert.equal(walk(cardFor(h, 'agt_1')).some(node => node.className === 'ba-subagent__notice' && node.dataset.variant === 'danger'), false);
});

test('agent snapshot replacement hides stale child summaries and controls', () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{
    id: 'agt_private', role: 'review', status: 'completed', summary: 'private result', child_session_id: 'ses_child',
  }]);
  assert.equal(buttonNamed(cardFor(h, 'agt_private'), '打开子会话').disabled, false);

  h.context.reconcileAgentSnapshot('ses_parent', []);
  assert.equal(h.subagents.hidden, true);
  assert.equal(h.agentsList.children.length, 0);
  assert.equal(h.state.agents.size, 0);
});

test('keyboard-focusable agent controls preserve their semantic roles and labels', () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [{ id: 'agt_1', role: 'code', status: 'completed', child_session_id: 'ses_child' }]);
  const card = cardFor(h, 'agt_1');
  assert.equal(card.role, 'listitem');
  const open = buttonNamed(card, '打开子会话');
  const resume = buttonNamed(card, '恢复');
  assert.equal(open.type, 'button');
  assert.equal(open['aria-label'], '打开子会话');
  assert.equal(resume.type, 'button');
  assert.equal(resume['aria-label'], '恢复');
  assert.equal(open.disabled, false);
  assert.equal(resume.disabled, false);
  const form = h.context.document.createElement('form');
  const input = h.context.document.createElement('textarea');
  form.append(input);
  input.focus();
  assert.equal(input.focused, true);
});

test('authorization failures leave agent state unchanged and expose only retryable notices', async () => {
  const h = harness();
  h.context.reconcileAgentSnapshot('ses_parent', [
    { id: 'agt_steer', role: 'review', status: 'running', progress: 'still running' },
    { id: 'agt_cancel', role: 'code', status: 'running', child_session_id: 'ses_child' },
    { id: 'agt_resume', role: 'tester', status: 'completed', summary: 'finished' },
  ]);
  const snapshot = () => Object.fromEntries([...h.state.agents].map(([id, item]) => [id, { ...item }]));
  const before = JSON.stringify(snapshot());
  const failures = [
    { agentId: 'agt_steer', action: 'steer', status: 401, message: 'token expired' },
    { agentId: 'agt_cancel', action: 'cancel', status: 403, message: 'forbidden' },
    { agentId: 'agt_resume', action: 'resume', status: 403, message: 'not your session' },
  ];

  for (const failure of failures) {
    h.controls['#page-loading'].hidden = true;
    await assert.rejects(
      h.context.runAgentAction(failure.agentId, failure.action, async () => {
        h.controls['#page-loading'].hidden = false;
        try {
          throw Object.assign(new Error(failure.message), { status: failure.status });
        } finally {
          h.controls['#page-loading'].hidden = true;
        }
      }),
      error => error.status === failure.status && error.message === failure.message,
    );
    assert.equal(JSON.stringify(snapshot()), before, `${failure.action} failure preserves the canonical snapshot`);
    assert.equal(h.controls['#page-loading'].hidden, true, `${failure.action} failure clears loading`);
  }

  for (const failure of failures) {
    const card = cardFor(h, failure.agentId);
    const notice = walk(card).find(node => node.className === 'ba-subagent__notice');
    assert.equal(notice.dataset.variant, 'danger');
    assert.match(notice.textContent, new RegExp(`操作失败.*${failure.message}`));
    assert.ok(buttonNamed(card, '重试'));
  }
  assert.equal(cardFor(h, 'agt_cancel').children.some(node => node.className === 'ba-subagent__notice'), true);
  assert.equal(h.state.agents.get('agt_cancel').cancel_requested, false);
  assert.equal(h.state.agents.get('agt_steer').progress, 'still running');
});
