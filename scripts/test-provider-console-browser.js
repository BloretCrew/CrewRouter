'use strict';

// Real server + isolated PostgreSQL + headless Chrome/CDP browser verification for
// console quick-add wizard, console full provider editor and /admin regression.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('../server/scripts/test-support/isolated-postgres');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SCRATCH = process.env.PROVIDER_BROWSER_SCRATCH || '/tmp/grok-goal-9d5908804472/implementer';
const PASSWORD = 'browser-provider-password';
const ADMIN = { username: 'browser-admin', email: 'browser-admin@example.test' };
const NORMAL = { username: 'browser-normal', email: 'browser-normal@example.test' };

class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map(); this.events = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error))); else pending.resolve(message.result);
      } else this.events.push(message);
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    let response;
    try {
      response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    } catch (error) {
      throw new Error(`${error.message} :: ${String(expression).slice(0, 160)}`);
    }
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text + ': ' + response.exceptionDetails.exception?.description);
    return response.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

function request(port, method, route, { body, cookie, csrf } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: route, method,
      headers: {
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({ status: res.statusCode, headers: res.headers, body: data, setCookie, cookie: setCookie.map(item => item.split(';')[0]).join('; ') });
      });
    });
    req.on('error', reject);
    req.setTimeout(120_000, () => req.destroy(new Error('HTTP timeout')));
    req.end(payload);
  });
}

function startEmbedded(env) {
  const script = `
    process.env.CR_SKIP_AUTOSTART = '1';
    const server = require('./server/index.js');
    server.startServer({ port: 0, host: '127.0.0.1', backgroundTasks: false, plugins: false, store: false })
      .then(handle => {
        process.stdout.write('READY ' + handle.address().port + '\\n');
        process.stdin.once('data', async () => { await server.stopServer(); process.exit(0); });
      })
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: PROJECT_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server boot timeout\n${errors}`)), 180_000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({
        child, port: Number(match[1]), logs: () => output, errors: () => errors,
        async stop() { child.stdin.write('stop\n'); await new Promise(r => child.once('exit', r)); },
      });
    });
    child.once('exit', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`server exited ${code}\n${errors}`)); });
  });
}

async function ensureAdmin(port) {
  const status = await request(port, 'GET', '/api/setup/status');
  assert.equal(status.status, 200, JSON.stringify(status.body));
  if (!status.body.needsSetup && !status.body.needsEdition) return;
  let cookie = status.cookie;
  const token = await request(port, 'GET', '/api/csrf-token', { cookie });
  cookie = `${cookie}; ${token.cookie}`.replace(/^;\s*/, '');
  for (const [route, body] of [
    ['/api/setup/edition', { edition: 'team' }],
    ['/api/setup/mode', { mode: 'passport' }],
    ['/api/setup/admin', { ...ADMIN, password: PASSWORD }],
  ]) {
    const res = await request(port, 'POST', route, { body, cookie, csrf: token.body.token });
    assert.equal(res.status, 200, `${route}: ${JSON.stringify(res.body)}`);
  }
}

