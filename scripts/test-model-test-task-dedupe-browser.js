'use strict';

// 模型库测试任务通知条：同组去重、关闭不翻出旧通知、并发启动复用与卡片间距的浏览器回归测试。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');

const root = path.resolve(__dirname, '../public');
const chromeBin = process.env.CHROME_BIN
  || (fs.existsSync('/usr/local/bin/google-chrome') ? '/usr/local/bin/google-chrome' : '/usr/bin/chromium-browser');

const pageHtml = `<!doctype html>
<html lang="zh-CN" data-skin="liquid">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/css/model-library-console.css">
<link rel="stylesheet" href="/css/liquid-material.css">
<style>
  :root { --lg-fg: #241f28; --lg-fg-secondary: #5f5664; --lg-red-ink: #b3261e; --g-tint-menu: rgba(255,255,255,.72); }
  body { margin: 0; padding: 32px; background: linear-gradient(135deg, #dcc6d2, #f4eef2 55%, #c7a7b8); font-family: system-ui, sans-serif; }
  .page { max-width: 1200px; margin: 0 auto; }
  .blora-card { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 20px 28px; border-radius: 22px; background: rgba(255,255,255,.82); box-shadow: 0 12px 30px rgba(60,30,50,.14); }
  .blora-button { padding: 10px 22px; border: 0; border-radius: 999px; font-size: 15px; cursor: pointer; background: #f3edf2; }
  .blora-button[data-variant="primary"] { background: #a75983; color: #fff; }
  .session-task-bar__actions { display: flex; gap: 12px; }
  .model-test-task__body { display: grid; gap: 8px; }
  .model-test-task__body strong { font-size: 16px; }
  .model-test-task .session-task-bar__text { color: #6b5f68; font-size: 15px; }
  @media (max-width: 640px) {
    body { padding: 14px; }
    .blora-card { padding: 16px; flex-wrap: wrap; }
    .session-task-bar__actions { inline-size: 100%; justify-content: flex-end; }
  }
</style>
</head>
<body>
<div id="modelLibraryPage" class="page lg-page active">
  <div id="modelLibraryTaskBar" style="display:none;margin-bottom:12px;">
    <div id="sessionSummaryTaskBar"></div>
    <div id="modelTestTaskBar" hidden></div>
    <div id="modelTraceTaskBar" hidden></div>
  </div>
</div>
<blora-dialog id="modelTestModal" style="display:none"><div id="modelTestModalBody"></div><span id="modelTestTitle"></span></blora-dialog>
<pre id="result" style="position:fixed;left:8px;bottom:8px;margin:0;font-size:11px;color:#444">pending</pre>
<script>
  window.t = key => String(key);
  window.escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  window.setHTML = (el, html) => { const node = typeof el === 'string' ? document.querySelector(el) : el; if (node) node.innerHTML = html; return node; };
  window.loadingSpinnerHtml = () => '';
  localStorage.removeItem('modelTestDismissed');
  window.CrewRouterLiquid = { toast() {}, requestScan() {} };

  const seven = Array.from({ length: 7 }, (_, i) => 'model-' + (i + 1));
  const sevenResults = seven.map(modelId => ({ modelId, ok: true, tested_at: '2027-01-01T10:00:00.000Z' }));
  const serverJobs = [
    { id: 'active-1', model_ids: ['m9', 'm10'], total: 2, completed: 1, status: 'running', results: [{ modelId: 'm9', ok: true, tested_at: '2027-01-01T11:59:00.000Z' }], created_at: '2027-01-01T12:00:00.000Z' },
    { id: 'new-dup', model_ids: [...seven].reverse(), total: 7, completed: 7, status: 'completed', results: sevenResults, created_at: '2027-01-01T11:00:00.000Z', finished_at: '2027-01-01T11:01:00.000Z' },
    { id: 'old-dup', model_ids: seven, total: 7, completed: 7, status: 'completed', results: sevenResults, created_at: '2027-01-01T10:00:00.000Z', finished_at: '2027-01-01T10:01:00.000Z' },
    { id: 'other-done', model_ids: ['m8'], total: 1, completed: 1, status: 'completed', results: [{ modelId: 'm8', ok: true }], created_at: '2027-01-01T09:00:00.000Z', finished_at: '2027-01-01T09:01:00.000Z' }
  ];
  const postCalls = [];
  let createdSeq = 0;
  const clone = value => JSON.parse(JSON.stringify(value));
  const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (input, init = {}) => {
    const url = new URL(String(input), location.origin);
    const path = url.pathname;
    const method = (init.method || 'GET').toUpperCase();
    if (path === '/api/csrf-token') return jsonRes({ token: 'test-token' });
    if (path === '/api/user/model-tests' && method === 'GET') return jsonRes({ jobs: clone(serverJobs) });
    if (path === '/api/user/model-tests' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      postCalls.push(body);
      await new Promise(resolve => setTimeout(resolve, 60));
      const job = {
        id: 'created-' + (++createdSeq),
        model_ids: [...new Set(body.modelIds)],
        total: body.modelIds.length,
        completed: 0,
        status: 'running',
        results: [],
        created_at: '2027-01-01T12:30:00.000Z'
      };
      serverJobs.unshift(job);
      return jsonRes({ job: clone(job) }, 202);
    }
    const match = path.startsWith('/api/user/model-tests/') ? [null, path.slice('/api/user/model-tests/'.length)] : null;
    if (match) {
      const job = serverJobs.find(item => item.id === decodeURIComponent(match[1]));
      return job ? jsonRes({ job: clone(job) }) : jsonRes({ error: 'not found' }, 404);
    }
    return jsonRes({}, 404);
  };
</script>
<script src="/js/app/model-test-tasks.js"></script>
<script>
(async () => {
  const check = (cond, msg) => { if (!cond) throw new Error(msg); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const resultEl = document.getElementById('result');
  const root = document.getElementById('modelTestTaskBar');
  const hasOnclick = (el, text) => [...el.querySelectorAll('[onclick]')].some(node => node.getAttribute('onclick').includes(text));
  const openIds = () => [...root.querySelectorAll('.model-test-task')].map(card => {
    const btn = card.querySelector('.session-task-bar__actions button');
    const text = btn ? btn.getAttribute('onclick') || '' : ''; const a = text.indexOf("('"); const b = a >= 0 ? text.indexOf("')", a + 2) : -1; return a >= 0 && b > a ? text.slice(a + 2, b) : '';
  });
  try {
    const app = Object.assign({ showModal() {}, showToast() {}, _renderTestResults() {} }, window.__CR_CONSOLE_PARTS);
    window.app = app;
    const tasks = app._initModelTestTasks();
    await window.__crewRouterModelTestSync();
    await sleep(60);

    // 1. 初始同步：同组已完成只保留最新一条，进行中的优先排在前面。
    check(root.childElementCount === 3 && !root.hidden, 'initial visible card count should be 3, got ' + root.childElementCount);
    let ids = openIds();
    check(ids[0] === 'active-1', 'active job should be first, got ' + ids.join(','));
    check(ids.includes('new-dup') && !ids.includes('old-dup'), 'should show newest per scope, got ' + ids.join(','));

    // 2. 相邻测试卡之间有 10px 间距（同时验证真实 CSS 生效）。
    const cards = [...root.querySelectorAll('.model-test-task')];
    check(getComputedStyle(cards[1]).marginBlockStart === '10px', 'margin-block-start should be 10px, got ' + getComputedStyle(cards[1]).marginBlockStart);
    check(cards[1].getBoundingClientRect().top - cards[0].getBoundingClientRect().bottom >= 9.5, 'cards must not touch');

    if (new URLSearchParams(location.search).get('mode') !== 'screenshot') {
      // 3. 关闭最新完成通知后，不再冒出同组的旧通知。
      [...root.querySelectorAll('button')].find(b => b.getAttribute('onclick').includes("dismissModelTestTask('new-dup')")).click();
      check(root.childElementCount === 2, 'dismiss should leave 2 cards');
      check(!hasOnclick(root, "openModelTestTask('old-dup')"), 'dismissing latest must not resurrect older same-scope banner');

      // 4. 并发与同批进行中的重复启动只发一次 POST，直接复用已有任务。
      const [j1, j2] = await Promise.all([tasks.start(['n1', 'n2']), tasks.start(['n2', 'n1'])]);
      check(postCalls.length === 1, 'concurrent start should issue 1 POST, got ' + postCalls.length);
      check(j1.id === j2.id && j1.id === 'created-1', 'concurrent start should resolve to same job');
      const j3 = await tasks.start(['n2', 'n1']);
      check(postCalls.length === 1 && j3.id === 'created-1', 'active job of same scope must be reused');
      await sleep(60);
      await window.__crewRouterModelTestSync();
      check(openIds().filter(id => id === 'created-1').length === 1, 'one active card for created job');

      // 5. 完成后同组也只展示一条完成卡，文案与结果按钮正确。
      const target = serverJobs.find(j => j.id === 'created-1');
      target.status = 'completed';
      target.completed = 2;
      target.finished_at = '2027-01-01T13:00:00.000Z';
      target.results = [{ modelId: 'n1', ok: true, tested_at: '2027-01-01T12:59:00.000Z' }, { modelId: 'n2', ok: true, tested_at: '2027-01-01T12:59:30.000Z' }];
      window.dispatchEvent(new Event('crewrouter:model-test-updated'));
      await window.__crewRouterModelTestSync();
      await sleep(60);
      const doneCards = [...root.querySelectorAll('.model-test-task[data-status="completed"]')];
      check(doneCards.filter(c => hasOnclick(c, "openModelTestTask('created-1')")).length === 1, 'one finished card for completed scope');
      const finishedCard = doneCards.find(c => hasOnclick(c, "openModelTestTask('created-1')"));
      check(finishedCard.textContent.includes('测试通过 2') && finishedCard.textContent.includes('已完成 2/2'), 'finished card summary text wrong: ' + finishedCard.textContent);
    } else {
      // 截图模式：额外展示一张新完成的测试卡，便于检查多卡间距与材质。
      const target = serverJobs.find(j => j.id === 'active-1');
      target.status = 'completed';
      target.completed = 2;
      target.finished_at = '2027-01-01T13:00:00.000Z';
      target.results = [{ modelId: 'm9', ok: true }, { modelId: 'm10', ok: true }];
      window.dispatchEvent(new Event('crewrouter:model-test-updated'));
      await window.__crewRouterModelTestSync();
      await sleep(120);
    }

    resultEl.textContent = 'BROWSER_PASS';
  } catch (error) {
    resultEl.textContent = 'BROWSER_FAIL: ' + (error && error.stack || error);
  }
})();
</script>
</body>
</html>`;

