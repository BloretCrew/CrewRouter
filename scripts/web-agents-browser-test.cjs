const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const upstream = new URL(process.env.BLORA_TEST_URL || 'http://127.0.0.1:18787');
const gate = process.env.BLORA_TEST_AGENT_GATE;
const screenshotDirectory = process.env.BLORA_TEST_SCREENSHOT_DIR;

async function createStreamProxy() {
  const streams = new Map();
  const server = http.createServer((request, response) => {
    const target = new URL(request.url, upstream);
    const client = target.protocol === 'https:' ? https : http;
    const proxied = client.request(target, { method: request.method, headers: request.headers }, result => {
      response.writeHead(result.statusCode, result.headers);
      result.pipe(response);
    });
    proxied.on('error', () => response.destroy());
    response.on('close', () => {
      if (streams.get(target.pathname) === response) streams.delete(target.pathname);
      proxied.destroy();
    });
    if (target.pathname.endsWith('/events')) streams.set(target.pathname, response);
    request.pipe(proxied);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    disconnect(path) {
      const stream = streams.get(path);
      assert.ok(stream, 'expected an active SSE response');
      stream.destroy();
    },
    close() {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

async function verifyAgents(browser, viewport, proxy) {
  const { url } = proxy;
  const context = await browser.newContext({ viewport });
  try {
    await context.addInitScript(() => {
      localStorage.setItem('blora-web-onboarding-version', '1');
      localStorage.setItem('blora-provider', 'openai');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const created = await context.request.post(`${url}/api/sessions`, { data: { mode: 'agent' } });
    assert.ok(created.ok(), await created.text());
    const { id: parent } = await created.json();
    await page.goto(`${url}/#/session/${parent}`);
    await page.waitForFunction(id => window.BloraWeb?.getState().session?.id === id, parent);
    await page.locator('#prompt').fill('delegate a browser smoke test');
    await page.locator('#prompt').press('Enter');

    const card = page.locator('#agents-list article').first();
    const agentPanel = page.locator('#agents-panel');
    await card.waitFor({ state: 'attached' });
    if (!await agentPanel.evaluate(panel => panel.open)) await agentPanel.locator('summary').first().click();
    await agentPanel.getByText(/与父会话共享工作区/).waitFor({ state: 'visible' });
    await card.getByText('已完成', { exact: true }).waitFor();
    const agentId = await card.getAttribute('data-agent-id');
    const summary = agentPanel.locator('summary').first();
    await summary.focus();
    assert.equal(await summary.evaluate(element => element === document.activeElement), true);
    await page.keyboard.press('Enter');
    assert.equal(await agentPanel.evaluate(panel => panel.open), false, 'Enter closes the Agents disclosure');
    await page.keyboard.press('Space');
    assert.equal(await agentPanel.evaluate(panel => panel.open), true, 'Space opens the Agents disclosure');
    const openChild = card.getByRole('button', { name: '打开子会话', exact: true });
    await openChild.focus();
    assert.equal(await openChild.evaluate(element => element === document.activeElement), true);
    await openChild.press('Enter');
    const backlink = page.locator('#session-breadcrumb a');
    await backlink.waitFor({ state: 'visible' });
    const child = page.url().split('/').at(-1);
    await page.reload();
    await backlink.waitFor({ state: 'visible' });
    assert.equal(await backlink.getAttribute('href'), `#/session/${parent}`);
    const roots = await context.request.get(`${url}/api/sessions`);
    assert.ok(roots.ok(), await roots.text());
    const rootSessions = await roots.json();
    assert.ok(rootSessions.some(session => session.id === parent));
    assert.ok(rootSessions.every(session => session.id !== child));
    const all = await context.request.get(`${url}/api/sessions?include_children=true`);
    assert.ok(all.ok(), await all.text());
    assert.ok((await all.json()).some(session => session.id === child && session.parent_session_id === parent));
    await backlink.click();
    await card.waitFor({ state: 'attached' });
    if (!await agentPanel.evaluate(panel => panel.open)) await agentPanel.locator('summary').first().click();
    await card.getByRole('button', { name: '恢复', exact: true }).click();
    const dialog = page.locator('.ba-window-layer--active .ba-window');
    const input = dialog.getByRole('textbox');
    assert.ok(await input.evaluate(element => element === document.activeElement));
    await input.fill('continue the browser smoke test');
    const resumed = page.waitForResponse(response => response.url().endsWith(`/api/agents/${agentId}/resume`) && response.request().method() === 'POST');
    await dialog.getByRole('button', { name: '继续', exact: true }).click();
    const response = await resumed;
    assert.ok(response.ok(), await response.text());
    const { run_id: runId } = await response.json();
    assert.equal(typeof runId, 'string');
    assert.ok(runId);
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(async ({ parent, child, agentId, runId }) => {
      const response = await fetch(`/api/sessions/${parent}/events/history`);
      const { events = [] } = await response.json();
      const matching = events.filter(event => event.payload?.agent_id === agentId);
      const resume = matching.findIndex(event => event.type === 'subagent.resumed' && event.payload.child_run_id === runId);
      if (resume < 0 || !matching.slice(resume + 1).some(event => event.type === 'subagent.completed')) return false;
      const childHistory = await fetch(`/api/sessions/${child}/events/history`);
      const { events: childEvents = [] } = await childHistory.json();
      return childEvents.some(event => event.type === 'run.completed' && event.run_id === runId);
    }, { parent, child, agentId, runId });
    await card.getByText('已完成', { exact: true }).waitFor();

    // Break the live connection, then verify a snapshot and a new SSE cursor.
    const eventPath = '/api/sessions/' + parent + '/events';
    await page.waitForFunction(() => window.BloraWeb.getState().source?.readyState === EventSource.OPEN);
    const reconnected = page.waitForRequest(request => {
      const stream = new URL(request.url());
      return stream.pathname === eventPath
        && Number(stream.searchParams.get('after')) > 0;
    });
    proxy.disconnect(eventPath);
    await reconnected;
    await page.waitForFunction(() => !window.BloraWeb.getState().reconnecting);
    await card.getByText('已完成', { exact: true }).waitFor();
    assert.equal(await page.locator('#agents-list article[data-agent-id="' + agentId + '"]').count(), 1);

    // A denied resume must leave the card usable and retry from the same dialog.
    await card.getByRole('button', { name: '恢复', exact: true }).click();
    await dialog.getByRole('textbox').fill('continue after authorization check');
    const deniedResume = page.waitForResponse(response => response.url().endsWith(`/api/agents/${agentId}/resume`));
    await page.route(`**/api/agents/${agentId}/resume`, route => route.fulfill({
      status: 403,
      contentType: 'text/plain',
      body: 'forbidden for browser acceptance',
    }), { times: 1 });
    await dialog.getByRole('button', { name: '继续', exact: true }).click();
    assert.equal((await deniedResume).status(), 403);
    await card.getByText(/操作失败.*forbidden for browser acceptance/).waitFor();
    assert.equal(await card.getByText('已完成', { exact: true }).count(), 1, 'denied resume preserves terminal status');
    assert.equal(await dialog.getByRole('button', { name: '继续', exact: true }).isDisabled(), false);
    await page.unroute(`**/api/agents/${agentId}/resume`);
    const retriedResume = page.waitForResponse(response => response.url().endsWith(`/api/agents/${agentId}/resume`));
    await dialog.getByRole('button', { name: '继续', exact: true }).click();
    assert.ok((await retriedResume).ok());
    await dialog.waitFor({ state: 'hidden' });
    await card.getByText('已完成', { exact: true }).waitFor();
    assert.equal(await card.getByText(/操作失败/).count(), 0, 'successful retry clears the failure notice');
    assert.equal(await card.getByRole('button', { name: '打开子会话', exact: true }).count(), 1);

    if (viewport.width <= 640) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true,
        'mobile Agents panel does not create horizontal page overflow');
      const composerBox = await page.locator('#composer').boundingBox();
      const panelBox = await agentPanel.boundingBox();
      assert.ok(composerBox && panelBox);
      assert.ok(panelBox.y + panelBox.height <= composerBox.y + 1, 'mobile Agents panel remains above the composer');
      const actionBoxes = await card.locator('.ba-subagent__actions button').evaluateAll(buttons => buttons.map(button => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }));
      assert.ok(actionBoxes.length > 0);
      assert.ok(actionBoxes.every(box => box.width >= 36 && box.height >= 36), 'mobile agent controls are reachable touch targets');
    }
    if (gate) {
      const release = path.join(gate, 'release');
      const ready = path.join(gate, 'ready');
      const message = 'steer from the browser';
      for (const action of ['steer', 'cancel']) {
        fs.rmSync(ready, { force: true });
        fs.rmSync(release, { force: true });
        await card.getByRole('button', { name: '恢复', exact: true }).click();
        await dialog.getByRole('textbox').fill('hold for subagent controls');
        await dialog.getByRole('button', { name: '继续', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(ready)) {
          assert.ok(Date.now() < deadline, 'the child did not reach the test hook');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (action === 'steer') {
          await card.getByRole('button', { name: '插话', exact: true }).click();
          await dialog.getByRole('textbox').fill(message);
          const steering = page.waitForResponse(response => response.url().endsWith('/api/agents/' + agentId + '/steer'));
          await dialog.getByRole('button', { name: '发送', exact: true }).click();
          const queued = await steering;
          assert.ok(queued.ok(), await queued.text());
          assert.match((await queued.json()).message_id, /^[1-9][0-9]*$/);
          await card.getByText('消息已排队，将在下一轮送达').waitFor();
          fs.writeFileSync(release, '');
          await card.getByText('已完成', { exact: true }).waitFor();
          const childSnapshot = await context.request.get(url + '/api/sessions/' + child);
          assert.ok(childSnapshot.ok(), await childSnapshot.text());
          assert.ok((await childSnapshot.json()).transcript.some(item => item.text === message));
        } else {
          await card.getByRole('button', { name: '取消', exact: true }).click();
          await dialog.getByRole('button', { name: '确认', exact: true }).click();
          await card.getByRole('button', { name: '取消请求已发出', exact: true }).waitFor();
          fs.writeFileSync(release, '');
          await card.getByText('已取消', { exact: true }).waitFor();
          const history = await context.request.get(url + '/api/sessions/' + parent + '/events/history');
          assert.ok(history.ok(), await history.text());
          const terminal = (await history.json()).events.filter(event => event.payload?.agent_id === agentId).at(-1);
          assert.equal(terminal.type, 'subagent.failed');
          assert.equal(terminal.payload.status, 'cancelled');
        }
      }
    }
    assert.deepEqual(errors, []);
    if (screenshotDirectory) {
      fs.mkdirSync(screenshotDirectory, { recursive: true });
      const screenshot = path.join(screenshotDirectory, `web-subagents-${viewport.width}x${viewport.height}-success.png`);
      await page.screenshot({ path: screenshot, fullPage: true });
      console.log(`SCREENSHOT ${screenshot}`);
    }
    console.log(`PASS web subagents ${viewport.width}x${viewport.height}`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const proxy = await createStreamProxy();
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await verifyAgents(browser, viewport, proxy);
    }
  } finally {
    await browser.close();
    await proxy.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