async function login(port, account) {
  const token = await request(port, 'GET', '/api/csrf-token');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: account.email, password: PASSWORD },
    cookie: token.cookie,
    csrf: token.body.token,
  });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.body)}`);
  const sessionCookie = res.cookie;
  const sessionToken = await request(port, 'GET', '/api/csrf-token', { cookie: sessionCookie });
  assert.equal(sessionToken.status, 200);
  return { cookie: sessionCookie, csrf: sessionToken.body.token, setCookies: res.setCookie };
}

function parseCookie(cookieHeader) {
  const [name, ...rest] = String(cookieHeader || '').split('=');
  return { name, value: rest.join('=') };
}

async function ensureNormalUser(pool) {
  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [NORMAL.email]);
  if (existing.rows.length) return;
  const admin = await pool.query('SELECT password_hash FROM users WHERE email = $1', [ADMIN.email]);
  assert(admin.rows.length === 1);
  await pool.query(
    'INSERT INTO users (username, email, password_hash, is_admin, balance) VALUES ($1, $2, $3, FALSE, 10)',
    [NORMAL.username, NORMAL.email, admin.rows[0].password_hash]
  );
}

async function main() {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const cluster = createIsolatedPostgres('provider-browser');
  const connection = cluster.connection;
  const upstreamServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
  });
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  const upstreamOrigin = `http://127.0.0.1:${upstreamServer.address().port}`;
  const env = {
    ...process.env,
    CR_SKIP_AUTOSTART: '1',
    CR_DB_HOST: connection.host,
    CR_DB_PORT: String(connection.port),
    CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user,
    CR_DB_PASSWORD: connection.password,
    CR_SESSION_SECRET: 'provider-browser-isolated-session-secret',
    CR_RUNTIME: 'server',
    CR_EDITION: 'team',
    CR_PROVIDER_PRIVATE_ORIGINS: upstreamOrigin,
    CRW_MASTER_KEY: 'provider-browser-master-key',
    NODE_ENV: 'test',
  };
  let server, chrome, cdp, pool;
  const temp = fs.mkdtempSync('/tmp/cr-provider-browser-');
  const screenshots = [];
  try {
    server = await startEmbedded(env);
    const port = server.port;
    const base = `http://127.0.0.1:${port}`;
    await ensureAdmin(port);
    pool = new Pool({ ...connection, max: 6 });
    await ensureNormalUser(pool);
    const adminLogin = await login(port, ADMIN);
    const normalLogin = await login(port, NORMAL);

    // Seed a tag and a duplicate provider for wizard duplicate detection.
    const tagRes = await request(port, 'POST', '/api/admin/provider-tags', {
      cookie: adminLogin.cookie, csrf: adminLogin.csrf,
      body: { name: 'Browser Tag', color: '#3b82f6' },
    });
    assert.equal(tagRes.status, 200, JSON.stringify(tagRes.body));
    const tagId = tagRes.body.id;
    const dupRes = await request(port, 'POST', '/api/admin/providers', {
      cookie: adminLogin.cookie, csrf: adminLogin.csrf,
      body: { name: 'Dup Provider', base_url: 'https://dup.example.test/v1', format: 'openai', enabled: true },
    });
    assert.equal(dupRes.status, 200, JSON.stringify(dupRes.body));

    chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--disable-dev-shm-usage', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-extensions',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      `--user-data-dir=${temp}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let chromeLog = '';
    chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk).slice(-12000); });
    const activePort = path.join(temp, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(activePort) && i < 150; i++) {
      if (chrome.exitCode !== null) throw new Error(`Chrome exited: ${chromeLog}`);
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(activePort), `Chrome CDP not ready: ${chromeLog}`);
    const debug = `http://127.0.0.1:${fs.readFileSync(activePort, 'utf8').split('\n')[0]}`;
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const exceptions = [];
    cdp.events.length = 0;

    const navigate = async url => {
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await cdp.send('Page.navigate', { url }); return; } catch (error) { lastError = error; await new Promise(r => setTimeout(r, 600)); }
      }
      throw lastError;
    };
    const wait = async (expression, timeout = 60000) => {
      const end = Date.now() + timeout;
      let last;
      while (Date.now() < end) {
        try { if (await cdp.evaluate(expression)) return; } catch (error) { last = error; }
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error(`wait timeout: ${expression}${last ? ` (${last.message})` : ''}`);
    };
    const click = async selector => {
      const ok = await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
      assert.ok(ok, `click ${selector}`);
    };
    const mouseClick = async selector => {
      const point = await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      assert.ok(point, `mouseClick locate ${selector}`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: point.x, y: point.y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: point.x, y: point.y });
      await new Promise(r => setTimeout(r, 180));
    };
    const setInput = async (selector, value) => {
      const ok = await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      assert.ok(ok, `set ${selector}`);
    };
    const setCookie = async cookieHeader => {
      const { name, value } = parseCookie(cookieHeader);
      await cdp.send('Network.setCookie', { name, value, url: base, path: '/', httpOnly: true, sameSite: 'Lax' });
    };
    const screenshot = async name => {
      if (process.env.SKIP_SCREENSHOTS === '1') return '';
      try {
        await cdp.send('Page.bringToFront').catch(() => {});
        const shot = await Promise.race([
          cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: false }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('screenshot timeout')), 8000)),
        ]);
        const file = path.join(SCRATCH, `browser-console-${name}.png`);
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        screenshots.push(file);
        console.log(`screenshot ${name}`);
        return file;
      } catch (error) {
        console.log(`screenshot ${name} skipped: ${error.message}`);
        return '';
      }
    };

    // ---------- Admin desktop flow ----------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await setCookie(adminLogin.cookie);
    await navigate(`${base}/console#modelLibrary`);
    try {
      await wait("typeof app !== 'undefined' && !!app.user && app.currentPage === 'modelLibrary'", 60000);
    } catch (error) {
      console.error('DEBUG boot:', JSON.stringify(await cdp.evaluate("({ href: location.href, ready: document.readyState, app: typeof app, user: !!window.app?.user, page: window.app?.currentPage, title: document.title, body: document.body?.innerText?.slice(0, 300) })").catch(e => ({ error: e.message }))));
      console.error('DEBUG boot events:', JSON.stringify(cdp.events.filter(e => e.method === 'Runtime.exceptionThrown' || e.method === 'Runtime.consoleAPICalled').slice(-10)).slice(0, 4000));
      throw error;
    }
    await wait("app.user.providerManager === true");
    await wait("!document.getElementById('libraryQuickAddSystemProvider').hidden");
    assert.equal(await cdp.evaluate("typeof window.ProviderEditor === 'undefined'"), true, 'editor script must be lazy before opening');

    await wait("app.user.providerManager === true");
    await cdp.evaluate("(() => { const modal = document.getElementById('statsConsentModal'); if (!modal) return; const btn = [...modal.querySelectorAll('button')].find(b => (b.textContent || '').includes('拒绝上报')); if (btn) btn.click(); else modal.close?.('api'); })()");
    await wait("!document.getElementById('statsConsentModal')?.hasAttribute('open')").catch(() => {});
    console.log('milestone: console loaded');
    await click('#libraryQuickAddSystemProvider');
    await wait("!!document.querySelector('[data-qa-root]')");
    await click('[data-qa-mode="manual"]');
    await wait("!!document.querySelector('[data-qa-pane=\"preview\"]:not([hidden])')");
    await setInput('#quickAddName', 'Dup Provider');
    await setInput('#quickAddBaseUrl', 'https://dup.example.test/v1');
    await wait("!!document.querySelector('#quickAddDuplicates:not([hidden])')");
    assert.match(await cdp.evaluate("document.querySelector('#quickAddDuplicates').textContent"), /编辑已有供应商/);
    assert.match(await cdp.evaluate("document.querySelector('#quickAddDuplicates').textContent"), /Dup Provider/);
    await screenshot('quick-add-duplicate');

    await setInput('#quickAddName', 'Wizard Provider');
    await setInput('#quickAddBaseUrl', `${upstreamOrigin}/v1`);
    await wait("document.querySelector('#quickAddDuplicates').hidden === true");
    await setInput('#quickAddApiKey', 'sk-wizard-key');
    console.log('milestone: wizard preview ready');
    await click('#quickAddProviderSave');
    await wait("!!document.querySelector('.provider-model-picker [data-model-list] > div')");
    await wait("document.querySelectorAll('.provider-model-picker [data-model-list] > div').length === 2");
    assert.equal(await cdp.evaluate("!!document.querySelector('.provider-model-picker-dialog [data-edit-provider]:not([hidden])')"), true, 'model picker exposes full editor entry');
    await screenshot('quick-add-model-picker');
    await click('.provider-model-picker-dialog [data-select-all]');
    await click('.provider-model-picker-dialog [data-save]');
    console.log('milestone: picker saved');
    await wait("!!document.getElementById('quickAddedTeamsList')", 25000);
    assert.match(await cdp.evaluate("document.body.textContent"), /添加到 Team/);
    await screenshot('quick-add-team-step');
    await click('#quickAddedTeamsSkip');
    await wait("!document.getElementById('quickAddedTeamsList')");

    console.log('milestone: team step done');
    const providerRow = (await pool.query("SELECT id, name, api_key, api_keys FROM providers WHERE name='Wizard Provider'")).rows[0];
    assert.ok(providerRow, 'wizard provider must be created');
    const providerId = providerRow.id;
    const originalEncryptedKey = providerRow.api_key;
    assert(originalEncryptedKey && originalEncryptedKey !== 'sk-wizard-key', 'api key must be stored encrypted');

    // Authorize models to the admin personal team so the provider appears in the console library.
    const adminRow = (await pool.query('SELECT team_id FROM users WHERE email=$1', [ADMIN.email])).rows[0];
    await pool.query(
      `INSERT INTO team_models (team_id, model_id, enabled)
       SELECT $1, m.id, TRUE FROM models m WHERE m.provider = $2
       ON CONFLICT (team_id, model_id) DO UPDATE SET enabled = TRUE`,
      [adminRow.team_id, providerId]
    );
    await cdp.evaluate("app.loadModelLibrary()");
    await wait(`(() => { const el = [...document.querySelectorAll('.model-library-provider')].find(e => e.getAttribute('data-provider-id') === ${JSON.stringify(providerId)}); return !!el; })()`, 25000);
    assert.equal(await cdp.evaluate("typeof window.ProviderEditor === 'undefined'"), true, 'editor still lazy before opening full editor');
    const openedMenu = await cdp.evaluate(`(() => {
      const provider = [...document.querySelectorAll('.model-library-provider')].find(e => e.getAttribute('data-provider-id') === ${JSON.stringify(providerId)});
      const trigger = provider?.querySelector('[data-ml-more-kind="provider"]');
      if (!trigger) return false;
      trigger.click();
      return true;
    })()`);
    assert.equal(openedMenu, true, 'provider more trigger must exist');
    const editAction = await cdp.evaluate(`(() => {
      const provider = [...document.querySelectorAll('.model-library-provider')].find(e => e.getAttribute('data-provider-id') === ${JSON.stringify(providerId)});
      const trigger = provider?.querySelector('[data-ml-more-kind="provider"]');
      if (!trigger) return null;
      const items = app._libraryItemsForLazyMenu(trigger);
      const item = items.find(entry => (entry.label || '').includes('编辑供应商'));
      return item ? item.onClick : null;
    })()`);
    assert.ok(editAction && editAction.includes('openSystemProviderEditor'), `provider menu must expose edit provider action: ${editAction}`);
    await cdp.evaluate(`(() => {
      const page = document.getElementById('modelLibraryPage');
      page.dispatchEvent(new CustomEvent('blora-select', { detail: { value: 'library-action:' + encodeURIComponent(${JSON.stringify(editAction)}) }, bubbles: true, composed: true }));
    })()`);
    console.log('milestone: clicked edit menu', JSON.stringify({ editAction }));
    try {
      await wait("!!window.ProviderEditor && window.ProviderEditor.isOpen() && !!document.querySelector('#systemProviderEditorModal[open]')", 25000);
    } catch (error) {
      console.error('DEBUG editor open:', JSON.stringify(await cdp.evaluate(`({
        pe: typeof window.ProviderEditor,
        logic: typeof window.ProviderEditorLogic,
        scripts: [...document.scripts].map(s => s.src).filter(s => s.includes('provider-editor')),
        dialogs: [...document.querySelectorAll('blora-dialog[open]')].map(d => ({ id: d.id, cls: d.className, text: (d.textContent || '').slice(0, 200) })),
        toast: document.querySelector('.app-toast, [class*=toast]')?.textContent || ''
      })`)));
      console.error('DEBUG events:', JSON.stringify(cdp.events.filter(e => e.method === 'Runtime.exceptionThrown' || e.method === 'Runtime.consoleAPICalled').slice(-8)));
      throw error;
    }
    await wait("document.querySelector('[data-pe-field=\"name\"]')?.value === 'Wizard Provider'");
    assert.equal(await cdp.evaluate("!!document.getElementById('addProviderModal') && document.getElementById('systemProviderEditorModal') !== document.getElementById('addProviderModal')"), true, 'dialog ids must not collide');
    const keyInputType = await cdp.evaluate("document.querySelector('[data-pe-key-input=\"0\"]')?.type");
    assert.equal(keyInputType, 'password', 'existing key must render in password input');
    assert.equal(await cdp.evaluate("document.querySelector('[data-pe-key-input=\"0\"]')?.value"), 'sk-wizard-key');
    await screenshot('editor-desktop');

    // Edit basic field, leave key blank (clear it), assign tag and add endpoint.
    await setInput('[data-pe-field="name"]', 'Wizard Provider Edited');
    await setInput('[data-pe-key-input="0"]', '');
    await click('[data-pe-page="6"]');
    await wait("document.querySelectorAll('[data-pe-tag]').length >= 1");
    await cdp.evaluate(`(() => { const el = document.querySelector('[data-pe-tag="${tagId}"]'); if (el) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    await click('[data-pe-page="7"]');
    await click('[data-pe-add-endpoint]');
    await setInput('[data-pe-endpoint-url="0"]', 'https://alt.example.test/v1');
    await setInput('[data-pe-endpoint-label="0"]', 'Alt Endpoint');
    await click('[data-pe-save]');
    await wait("!window.ProviderEditor.isOpen()", 25000);
    await wait("!document.querySelector('#systemProviderEditorModal')");

    console.log('milestone: editor saved');
    console.log('milestone: after editor close wait');
    const editedRow = (await pool.query('SELECT name, api_key FROM providers WHERE id=$1', [providerId])).rows[0];
    assert.equal(editedRow.name, 'Wizard Provider Edited');
    assert.equal(editedRow.api_key, originalEncryptedKey, 'blank key save must preserve original key');
    const tagAssign = (await pool.query('SELECT tag_id FROM provider_tag_assignments WHERE provider_id=$1', [providerId])).rows;
    assert.ok(tagAssign.some(row => String(row.tag_id) === String(tagId)), 'tag must be assigned');
    const endpointsRow = (await pool.query('SELECT endpoints FROM providers WHERE id=$1', [providerId])).rows[0];
    const endpointText = typeof endpointsRow.endpoints === 'string' ? endpointsRow.endpoints : JSON.stringify(endpointsRow.endpoints || []);
    assert.match(endpointText, /alt\.example\.test/);
    console.log('milestone: before secrets check');
    assert.equal(await cdp.evaluate("document.querySelectorAll('input[type=password]').length === 0 || [...document.querySelectorAll('input[type=password]')].every(el => !el.value)"), true, 'secrets must be cleared from DOM after close');
    console.log('milestone: after secrets check');

    // ---------- Mobile 390px editor ----------
    console.log('milestone: before mobile open');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 720, deviceScaleFactor: 1, mobile: true });
    await cdp.evaluate("void app.openSystemProviderEditor({ providerId: " + JSON.stringify(providerId) + " }); true");
    console.log('milestone: mobile open called');
    await wait("window.ProviderEditor.isOpen() && !!document.querySelector('#systemProviderEditorModal[open] [data-pe-root]')", 25000);
    await new Promise(r => setTimeout(r, 700));
    const mobileLayout = await cdp.evaluate(`(() => {
      const dialog = document.querySelector('#systemProviderEditorModal');
      const panel = dialog.shadowRoot?.querySelector('[part=panel], .blora-dialog__panel') || dialog;
      const r = panel.getBoundingClientRect();
      const root = dialog.querySelector('.pe-shell');
      const footer = dialog.querySelector('.pe-footer');
      const save = dialog.querySelector('[data-pe-save]');
      const fr = footer?.getBoundingClientRect();
      const sr = save?.getBoundingClientRect();
      const body = dialog.querySelector('.pe-body');
      return { width: r.width, height: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight, shell: !!root, overflow: document.documentElement.scrollWidth <= innerWidth + 1, footer: fr ? { top: fr.top, bottom: fr.bottom, height: fr.height } : null, saveVisible: !!sr && sr.width > 0 && sr.height > 0 && sr.top >= 0 && sr.bottom <= innerHeight + 1, bodyScrollable: !!body && body.scrollHeight >= body.clientHeight };
    })()`);
    assert.ok(mobileLayout.width > 0 && mobileLayout.height > 0, JSON.stringify(mobileLayout));
    assert.ok(mobileLayout.left >= -1 && mobileLayout.right <= mobileLayout.vw + 1, `mobile panel horizontal fit ${JSON.stringify(mobileLayout)}`);
    assert.ok(mobileLayout.top >= -1 && mobileLayout.bottom <= mobileLayout.vh + 1, `mobile panel vertical fit ${JSON.stringify(mobileLayout)}`);
    assert.equal(mobileLayout.shell, true);
    assert.ok(mobileLayout.footer && mobileLayout.footer.top >= 0 && mobileLayout.footer.bottom <= mobileLayout.vh + 1, `mobile footer fit ${JSON.stringify(mobileLayout)}`);
    assert.equal(mobileLayout.saveVisible, true, `mobile save button must be visible ${JSON.stringify(mobileLayout)}`);
    await screenshot('editor-mobile-390');
    await click('[data-pe-cancel]');
    await wait("!window.ProviderEditor.isOpen()");
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // ---------- /admin regression ----------
    console.log('milestone: mobile done');
    await navigate(`${base}/admin#adminModelLibrary`);
    await wait("typeof adminApp !== 'undefined' && !!adminApp.user && adminApp.user.isAdmin === true && !!adminApp.currentPage", 60000);
    await cdp.evaluate("window.CrewShell?.ensurePageAssets ? window.CrewShell.ensurePageAssets('team', 'adminProviders').then(() => true) : true");
    await wait("typeof adminApp.editProviderById === 'function' && adminApp.editProviderById.__crLazyStub !== true", 60000);
    await cdp.evaluate(`void adminApp.editProviderById(${JSON.stringify(providerId)}); true`);
    try {
      await wait("!!document.querySelector('#addProviderModal[open]') && document.querySelector('#providerName')?.value === 'Wizard Provider Edited'", 25000);
    } catch (error) {
      console.error('DEBUG admin:', JSON.stringify(await cdp.evaluate(`({
        href: location.href, page: adminApp?.currentPage, admin: adminApp?.user?.isAdmin,
        modal: !!document.getElementById('addProviderModal'), open: document.getElementById('addProviderModal')?.hasAttribute('open'),
        name: document.getElementById('providerName')?.value,
        list: document.getElementById('adminProvidersList')?.textContent?.slice(0, 200)
      })`)));
      console.error('DEBUG admin events:', JSON.stringify(cdp.events.filter(e => e.method === 'Runtime.exceptionThrown' || e.method === 'Runtime.consoleAPICalled').slice(-8)).slice(0, 3000));
      throw error;
    }
    await screenshot('admin-editor-regression');
    await click('#providerEditorCancel');
    await wait("!document.querySelector('#addProviderModal[open]')");

    // ---------- Normal user (team non-admin) ----------
    console.log('milestone: admin regression done');
    await cdp.send('Network.clearBrowserCookies');
    await setCookie(normalLogin.cookie);
    await navigate(`${base}/console#modelLibrary`);
    await wait("typeof app !== 'undefined' && !!app.user && app.currentPage === 'modelLibrary'", 30000);
    await wait("app.user.providerManager === false");
    assert.equal(await cdp.evaluate("document.getElementById('libraryQuickAddSystemProvider').hidden === true"), true, 'normal user must not see quick-add entry');
    assert.equal(await cdp.evaluate("typeof window.ProviderEditor === 'undefined'"), true, 'normal user must not load editor script');
    const denied = await cdp.evaluate(`fetch('/api/admin/providers?page=1&limit=10', { credentials: 'same-origin' }).then(r => r.status)`);
    assert.equal(denied, 403, 'normal user provider API must be 403');
    const refused = await cdp.evaluate("(async () => { await app.openSystemProviderEditor({ providerId: " + JSON.stringify(providerId) + " }); return typeof window.ProviderEditor === 'undefined'; })()");
    assert.equal(refused, true, 'normal user cannot open editor');

    const runtimeExceptions = cdp.events.filter(event => event.method === 'Runtime.exceptionThrown');
    assert.equal(runtimeExceptions.length, 0, `uncaught browser exceptions: ${JSON.stringify(runtimeExceptions)}`);

    const summary = {
      adminProviderManager: true,
      wizardProviderCreated: providerId,
      wizardTeamStep: true,
      editorSaved: { name: editedRow.name, keyPreserved: editedRow.api_key === originalEncryptedKey, tag: true, endpoint: true },
      mobileLayout,
      adminRegression: true,
      normalProviderManager: false,
      normalApiStatus: denied,
      screenshots,
      browserExceptions: 0,
    };
    fs.writeFileSync(path.join(SCRATCH, 'browser-console-result.json'), JSON.stringify(summary, null, 2));
    console.log('PASS provider console browser: quick-add preview/duplicate/save/models/team, console full editor desktop+mobile, key preservation, /admin regression, normal user denied');
    console.log(JSON.stringify(summary));
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null && chrome.pid) {
      const exited = once(chrome, 'exit');
      chrome.kill('SIGTERM');
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
      if (chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGKILL');
        await exited;
      }
    }
    await pool?.end().catch(() => {});
    await server?.stop().catch(() => {});
    upstreamServer.close();
    try { cluster.stop(); } catch (_) {}
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
