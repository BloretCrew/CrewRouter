'use strict';

// Run both production scripts together with a small DOM and real streaming
// Response objects. No browser dependency is needed for the UI contract suite.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.resolve(__dirname, '../../public', file), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = new Map();
function element() {
  return {
    hidden: false, children: [], dataset: {}, style: { setProperty() {} }, value: '',
    classList: { contains: name => name === 'active', toggle() {} },
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') this.textContent = String(this.textContent || '') + node;
        else { node.parentElement = this; this.children.push(node); }
      }
    },
    replaceChildren() { this.children = []; this.textContent = ''; },
    querySelector(selector) {
      for (const node of this.children) {
        if (selector.startsWith('.') && String(node?.className || '').split(/\s+/).includes(selector.slice(1))) return node;
        if (selector === '[data-fluent-icon]' && (node?.dataset?.fluentIcon || node?.getAttribute?.('data-fluent-icon'))) return node;
        const nested = node?.querySelector?.(selector);
        if (nested) return nested;
      }
      return null;
    },
    remove() {
      const parent = this.parentElement;
      if (parent) parent.children = parent.children.filter(node => node !== this);
      this.removed = true;
    },
    setAttribute(name, value) { this[name] = value; }, focus() {},
    get textContent() { return this._textContent ?? ''; },
    set textContent(value) { this._textContent = value == null ? '' : String(value); },
    get innerHTML() { return this._innerHTML ?? ''; },
    set innerHTML(value) { this._innerHTML = value == null ? '' : String(value); },
    get lastElementChild() { return this.children.at(-1); },
  };
}
for (const [, id, attrs] of read('pages/console.html').matchAll(/id="(baRp\w+|baRight\w+|bloraAgentPage)"([^>]*)>/g)) {
  nodes.set(id, { ...element(), hidden: attrs.includes('hidden') });
}
const get = id => nodes.get(id);
const rp = id => get(`baRp${id}`);
get('baRightPanel').parentElement = { ...element(), clientWidth: 1500 };
const calls = [];
const streams = [];
const timers = new Map();
const later = (fn, ms) => { timers.set(fn, ms); return fn; };
const clear = fn => timers.delete(fn);
const storage = new Map();
let conflict = true, restored = false, delayed;
async function fetch(url, options) {
  const uri = url.replace(/^\/api\/connectors/, '');
  const body = options.body && JSON.parse(options.body);
  calls.push({ uri, body, options });
  if (uri.includes('/events?')) {
    return new Response(new ReadableStream({ start(controller) { streams.push({ controller, signal: options.signal, uri }); } }));
  }
  if (uri.endsWith('/files?path=')) return Response.json({ entries: [{ name: 'a & b.txt', directory: false }, { name: 'src', directory: true }] });
  if (uri.endsWith('/files/content?path=slow')) return new Promise(resolve => { delayed = resolve; });
  if (uri.endsWith('/files/content?path=a%20%26%20b.txt')) return Response.json({ contents: 'hello', revision: 'r1' });
  if (uri.endsWith('/files/content')) return conflict ? Response.json({ code: 'revision_conflict' }, { status: 409 }) : Response.json({ written: 2, revision: 'r2' });
  if (uri === '/threads/1/processes') return Response.json({ processes: [{ id: 'job', command: 'build', status: 'running' }] });
  if (uri.endsWith('/job/output')) return Response.json({ output: '<b>log</b>', truncated: true, status: 'running' });
  if (uri.endsWith('/job/kill')) return Response.json({ message: 'stopped' });
  if (uri === '/threads?kind=side&parentThreadId=1') return Response.json(restored ? [{ id: 9 }] : []);
  if (uri === '/c/sessions') return Response.json({ id: 9 });
  if (uri === '/threads/9/runs') return Response.json({ status: 'running' });
  if (uri.endsWith('/cancel')) return Response.json({});
  if (uri === '/threads/9') return Response.json({ messages: [{ role: 'assistant', content: 'restored' }], connectorSequence: 11, workspaceId: 'w' });
  throw new Error(`Unexpected request ${uri}`);
}
const context = vm.createContext({
  console,
  document: {
    getElementById: get, createElement: element, addEventListener() {},
    dispatchEvent() {}, querySelector() { return null; }, querySelectorAll() { return []; },
  },
  window: { innerWidth: 1600, addEventListener() {} }, MutationObserver: class { observe() {} },
  localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  setTimeout: later, setInterval: later, clearTimeout: clear, clearInterval: clear,
  t: text => text, fetch, AbortController, TextDecoder, crypto: require('node:crypto'), confirm: () => true,
});
for (const name of ['dom', 'ba-right-panel', 'blora-agent']) vm.runInContext(read(`js/${name}.js`), context, { filename: name });
const { BaRightPanel: panel, BloraAgentPage: page } = context.window;
context.Dom = context.window.Dom;
const connector = { id: 'c', online: true, capabilities: ['files.read', 'files.write', 'processes.read', 'processes.kill'] };
const session = { threadId: 1, daemonSessionId: 'main', workspaceId: 'w' };
const textOf = node => node == null ? '' : (node.innerHTML || (
  Array.isArray(node.children) && node.children.length
    ? node.children.map(textOf).join('')
    : String(node.textContent || '')
));
async function main() {
  Object.assign(page, { connectorId: 'c', connectors: [connector], localSession: session, localThreadId: 1, localSequence: 27 });
  page.syncRightPanel();
  assert.ok(get('baRightToggle').hidden);
  page.runLocation = 'local';
  page.syncRightPanel();
  await tick();
  assert.equal(get('baRightPanel').hidden, false);
  assert.equal(rp('Tabs').children.length, 1);
  assert.match(textOf(rp('Entries').children[0]), /src/);
  await rp('Entries').children[1].onclick();
  assert.equal(rp('Contents').value, 'hello');
  rp('Contents').value = 'draft';
  rp('Contents').oninput();
  await rp('Save').onclick();
  assert.equal(calls.at(-1).options.method, 'PUT');
  assert.deepEqual(calls.at(-1).body, { path: 'a & b.txt', contents: 'draft', expectedRevision: 'r1' });
  assert.match(rp('Hint').textContent, /冲突/);
  assert.equal(rp('Contents').value, 'draft');
  await panel.open('terminal');
  assert.equal(rp('Output').textContent, '<b>log</b>');
  assert.match(rp('Status').textContent, /截断/);
  await rp('Kill').onclick();
  assert.ok(calls.some(call => call.uri === '/threads/1/processes/job/kill' && call.options.method === 'POST'));
  await panel.open('chat');
  assert.equal(rp('Tabs').children.length, 3);
  rp('Prompt').value = 'hello';
  await rp('Form').onsubmit({ preventDefault() {} });
  assert.deepEqual(calls.find(call => call.uri === '/c/sessions').body, { kind: 'side', parentThreadId: 1, workspaceId: 'w', mode: 'code' });
  const { requestId } = calls.find(call => call.uri === '/threads/9/runs').body;
  const stream = streams[0];
  assert.equal(stream.uri, '/threads/9/events?after=0');
  const frames = [
    { kind: 'run.event', sequence: 1, event: { type: 'user.input', payload: { text: 'hello' } } },
    { kind: 'run.event', sequence: 2, event: { type: 'assistant.delta', payload: { text: '部分' } } },
    { kind: 'run.event', sequence: 3, event: { type: 'assistant.message.completed', payload: { text: '完整' } } },
    { kind: 'approval.requested' },
  ];
  const bytes = new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(''));
  for (let i = 0; i < bytes.length; i += 7) stream.controller.enqueue(bytes.slice(i, i + 7));
  await tick();
  assert.deepEqual(rp('Messages').children.map(textOf), ['hello', '完整']);
  assert.match(rp('RunStatus').textContent, /暂不支持审批/);
  assert.equal(page.localSequence, 27);
  assert.equal(page.messages.length, 0);
  assert.equal(page.localEventAbort, null);
  await rp('Stop').onclick();
  assert.equal(calls.at(-1).uri, `/threads/9/runs/${requestId}/cancel`);
  stream.controller.close();
  await tick();
  const [retry] = [...timers].find(([, ms]) => ms === 3000);
  retry();
  await tick();
  assert.equal(streams.at(-1).uri, '/threads/9/events?after=3');
  restored = true;
  await panel.refresh();
  assert.ok(stream.signal.aborted);
  assert.equal(streams.at(-1).uri, '/threads/9/events?after=11');
  assert.equal(textOf(rp('Messages').children[0]), 'restored');
  rp('Remove').onclick();
  assert.equal(rp('Tabs').children.length, 2);
  assert.ok(streams.at(-1).signal.aborted);
  await panel.open('files');
  assert.equal(rp('Contents').value, 'draft');
  conflict = false;
  await rp('Save').onclick();
  assert.ok(rp('Save').disabled);
  const slow = panel.openFile('slow');
  page.localSession = { ...session, threadId: 2, daemonSessionId: 'another' };
  page.syncRightPanel();
  delayed(Response.json({ contents: 'stale', revision: 'r3' }));
  await slow;
  assert.equal(rp('Contents').value, '');
  page.connectors = [{ ...connector, capabilities: [] }];
  page.syncRightPanel();
  assert.match(rp('Hint').textContent, /版本过旧/);
  connector.online = false;
  page.connectors = [connector];
  page.syncRightPanel();
  assert.ok(get('baRightToggle').hidden && get('baRightPanel').hidden);
  assert.match(rp('Notice').textContent, /离线/);
  page.runLocation = 'cloud';
  page.syncRightPanel();
  assert.ok([...timers.values()].every(ms => ms === 5000) && timers.size <= 1, 'no stale poll, heartbeat or stream retries');
  console.log('Agent right panel: files, processes, isolated streaming, resume and teardown verified.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
