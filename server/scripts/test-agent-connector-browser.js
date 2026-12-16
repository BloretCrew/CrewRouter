'use strict';

// End-to-end browser coverage for the Blora local connector UI. The test uses
// an isolated PostgreSQL cluster, the real Core process, Chrome CDP, and a raw
// protocol client so the browser path exercises the actual HTTP/SSE relay.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const speakeasy = require('speakeasy');
const { WebSocket } = require('ws');
const { createCluster } = require('./test-oauth-clients-postgres');
const { CliClient } = require('../../cli/lib/client');
const { loginPassword } = require('../../cli/lib/auth');

class ChromePage {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.open = new Promise((resolve, reject) => {
      this.socket.onopen = resolve;
      this.socket.onerror = reject;
    });
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    this.socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails);
      // CDP responses and events share the socket. Only dispatch responses;
      // an event has no id and must not leak into a pending command result.
      if (message.id != null) this.pending.get(message.id)?.(message);
    };
  }

  async send(method, params = {}) {
    await this.open;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const detail = params.expression ? `: ${String(params.expression).slice(0, 240)}` : '';
        reject(new Error(`Chrome timeout: ${method}${detail}`));
      }, 15000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async js(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }

  async clickPoint(point) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }

  async click(selector, until) {
    const query = `document.querySelector(${JSON.stringify(selector)})`;
    const point = await until(() => this.js(`(async () => {
      const element = ${query};
      if (!element?.getClientRects().length) return null;
      const center = () => {
        const rect = element.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      };
      const hit = ({ x, y }) => element.contains(document.elementFromPoint(x, y));
      if (!hit(center())) element.scrollIntoView({ block: 'center', behavior: 'instant' });
      const first = center();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const point = center();
      return Math.abs(first.x - point.x) < 1 && Math.abs(first.y - point.y) < 1 && hit(point) ? point : null;
    })()`)).catch(() => { throw new Error(`Chrome click target unavailable: ${selector}`); });
    await this.clickPoint(point);
  }

  type(text) {
    return this.send('Input.insertText', { text });
  }

  async sessionCookie() {
    const { cookies } = await this.send('Storage.getCookies', {});
    return cookies.filter(cookie => cookie.domain === 'localhost');
  }

  async navigate(url) {
    const target = new URL(url);
    const probe = new URL(url);
    probe.searchParams.set('__navigate', String(Date.now()));
    for (const destination of [probe.href, url, url]) {
      this.socket.send(JSON.stringify({ id: ++this.id, method: 'Page.navigate', params: { url: destination } }));
      try {
        await this.waitReady(url, destination === url ? 6000 : 6000);
        return;
      } catch (_) {}
    }
    let state;
    try {
      state = await this.js(`({
        href: location.href,
        readyState: document.readyState,
        title: document.title,
        body: document.body?.innerText.slice(0, 300) || '',
      })`);
    } catch (error) {
      state = { error: error.message };
    }
    throw new Error(`Chrome navigation did not become ready: ${JSON.stringify({ expected: target.href, state })}`);
  }

  async waitReady(url, timeoutMs = 20000) {
    const started = Date.now();
    const expected = new URL(url);
    while (Date.now() - started < timeoutMs) {
      try {
        const ready = await this.js(`({
          samePage: location.origin === ${JSON.stringify(expected.origin)} && location.pathname === ${JSON.stringify(expected.pathname)},
          sameHash: location.hash === ${JSON.stringify(expected.hash)},
          ready: document.readyState !== 'loading',
        })`);
        if (ready.samePage && ready.sameHash && ready.ready) return;
      } catch (_) {}
      await sleep(50);
    }
    throw new Error(`Chrome navigation did not become ready: ${url}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function until(fn, timeoutMs = 15000, label = 'condition') {
  const started = Date.now();
  while (true) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(50);
  }
}

function connect(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_request, response) => reject(new Error(`HTTP ${response.statusCode}`)));
    ws.once('error', reject);
  });
}

function frameReader(ws) {
  const queue = [];
  const waiters = [];
  const history = [];
  ws.on('message', (raw) => {
    let frame;
    try { frame = JSON.parse(String(raw)); }
    catch (error) { console.error('FAKE_CONNECTOR_INVALID_FRAME', String(raw).slice(0, 200), error.message); return; }
    frame.receivedAt = Date.now();
    history.push(frame);
    if (frame.type === 'request' && frame.method === 'ping') {
      ws.send(JSON.stringify({ type: 'response', id: frame.id, ok: true, result: { pong: true, ts: Date.now() } }));
      return;
    }
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  return {
    raw: ws,
    history,
    send(frame) { ws.send(JSON.stringify(frame)); },
    next(match = () => true, timeoutMs = 10000) {
      const index = queue.findIndex(match);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WebSocket frame timeout')), timeoutMs);
        const waiter = (frame) => {
          if (!match(frame)) {
            queue.push(frame);
            waiters.unshift(waiter);
            return;
          }
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(waiter);
      });
    },
    request(method) {
      return this.next(frame => frame.type === 'request' && frame.method === method);
    },
    response(id) {
      return this.next(frame => frame.type === 'response' && frame.id === id);
    },
  };
}

async function waitForConnectorRequest(reader, method, since) {
  return until(() => {
    const frame = reader.history.find(item => item.type === 'request'
      && item.method === method
      && Number(item.receivedAt || 0) >= since);
    return frame || false;
  }, 30000, `connector request ${method}`);
}

async function answer(io, request, result) {
  io.send({ type: 'response', id: request.id, ok: true, result });
  return request;
}

async function hello(io, connectorId) {
  io.send({ type: 'request', id: 'hello_browser', method: 'hello', params: {
    protocolVersion: '1.0',
    connector: { id: connectorId, name: 'Browser fake connector', version: '27.0.0-beta.4' },
    capabilities: ['sessions.read', 'sessions.create', 'runs.status', 'events.history', 'runs.cancel_by_request', 'runs.model'],
    limits: { maxPromptBytes: 262144, maxEventBatch: 200, heartbeatMs: 15000, requestTimeoutMs: 30000 },
  } });
  const response = await io.response('hello_browser');
  assert.equal(response.ok, true);
  assert.equal(response.result.protocolVersion, '1.0');
}

function screenshotPath(root, name) {
  return path.join(root, `connector-${name}.png`);
}

async function navigateConsole(page, base, route = '/console#bloraAgent/chat') {
  await page.navigate(`${base}${route}`);
  const expected = new URL(`${base}${route}`);
  await until(() => page.js(`location.origin === ${JSON.stringify(expected.origin)} &&
    location.pathname === ${JSON.stringify(expected.pathname)} &&
    location.hash === ${JSON.stringify(expected.hash)} && document.readyState !== 'loading'`),
    20000, 'console navigation');
  await until(() => page.js('!!window.app?.user && !!window.BloraAgentPage'), 20000, 'console bootstrap');
  await until(() => page.js("document.querySelector('#bloraAgentPage')?.classList.contains('active')"), 20000, 'Blora Agent page');
}

const CLI = path.join(process.env.BLORA_CONSUMER_DIR || path.join(os.tmpdir(), 'blora-consumer-beta4'),
  'node_modules/.bin/blora-connector');

async function verifyBrowser({ base, connectorId, secret, pool, userId, output, username, password }) {
  const browserBase = base.replace('127.0.0.1', 'localhost');
  const debugging = `http://127.0.0.1:${await freePort()}`;
  const chromeData = fs.mkdtempSync(path.join(output, 'chrome-'));
  const chrome = spawn('google-chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking',
    '--disable-sync', '--disable-features=GCMDriver', '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND',
    '--no-first-run', `--user-data-dir=${chromeData}`, `--remote-debugging-port=${new URL(debugging).port}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeErrors = '';
  chrome.stderr.on('data', chunk => { chromeErrors += chunk; });
  let ws;
  let page;
  try {
    await until(async () => {
      if (chrome.exitCode !== null) throw new Error(`Chrome exited ${chrome.exitCode}`);
      try { return (await fetch(`${debugging}/json/version`)).ok; } catch { return false; }
    }, 20000, 'Chrome debugging endpoint');
    const target = await fetch(`${debugging}/json/new?about:blank`, { method: 'PUT' }).then(response => response.json());
    page = new ChromePage(target.webSocketDebuggerUrl);
    for (const domain of ['Page', 'Runtime', 'Network']) await page.send(`${domain}.enable`);
    const wait = (expression, timeout = 20000) => until(() => page.js(expression), timeout, expression);
    const click = (selector, timeout = 20000) => page.click(selector, (fn) => until(fn, timeout, `click ${selector}`));
    const width = (w, h) => page.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
    const screenshot = async name => fs.writeFileSync(screenshotPath(output, name), Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64'));
    const noHorizontalOverflow = async () => assert.equal(await page.js('document.documentElement.scrollWidth <= innerWidth + 1'), true);
    // Select a run location through the real <blora-select> popup. The control
    // dispatches native `input`/`change`; a regression that listens for the
    // `blora-change` event used by tabs leaves the page state untouched.
    const chooseRunLocation = async (value) => {
      await wait(`(() => {
        const select = document.getElementById('baRunLocation');
        return [...(select?.shadowRoot?.querySelectorAll('.blora-select__option') || [])]
          .some(option => option.dataset.value === ${JSON.stringify(value)});
      })()`, 10000);
      await page.js(`(() => {
        const select = document.getElementById('baRunLocation');
        select.shadowRoot.querySelector('.blora-select__trigger').click();
        const option = [...select.shadowRoot.querySelectorAll('.blora-select__option')]
          .find(item => item.dataset.value === ${JSON.stringify(value)});
        if (!option) throw new Error('run location option missing');
        option.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
        return select.value;
      })()`);
    };
    await width(1280, 900);
    await page.navigate(`${browserBase}/`);
    await wait("document.readyState !== 'loading'");
    await wait("location.pathname === '/' && !!document.querySelector('#loginInput input') && !!customElements.get('blora-field')");
    await page.send('Network.setBlockedURLs', { urls: ['https://*'] });
    await click('#loginInput input');
    await page.type(username);
    await click('#password input');
    await page.type(password);
    await click('#submitBtn');
    await wait("document.querySelector('#twoFactorForm').style.display === 'block' && !!document.querySelector('#tfaCode input')");
    await click('#tfaCode input');
    await page.type(speakeasy.totp({ secret, encoding: 'base32' }));
    await click('#tfaSubmitBtn');
    await wait("location.pathname === '/console' && !!window.app?.user && !!window.BloraAgentPage");
    assert.equal((await page.sessionCookie()).some(entry => entry.httpOnly && entry.path === '/'), true);
    await navigateConsole(page, browserBase);
    await wait("document.querySelector('#baRunLocation')?.textContent.includes('Browser fake connector')");
    if (!ioReader) ioReader = frameReader(ioRaw);
    await wait("window.BloraAgentPage.connectors.some(item => item.id === " + JSON.stringify(connectorId) + " && item.online === true)", 20000);
    await screenshot('desktop-ready');

    // The footer logout button is now a sidebar collapse toggle.
    assert.equal(await page.js("!!document.getElementById('sidebarCollapseBtn')"), true);
    await click('#sidebarCollapseBtn');
    await wait("document.querySelector('.app-container')?.classList.contains('sidebar-collapsed')");
    assert.equal(await page.js("document.querySelector('.app-container > .sidebar').getBoundingClientRect().width < 100"), true);
    await click('#sidebarCollapseBtn');
    await wait("!document.querySelector('.app-container')?.classList.contains('sidebar-collapsed')");
    assert.equal(await page.js("document.querySelector('.app-container > .sidebar').getBoundingClientRect().width > 200"), true);

    if (await page.js("!!document.querySelector('#statsConsentModal[open]')")) {
      await click('#statsConsentReject');
      await wait("!document.querySelector('#statsConsentModal[open]')");
    }
    await click('#baContextBtn');
    await click('#baConnectorManage');
    await wait("document.querySelector('[data-sudo-state]')?.dataset.active === 'true'");
    assert.equal(await page.js("!!document.querySelector('#baConnectorTotp') || !!document.querySelector('#baStepUpTotp')"), false);
    if (await page.js("document.querySelector('.ba-connector-pairing').hidden")) await click('[data-add-device]');
    await click('[data-generate-pairing]');
    await wait("document.querySelector('[data-pairing-result] .ba-pairing-result__head code')?.textContent.match(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/) !== null");
    await wait("document.querySelector('[data-pairing-result] pre code')?.textContent.includes('blora-connector pair')");
    const pairingText = await page.js("document.querySelector('[data-pairing-result]').textContent");
    assert.equal(pairingText.includes('blora-connector pair'), true);
    assert.equal(pairingText.includes(`--server ${browserBase.replace('localhost', '127.0.0.1')}`), true);
    assert.equal(pairingText.includes('crc_'), false);
    assert.ok(await page.js("document.querySelector('[data-pairing-countdown]')?.textContent.match(/^\\d+:\\d{2}$/)"));
    await screenshot('desktop-connectors');
    await click('[data-connector-close]');

    // Clearing sudo exposes the step-up UI; a successful TOTP grant retries the action.
    await page.js("fetch('/api/security/sudo',{method:'DELETE',credentials:'same-origin'}).then(r=>r.ok)");
    await click('#baContextBtn');
    await click('#baConnectorManage');
    await wait("document.querySelector('[data-sudo-state]')?.dataset.active === 'false'");
    if (await page.js("document.querySelector('.ba-connector-pairing').hidden")) await click('[data-add-device]');
    await click('[data-generate-pairing]');
    await wait("!!document.querySelector('#baStepUpTotp')");
    await screenshot('desktop-step-up');
    await click('#baStepUpTotp');
    await page.type(speakeasy.totp({ secret, encoding: 'base32' }));
    await click('[data-step-up-totp-submit]');
    await wait("document.querySelector('[data-sudo-state]')?.dataset.active === 'true'");
    await wait("document.querySelector('[data-pairing-result] .ba-pairing-result__head code')?.textContent.match(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/) !== null");
    await click('[data-connector-close]');

    // Rotation does not require another factor while sudo is active.
    await click('#baContextBtn');
    await click('#baConnectorManage');
    await wait("document.querySelector('[data-sudo-state]')?.dataset.active === 'true'");
    await click(`[data-connector-id="${connectorId}"] summary`);
    await click(`[data-rotate="${connectorId}"]`);
    await wait("document.querySelector('[data-pairing-result] pre code')?.textContent.includes('--server http://127.0.0.1')").catch(async (error) => {
      const state = await page.js(`({
        open: !!document.querySelector('blora-dialog[open]'),
        dialogs: document.querySelectorAll('blora-dialog').length,
        result: document.querySelector('[data-pairing-result]')?.innerText || '',
        statuses: window.BloraAgentPage.connectors.map(item => ({ id: item.id, status: item.status, online: item.online })),
      })`);
      throw new Error(`${error.message}: ${JSON.stringify(state)}`);
    });
    await wait("window.BloraAgentPage.connectors.find(item => item.id === " + JSON.stringify(connectorId) + ")?.status === 'active'");
    await wait("document.querySelector('.ba-connector-rotation')?.textContent.includes('等待新设备配对')");
    const rotationText = await page.js("document.querySelector('[data-pairing-result]').textContent");
    assert.equal(rotationText.includes('blora-connector pair'), true);
    assert.equal(rotationText.includes('localhost'), false);
    assert.equal(rotationText.includes('crc_'), false);
    const rotatedCode = rotationText.match(/\b[A-Z2-9]{4}-[A-Z2-9]{4}\b/)?.[0];
    assert.ok(rotatedCode);
    const connectorConfig = path.join(output, 'blora', 'connector.json');
    const cli = spawnSync(CLI, ['pair', '--server', base, '--code', rotatedCode, '--name', 'Browser rotated connector'],
      { env: { ...process.env, BLORA_CONNECTOR_CONFIG: connectorConfig }, encoding: 'utf8', timeout: 20000 });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const replacement = JSON.parse(fs.readFileSync(connectorConfig, 'utf8'));
    assert.notEqual(replacement.connectorId, connectorId);
    assert.match(replacement.token, /^crc_/);
    assert.equal(replacement.wsUrl, `${base.replace('http:', 'ws:')}/api/connectors/ws`);
    await wait("window.BloraAgentPage.connectors.find(item => item.id === " + JSON.stringify(connectorId) + ")?.status === 'revoked'", 20000);
    await screenshot('desktop-rotation');
    await click('[data-connector-close]');
    ws = await connect(`${base.replace(/^http:/, 'ws:')}/api/connectors/ws`, replacement.token);
    ioReader = frameReader(ws);
    await hello(ioReader, replacement.connectorId);
    await page.js("window.BloraAgentPage.refreshConnectorLocation()");
    await wait("window.BloraAgentPage.connectors.find(item => item.id === " + JSON.stringify(replacement.connectorId) + ")?.online === true");

    const localValue = `local:${replacement.connectorId}`;
    await chooseRunLocation(localValue);
    await wait("window.BloraAgentPage.runLocation === 'local'");
    assert.equal(await page.js("window.BloraAgentPage.connectorId"), replacement.connectorId);
    assert.equal(await page.js("document.getElementById('baRunLocation').value"), localValue);
    await click('#baInput');
    await page.type('Browser stream test');
    const before = Date.now();
    await click('#baSend');
    const create = await ioRequest(ws, 'sessions.create');
    assert.equal(create.params.title, 'Browser stream test');
    await answer(ioReader, create, { sessionId: 'ses_browser', title: 'Browser stream test', lastSequence: 0 });
    const run = await ioRequest(ws, 'runs.start');
    assert.equal(run.params.prompt, 'Browser stream test');
    assert.equal(run.params.model, 'browser-model');
    assert.equal(run.params.permission, 'default');
    assert.match(run.params.requestId, /^req_[A-Za-z0-9-]+$/);
    await answer(ioReader, run, { sessionId: 'ses_browser', requestId: run.params.requestId, runId: 'run_browser_1', status: 'running', lastSequence: 0 });
    await wait("window.BloraAgentPage.localThreadId");
    const subscribe = await ioRequest(ws, 'events.subscribe');
    assert.equal(subscribe.params.sessionId, 'ses_browser');
    await answer(ioReader, subscribe, { subscriptionId: 'sub_browser', sessionId: 'ses_browser', runId: null, after: subscribe.params.after });
    await sendEvent(ws, 'run.event', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      sequence: 1, event: { sequence: 1, type: 'assistant.delta', payload: { text: 'streamed ' } } });
    await wait("document.querySelector('#baThread').textContent.includes('streamed ')");
    await sendEvent(ws, 'run.event', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      sequence: 2, event: { sequence: 2, type: 'assistant.delta', payload: { text: 'reply' } } });
    await wait("document.querySelector('#baThread').textContent.includes('streamed reply')");
    assert.equal(await page.js("document.querySelector('#baThread').textContent.includes('Browser stream test')"), true);
    assert.ok(Date.now() - before < 15000);

    // Tool calls and reasoning render as timeline cards, not just the final
    // assistant text.
    await sendEvent(ws, 'run.event', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      sequence: 3, event: { sequence: 3, type: 'tool.requested', payload: {
        tool: 'bash', arguments: { command: 'echo hi' }, call_id: 'call_browser' } } });
    await wait("document.querySelector('#baThread').textContent.includes('bash')");
    await sendEvent(ws, 'run.event', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      sequence: 4, event: { sequence: 4, type: 'tool.output', payload: {
        text: 'hi from tool', call_id: 'call_browser' } } });
    await wait("document.querySelector('#baThread').textContent.includes('hi from tool')");
    await sendEvent(ws, 'run.event', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      sequence: 5, event: { sequence: 5, type: 'tool.completed', payload: {
        tool: 'bash', ok: true, call_id: 'call_browser' } } });
    await wait("!!document.querySelector('.ba-tool[data-status=\"succeeded\"]')");
    await sendEvent(ws, 'run.event', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      sequence: 6, event: { sequence: 6, type: 'assistant.reasoning', payload: { text: 'checked the browser tool' } } });
    await wait("document.querySelector('#baThread').textContent.includes('checked the browser tool')");
    await screenshot('desktop-streamed');

    await sendApproval(ws, { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId });
    await wait("!!document.querySelector('[data-local-approval]')");
    await click('[data-local-approval][data-decision="deny"]');
    const approval = await ioRequest(ws, 'approval.resolve');
    assert.equal(approval.params.approvalId, 'apr_browser');
    assert.equal(approval.params.allow, false);
    await answer(ioReader, approval, { resolved: 'apr_browser', allow: false });
    await wait("!document.querySelector('[data-local-approval]')");

    await sendInput(ws, { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId });
    await wait("!!document.querySelector('[data-input-card]')");
    // Switching pages must restore the pending question from the connector,
    // not only from the in-memory arrays.
    await page.navigate(`${browserBase}/console#bloraAgent/chat`);
    await wait('!!window.BloraAgentPage');
    const reloadSubscribe = await ioReader.next(frame => frame.type === 'request' && frame.method === 'events.subscribe', 5000);
    await answer(ioReader, reloadSubscribe, { subscriptionId: 'sub_browser_reload', sessionId: 'ses_browser',
      runId: null, after: reloadSubscribe.params.after });
    const reloadPending = await ioReader.next(frame => frame.type === 'request' && frame.method === 'pending.list', 5000);
    await answer(ioReader, reloadPending, { approvals: [], inputs: [{
      inputRequestId: 'inp_browser', sessionId: 'ses_browser', runId: 'run_browser_1',
      question: 'Environment?', options: ['staging', 'production'],
      questions: [{ id: 'q1', kind: 'single', question: 'Environment?',
        options: [{ label: 'staging' }, { label: 'production' }, { label: '其他', other: true }] }],
    }] });
    await wait("!!document.querySelector('[data-input-card]')");
    await click('input[data-local-choice="0"][value="staging"]');
    await click('[data-local-input]');
    const input = await ioRequest(ws, 'input.answer');
    assert.equal(input.params.answer, '1. Environment?：staging');
    await answer(ioReader, input, { answered: true, inputRequestId: 'inp_browser' });
    await wait("!document.querySelector('[data-local-input]')");

    await sendEvent(ws, 'run.status', { sessionId: 'ses_browser', runId: 'run_browser_1', requestId: run.params.requestId,
      status: 'running', lastSequence: 2 });
    await wait("!document.querySelector('#baStop').hidden");
    await click('#baStop');
    const cancel = await ioRequest(ws, 'runs.cancel');
    assert.equal(cancel.params.requestId, run.params.requestId);
    await answer(ioReader, cancel, { cancelled: true, sessionId: 'ses_browser', requestId: run.params.requestId, runId: 'run_browser_1' });
    assert.equal((await pool.query(`SELECT status FROM agent_connector_runs WHERE thread_id = $1 AND request_id = $2`,
      [await page.js('window.BloraAgentPage.localThreadId'), run.params.requestId])).rows[0].status, 'cancelled');
    await wait("!document.querySelector('#baSend').hidden && document.querySelector('#baStop').hidden");

    // A cancelled run releases the thread for the next run. Keep the same
    // local thread so this step verifies that a disconnect interrupts a newly
    // started run without creating another daemon session.
    await wait("!document.querySelector('#baSend').hidden");
    // The composer can resize while focus moves into it. Capture the stable
    // center first and reuse it so a reflow cannot strand the pointer outside.
    const inputPoint = await wait(`(() => {
      const element = document.querySelector('#baInput');
      if (!element) return null;
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0
        ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        : null;
    })()`);
    await page.clickPoint(inputPoint);
    await page.type('Browser interruption test');
    const interruptedSendBefore = Date.now();
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    const interruptedStart = await waitForConnectorRequest(ioReader, 'runs.start', interruptedSendBefore);
    assert.equal(interruptedStart.params.prompt, 'Browser interruption test');
    await answer(ioReader, interruptedStart, { sessionId: 'ses_browser', requestId: interruptedStart.params.requestId,
      runId: 'run_browser_2', status: 'running', lastSequence: 2 });
    const interruptedSubscribe = await waitForConnectorRequest(ioReader, 'events.subscribe', interruptedSendBefore);
    await answer(ioReader, interruptedSubscribe, { subscriptionId: 'sub_browser_2', sessionId: 'ses_browser',
      runId: null, after: interruptedSubscribe.params.after });
    await wait("!document.querySelector('#baStop').hidden");

    ioReader.raw.close();
    await until(async () => (await page.js("fetch('/api/connectors', { credentials: 'same-origin' }).then(r => r.json()).then(items => items.find(item => item.id === " + JSON.stringify(replacement.connectorId) + ")?.online)")) === false,
      10000, 'connector offline');
    await wait("!!document.querySelector('[data-local-review]')");
    assert.equal(await page.js("document.querySelector('#baConnectorStatus').textContent.includes('人工核查')"), true);
    await click('[data-local-review]');
    await wait("document.querySelector('[data-local-review]')?.textContent.includes('继续运行')");
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM agent_connector_runs WHERE thread_id = $1 AND status = 'running'`,
      [await page.js('window.BloraAgentPage.localThreadId')])).rows[0].count, 0);
    await page.js("window.BloraAgentPage.refreshConnectorLocation()");
    await wait("window.BloraAgentPage.connectors.find(item => item.id === " + JSON.stringify(replacement.connectorId) + ")?.online === false", 10000);

    ws = await connect(`${base.replace(/^http:/, 'ws:')}/api/connectors/ws`, replacement.token);
    const io = frameReader(ws);
    await hello(io, replacement.connectorId);
    await page.js("window.BloraAgentPage.refreshConnectorLocation()");
    await wait("window.BloraAgentPage.connectors.find(item => item.id === " + JSON.stringify(replacement.connectorId) + ")?.online === true");
    const resumedBefore = Date.now();
    await click('[data-local-review]');
    const resumedStart = await waitForConnectorRequest(io, 'runs.start', resumedBefore);
    assert.equal(resumedStart.params.prompt, 'Browser interruption test');
    assert.notEqual(resumedStart.params.requestId, interruptedStart.params.requestId);
    await answer(io, resumedStart, { sessionId: 'ses_browser', requestId: resumedStart.params.requestId,
      runId: 'run_browser_resumed', status: 'running', lastSequence: 2 });
    const resumedSubscribe = await waitForConnectorRequest(io, 'events.subscribe', resumedBefore);
    await answer(io, resumedSubscribe, { subscriptionId: 'sub_browser_resumed', sessionId: 'ses_browser',
      runId: null, after: resumedSubscribe.params.after });
    await wait("!document.querySelector('[data-local-review]')");
    await wait("!document.querySelector('#baStop').hidden");
    await sendEvent(io, 'run.status', { sessionId: 'ses_browser', runId: 'run_browser_resumed',
      requestId: resumedStart.params.requestId, status: 'cancelled', lastSequence: 2 });
    await wait("document.querySelector('#baStop').hidden");
    await click('#baContextBtn');
    await click('#baConnectorManage');
    await wait("document.querySelector('[data-sudo-state]')?.dataset.active === 'true'");
    await click(`[data-connector-id="${replacement.connectorId}"] summary`);
    await click(`[data-revoke="${replacement.connectorId}"]`);
    await click('[data-dialog-confirm]');
    await wait("window.BloraAgentPage.connectors.find(item => item.id === " + JSON.stringify(replacement.connectorId) + ")?.status === 'revoked'");
    await screenshot('desktop-revoked');
    await click('[data-connector-close]');

    // Switching to cloud mode restores the normal composer even when the
    // previous local view was streaming.
    await page.js("window.BloraAgentPage.setStreaming(true)");
    await chooseRunLocation('cloud');
    await wait("window.BloraAgentPage.runLocation === 'cloud'");
    await wait("!document.querySelector('#baSend').hidden && document.querySelector('#baStop').hidden");

    await width(390, 844);
    await page.navigate(`${browserBase}/console#bloraAgent/chat`);
    await wait('document.readyState !== \'loading\'');
    await wait('!!window.app?.user && !!window.BloraAgentPage');
    const mobileSubscribe = await ioReader.next(frame => frame.type === 'request' && frame.method === 'events.subscribe', 3000).catch(() => null);
    if (mobileSubscribe) await answer(ioReader, mobileSubscribe, { subscriptionId: 'sub_browser_mobile',
      sessionId: 'ses_browser', runId: null, after: mobileSubscribe.params.after });
    const mobilePending = await ioReader.next(frame => frame.type === 'request' && frame.method === 'pending.list', 3000).catch(() => null);
    if (mobilePending) await answer(ioReader, mobilePending, { approvals: [], inputs: [] });
    await noHorizontalOverflow();
    await screenshot('mobile');
    assert.deepEqual(page.errors, []);
    console.log('Connector browser: desktop pairing, streamed reply, cancel, approval, input, interruption review, rotation and revoke; mobile overflow clean; no runtime errors.');
    return { replacementConnectorId: replacement.connectorId };
  } catch (error) {
    if (chromeErrors) console.error(chromeErrors.slice(-4000));
    throw error;
  } finally {
    try { ws?.close(); } catch (_) {}
    try { page?.socket?.close(); } catch (_) {}
    if (chrome.exitCode === null) chrome.kill('SIGTERM');
    await Promise.race([new Promise(resolve => chrome.once('exit', resolve)), sleep(5000)]);
    fs.rmSync(chromeData, { recursive: true, force: true });
  }
}

let ioReader;
let ioRaw;
function ioRequest(socket, method) {
  const reader = socket?.raw ? socket : ioReader;
  if (!reader) throw new Error('Fake connector socket is not connected');
  return reader.request(method);
}

function sendEvent(socket, event, payload) {
  const io = socket?.raw ? socket : ioReader;
  if (io.raw.readyState !== WebSocket.OPEN) throw new Error(`Fake connector socket is not open for ${event}`);
  io.send({ type: 'event', event, payload });
}

function sendApproval(ws, ids) {
  return sendEvent(ws, 'approval.requested', { ...ids, approvalId: 'apr_browser', capability: 'shell.exec', summary: 'Run browser fixture' });
}

function sendInput(ws, ids) {
  return sendEvent(ws, 'input.requested', {
    ...ids,
    inputRequestId: 'inp_browser',
    question: 'Environment?',
    options: ['staging', 'production'],
    questions: [{
      id: 'q1',
      kind: 'single',
      question: 'Environment?',
      options: [{ label: 'staging' }, { label: 'production' }, { label: '其他', other: true }],
    }],
  });
}

async function main() {
  let cluster;
  try {
    cluster = createCluster();
    const pool = new Pool({ ...cluster.connection, max: 8 });
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-connector-browser-'));
    const config = path.join(root, 'config.json');
    const connectorConfig = path.join(root, 'blora', 'connector.json');
    let service;
    let logs = '';
    try {
      fs.writeFileSync(config, JSON.stringify({
        demo: false, runtime: 'server', edition: 'team',
        app: { sessionSecret: randomBytes(32).toString('hex'), publicOrigin: base },
        loginReport: { enabled: false }, statsReport: { enabled: false },
      }));
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CR_|CRW_|CREWROUTER_|PG|DATABASE_URL$|ORIGIN$|RP_ID$|OAUTH_ISSUER$)/.test(key)));
      Object.assign(env, {
        CR_SKIP_AUTOSTART: '1', CR_CONFIG_PATH: config, CR_EDITION: 'team', CR_DEMO: 'false',
        CR_DB_HOST: cluster.connection.host, CR_DB_PORT: String(cluster.connection.port),
        CR_DB_NAME: cluster.connection.database, CR_DB_USER: cluster.connection.user,
        CR_DB_PASSWORD: cluster.connection.password, CR_APP_PUBLIC_ORIGIN: base,
        CR_SESSION_SECRET: randomBytes(32).toString('hex'), CR_LOGIN_REPORT_ENABLED: 'false',
        CR_STATS_REPORT_ENABLED: 'false',
      });
      service = spawn(process.execPath, ['-e', `require('./server/index').startServer({port:${port},host:'127.0.0.1',backgroundTasks:false,plugins:false,store:false}).catch(error=>{console.error(error);process.exit(1)})`],
        { cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
      service.stdout.on('data', chunk => { logs += chunk; });
      service.stderr.on('data', chunk => { logs += chunk; });
      await until(async () => {
        if (service.exitCode !== null) throw new Error(`Server exited ${service.exitCode}\n${logs}`);
        try { return (await fetch(`${base}/api/version`)).ok; } catch { return false; }
      }, 90000, 'server startup');

      const setup = new CliClient({ baseUrl: base });
      await setup.post('/api/setup/edition', { edition: 'team' });
      await setup.post('/api/setup/mode', { mode: 'passport' });
      const password = randomBytes(18).toString('hex');
      await setup.post('/api/setup/admin', { username: 'connector-browser', email: 'connector-browser@example.test', password });
      const owner = (await pool.query(`SELECT id FROM users WHERE username='connector-browser'`)).rows[0];
      const secret = speakeasy.generateSecret({ length: 20 }).base32;
      await pool.query('UPDATE users SET two_factor_enabled=TRUE, totp_secret=$2 WHERE id=$1', [owner.id, JSON.stringify({ base32: secret })]);
      await pool.query(`
        INSERT INTO providers (id,name,base_url,format,enabled)
        VALUES ('browser-provider','Browser provider','http://127.0.0.1:9','openai',TRUE)
        ON CONFLICT (id) DO NOTHING;
        INSERT INTO models (id,name,provider,enabled,output_kind,upstream_model_id,model_multiplier)
        VALUES ('browser-model','Browser model','browser-provider',TRUE,'chat','test-model',1.0)
        ON CONFLICT (id) DO NOTHING;
      `);
      const teamId = (await pool.query('SELECT team_id FROM users WHERE id=$1', [owner.id])).rows[0].team_id;
      await pool.query(`INSERT INTO team_models (team_id,model_id,enabled) VALUES ($1,'browser-model',TRUE)
        ON CONFLICT (team_id,model_id) DO UPDATE SET enabled=TRUE`, [teamId]);

      const browser = new CliClient({ baseUrl: base });
      await loginPassword(browser, { login: 'connector-browser', password, otp: speakeasy.totp({ secret, encoding: 'base32' }) });
      const pairing = await browser.post('/api/connectors/pairing', { name: 'Browser fake connector', totp: speakeasy.totp({ secret, encoding: 'base32' }) });
      const pair = await browser.post('/api/connectors/pair', { code: pairing.code, name: 'Browser fake connector', platform: 'linux', version: '27.0.0-beta.4' });
      assert.match(pair.token, /^crc_/);
      const ws = await connect(`${base.replace(/^http:/, 'ws:')}/api/connectors/ws`, pair.token);
      ioRaw = ws;
      ioReader = frameReader(ws);
      await hello(ioReader, pair.connectorId);
      await browser.get(`/api/connectors`);

      const result = await verifyBrowser({ base, connectorId: pair.connectorId,
        secret, pool, userId: owner.id, output: root, username: 'connector-browser', password });
      assert.equal((await pool.query('SELECT status FROM agent_connectors WHERE id=$1', [pair.connectorId])).rows[0].status, 'revoked');
      assert.equal((await pool.query('SELECT status FROM agent_connectors WHERE id=$1', [result.replacementConnectorId])).rows[0].status, 'revoked');
      console.log('Connector browser integration: real page, pair code, local selector, streamed reply, cancel, approval, input, interruption, review, rotation, revoke and mobile layout passed.');
    } catch (error) {
      console.error(logs.replace(/crc_[A-Za-z0-9_-]+|[A-Z2-9]{4}-[A-Z2-9]{4}/g, '[redacted]'));
      throw error;
    } finally {
      try { ioRaw?.close(); } catch (_) {}
      if (service && service.exitCode === null) service.kill('SIGTERM');
      await Promise.race([new Promise(resolve => service?.once('exit', resolve)), sleep(5000)]);
      await pool.end().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    cluster?.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
