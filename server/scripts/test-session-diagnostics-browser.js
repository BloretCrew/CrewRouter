'use strict';

// 浏览器验收：真实服务 + 隔离 PostgreSQL + 真实 Chromium。
// 会话详情诊断：服务端全会话统计、记录级字段、真实/未知上下文窗口、摘要过期、工具/思考折叠、Markdown、分页、导出与元数据。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'session-diagnostics-password';
const ADMIN = { username: 'sess-admin', email: 'sess-admin@example.test' };
const OUT = process.env.SESSION_DIAG_OUT || '/tmp/session-diagnostics';
const sleep = ms => new Promise(r => setTimeout(r, ms));

class ChromePage {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.open = new Promise((resolve, reject) => { this.socket.onopen = resolve; this.socket.onerror = reject; });
    this.id = 0; this.pending = new Map(); this.errors = [];
    this.socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails);
      this.pending.get(message.id)?.(message);
    };
  }
  async send(method, params = {}) {
    await this.open;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Chrome timeout: ${method}`)); }, 20000);
      this.pending.set(id, message => {
        clearTimeout(timer); this.pending.delete(id);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`)); else resolve(message.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async js(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  async wait(expression, label = expression, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { if (await this.js(expression)) return true; } catch (_) {}
      await sleep(100);
    }
    throw new Error(`wait timeout: ${label}`);
  }
  async click(selector) {
    await this.wait(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !!e.getClientRects().length; })()`, `clickable ${selector}`);
    await this.js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })`);
    await sleep(80);
    const point = await this.js(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const r = e.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async screenshot(name) {
    fs.mkdirSync(OUT, { recursive: true });
    const data = (await this.send('Page.captureScreenshot', { format: 'png' })).data;
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }
  close() { try { this.socket.close(); } catch (_) {} }
}

function request(port, method, route, { body, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers: {
      ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...headers,
    } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data; try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({ status: res.statusCode, body: data, headers: res.headers, cookie: setCookie.map(x => x.split(';')[0]).join('; ') });
      });
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('request timeout')));
    req.end(payload);
  });
}

function startEmbedded(env) {
  const script = `
    process.env.CR_SKIP_AUTOSTART = '1';
    const server = require('./server/index.js');
    server.startServer({ port: 0, host: '127.0.0.1', backgroundTasks: false, plugins: false, store: false })
      .then(handle => { process.stdout.write('READY ' + handle.address().port + '\\n');
        process.stdin.once('data', async () => { await server.stopServer(); process.exit(0); }); })
      .catch(e => { console.error(e); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stderr.on('data', c => { errors += c.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout\n${errors}`)), 180000);
    child.stdout.on('data', c => {
      output += c.toString();
      const m = output.match(/READY (\d+)/);
      if (!m) return;
      clearTimeout(timer);
      resolve({ child, port: Number(m[1]), logs: () => output, errors: () => errors,
        async stop() { child.stdin.write('stop\n'); await new Promise(r => child.once('exit', r)); } });
    });
    child.once('exit', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`exited ${code}\n${errors}`)); });
  });
}

async function csrf(port, cookie) {
  const res = await request(port, 'GET', '/api/csrf-token', { headers: cookie ? { Cookie: cookie } : {} });
  assert.equal(res.status, 200);
  return { token: res.body.token, cookie: [cookie, res.cookie].filter(Boolean).join('; ') };
}

async function setupAdmin(port) {
  const status = await request(port, 'GET', '/api/setup/status');
  if (!status.body.needsSetup && !status.body.needsEdition) return;
  let c = status.cookie; const t = await csrf(port, c); c = t.cookie;
  const headers = { Cookie: c, 'X-CSRF-Token': t.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: { ...ADMIN, password: PASSWORD }, headers })).status, 200);
}

async function login(port) {
  const t = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', { body: { login: ADMIN.email, password: PASSWORD }, headers: { Cookie: t.cookie, 'X-CSRF-Token': t.token } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const c = await csrf(port, res.cookie);
  return { cookie: c.cookie, csrf: c.token };
}

async function freePort() {
  const s = http.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}