async function runChrome(url, { width, screenshot }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-test-dedupe-'));
  try {
    const args = [
      '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
      `--user-data-dir=${directory}`, `--window-size=${width},900`,
      '--virtual-time-budget=8000',
    ];
    if (screenshot) args.push(`--screenshot=${screenshot}`);
    args.push('--dump-dom', url);
    const child = spawn(chromeBin, args);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    try {
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      assert.equal(code, 0, 'Chrome exited with ' + code);
    } finally {
      clearTimeout(timer);
    }
    return output;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  const serverApp = express();
  serverApp.use(express.static(root));
  serverApp.get('/__fixture', (req, res) => res.type('html').send(pageHtml));
  const server = serverApp.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const screenshotDir = process.env.MODEL_TEST_SCREENSHOT_DIR || '';
  try {
    for (const width of [1440, 390]) {
      const dump = await runChrome(`${base}/__fixture`, { width, screenshot: '' });
      assert.ok(dump.includes('>BROWSER_PASS</pre>'), dump.match(/<pre id="result"[^>]*>[\s\S]*?<\/pre>/)?.[0] || dump.slice(-2000));
      const shot = screenshotDir ? path.join(screenshotDir, `model-test-tasks-${width}.png`) : '';
      const shotDump = await runChrome(`${base}/__fixture?mode=screenshot`, { width, screenshot: shot || '' });
      assert.ok(shotDump.includes('>BROWSER_PASS</pre>'), 'screenshot mode failed: ' + (shotDump.match(/<pre id="result"[^>]*>[\s\S]*?<\/pre>/)?.[0] || ''));
      if (shot) assert.ok(fs.existsSync(shot) && fs.statSync(shot).size > 0, 'missing screenshot ' + shot);
      console.log(`PASS model test task dedupe & spacing (${width}px)`);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
