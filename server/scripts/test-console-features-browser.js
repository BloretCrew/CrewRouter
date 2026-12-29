'use strict';

// 浏览器验收：真实服务 + 隔离 PostgreSQL + 真实 Chromium。
// API Key per-key 治理配置与用量进度、调用记录用途筛选与详情拆解、四协议接入示例入口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.resolve(__dirname, '../..');
const PASSWORD = 'console-features-password';
const ADMIN = { username: 'cf-admin', email: 'cf-admin@example.test' };
const OUT = process.env.CF_BROWSER_OUT || '/tmp/console-features';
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

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const cluster = createIsolatedPostgres('console-features');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-cf', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'cf-served',
      choices: [{ index: 0, message: { role: 'assistant', content: 'cf-ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const conn = cluster.connection;
  const env = { ...process.env, CR_SKIP_AUTOSTART: '1', CR_DB_HOST: conn.host, CR_DB_PORT: String(conn.port), CR_DB_NAME: conn.database,
    CR_DB_USER: conn.user, CR_DB_PASSWORD: conn.password, CR_SESSION_SECRET: 'console-features-isolated-secret', CR_RUNTIME: 'server', CR_EDITION: 'team',
    NODE_ENV: 'test', CR_PROVIDER_PRIVATE_ORIGINS: upstreamOrigin, CRW_MASTER_KEY: 'console-features-master-key' };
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
    await pool.query(`INSERT INTO providers (id, name, base_url, api_key, format, enabled) VALUES ('cf-p','CF Provider',$1,'cf-up-secret','openai',TRUE)`, [upstreamOrigin]);
    const modelId = 'cf-model';
    await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,context_window,model_kind,output_kind) VALUES ($1,'CF Model','cf-p',TRUE,$1,32000,'chat','chat')`, [modelId]);
    await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE) ON CONFLICT DO NOTHING', [admin.team_id, modelId]);
    const createdKey = await request(port, 'POST', '/api/user/api-keys', {
      body: { name: 'Browser Governance Key' }, headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
    });
    assert.equal(createdKey.status, 200, JSON.stringify(createdKey.body));
    const key = createdKey.body;
    await pool.query('INSERT INTO api_key_models (api_key_id, model_id, enabled, sort_order) VALUES ($1,$2,TRUE,0)', [key.id, modelId]);
    await pool.query('UPDATE api_keys SET current_model_id = $1 WHERE id = $2', [modelId, key.id]);

    const govInit = await request(port, 'PUT', `/api/user/api-keys/${key.id}/governance`, {
      body: { maxConcurrency: 1, maxSessions: 1, sessionIdleTtlSeconds: 1800, noQueue: false, limits: [{ metric: 'requests', window: 'day', limitValue: 5 }] },
      headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
    });
    assert.equal(govInit.status, 200, JSON.stringify(govInit.body));
    const chat = await request(port, 'POST', '/v1/chat/completions', {
      body: { model: modelId, messages: [{ role: 'user', content: 'governance usage seed' }] },
      headers: { Authorization: `Bearer ${key.key}` },
    });
    assert.equal(chat.status, 200, JSON.stringify(chat.body));
    await sleep(200);
    const limitId = Number((await pool.query('SELECT id FROM api_key_limits WHERE api_key_id = $1', [key.id])).rows[0].id);
    await pool.query(`INSERT INTO api_key_limit_usage(limit_id, period_key, used, updated_at)
      SELECT $1, to_char(NOW() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD'), 1, NOW()
      ON CONFLICT (limit_id, period_key) DO UPDATE SET used = GREATEST(api_key_limit_usage.used, 1)`, [limitId]);

    // Seed calls for purpose filter & breakdown in usage logs
    const seedCall = async (id, purpose, semantics, callPurpose, extra = {}) => {
      await pool.query(`INSERT INTO usage_records
        (id, user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens,
         cache_creation_tokens, reasoning_tokens, cost, provider_id, request_type, messages, response, plugin_meta,
         created_at, latency_ms, ttft_ms, e2e_ms, queued_ms, masking_ms, connect_send_ms, error_message)
        VALUES ($1::bigint,$2::int,$3::text,$4::int,$5::bigint,$6::int,$7::int,$8::int,$9::int,$10::int,$11::numeric,
         'cf-p'::text,$12::text,$13::jsonb,$14::text,$15::jsonb,NOW() - ($16::int * INTERVAL '1 second'), 250, 80, 260, $17::int, $18::int, $19::int, $20::text)`,
      [id, admin.id, modelId, key.id, extra.tokens || 1300, 1000, 300, 100, extra.cacheWrite ?? 0, extra.reasoning ?? 0, extra.cost ?? 0.01,
        extra.requestType || 'chat', JSON.stringify([{ role: 'user', content: extra.prompt || `browser probe ${id}` }]),
        extra.response || `browser response ${id}`,
        JSON.stringify({ request_semantics: semantics, call_purpose: callPurpose }),
        40 - (id - 930000), extra.queued ?? 0, extra.masking ?? 0, extra.connect ?? 0, extra.error || null]);
    };
    await seedCall(930001, null, { type: 'primary', confidence: 'high', reason_codes: ['default_primary'] }, 'user_request', {
      cacheWrite: 77, reasoning: 88, queued: 15, masking: 7, connect: 25, tokens: 4321, prompt: 'browser primary question',
    });
    await seedCall(930002, null, { type: 'compaction', confidence: 'medium', reason_codes: ['browser-compact'] }, 'user_request', {
      prompt: 'browser compaction question', response: 'browser compaction answer', tokens: 2048,
    });
    await seedCall(930003, null, { type: 'other_automation', confidence: 'low', reason_codes: ['internal_call'] }, 'session_summary', {
      prompt: 'browser internal summary prompt', response: 'browser internal summary response', tokens: 555,
    });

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
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const load = async (route) => {
        await page.send('Page.navigate', { url: `http://127.0.0.1:${port}${route}` });
        await page.wait('document.readyState !== "loading"', `load ${route}`);
      };
      const closeConsent = async () => {
        await page.wait('!!window.app && !!app.user', 'console app ready');
        await sleep(300);
        if (await page.js("document.querySelector('#statsConsentModal[open]') !== null")) {
          await page.js("document.querySelector('#statsConsentReject')?.click()");
          await sleep(200);
        }
        await page.js('app.closeModals?.()');
      };
      const openKeyGovernance = async () => {
        await load('/console');
        await closeConsent();
        await page.js("document.querySelector('.sidebar .blora-sidebar-nav__link[data-value=\"apiKeys\"]')?.click()");
        await page.wait("document.querySelector('#apiKeysPage')?.classList.contains('active')", 'apiKeys page active');
        await page.wait(`document.querySelector('.api-key-card[data-key-id="${key.id}"]') !== null`, 'governance key card loaded');
        await page.js(`document.querySelector('#keyMoreMenu-${key.id} [data-dropdown-trigger]')?.click()`);
        await page.wait(`(() => [...document.querySelectorAll('#keyMoreMenu-${key.id} .blora-dropdown__item')].some(b => b.textContent.includes('限额与并发')))()`, 'governance menu item');
        await page.js(`(() => { const b = [...document.querySelectorAll('#keyMoreMenu-${key.id} .blora-dropdown__item')].find(x => x.textContent.includes('限额与并发')); b?.click(); })()`);
        await page.wait("document.querySelector('#keyModelsModal[open]') !== null", 'governance modal open');
        await page.wait("document.querySelector('#keyGovMaxConcurrency') !== null", 'governance form loaded');
      };

      // 1) API Key 治理页面：显示并保存
      await openKeyGovernance();
      const govFormBefore = await page.js("(() => ({ max: document.querySelector('#keyGovMaxConcurrency')?.value, sessions: document.querySelector('#keyGovMaxSessions')?.value, noQueue: document.querySelector('#keyGovNoQueue')?.checked, usage: document.querySelector('.ak-governance-usage')?.textContent, limitValue: document.querySelector('[data-limit-row] [data-field=\"limitValue\"]')?.value }))()");
      assert.equal(String(govFormBefore.max), '1', JSON.stringify(govFormBefore));
      assert.equal(String(govFormBefore.sessions), '1');
      assert.equal(govFormBefore.noQueue, false);
      assert(govFormBefore.usage.includes('requests：1 / 5'), `usage progress shown: ${govFormBefore.usage}`);
      assert.equal(String(govFormBefore.limitValue), '5');
      await page.js("(() => { const s = document.querySelector('#keyGovMaxSessions'); s.value = '2'; const q = document.querySelector('#keyGovNoQueue'); q.checked = true; })()");
      await page.js("document.querySelector('#keyModelsSaveBtn')?.click()");
      await page.wait("document.querySelector('#keyModelsModal[open]') === null", 'governance modal closed after save');
      let savedGov = null;
      for (let i = 0; i < 50; i++) {
        const r = await request(port, 'GET', `/api/user/api-keys/${key.id}/governance`, { headers: { Cookie: auth.cookie } });
        if (r.body.maxSessions === 2 && r.body.noQueue === true) { savedGov = r.body; break; }
        await sleep(100);
      }
      assert(savedGov, 'governance changes persisted');
      assert.equal(savedGov.maxConcurrency, 1);
      assert.equal(savedGov.maxSessions, 2);
      assert.equal(savedGov.noQueue, true);
      assert.equal(savedGov.limits[0].limitValue, 5);
      await page.wait("document.querySelector('.api-key-card[data-key-id=\"" + key.id + "\"]').textContent.includes('会话 2')", 'card chip updated after save');
      const cardText = await page.js(`document.querySelector('.api-key-card[data-key-id="${key.id}"]').textContent`);
      assert(cardText.includes('并发 1') && cardText.includes('不排队') && cardText.includes('会话 2'), `card shows governance chips: ${cardText.slice(0, 300)}`);
      await page.screenshot('console-api-key-governance.png');

      // 2) 调用记录：用途筛选、内部隐藏开关、详情拆解
      await page.js("document.querySelector('.sidebar .blora-sidebar-nav__link[data-value=\"stats\"]')?.click()");
      await page.wait("document.querySelector('#statsPage')?.classList.contains('active')", 'stats page active');
      await page.js("document.querySelector(\"[onclick=\\\"app.switchStatsTab('logs')\\\"]\")?.click()");
      await page.wait("document.querySelector('#usageLogPurposeFilter') !== null", 'usage logs tab mounted');
      await page.wait("document.querySelector('#usageLogsList')?.textContent.includes('browser primary question') || document.querySelector('#usageLogsList')?.textContent.includes('4.3K') || document.querySelector('#usageLogsList')?.textContent.includes('4.321')", 'usage logs loaded');
      const tableDefault = await page.js("document.querySelector('#usageLogsList').textContent");
      assert(tableDefault.includes('4.3K') || tableDefault.includes('4.321'), 'primary usage row shown');
      assert(tableDefault.includes('primary'), 'purpose badge shown in list');
      assert(!tableDefault.includes('session_summary'), 'internal call hidden by default');
      assert(!tableDefault.includes('other_automation'), 'internal call purpose hidden by default');
      // Filter compaction via real blora-select popup
      await page.js(`(() => { const host = document.querySelector('#usageLogPurposeFilter'); if (!host?.shadowRoot) return; host.shadowRoot.querySelector('.blora-select__trigger')?.click(); const option = host.shadowRoot.querySelector('.blora-select__option[data-value="compaction"]'); option?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); })()`);
      await page.wait("document.querySelector('#usageLogsList')?.textContent.includes('2.0K') || document.querySelector('#usageLogsList')?.textContent.includes('2.048K') || document.querySelector('#usageLogsList')?.textContent.includes('2,048')", 'compaction filter applied');
      const tableCompaction = await page.js("document.querySelector('#usageLogsList').textContent");
      assert(tableCompaction.includes('compaction'), 'compaction row remains');
      assert(!tableCompaction.includes('4.3K') && !tableCompaction.includes('4.321'), 'primary row filtered out');
      // Open detail for compaction row
      await page.js("document.querySelector('#usageLogsList [data-usage-log-idx]')?.click()");
      await page.wait("document.querySelector('#usageDetailModal[open]') !== null", 'usage detail modal open');
      await page.wait("document.querySelector('#usageDetailContent')?.textContent.includes('compaction')", 'detail loaded');
      const detailText = await page.js("document.querySelector('#usageDetailContent').textContent");
      assert(detailText.includes('请求用途') && detailText.includes('compaction') && detailText.includes('browser-compact'), 'detail shows purpose with reason');
      assert(detailText.includes('缓存写 Token') && detailText.includes('思考 Token') && detailText.includes('排队耗时') && detailText.includes('脱敏耗时') && detailText.includes('连接发送耗时'), 'detail shows breakdown labels');
      await page.js("document.querySelector('#usageDetailModal')?.close?.() || document.querySelector('#usageDetailModal')?.removeAttribute('open')");
      await sleep(150);
      // Show all rows again (clear filter) then inspect primary row detail breakdown values
      await page.js(`(() => { const host = document.querySelector('#usageLogPurposeFilter'); if (!host?.shadowRoot) return; host.shadowRoot.querySelector('.blora-select__trigger')?.click(); const option = host.shadowRoot.querySelector('.blora-select__option[data-value=""]'); option?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true })); })()`);
      await page.wait("document.querySelector('#usageLogsList')?.textContent.includes('primary')", 'all purpose rows restored');
      // Pick seeded primary usage row (4.3K tokens) by idx attribute
      const primaryIdx = await page.js("(() => { const row = [...document.querySelectorAll('#usageLogsList tr[data-usage-log-idx]')].find(r => r.textContent.includes('4.3K') || r.textContent.includes('4.321')); return row?.getAttribute('data-usage-log-idx'); })()");
      assert(primaryIdx != null, 'primary row index found');
      await page.js(`document.querySelector('#usageLogsList tr[data-usage-log-idx="${primaryIdx}"]')?.click()`);
      await page.wait("document.querySelector('#usageDetailModal[open]') !== null", 'primary detail modal open');
      await page.wait("document.querySelector('#usageDetailContent')?.textContent.includes('default_primary')", 'primary detail loaded');
      const primaryDetail = await page.js("document.querySelector('#usageDetailContent').textContent");
      assert(primaryDetail.includes('default_primary') && primaryDetail.includes('high'), 'detail includes confidence/reason');
      assert(primaryDetail.includes('77') && primaryDetail.includes('88') && /15(ms)?/.test(primaryDetail) && /7(ms)?/.test(primaryDetail) && /25(ms)?/.test(primaryDetail), 'detail includes breakdown values');
      await page.screenshot('console-usage-logs-detail.png');
      await page.js("document.querySelector('#usageDetailModal')?.close?.() || document.querySelector('#usageDetailModal')?.removeAttribute('open')");

      // 3) 四协议接入示例入口
      await page.js("document.querySelector('.sidebar .blora-sidebar-nav__link[data-value=\"apiKeys\"]')?.click()");
      await page.wait("document.querySelector('#apiKeysPage')?.classList.contains('active')", 'apiKeys page active again');
      await page.wait(`document.querySelector('.api-key-card[data-key-id="${key.id}"]') !== null`, 'key card present again');
      await page.js(`document.querySelector('#keyMoreMenu-${key.id} [data-dropdown-trigger]')?.click()`);
      await page.wait(`(() => [...document.querySelectorAll('#keyMoreMenu-${key.id} .blora-dropdown__item')].some(b => b.textContent.includes('客户端配置')))()`, 'client config menu item');
      await page.js(`(() => { const b = [...document.querySelectorAll('#keyMoreMenu-${key.id} .blora-dropdown__item')].find(x => x.textContent.includes('客户端配置')); b?.click(); })()`);
      await page.wait("document.querySelector('#configToolSelectModal[open]') !== null", 'config tool modal open');
      await page.wait("(() => [...document.querySelectorAll('.config-tool-option')].some(b => b.textContent.includes('协议接入示例')))()", 'connect protocols option exists');
      await page.js("(() => { const b = [...document.querySelectorAll('.config-tool-option')].find(x => x.textContent.includes('协议接入示例')); b?.click(); })()");
      await page.wait("document.querySelector('#configOutputModal[open]') !== null", 'config output modal open');
      await page.wait("document.querySelector('#configOutputContent')?.value.includes('openai_chat')", 'protocol examples generated');
      const protocolsValue = await page.js("document.querySelector('#configOutputContent').value");
      for (const protocol of ['openai_chat', 'openai_responses', 'anthropic_messages', 'gemini']) {
        assert(protocolsValue.includes(`data-protocol="${protocol}"`), `protocol ${protocol} rendered`);
      }
      assert(protocolsValue.includes('OpenAI Chat Completions') && protocolsValue.includes('OpenAI Responses') && protocolsValue.includes('Anthropic Messages') && protocolsValue.includes('Gemini generateContent'));
      assert(protocolsValue.includes('curl') && protocolsValue.includes('requests.post') && protocolsValue.includes('fetch('), 'three snippet types present');
      await page.screenshot('console-connect-examples.png');

      assert.equal(page.errors.length, 0, `runtime exceptions: ${JSON.stringify(page.errors)}`);
      console.log('PASS console features browser: per-key governance config & progress, usage purpose filter/detail breakdown, four-protocol connect examples');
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
