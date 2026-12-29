'use strict';

// 浏览器验收：真实服务 + 隔离 PostgreSQL + 真实 Chromium。
// 桌面 1440 与移动 390：进入网关运行台、状态/Key 用量/最近请求/模型暴露、筛选与重试标记、请求详情与按需正文、原有添加网关系统入口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'gateway-console-browser-password';
const ADMIN = { username: 'gc-admin', email: 'gc-admin@example.test' };
const OUT = process.env.GC_BROWSER_OUT || path.join(os.tmpdir(), 'gateway-console-browser');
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
  let c = status.cookie; let t = await csrf(port, c); c = t.cookie;
  const headers = { Cookie: c, 'X-CSRF-Token': t.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: { ...ADMIN, password: PASSWORD }, headers })).status, 200);
}

async function login(port) {
  let t = await csrf(port, '');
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

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const cluster = createIsolatedPostgres('gc-browser');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-browser', object: 'chat.completion', created: Math.floor(Date.now()/1000), model: 'browser-served',
      choices: [{ index: 0, message: { role: 'assistant', content: 'browser-upstream-ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r)); const deadPort = dead.address().port; await new Promise(r => dead.close(r));
  const deadOrigin = `http://127.0.0.1:${deadPort}`;
  const conn = cluster.connection;
  const env = { ...process.env, CR_SKIP_AUTOSTART: '1', CR_DB_HOST: conn.host, CR_DB_PORT: String(conn.port), CR_DB_NAME: conn.database,
    CR_DB_USER: conn.user, CR_DB_PASSWORD: conn.password, CR_SESSION_SECRET: 'gc-browser-isolated-secret', CR_RUNTIME: 'server', CR_EDITION: 'team',
    NODE_ENV: 'test', CR_PROVIDER_PRIVATE_ORIGINS: `${upstreamOrigin},${deadOrigin}`, CRW_MASTER_KEY: 'gc-browser-master-key' };
  let server, page;
  try {
    server = await startEmbedded(env);
    const port = server.port;
    await setupAdmin(port);
    const auth = await login(port);
    const { Pool } = require('pg');
    const pool = new Pool({ ...conn, max: 4 });
    const admin = (await pool.query('SELECT id, team_id FROM users WHERE email = $1', [ADMIN.email])).rows[0];
    await pool.query('UPDATE users SET balance = 100000 WHERE id = $1', [admin.id]);
    await pool.query("INSERT INTO settings (key, value) VALUES ('provider_private_origins', $1) ON CONFLICT (key) DO UPDATE SET value = $2",
      [JSON.stringify(`${upstreamOrigin},${deadOrigin}`), JSON.stringify(`${upstreamOrigin},${deadOrigin}`)]);
    await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ('gc-p','GC Provider',$1,'upstream-secret','openai',TRUE)`, [upstreamOrigin]);
    await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ('gc-dead','GC Dead',$1,'dead-secret','openai',TRUE)`, [deadOrigin]);
    await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,context_window,model_kind,output_kind) VALUES
      ('gc-ok','GC OK','gc-p',TRUE,'gc-ok',32000,'chat','chat'),
      ('gc-dead','GC Dead','gc-dead',TRUE,'gc-dead',1000000,'chat','chat')`);
    await pool.query(`INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,'gc-ok',TRUE),($1,'gc-dead',TRUE)`, [admin.team_id]);
    const createdKey = await request(port, 'POST', '/api/user/api-keys', { body: { name: 'GC Key' }, headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf } });
    assert.equal(createdKey.status, 200, JSON.stringify(createdKey.body));
    const key = createdKey.body;
    await pool.query(`INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES ($1,'gc-dead',TRUE,0),($1,'gc-ok',TRUE,1)`, [key.id]);
    const chat = await request(port, 'POST', '/v1/chat/completions', { body: { model: 'gc-dead', messages: [{ role: 'user', content: 'browser trace' }], stream: false }, headers: { Authorization: `Bearer ${key.key}` } });
    assert.equal(chat.status, 200, JSON.stringify(chat.body));
    await sleep(300);
    const trace = (await pool.query('SELECT * FROM gateway_route_traces WHERE api_key_id=$1 ORDER BY created_at DESC LIMIT 1', [key.id])).rows[0];
    assert(trace, 'trace seeded');
    const usageId = trace.usage_record_id;
    assert(usageId, 'usage linked');
    // ensure admin routes expose gateway console data
    const ov = await request(port, 'GET', '/api/admin/gateway-console/overview', { headers: { Cookie: auth.cookie } });
    assert.equal(ov.status, 200, JSON.stringify(ov.body));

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
      const openConsole = async (w, h, suffix) => {
        await width(w, h);
        await load('/admin');
        await page.wait('!!window.adminApp && adminApp.user?.isAdmin', 'admin app ready');
        // enter via actual navigation item (desktop sidebar; mobile uses bottom tab "更多" browse list)
        const mobile = w < 768;
        const navScope = mobile ? '#mobileSidebarDrawer' : '.sidebar';
        if (mobile) {
          await page.click('.mobile-bottom-tab[data-tab-action="browse"]');
          await page.wait("document.querySelector('#mobileBrowsePage')?.classList.contains('active')", 'mobile browse page active');
          await page.wait("document.querySelector('[data-browse-target=\"adminGateway\"]') !== null", 'mobile browse row for adminGateway');
          await page.click('[data-browse-target="adminGateway"]');
        } else {
          const value = await page.js("(() => { const link = document.querySelector('.sidebar .blora-sidebar-nav__link[data-value=\"adminGateway\"]'); return !!link; })()");
          assert.equal(value, true, 'adminGateway nav link exists');
          await page.click('.sidebar .blora-sidebar-nav__link[data-value="adminGateway"]');
        }
        await page.wait("document.querySelector('#adminGatewayPage')?.classList.contains('active')", 'adminGateway page active');
        await page.wait("document.querySelector('#gatewayConsoleStatus .gc-stat') !== null", 'overview loaded');
        await page.wait("document.querySelector('#gatewayConsoleRequests table') !== null", 'requests table loaded');
        await page.wait("document.querySelector('#gatewayConsoleKeys table') !== null", 'keys table loaded');
        await page.wait("document.querySelector('#gatewayConsoleModels table') !== null", 'models table loaded');
        await sleep(150);
        assert.equal(await page.js("document.querySelector('#gatewayConsoleStatus').textContent.includes('运行中')"), true, 'status has running');
        assert.equal(await page.js("document.querySelector('#gatewayConsoleKeys').textContent.includes('GC Key')"), true, 'key usage has key');
        assert.equal(await page.js("document.querySelector('#gatewayConsoleRequests').textContent.includes('重试')"), true, 'retry badge visible');
        assert.equal(await page.js("document.querySelector('#gatewayConsoleModels').textContent.includes('GC OK')"), true, 'models exposed');
        assert.equal(await page.js("document.querySelector('#gatewayConsoleModels').textContent.includes('32,000') || document.querySelector('#gatewayConsoleModels').textContent.includes('32000')"), true, 'context window shown');
        assert.equal(await page.js("document.querySelector('#gatewayConsoleRouteStats') !== null"), true, 'route stats present');
        // Retried filter
        await page.js("(() => { const el = document.querySelector('#gatewayConsoleFilterRetried'); el.value = '1'; el.dispatchEvent(new Event('change', { bubbles: true })); })()");
        await page.click('.blora-admin-gateway-page button[onclick="adminApp.loadGatewayConsole()"]');
        await page.wait("document.querySelector('#gatewayConsoleRequests table') !== null", 'filtered requests');
        assert.equal(await page.js("document.querySelector('#gatewayConsoleRequests').textContent.includes('重试')"), true, 'retried filter returns retried row');
        // Click request row -> detail modal -> attempt timeline -> load body
        await page.click('#gatewayConsoleRequests tr.gc-clickable');
        await page.wait("document.querySelector('#gatewayRequestDetailModal[open]') !== null", 'detail modal open');
        await page.wait("document.querySelector('#gatewayRequestDetailBody')?.textContent.includes('尝试时间线')", 'timeline visible');
        const detailText = await page.js("document.querySelector('#gatewayRequestDetailBody').textContent");
        assert(detailText.includes('gc-dead') && detailText.includes('gc-ok'), 'attempt timeline includes fallback models');
        assert(detailText.includes('最终'), 'final attempt badge present');
        await page.click('button[onclick*="loadGatewayRequestContent"]');
        await page.wait("document.querySelector('#gatewayRequestContent')?.textContent.includes('browser') || document.querySelector('#gatewayRequestContent')?.textContent.includes('question') || document.querySelector('#gatewayRequestContent')?.textContent.includes('无正文') || document.querySelector('#gatewayRequestContent')?.textContent.includes('请求正文')", 'body loaded');
        await page.screenshot(`gateway-console-${suffix}.png`);
        // Existing add gateway wizard still available on model library
        await page.js("adminApp.closeModals()");
        if (mobile) {
          await page.click('.mobile-bottom-tab[data-tab-action="browse"]');
          await page.wait("document.querySelector('#mobileBrowsePage')?.classList.contains('active')", 'mobile browse page active again');
          await page.wait("document.querySelector('[data-browse-target=\"adminModelLibrary\"]') !== null", 'mobile browse row for adminModelLibrary');
          await page.click('[data-browse-target="adminModelLibrary"]');
        } else {
          await page.click('.sidebar .blora-sidebar-nav__link[data-value="adminModelLibrary"]');
        }
        await page.wait("document.querySelector('#adminModelLibraryPage')?.classList.contains('active')", 'model library active');
        await page.wait("(() => [...document.querySelectorAll('button')].some(b => b.textContent.includes('添加网关系统')) )()", 'add gateway system button exists');
        // close any active detail
        if (await page.js("document.querySelector('#gatewayRequestDetailModal[open]') !== null")) await page.js("adminApp.closeModals()");
      };
      await openConsole(1440, 900, 'desktop');
      await openConsole(390, 844, 'mobile');
      assert.equal(page.errors.length, 0, `runtime exceptions: ${JSON.stringify(page.errors)}`);
      console.log('PASS gateway-console browser: desktop 1440 and mobile 390, overview/key usage/requests/models, retry filter, detail timeline, lazy content, add-gateway entry');
    } finally {
      try { page?.close(); } catch (_) {}
      chrome.kill('SIGKILL');
      fs.rmSync(chromeData, { recursive: true, force: true });
      if (chromeErr && !chromeErr.includes('DevTools listening')) console.error('chrome stderr tail:', chromeErr.slice(-500));
    }
    await pool.end();
  } catch (error) {
    if (server) console.error('SERVER ERRORS', server.errors().slice(-3000));
    throw error;
  } finally {
    upstream.closeAllConnections?.(); await new Promise(r => upstream.close(r));
    if (server) await server.stop().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
