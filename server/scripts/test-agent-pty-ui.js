'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(require.resolve('../../public/js/ba-pty.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('PTY requires confirmation and terminal step-up, preserves ordered input and tears down on navigation', async () => {
  const nodes = {}, requests = [], output = [];
  let confirmed = false, granted = false, write, resize, exited;
  const document = {
    getElementById: id => nodes[id] ||= { replaceChildren() {} },
    createElement: () => ({}), head: { append: node => node.onload() },
  };
  const window = {
    addEventListener() {}, BloraStepUp: { prompt: async scope => ({ active: granted && scope === 'connector.terminal' }) },
    Terminal: class {
      options = {};
      loadAddon() {} open() {} focus() {} dispose() { exited = true; }
      write(data) { output.push(Buffer.from(data).toString()); }
      onData(fn) { write = fn; } onResize(fn) { resize = fn; }
      resize(cols, rows) { this.cols = cols; this.rows = rows; }
    },
    FitAddon: { FitAddon: class { proposeDimensions() { return { cols: 80, rows: 20 }; } } },
  };
  async function fetch(url, opts) {
    if (opts.method === 'POST') assert.equal(opts.headers['X-CSRF-Token'], 'test');
    requests.push([url, opts.body && JSON.parse(opts.body)]);
    return Response.json({ terminalId: 'pty_1' });
  }
  vm.runInNewContext(source, { document, window, t: v => v, confirm: () => confirmed, fetch, atob, AbortController,
    ResizeObserver: class { observe() {} disconnect() {} } });
  const controller = new AbortController();
  window.BaPty.mount({ signal: controller.signal, base: '/terminal', connector: { id: 'dev' }, page: {
    csrfHeaders: async () => ({ 'X-CSRF-Token': 'test' }),
    readLocalEvents: async (_, signal, onEvent) => {
      onEvent({ kind: 'terminal.output', data: Buffer.from('输出').toString('base64') });
      await new Promise(resolve => signal.addEventListener('abort', resolve));
    },
  } });
  await nodes.baRpStartShell.onclick();
  confirmed = true;
  await nodes.baRpStartShell.onclick();
  assert.equal(requests.length, 0);
  granted = true;
  const opening = nodes.baRpStartShell.onclick();
  await tick();
  assert.deepEqual(requests[0], ['/terminal/open', { cols: 80, rows: 20 }]);
  assert.deepEqual(output, ['输出']);
  write('a'); write('中文'); resize({ cols: 40, rows: 10 });
  await tick();
  assert.deepEqual(requests.filter(([url]) => url.endsWith('/input')).map(([, body]) => body.data), ['a', '中文']);
  assert.ok(requests.some(([url]) => url.endsWith('/resize')));
  controller.abort();
  await opening;
  assert.equal(requests.at(-1)[0], '/terminal/pty_1/close');
  assert.equal(exited, true);
  assert.equal(nodes.baRpShell.hidden, true);
});
