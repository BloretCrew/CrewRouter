'use strict';

// Browser acceptance: real server + isolated PostgreSQL + real Chromium.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { refreshModelPerformanceSnapshots } = require('../utils/model-performance-store');

const ROOT = path.resolve(__dirname, '../..');
const OUT = process.env.MODEL_CARD_BROWSER_OUT || '/tmp/model-card-performance-browser';
const PASSWORD = 'model-card-browser-password';
const ADMIN = { username: 'mc-admin', email: 'mc-admin@example.test' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
  async wait(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { if (await this.js(expression)) return; } catch (_) {}
      await sleep(100);
    }
    throw new Error(`wait timeout: ${label}`);
  }
  async screenshot(name) {
    fs.mkdirSync(OUT, { recursive: true });
    const data = (await this.send('Page.captureScreenshot', { format: 'png' })).data;
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
  }
  close() { try { this.socket.close(); } catch (_) {} }
}

function request(port, method, route, { body, headers = {} } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers: {
      ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...headers,
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data; try { data = JSON.parse(text); } catch { data = text; }
        const setCookie = res.headers['set-cookie'] || [];
        resolve({ status: res.statusCode, body: data, cookie: setCookie.map(value => value.split(';')[0]).join('; ') });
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
      .catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout\n${errors}`)), 180000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/READY (\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve({ port: Number(match[1]), async stop() { child.stdin.write('stop\n'); await new Promise(done => child.once('exit', done)); } });
    });
    child.once('exit', code => { if (code !== 0) { clearTimeout(timer); reject(new Error(`exited ${code}\n${errors}`)); } });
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
  let cookie = status.cookie;
  const token = await csrf(port, cookie); cookie = token.cookie;
  const headers = { Cookie: cookie, 'X-CSRF-Token': token.token };
  assert.equal((await request(port, 'POST', '/api/setup/edition', { body: { edition: 'team' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/mode', { body: { mode: 'passport' }, headers })).status, 200);
  assert.equal((await request(port, 'POST', '/api/setup/admin', { body: { ...ADMIN, password: PASSWORD }, headers })).status, 200);
}

async function login(port) {
  const token = await csrf(port, '');
  const res = await request(port, 'POST', '/auth/login', {
    body: { login: ADMIN.email, password: PASSWORD },
    headers: { Cookie: token.cookie, 'X-CSRF-Token': token.token },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const next = await csrf(port, res.cookie);
  return { cookie: next.cookie, csrf: next.token };
}

async function freePort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const cluster = createIsolatedPostgres('model-card-browser');
  const conn = cluster.connection;
  const env = {
    ...process.env, CR_SKIP_AUTOSTART: '1', CR_DB_HOST: conn.host, CR_DB_PORT: String(conn.port),
    CR_DB_NAME: conn.database, CR_DB_USER: conn.user, CR_DB_PASSWORD: conn.password,
    CR_SESSION_SECRET: 'model-card-browser-isolated-secret', CR_RUNTIME: 'server', CR_EDITION: 'team',
    NODE_ENV: 'test', CRW_MASTER_KEY: 'model-card-browser-master-key',
  };
  let server;
  let pool;
  let page;
  let chrome;
  try {
    server = await startEmbedded(env);
    const port = server.port;
    await setupAdmin(port);
    const auth = await login(port);
    pool = new Pool({ ...conn, max: 3 });
    await pool.query('UPDATE users SET balance = 100000 WHERE email = $1', [ADMIN.email]);
    const admin = (await pool.query('SELECT id, team_id FROM users WHERE email = $1', [ADMIN.email])).rows[0];
    await pool.query("INSERT INTO providers (id,name,base_url,api_key,format,enabled) VALUES ('p1','Browser Provider','http://127.0.0.1:1','secret','openai',TRUE)");
    const models = [
      ['m1', 'Alpha Normal', true],
      ['m2', 'Beta Insufficient', true],
      ['m3', 'Gamma No Data', true],
      ['m4', 'Delta Test Failed', false],
    ];
    for (const [id, name, testOk] of models) {
      await pool.query(`INSERT INTO models (id,name,provider,enabled,upstream_model_id,context_window,model_kind,output_kind)
        VALUES ($1,$2,'p1',TRUE,$1,32000,'chat','chat')`, [id, name]);
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1,$2,TRUE)', [admin.team_id, id]);
      await pool.query(`INSERT INTO model_test_results (model_id,ok,latency_ms,tokens_per_second,total_tokens,tested_at)
        VALUES ($1,$2,9999,1,16,NOW())`, [id, testOk]);
    }
    await pool.query(`INSERT INTO model_benchmark_rankings
      (model_id, model_name, source, source_label, category, score_label, score, rank, config, updated_at, url)
      VALUES ('alpha-normal','Alpha Normal Pro (High)','arena','Arena','AI WebDev','分数',1817.67,2,'High','2026-12-13','https://lmarena.ai/leaderboard/webdev')`);
    const now = new Date();
    const insertSample = async (model, idx, ttft, total, decodeMs, decodeTokens, eligible) => {
      const created = new Date(now.getTime() - (idx + 1) * 60000);
      await pool.query(`INSERT INTO usage_records
        (user_id, model_id, provider_id, request_type, is_stream, completion_tokens, ttft_ms, generation_ms, e2e_ms,
         error_message, performance_eligible, decode_ms, decode_tokens, decode_eligible, decode_exclusion,
         first_text_ms, first_reasoning_ms, flow_ms, metric_schema_version, created_at)
        VALUES ($1,$2,'p1','chat',TRUE,$3,$4,$5,$6,NULL,TRUE,$7,$8,$9,$10,$4,NULL,$11,1,$12)`,
      [admin.id, model, decodeTokens || 100, ttft, total - ttft, total, decodeMs, decodeTokens, eligible,
        eligible ? null : 'held_flow', eligible ? Math.max(decodeMs * 0.8, 1) : 1, created]);
    };
    for (let i = 0; i < 5; i += 1) await insertSample('m1', i, 100 + i * 100, 1100 + i * 100, 1000, 100 + i * 100, true);
    for (let i = 0; i < 5; i += 1) await insertSample('m4', i, 600 + i * 100, 1700 + i * 100, 1000, 200 + i * 50, true);
    for (let i = 0; i < 3; i += 1) await insertSample('m2', i, 100, 1200, 1000, 200, true);
    await refreshModelPerformanceSnapshots(pool, { now });

    const apiRes = await request(port, 'GET', `/api/user/team/${admin.team_id}/provider/p1/models?sort=performance_ttft_asc`, {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(apiRes.status, 200, JSON.stringify(apiRes.body));
    const apiModels = apiRes.body.models;
    assert.deepEqual(apiModels.map(model => model.model_id), ['m1', 'm4', 'm2', 'm3']);
    assert.deepEqual(apiModels[0].performance.ttft_ms, { p50: 300, n: 5 });
    assert.equal(apiModels[0].performance.total_ms.p50, 1300);
    assert.equal(apiModels[0].performance.output_tps.p50, 300);
    assert.equal(apiModels[0].benchmark_rankings[0].matched_model_name, 'Alpha Normal Pro (High)');
    assert.equal(apiModels[2].performance.state, 'insufficient');

    const debugPort = await freePort();
    const chromeData = fs.mkdtempSync(path.join(OUT, 'chrome-'));
    chrome = spawn(process.env.CHROME_BIN || 'google-chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run',
      `--user-data-dir=${chromeData}`, `--remote-debugging-port=${debugPort}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try { if ((await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok) break; } catch (_) {}
      await sleep(100);
    }
    const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' }).then(res => res.json());
    page = new ChromePage(target.webSocketDebuggerUrl);
    for (const domain of ['Page', 'Runtime', 'Network']) await page.send(`${domain}.enable`);
    for (const entry of auth.cookie.split('; ')) {
      const idx = entry.indexOf('=');
      await page.send('Network.setCookie', { url: `http://127.0.0.1:${port}`, name: entry.slice(0, idx), value: entry.slice(idx + 1), path: '/' });
    }
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1400, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/console` });
    await page.wait('!!window.app && !!app.user', 'console ready');
    await sleep(250);
    if (await page.js("document.querySelector('#statsConsentModal[open]') !== null")) {
      await page.js("document.querySelector('#statsConsentReject')?.click()");
      await sleep(200);
    }
    await page.wait("document.querySelector('.model-library-provider[data-provider-id=\"p1\"]') !== null", 'provider rendered');
    await page.js("document.querySelector('.model-library-provider[data-provider-id=\"p1\"] .model-library-provider-header')?.click()");
    await page.wait("document.querySelector('.model-library-item[data-model-id=\"m1\"]') !== null", 'models loaded');
    for (let i = 0; i < 25; i += 1) {
      if (await page.js("document.querySelector('#statsConsentModal[open]') !== null")) {
        await page.js("document.querySelector('#statsConsentReject')?.click()");
        await sleep(150);
        continue;
      }
      await sleep(100);
      if (i > 2) break;
    }

    const texts = await page.js(`(() => Object.fromEntries([...document.querySelectorAll('.model-library-item[data-model-id]')].map(el => [el.dataset.modelId, el.textContent])))()`);
    const hints = await page.js(`(() => Object.fromEntries([...document.querySelectorAll('.model-library-item[data-model-id]')].map(el => [el.dataset.modelId, el.querySelector('.ml-card-test-metrics')?.getAttribute('title') || ''])))()`);
    assert.match(texts.m1, /首 token\s*300\s*ms/);
    assert.match(texts.m1, /总耗时\s*1\.30\s*s/);
    assert.match(texts.m1, /持续吞吐\s*300\.0\s*t\/s/);
    assert.ok(!texts.m1.includes('真实流式 · n=5'), 'sample explanation stays in the tooltip');
    assert.match(hints.m1, /近 24 小时|2026-|T\d{2}:/);
    assert.match(hints.m1, /真实流式 · n=5（吞吐 n=5）/);
    assert.ok(!texts.m2.includes('样本不足（3/5）'), 'insufficient state stays in the tooltip');
    assert.match(hints.m2, /样本不足（3\/5）/);
    assert.ok(!/首 token\s*\d/.test(texts.m2), 'insufficient card has no numeric values');
    assert.match(hints.m3, /无数据/);
    assert.ok(!texts.m3.includes('9999ms'), 'legacy test latency is not shown');
    assert.match(texts.m4, /测试失败/);
    assert.match(texts.m4, /首 token\s*800\s*ms/);
    assert.match(texts.m4, /持续吞吐\s*300\.0\s*t\/s/);
    const nameState = await page.js(`(() => {
      const read = id => {
        const card = document.querySelector('.model-library-item[data-model-id="' + id + '"]');
        const wrap = card.querySelector('.ml-model-name-wrap');
        const name = card.querySelector('.ml-model-name');
        return {
          text: name?.textContent || '',
          matched: !!wrap?.classList.contains('is-matched'),
          borderStyle: name ? getComputedStyle(name).borderBottomStyle : '',
          decorationStyle: name ? getComputedStyle(name).textDecorationStyle : '',
          decorationLine: name ? getComputedStyle(name).textDecorationLine : '',
          hasBubble: !!wrap?.querySelector('.ml-model-info-tip'),
        };
      };
      return { m1: read('m1'), m2: read('m2') };
    })()`);
    assert.equal(nameState.m1.text, 'Alpha Normal Pro (High)');
    assert.equal(nameState.m1.matched, true);
    assert.equal(nameState.m1.borderStyle, 'none', 'matched name uses text decoration, not a full-width border line');
    assert.equal(nameState.m1.decorationLine, 'underline');
    assert.equal(nameState.m1.decorationStyle, 'dashed');
    assert.equal(nameState.m1.hasBubble, true);
    assert.equal(nameState.m2.text, 'Beta Insufficient');
    assert.equal(nameState.m2.matched, false);
    const nameRect = await page.js(`(() => {
      const rect = document.querySelector('.model-library-item[data-model-id="m1"] .ml-model-name-wrap').getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nameRect.x, y: nameRect.y });
    await page.wait("(() => { const wrap = document.querySelector('.model-library-item[data-model-id=\"m1\"] .ml-model-name-wrap'); const tip = wrap?.querySelector('.ml-model-info-tip'); return !!wrap && wrap.matches(':hover') && !!tip && getComputedStyle(tip).display !== 'none'; })()", 'hovered matched model detail bubble');
    const modelTip = await page.js(`(() => {
      const tip = document.querySelector('.model-library-item[data-model-id="m1"] .ml-model-info-tip');
      const style = getComputedStyle(tip);
      return { text: tip.textContent, display: style.display, backdrop: style.backdropFilter, background: style.backgroundColor };
    })()`);
    assert.match(modelTip.text, /Alpha Normal Pro \(High\)/);
    assert.match(modelTip.text, /模型详细信息/);
    assert.match(modelTip.text, /模型调用名/);
    assert.match(modelTip.text, /Alpha Normal/);
    assert.match(modelTip.text, /Arena · AI WebDev/);
    assert.match(modelTip.text, /#2/);
    assert.notEqual(modelTip.backdrop, 'none', 'detail bubble keeps liquid glass blur');
    assert.ok(!['rgba(0, 0, 0, 0)', 'transparent'].includes(modelTip.background), 'detail bubble has glass fill');
    await page.screenshot('model-card-matched-name-tip.png');
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    await page.wait("(() => { const tip = document.querySelector('.model-library-item[data-model-id=\"m1\"] .ml-model-info-tip'); return !tip || getComputedStyle(tip).display === 'none'; })()", 'hover bubble closes');
    assert.equal(await page.js("document.querySelectorAll('.ml-card-performance-meta').length"), 0);
    const layout = await page.js(`(() => {
      const card = document.querySelector('.model-library-item[data-model-id="m1"]');
      const dl = card.querySelector('.ml-card-test-metrics');
      const actions = card.querySelector('.model-library-item-actions');
      const footer = card.querySelector('.ml-card-footer');
      const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height }; };
      return {
        metrics: [...dl.children].map(rect),
        dl: rect(dl), actions: rect(actions), footer: rect(footer),
      };
    })()`);
    assert.equal(new Set(layout.metrics.map(rect => Math.round(rect.top))).size, 1, JSON.stringify(layout));
    assert.ok(layout.actions.left >= layout.dl.right - 2, `actions share the row: ${JSON.stringify(layout)}`);
    assert.ok(Math.abs(layout.actions.bottom - layout.dl.bottom) < 10, `actions align with metric values: ${JSON.stringify(layout)}`);
    assert.ok(layout.footer.height < 70, `footer stays one compact row: ${JSON.stringify(layout)}`);
    const glass = await page.js(`(() => {
      const card = document.querySelector('.model-library-item[data-model-id="m1"]');
      const footer = card.querySelector('.ml-card-footer');
      const metrics = card.querySelector('.ml-card-test-metrics');
      const cs = el => getComputedStyle(el);
      return {
        cardBackground: cs(card).backgroundColor,
        cardBackgroundImage: cs(card).backgroundImage,
        cardBoxShadow: cs(card).boxShadow,
        cardBackdrop: cs(card).backdropFilter,
        footerBackground: cs(footer).backgroundColor,
        footerBackgroundImage: cs(footer).backgroundImage,
        footerBackdrop: cs(footer).backdropFilter,
        metricsBackground: cs(metrics).backgroundColor,
        metricsBackdrop: cs(metrics).backdropFilter,
      };
    })()`);
    assert.notEqual(glass.cardBoxShadow, 'none', 'card keeps its glass rim and shadow');
    assert.ok(!['rgba(0, 0, 0, 0)', 'transparent'].includes(glass.cardBackground), 'card keeps its translucent material');
    assert.equal(glass.cardBackdrop, 'none', 'content cards keep the project no-nested-blur rule');
    assert.ok(['rgba(0, 0, 0, 0)', 'transparent'].includes(glass.footerBackground), JSON.stringify(glass));
    assert.equal(glass.footerBackgroundImage, 'none', 'footer adds no material layer');
    assert.equal(glass.footerBackdrop, 'none', 'footer adds no nested blur');
    assert.ok(['rgba(0, 0, 0, 0)', 'transparent'].includes(glass.metricsBackground), JSON.stringify(glass));
    assert.equal(glass.metricsBackdrop, 'none', 'metrics add no nested blur');
    await page.screenshot('model-card-performance.png');

    await page.js("app.librarySort = 'performance_ttft_asc'; app.filterAndRenderModelLibrary();");
    await page.wait("[...document.querySelectorAll('.model-library-item[data-model-id]')].map(el => el.dataset.modelId).filter(id => ['m1','m2','m3','m4'].includes(id)).join(',') === 'm1,m4,m2,m3'", 'performance sort order');
    const order = await page.js(`[...document.querySelectorAll('.model-library-item[data-model-id]')].map(el => el.dataset.modelId).filter(id => ['m1','m2','m3','m4'].includes(id))`);
    assert.deepEqual(order, ['m1', 'm4', 'm2', 'm3']);

    await page.js("app.libraryPerformanceFilter = 'insufficient'; app.filterAndRenderModelLibrary();");
    await page.wait("[...document.querySelectorAll('.model-library-item[data-model-id]')].map(el => el.dataset.modelId).filter(id => ['m1','m2','m3','m4'].includes(id)).join(',') === 'm2'", 'performance filter isolates insufficient');
    assert.deepEqual(await page.js(`[...document.querySelectorAll('.model-library-item[data-model-id]')].map(el => el.dataset.modelId).filter(id => ['m1','m2','m3','m4'].includes(id))`), ['m2']);

    // Legacy rollback still renders through the existing test fields.
    await page.js("app.libraryPerformanceFilter = 'any'; app.librarySort = 'default';");
    await pool.query("INSERT INTO settings (key,value) VALUES ('model_card_metrics_v2','false'::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value");
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/console` });
    await page.wait('!!window.app && !!app.user', 'console ready after rollback');
    await sleep(200);
    if (await page.js("document.querySelector('#statsConsentModal[open]') !== null")) {
      await page.js("document.querySelector('#statsConsentReject')?.click()");
      await sleep(150);
    }
    await page.wait("document.querySelector('.model-library-provider[data-provider-id=\"p1\"]') !== null", 'provider rendered after rollback');
    await page.js("document.querySelector('.model-library-provider[data-provider-id=\"p1\"] .model-library-provider-header')?.click()");
    await page.wait("document.querySelector('.model-library-item[data-model-id=\"m1\"]') !== null", 'models loaded after rollback');
    const legacyText = await page.js("document.querySelector('.model-library-item[data-model-id=\"m1\"]').textContent");
    assert.match(legacyText, /延迟\s*10\s*s/);
    assert.match(legacyText, /吞吐\s*1\s*t\/s/);
    assert.ok(!legacyText.includes('首 token'), 'legacy mode restores old labels');
    await page.screenshot('model-card-performance-rollback.png');

    assert.equal(page.errors.length, 0, JSON.stringify(page.errors));
    process.stdout.write('PASS model-card performance browser: normal, insufficient, no-data, test-failed, sort, filter, rollback\n');
  } finally {
    page?.close();
    chrome?.kill('SIGTERM');
    if (pool) await pool.end().catch(() => {});
    if (server) await server.stop().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => { console.error(error);
  process.exitCode = 1;
});
