'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const speakeasy = require('speakeasy');

class ChromePage {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.open = new Promise((resolve, reject) => { this.socket.onopen = resolve; this.socket.onerror = reject; });
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Chrome timeout: ${method}`)); }, 15000);
      this.pending.set(id, message => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async js(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  async click(selector, until) {
    const query = `document.querySelector(${JSON.stringify(selector)})`;
    const point = await until(() => this.js(`(async () => {
      const e = ${query};
      if (!e?.getClientRects().length) return null;
      const center = () => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
      const hit = ({ x, y }) => e.contains(document.elementFromPoint(x, y));
      if (!hit(center())) e.scrollIntoView({ block: 'center', behavior: 'instant' });
      const first = center();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const point = center();
      return Math.abs(first.x - point.x) < 1 && Math.abs(first.y - point.y) < 1 && hit(point) ? point : null;
    })()`)).catch(() => { throw new Error(`Chrome click target unavailable: ${selector}`); });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }

  async type(text) {
    await this.send('Input.insertText', { text });
  }
}

async function verifyBrowser({ base, browserSession, admin, pool, userId, secret, freePort, until, output }) {
  const debugging = `http://127.0.0.1:${await freePort()}`;
  const chromeData = fs.mkdtempSync(path.join(output, 'chrome-'));
  const chrome = spawn('google-chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--disable-features=GCMDriver', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', '--no-first-run',
    `--user-data-dir=${chromeData}`, `--remote-debugging-port=${new URL(debugging).port}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = new Promise(resolve => chrome.once('close', resolve));
  let page, chromeErrors = '';
  chrome.stderr.on('data', chunk => { chromeErrors += chunk; });
  chrome.on('error', error => { chromeErrors += error.message; });
  try {
    await until(async () => {
      if (chrome.exitCode !== null) throw new Error(`Chrome exit=${chrome.exitCode}`);
      try { return (await fetch(`${debugging}/json/version`)).ok; } catch { return false; }
    });
    const target = await fetch(`${debugging}/json/new?about:blank`, { method: 'PUT' }).then(response => response.json());
    page = new ChromePage(target.webSocketDebuggerUrl);
    for (const domain of ['Page', 'Runtime', 'Network', 'WebAuthn']) await page.send(`${domain}.enable`);
    await page.send('Network.setBlockedURLs', { urls: ['https://*'] });
    const { authenticatorId } = await page.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    } });
    const wait = expression => until(() => page.js(expression)).catch(error => { throw new Error(`Chrome wait: ${expression}`, { cause: error }); });
    const click = selector => page.click(selector, until);
    const load = async route => {
      await page.send('Page.navigate', { url: `${base}${route}` });
      await wait(`location.href === ${JSON.stringify(`${base}${route}`)} && document.readyState !== 'loading'`);
    };
    const cookie = async client => {
      for (const entry of client.cookieJar) await page.send('Network.setCookie', { url: base, name: entry.name, value: entry.value, path: '/' });
    };
    const width = (w, h) => page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
    const screenshot = async name => fs.writeFileSync(path.join(output, `oauth-${name}.png`), Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64'));
    const consoleKeys = async () => {
      await load('/console');
      await wait('!!window.app?.user');
      if (await page.js('innerWidth < 768')) await click('#sidebarToggle');
      await click(`${await page.js('innerWidth < 768') ? '#mobileSidebarDrawer' : '.sidebar'} .blora-sidebar-nav__link[data-value="apiKeys"]`);
      await wait("document.querySelector('#apiKeysPage').classList.contains('active')");
    };
    const start = async (client_id, scope) => {
      const response = await fetch(`${base}/oauth/device/code`, { method: 'POST', body: new URLSearchParams({ client_id, scope }) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const token = async (client_id, device_code) => {
      const response = await fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams({ client_id, device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const device = grant => load(new URL(grant.verification_uri_complete).pathname + new URL(grant.verification_uri_complete).search);

    await width(1280, 900);
    await cookie(browserSession);
    await consoleKeys();
    await wait("document.querySelector('#oauthAuthorizationsList').textContent.includes('暂无活跃授权')");
    assert.equal(await page.js("typeof require === 'undefined' && typeof module === 'undefined' && !!window.OAuthClientIcon"), true);
    await page.send('Network.setBlockedURLs', { urls: ['https://*', `${base}/oauth/authorizations`] });
    await consoleKeys();
    await wait("!!document.querySelector('#oauthAuthorizationsList [role=alert]') && !document.querySelector('#oauthAuthorizationsList').hasAttribute('aria-busy')");
    await page.send('Network.setBlockedURLs', { urls: ['https://*'] });
    await consoleKeys();
    await wait("document.querySelector('#oauthAuthorizationsList').textContent.includes('暂无活跃授权')");
    console.log('Chrome desktop: application list request failure and recovery through the real page');
    await click('.sidebar .blora-sidebar-nav__link[data-value="settings"]');
    await click('[data-settings-category="security"]');
    await click('[onclick="app.registerPasskey()"]');
    await wait("document.querySelector('#passkeyStatus').textContent.includes('通行密钥注册成功')").catch(async error => {
      console.error(await page.js("[document.querySelector('#passkeyStatus')?.textContent, document.activeElement?.outerHTML.slice(0,200), isSecureContext, typeof app.registerPasskey]"));
      throw error;
    });
    await click('[data-dialog-confirm]');
    assert.equal((await page.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length, 1);

    const passkey = await start('crewrouter-cli', 'gateway:invoke console:write admin:manage');
    await device(passkey);
    await wait("!!document.querySelector('[data-oauth-verification] button')");
    assert.equal(await page.js("document.body.innerText.includes('console:write') && !document.body.innerText.includes('admin:manage')"), true);
    await page.js("document.querySelector('.od-code-badge').style.visibility = 'hidden'");
    await screenshot('passkey-desktop');
    await click('[data-oauth-verification] button');
    await wait("location.search === '?approved=1'");
    await token('crewrouter-cli', passkey.device_code);
    assert.equal((await pool.query('SELECT mfa_method FROM oauth_authorizations WHERE user_id=$1 AND revoked_at IS NULL', [userId])).rows[0].mfa_method, 'passkey');
    console.log('Chrome desktop: zero Key empty state, virtual authenticator registration and high-scope device approval');

    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ client_id: 'crewrouter-cli', response_type: 'code', redirect_uri: `${base}/version`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: randomBytes(16).toString('hex'), scope: 'gateway:invoke console:write' });
    await width(390, 844);
    await load(`/oauth/authorize?${params}`);
    await wait("!document.querySelector('#ocForm').hidden && !!document.querySelector('[autocomplete=one-time-code]')");
    await click('[data-oauth-verification] input');
    await screenshot('totp-mobile');
    await page.type(speakeasy.totp({ secret, encoding: 'base32' }));
    await click('[value="approve"]');
    await wait(`location.pathname === '/version' && new URLSearchParams(location.search).get('state') === ${JSON.stringify(params.get('state'))} && !!new URLSearchParams(location.search).get('code')`);
    assert.equal((await pool.query('SELECT mfa_method FROM oauth_authorizations WHERE user_id=$1 AND revoked_at IS NULL', [userId])).rows[0].mfa_method, 'totp');
    const code = await page.js("new URLSearchParams(location.search).get('code')");
    const exchange = await fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: params.get('client_id'), redirect_uri: params.get('redirect_uri'), code, code_verifier: verifier,
    }) });
    assert.equal(exchange.status, 200);
    assert.equal((await exchange.json()).scope, 'gateway:invoke console:write');
    console.log('Chrome mobile: TOTP high-scope authorization code approval and callback');

    const payload = { name: 'Browser icon fixture', type: 'public', redirectUris: [`${base}/version`], scopes: ['gateway:invoke'], logo_uri: '/icons/missing-oauth-test.svg' };
    const created = await admin.post('/api/admin/oauth-clients', payload);
    const id = created.client.client_id;
    const low = await start(id, 'gateway:invoke');
    await device(low);
    await wait("document.querySelector('img[data-oauth-icon]')?.getAttribute('src') === '/icons/oauth-app.svg'");
    assert.equal(await page.js("!document.querySelector('[data-oauth-verification] input')"), true);
    await click('[value="approve"]');
    await wait("document.body?.innerText.includes('已批准设备授权')");
    const issued = await token(id, low.device_code);
    await consoleKeys();
    await wait("document.querySelector('#oauthAuthorizationsList').textContent.includes('Browser icon fixture')");
    assert.equal(await page.js("document.querySelector('#apiKeysList').textContent.includes('暂无 API 密钥') && !document.querySelector('#oauthAuthorizationsList').textContent.includes('绑定密钥')"), true);
    await screenshot('applications-mobile');
    const app = (await browserSession.get('/oauth/authorizations')).authorizations.find(item => item.client_id === id);
    await click(`[data-revoke-app="${app.id}"]`);
    await click('[data-dialog-confirm]');
    await wait("!document.querySelector('#oauthAuthorizationsList').textContent.includes('Browser icon fixture')");
    assert.equal((await fetch(`${base}/oauth/me`, { headers: { Authorization: `Bearer ${issued.access_token}` } })).status, 401);
    console.log('Chrome mobile: low-scope approval, failed icon fallback, zero Key application list and browser revocation');

    await width(1280, 900);
    await cookie(admin);
    await load('/admin');
    await wait("typeof adminApp !== 'undefined' && adminApp?.user?.isAdmin");
    await click('.sidebar .blora-sidebar-nav__link[data-value="adminSettings"]');
    await click('[data-admin-settings-category="auth"]');
    const edit = `[onclick="adminApp.openOAuthClientDialog('${id}')"]`;
    await click(edit);
    const replace = async value => {
      await click('#oauthClientLogo');
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      if (value) await page.type(value);
      else await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    };
    await replace('/icons/oauth-cli.svg');
    await wait("document.querySelector('#oauthClientLogoPreview img').getAttribute('src') === '/icons/oauth-cli.svg'");
    await screenshot('admin-icon-desktop');
    await click('#oauthClientSaveBtn');
    await wait("!document.querySelector('#oauthClientLogo')");
    assert.equal((await admin.get('/api/admin/oauth-clients')).clients.find(client => client.client_id === id).logo_uri, '/icons/oauth-cli.svg');
    await click(edit);
    await replace('');
    await wait("document.querySelector('#oauthClientLogoPreview img').getAttribute('src') === '/icons/oauth-app.svg'");
    await click('#oauthClientSaveBtn');
    await wait("!document.querySelector('#oauthClientLogo')");
    assert.equal((await admin.get('/api/admin/oauth-clients')).clients.find(client => client.client_id === id).logo_uri, null);
    console.log('Chrome desktop: admin logo preview, save, clear and persistence verified');
    assert.deepEqual(page.errors.map(e => e.exception?.description || e.text), []);
  } catch (error) {
    if (chromeErrors) console.error(chromeErrors);
    if (page?.errors.length) console.error(page.errors.map(e => e.exception?.description || e.text));
    throw error;
  } finally {
    page?.socket.close();
    chrome.kill('SIGTERM');
    await closed;
    fs.rmSync(chromeData, { recursive: true, force: true });
  }
}

module.exports = { verifyBrowser };