function sessionKeyFor(sessionId, harness = 'codex') {
  return `session-v2:${harness}:${crypto.createHash('md5').update(sessionId).digest('hex')}`;
}

function formatBigNumber(num) {
  if (!num && num !== 0) return '-';
  const compact = (value, unit, digits) => {
    const text = Number((value / unit).toFixed(digits)).toString();
    return `${text}${unit === 1000000000 ? 'B' : unit === 1000000 ? 'M' : 'K'}`;
  };
  if (num >= 1000000000) return compact(num, 1000000000, 2);
  if (num >= 1000000) return compact(num, 1000000, 2);
  if (num >= 1000) return compact(num, 1000, 1);
  return Number(num).toLocaleString();
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const cluster = createIsolatedPostgres('session-diag-ui');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-sess', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'sess-served',
      choices: [{ index: 0, message: { role: 'assistant', content: 'sess-ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const conn = cluster.connection;
  const env = { ...process.env, CR_SKIP_AUTOSTART: '1', CR_DB_HOST: conn.host, CR_DB_PORT: String(conn.port), CR_DB_NAME: conn.database,
    CR_DB_USER: conn.user, CR_DB_PASSWORD: conn.password, CR_SESSION_SECRET: 'session-diagnostics-isolated-secret', CR_RUNTIME: 'server', CR_EDITION: 'team',
    NODE_ENV: 'test', CR_PROVIDER_PRIVATE_ORIGINS: upstreamOrigin, CRW_MASTER_KEY: 'session-diagnostics-master-key' };
  let server, page, pool;
  try {
    server = await startEmbedded(env);
    const port = server.port;
    await setupAdmin(port);
    const auth = await login(port);
    const { Pool } = require('pg');
    pool = new Pool({ ...conn, max: 6 });
    const admin = (await pool.query('SELECT id, team_id FROM users WHERE email = $1', [ADMIN.email])).rows[0];
    await pool.query('UPDATE users SET balance = 100000 WHERE id = $1', [admin.id]);
    await pool.query("INSERT INTO settings (key, value) VALUES ('provider_private_origins', $1) ON CONFLICT (key) DO UPDATE SET value = $2",
      [JSON.stringify(upstreamOrigin), JSON.stringify(upstreamOrigin)]);
    await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ('sess-p','Session Provider',$1,'sess-up-secret','openai',TRUE)`, [upstreamOrigin]);
    const model32 = 'sess-model-32k';
    const model1m = 'sess-model-1m';
    const modelUnknown = 'sess-model-unknown';
    await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,context_window,model_kind,output_kind) VALUES
      ($1,'Sess 32K','sess-p',TRUE,$1,32000,'chat','chat'),
      ($2,'Sess 1M','sess-p',TRUE,$2,1000000,'chat','chat'),
      ($3,'Sess Unknown','sess-p',TRUE,$3,NULL,'chat','chat')`, [model32, model1m, modelUnknown]);
    for (const modelId of [model32, model1m, modelUnknown]) {
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE) ON CONFLICT DO NOTHING', [admin.team_id, modelId]);
    }

    const mainSession = sessionKeyFor('sess-browser-main');
    const unknownSession = sessionKeyFor('sess-browser-unknown');
    let expectedTokens = 0;
    let expectedCost = 0;
    for (let i = 1; i <= 42; i++) {
      const id = 920000 + i;
      const is32 = i % 2 === 0;
      const modelId = is32 ? model32 : model1m;
      const promptTokens = is32 ? 28000 : 940000;
      const completionTokens = 500;
      const tokens = promptTokens + completionTokens;
      const cost = 0.1 + i / 1000;
      expectedTokens += tokens;
      expectedCost += cost;
      const messages = [
        { role: 'system', content: '<cwd>/workspace/sess-demo</cwd>' },
        { role: 'user', content: `question ${id}` },
        { role: 'assistant', content: '', tool_calls: [{ id: `call-${id}`, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ q: `value-${id}` }) } }] },
        { role: 'tool', tool_call_id: `call-${id}`, content: `tool result ${id}` },
      ];
      const pluginMeta = {
        session_identity: { harness: 'codex', logicalSessionKey: mainSession, sessionId: 'sess-browser-main' },
        request_semantics: i === 9
          ? { type: 'compaction', confidence: 'medium', reason_codes: ['browser-test'] }
          : { type: 'primary', confidence: 'high', reason_codes: ['default_primary'] },
        call_purpose: 'user_request',
      };
      await pool.query(`INSERT INTO usage_records
        (id, user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens,
         cost, provider_id, request_type, messages, response, reasoning_content, plugin_meta, requested_model, resolved_model, response_model,
         created_at, ttft_ms, e2e_ms, upstream_first_byte_ms, error_message, queued_ms, masking_ms, connect_send_ms)
        VALUES ($1::bigint,$2::int,$3::text,NULL,$4::bigint,$5::int,$6::int,1200,640,333,$7::numeric,'sess-p'::text,$8::text,$9::jsonb,$10::text,$11::text,$12::jsonb,$3::text,$3::text,$3::text,
          NOW() - ($13::int * INTERVAL '1 second'), 150, 420, 180, $14::text, 12, 6, 18)`,
      [id, admin.id, modelId, tokens, promptTokens, completionTokens, cost, i % 3 === 0 ? 'responses' : 'chat',
        JSON.stringify(messages), `## 结论 ${id}\n\n**markdown-bold-${id}** 完成`, `thinking-${id}`, JSON.stringify(pluginMeta),
        43 - i, i === 10 ? 'upstream test error' : null]);
    }
    await pool.query(`INSERT INTO session_summaries (user_id, session_key, summary, model, through_record_id, through_created_at, record_count, prompt_version)
      VALUES ($1,$2,'**缓存摘要** 已有总结','sess-model-32k',920041,NOW() - INTERVAL '2 seconds',41,'session-summary-v2')`,
    [admin.id, mainSession]);
    await pool.query(`CREATE TABLE IF NOT EXISTS client_events (
      id BIGSERIAL PRIMARY KEY, api_key_id INTEGER, user_id INTEGER, harness TEXT NOT NULL, event TEXT NOT NULL,
      session_id TEXT, tool_name TEXT, cwd TEXT, ts TIMESTAMPTZ NOT NULL DEFAULT now(), payload JSONB DEFAULT '{}'::jsonb,
      logical_session_id TEXT, parent_session_id TEXT, session_id_source TEXT, session_confidence TEXT)`);
    await pool.query(`INSERT INTO client_events (user_id, logical_session_id, harness, event, session_id, ts, payload, session_id_source, session_confidence)
      VALUES ($1,$2,'codex','pre_compact','sess-browser-main',NOW() - INTERVAL '5 seconds','{}'::jsonb,'header','high'),
             ($1,$2,'codex','subagent_start','sess-browser-main',NOW() - INTERVAL '6 seconds','{"detail":{"text":"subagent test"}}'::jsonb,'header','high')`,
    [admin.id, mainSession]);

    // Unknown context window session: pressure uses fallback window but flagged unknown in list and detail.
    await pool.query(`INSERT INTO usage_records
      (id, user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens, cost, provider_id, request_type, messages, response, plugin_meta, created_at, ttft_ms, e2e_ms)
      VALUES (920101,$1::int,$2::text,NULL,121000,120000,1000,0,0.05,'sess-p'::text,'chat'::text,$3::jsonb,'unknown window answer',$4::jsonb,NOW() - INTERVAL '1 second',90,200)`,
    [admin.id, modelUnknown, JSON.stringify([{ role: 'user', content: 'unknown window question' }]),
      JSON.stringify({ session_identity: { harness: 'codex', logicalSessionKey: unknownSession, sessionId: 'sess-browser-unknown' }, request_semantics: { type: 'primary', confidence: 'high', reason_codes: ['default_primary'] }, call_purpose: 'user_request' })]);

    // Expected API values
    const overviewRes = await request(port, 'GET', `/api/user/sessions/${encodeURIComponent(mainSession)}/overview`, { headers: { Cookie: auth.cookie } });
    assert.equal(overviewRes.status, 200, JSON.stringify(overviewRes.body));
    assert.equal(overviewRes.body.overview.requestCount, 42);
    assert.equal(overviewRes.body.overview.totalTokens, expectedTokens);
    assert.equal(Number(overviewRes.body.overview.totalCost).toFixed(4), expectedCost.toFixed(4));
    assert.equal(overviewRes.body.modelWindows[model32], 32000);
    assert.equal(overviewRes.body.modelWindows[model1m], 1000000);
    assert.equal(Object.hasOwn(overviewRes.body.modelWindows, modelUnknown), false);

    const debugPort = await freePort();
    const chromeData = fs.mkdtempSync(path.join(OUT, 'chrome-'));
    const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run',
      `--user-data-dir=${chromeData}`, `--remote-debugging-port=${debugPort}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let chromeErr = '';
    chrome.stderr.on('data', c => { chromeErr += c.toString(); });
    try {
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        try { if ((await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok) break; } catch (_) {}
        await sleep(100);
      }
      const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
      page = new ChromePage(target.webSocketDebuggerUrl);
      for (const domain of ['Page', 'Runtime', 'Network']) await page.send(`${domain}.enable`);
      await page.send('Network.setBlockedURLs', { urls: ['https://*'] });
      for (const entry of auth.cookie.split('; ')) {
        const idx = entry.indexOf('=');
        await page.send('Network.setCookie', { url: `http://127.0.0.1:${port}`, name: entry.slice(0, idx), value: entry.slice(idx + 1), path: '/' });
      }
      const width = (w, h) => page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
      const load = async (route) => {
        await page.send('Page.navigate', { url: `http://127.0.0.1:${port}${route}` });
        await page.wait('document.readyState !== "loading"', `load ${route}`);
      };
      const waitApp = () => page.wait('!!window.app && !!app.user', 'console app ready');

      const openSessions = async (w, h) => {
        const mobile = w < 768;
        await width(w, h);
        await load('/console');
        await waitApp();
        await sleep(250);
        if (await page.js("document.querySelector('#statsConsentModal[open]') !== null")) { await page.click('#statsConsentReject'); await sleep(150); }
        await page.js("app.closeModals?.()");
        if (mobile) {
          await page.js("document.querySelector('.mobile-bottom-tab[data-tab-action=\"browse\"]')?.click()");
          await page.wait("document.querySelector('#mobileBrowsePage')?.classList.contains('active')", 'mobile browse active');
          await page.wait("document.querySelector('[data-browse-target=\"sessions\"]') !== null", 'sessions browse row');
          await page.js("document.querySelector('[data-browse-target=\"sessions\"]')?.click()");
        } else {
          await page.js("document.querySelector('.sidebar .blora-sidebar-nav__link[data-value=\"sessions\"]')?.click()");
        }
        await page.wait("document.querySelector('#sessionsPage')?.classList.contains('active')", 'sessions page active');
        await page.wait("document.querySelector('#sessionsList .session-card') !== null", 'session cards loaded');
      };

      // ---------- Desktop 1440 ----------
      await openSessions(1440, 900);
      const listCardSel = `#sessionsList .session-card[data-session-key="${mainSession}"]`;
      await page.wait(`document.querySelector('${listCardSel}') !== null`, 'main session card present');
      const listText = await page.js("document.querySelector('#sessionsList').textContent");
      assert(listText.includes('摘要已过期'), 'stale summary badge shown on session card');
      assert(listText.includes('注意') || listText.includes('高压'), 'pressure badge shown on card');
      assert(listText.includes('窗口未知'), 'unknown window fallback badge shown on session card');

      await page.js("document.querySelector(" + JSON.stringify(listCardSel) + ")?.click()");
      await page.wait("document.querySelector('#sessionDetailWrap').style.display !== 'none'", 'detail panel visible');
      await page.wait("document.querySelectorAll('#sessionTimeline li.timeline-record').length >= 10", 'detail records loaded');
      await page.wait("document.querySelector('#sessionDetailMetaBar').textContent.includes('42 次请求')", 'overview meta bar loaded');
      await sleep(400);
      const metaText = await page.js("document.querySelector('#sessionDetailMetaBar').textContent");
      assert(metaText.includes('42 次请求'), `meta has request count: ${metaText}`);
      assert(metaText.includes(`Token ${formatBigNumber(expectedTokens)}`), `meta has server total tokens: ${metaText}`);
      assert(metaText.includes(`成本 ${expectedCost.toFixed(4)}`), `meta has server total cost: ${metaText}`);
      assert(metaText.includes(model32) && metaText.includes(model1m), `meta lists session models: ${metaText}`);

      const detailText = await page.js("document.querySelector('#sessionTimeline').textContent");
      for (const token of ['成本', 'sess-p', 'chat', 'responses', 'TTFT 150ms', '缓存写', '思考', 'primary', 'compaction', 'user_request', '错误: upstream test error']) {
        assert(detailText.includes(token), `record diagnostics includes ${token}`);
      }
      assert(detailText.includes('87.5%') && detailText.includes('32K'), '32K prompt pressure displayed with real window');
      assert(detailText.includes('94%') && detailText.includes('1M'), '1M prompt pressure displayed with real window');
      assert(detailText.includes('上下文压缩'), 'compact lifecycle event label shown');
      assert(detailText.includes('子代理'), 'subagent lifecycle event label shown');
      assert(await page.js("document.querySelector('#sessionTimeline .tool-call-line') !== null"), 'tool calls collapsible block rendered');
      assert(await page.js("document.querySelector('#sessionTimeline .thinking-block') !== null"), 'thinking collapsible block rendered');
      assert(await page.js("document.querySelector('#sessionTimeline .timeline-md-body strong')?.textContent.includes('markdown-bold-')"), 'assistant markdown rendered');
      assert(await page.js("document.querySelector('#sessionTimeline .timeline-md-body h2') !== null"), 'assistant markdown heading rendered');
      await page.wait("document.querySelector('#sessionSummaryInline')?.textContent.includes('摘要已过期')", 'inline summary stale marker');
      const summaryText = await page.js("document.querySelector('#sessionSummaryInline').textContent");
      assert(summaryText.includes('摘要已过期') && summaryText.includes('+1'), `stale summary inline shows new count: ${summaryText}`);
      assert(await page.js("!!document.querySelector('#sessionSummaryInline strong')"), 'cached summary markdown rendered');

      const beforeCount = await page.js("document.querySelectorAll('#sessionTimeline li.timeline-record').length");
      assert.equal(beforeCount, 42, 'page 1 renders 40 usage records + 2 lifecycle events');
      const beforeMeta = await page.js("document.querySelector('#sessionDetailMetaBar').textContent");
      await page.js("document.querySelector('#sessionMoreBtn')?.click()");
      await page.wait("document.querySelectorAll('#sessionTimeline li.timeline-record').length > 42", 'older page appended');
      await page.wait("document.querySelector('#sessionTimeline').textContent.includes('question 920001')", 'oldest record rendered');
      const afterCount = await page.js("document.querySelectorAll('#sessionTimeline li.timeline-record').length");
      assert.equal(afterCount, 44, 'pagination appends 2 older records');
      const afterMeta = await page.js("document.querySelector('#sessionDetailMetaBar').textContent");
      assert.equal(afterMeta, beforeMeta, 'server overview stats do not change with pagination');

      // Metadata UI: star, rename, export
      await page.js("document.querySelector('button[onclick=\"app.toggleSessionDetailStarred()\"]')?.click()");
      await page.wait("document.querySelector('#sessionDetailStarLabel').textContent.includes('已收藏')", 'star toggled');
      await page.js("window.prompt = () => '浏览器重命名会话'");
      await page.js("document.querySelector('button[onclick=\"app.renameSessionDetail()\"]')?.click()");
      await page.wait("document.querySelector('#sessionDetailTitle').textContent.includes('浏览器重命名会话')", 'session renamed');
      const metaApi = await request(port, 'GET', `/api/user/sessions/${encodeURIComponent(mainSession)}/metadata`, { headers: { Cookie: auth.cookie } });
      assert.equal(metaApi.body.display_name, '浏览器重命名会话');
      assert.equal(metaApi.body.starred, true);
      await page.js("window.open = (url) => { window.__openedExport = url; return null; }");
      await page.js("document.querySelector('button[onclick=\"app.exportSessionDetail()\"]')?.click()");
      const exportUrl = await page.js('window.__openedExport');
      assert(exportUrl && exportUrl.includes(`/api/user/sessions/${encodeURIComponent(mainSession)}/export?format=markdown`), `export url: ${exportUrl}`);
      const exportRes = await request(port, 'GET', `/api/user/sessions/${encodeURIComponent(mainSession)}/export?format=markdown&include_tools=1`, { headers: { Cookie: auth.cookie } });
      assert.equal(exportRes.status, 200);
      assert(String(exportRes.body).includes('question 920042'), 'export contains session content');
      await page.screenshot('session-diagnostics-desktop.png');

      // Unknown window detail
      await page.js("app.closeSessionDetail()");
      await page.wait("document.getElementById('sessionsListWrap').style.display !== 'none'", 'back to list');
      await page.js("document.querySelector('#sessionsList .session-card[data-session-key=" + JSON.stringify(unknownSession) + "]')?.click()");
      await page.wait("document.getElementById('sessionDetailWrap').style.display !== 'none'", 'unknown detail visible');
      await page.wait("document.querySelector('#sessionTimeline').textContent.includes('unknown window question')", 'unknown record loaded');
      const unknownDetailText = await page.js("document.querySelector('#sessionTimeline').textContent");
      assert(unknownDetailText.includes('窗口未知'), `unknown window flagged in detail: ${unknownDetailText}`);
      assert(unknownDetailText.includes('91.6%'), 'unknown fallback pressure percentage displayed');
      const unknownMeta = await page.js("document.querySelector('#sessionDetailMetaBar').textContent");
      assert(unknownMeta.includes('1 次请求'), 'unknown session overview loaded');

      // ---------- Mobile 390 ----------
      await page.js("app.closeSessionDetail()");
      await openSessions(390, 844);
      await page.wait(`document.querySelector('${listCardSel}') !== null`, 'mobile session card present');
      await page.js("document.querySelector(" + JSON.stringify(listCardSel) + ")?.click()");
      await page.wait("document.getElementById('sessionDetailWrap').style.display !== 'none'", 'mobile detail visible');
      await page.wait("document.querySelector('#sessionDetailMetaBar').textContent.includes('42 次请求')", 'mobile overview loaded');
      await page.wait("document.querySelector('#sessionTimeline .timeline-record-diagnostics') !== null", 'mobile diagnostics loaded');
      const mobileText = await page.js("document.querySelector('#sessionTimeline').textContent");
      assert(mobileText.includes('成本') && mobileText.includes('TTFT 150ms'), 'mobile diagnostics rendered');
      assert(await page.js("document.querySelector('button[onclick=\"app.exportSessionDetail()\"]') !== null"), 'mobile export action present');
      await page.screenshot('session-diagnostics-mobile.png');

      assert.equal(page.errors.length, 0, `runtime exceptions: ${JSON.stringify(page.errors)}`);
      console.log('PASS session diagnostics browser: desktop 1440 + mobile 390, overview stats, record fields, real/unknown context windows, stale summary, tool/thinking/Markdown, pagination, metadata, export');
    } finally {
      try { page?.close(); } catch (_) {}
      chrome.kill('SIGKILL');
      fs.rmSync(chromeData, { recursive: true, force: true });
      if (chromeErr && !chromeErr.includes('DevTools listening')) console.error('chrome stderr tail:', chromeErr.slice(-500));
    }
    await pool.end();
    pool = null;
  } catch (error) {
    if (server) console.error('SERVER ERRORS', server.errors().slice(-3000));
    throw error;
  } finally {
    upstream.closeAllConnections?.(); await new Promise(r => upstream.close(r));
    if (pool) await pool.end().catch(() => {});
    if (server) await server.stop().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
