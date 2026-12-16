'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, chromiumSandbox: true, args: ['--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent(`<main class="blora-agent-page lg-page"><div id="baThread" class="ba-thread" style="height:200px"></div><div id="baConnectorStatus"></div></main>`);
    await page.evaluate(() => { window.t = text => text; });
    for (const path of ['public/css/console-blora.css', 'public/css/blora-agent.css']) await page.addStyleTag({ path });
    for (const path of ['public/js/dom.js', 'public/js/vendor/marked.min.js', 'public/js/app/sessions.js',
      'node_modules/@bloret-crew/blora-design/dist/blora.global.js', 'public/js/blora-dialog.js', 'public/js/blora-agent.js']) await page.addScriptTag({ path });
    await page.evaluate(() => {
      window.app = window.__CR_CONSOLE_PARTS;
      const agent = window.BloraAgentPage;
      agent.runLocation = 'local';
      agent.connectorId = 'one';
      agent.messages = [1, 2, 3].map(n => ({ role: 'tool', tool_call_id: `id${n}`, tool_name: 'read', content: 'result', tool_calls: { status: 'succeeded' } }));
      agent.messages.push({ role: 'assistant', content: '## 标题\n\n- **列表**\n\n|甲|乙|\n|---|---|\n|1|2|\n\n```js\nx < y\n```\n\n[链接](https://example.org) [bad](javascript:alert(1)) <img onerror=alert(1)>\n\n开头' });
      agent.renderThread();
    });
    for (const selector of ['h2', 'li strong', 'table td', 'pre code', 'a[rel~=noopener]']) assert.ok(await page.locator('.ba-markdown ' + selector).count());
    assert.equal(await page.locator('.ba-markdown img, .ba-markdown a[href^=javascript]').count(), 0);
    await page.locator('.ba-activity > summary').click();
    await page.locator('.ba-tool > summary').first().click();
    assert.deepEqual(await page.evaluate(() => {
      const agent = window.BloraAgentPage;
      const group = document.querySelector('.ba-activity');
      agent.streaming = true;
      agent.messages[0].content += '!';
      agent.renderThread();
      const thread = document.querySelector('#baThread');
      thread.scrollTop = 0;
      for (const chunk of ['你好', '👩‍💻']) {
        agent.messages.at(-1).content += chunk;
        agent.renderThread();
      }
      return [group.isConnected, group.open, group.querySelector('details').open, thread.scrollTop, ...Array.from(document.querySelectorAll('.ba-glyph'), n => n.textContent)];
    }), [true, true, true, 0, '你', '好', '👩‍💻']);
    await page.waitForFunction(() => !document.querySelector('.ba-glyph'));
    assert.deepEqual(await page.evaluate(() => {
      const agent = window.BloraAgentPage;
      agent.localInputs = [{ inputRequestId: 'draft', runId: 'run', questions: [{ kind: 'text', question: 'A' }, { kind: 'text', question: 'B' }] }];
      agent.renderThread();
      agent.setQuestionPage('draft', 1);
      document.querySelector('[data-local-question="1"]').value = '草稿';
      agent.renderThread();
      return [document.querySelector('[data-question-page-label]').textContent, document.querySelector('[data-local-question="1"]').value];
    }), ['2 / 2', '草稿']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(async () => {
      const agent = window.BloraAgentPage;
      agent.messages.at(-1).content += '结束';
      agent.renderThread();
      agent.streaming = false;
      agent.connectors = ['two','off','old','one'].map(id => ({ id, name: id, online: id !== 'off', status: id === 'old' ? 'revoked' : 'active' }));
      window.fetch = async () => ({ ok: true, json: async () => agent.connectors });
      window.BloraStepUp = { getMethods: async () => ({ methods: [] }) };
      agent.selectRunLocation = value => { window.switched = value; };
      agent.renderConnectorStatus();
      await agent.openConnectorManager();
    });
    assert.equal(await page.locator('.ba-glyph').count(), 0);
    assert.equal(await page.locator('#baConnectorStatus').isHidden(), true);
    assert.deepEqual(await page.locator('[data-connector-id]').evaluateAll(rows => rows.map(r => r.dataset.connectorId)), ['one', 'two', 'off']);
    await page.locator('[data-add-device]').click();
    await page.locator('#baConnectorName').waitFor();
    await page.locator('[data-add-device]').click();
    await page.locator('[data-refresh-devices]').click();
    await page.locator('[data-connector-id="two"] summary').click();
    await page.locator('[data-revoke="two"]').click();
    await page.locator('[data-dialog-cancel]').click();
    await page.locator('[data-use-device="two"]').click();
    assert.equal(await page.evaluate(() => window.switched), 'local:two');
    assert.deepEqual(errors, []);
    console.log('PASS: streaming disclosures, Markdown safety, scroll, grapheme fade, reduced motion and device management');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
