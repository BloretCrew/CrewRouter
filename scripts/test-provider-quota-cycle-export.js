'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../public/js/quota-cycle-report.js'), 'utf8');

async function fixture(readPage) {
  const elements = new Map(), events = new Map(), calls = [], downloads = [];
  const node = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      textContent: '', replaceChildren() {}, scrollIntoView() {}, addEventListener() {},
      querySelector: node, querySelectorAll: () => [],
    });
    return elements.get(selector);
  };
  const dialog = {
    classList: { add() {} }, querySelector: node, show() {},
    addEventListener(name, handler) { events.set(name, handler); },
  };
  const window = {};
  runInNewContext(source, {
    window, URLSearchParams, AbortController, Blob, setTimeout() {},
    URL: { createObjectURL(blob) { downloads.push(blob.text().then(JSON.parse)); return 'blob:test'; } },
    document: { getElementById: () => null, body: { append() {} },
      createElement: tag => tag === 'blora-dialog' ? dialog : { click() {} } },
    async fetch(path, { signal }) {
      const url = new URL(path, 'http://localhost');
      calls.push(url);
      const params = url.searchParams;
      if (url.pathname.endsWith('/requests') && params.has('expected_version')) return readPage(params, signal);
      if (url.pathname.endsWith('/cycle')) return Response.json({ cycle: { version: 7 } });
      return Response.json({ rows: [] });
    },
  });
  const click = cycleAction => events.get('click')({ target: { closest: () => ({ dataset: { cycleAction, id: 'cycle' } }) } });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  window.CrewRouterQuotaCycleReport.open('admin');
  await flush();
  click('report');
  await flush();
  calls.length = 0;
  click('export');
  await flush();
  return { calls, downloads, status: node('.cycle-export-status'), click, flush };
}

const pageResponse = (page, total, start, count, limit = 200) => Response.json({
  page, total, limit, rows: Array.from({ length: count }, (_, index) => ({ attempt_id: `attempt-${start + index}` })),
});

test('导出只读取一次报告，全部明细页绑定同一版本', async () => {
  const { calls, downloads } = await fixture(params => {
    const page = Number(params.get('page'));
    assert.equal(params.get('expected_version'), '7');
    return pageResponse(page, 401, (page - 1) * 200, page === 3 ? 1 : 200);
  });
  assert.deepEqual(calls.map(url => url.searchParams.get('page')), [null, '1', '2', '3']);
  assert.equal(downloads.length, 1);
  assert.equal((await downloads[0]).requests.rows.length, 401);
});

test('版本冲突、错误页码、短页、页大小变化及重复 ID 均不下载', async () => {
  for (const response of [new Response(null, { status: 409 }), pageResponse(3, 201, 200, 1),
    pageResponse(2, 201, 200, 0), pageResponse(2, 201, 200, 1, 199), pageResponse(2, 201, 0, 1)]) {
    const { status, downloads } = await fixture(params => params.get('page') === '1' ? pageResponse(1, 201, 0, 200) : response);
    assert.match(status.textContent, /导出期间数据发生变化/);
    assert.equal(downloads.length, 0);
  }
});

test('取消正在读取的导出页后，不下载迟到响应', async () => {
  let finish, signal;
  const { click, flush, status, downloads } = await fixture((params, requestSignal) => {
    signal = requestSignal;
    return new Promise(resolve => { finish = resolve; });
  });
  click('cancel-export');
  assert.equal(signal.aborted, true);
  finish(pageResponse(1, 1, 0, 1));
  await flush();
  assert.equal(status.textContent, '导出已取消');
  assert.equal(downloads.length, 0);
});
