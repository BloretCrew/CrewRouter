'use strict';
// Blora Agent workspace picker (editable address bar + root navigation) and
// activity-group regrouping must not bounce the timeline height.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, chromiumSandbox: true, args: ['--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent(`<main id="bloraAgentPage" class="blora-agent-page lg-page"><div class="ba-main"><div id="baThread" class="ba-thread" style="height:400px"></div></div><div id="baConnectorStatus"></div></main>`);
    await page.evaluate(() => { window.t = text => text; });
    for (const path of ['public/css/console-blora.css', 'public/css/blora-agent.css']) await page.addStyleTag({ path });
    for (const path of ['public/js/dom.js', 'public/js/vendor/marked.min.js', 'public/js/app/sessions.js',
      'node_modules/@bloret-crew/blora-design/dist/blora.global.js', 'public/js/blora-dialog.js', 'public/js/blora-agent.js']) await page.addScriptTag({ path });

    // 1. Folder picker: address bar is an editable input; Enter and Go navigate; root is reachable.
    const picker = await page.evaluate(async () => {
      window.app = window.__CR_CONSOLE_PARTS;
      const agent = window.BloraAgentPage;
      agent.runLocation = 'local';
      agent.connectorId = 'one';
      agent.connectors = [{ id: 'one', name: 'one', status: 'active', online: true }];
      const tree = {
        '': { path: '/root', parent: '/', entries: [{ name: 'projects', path: '/root/projects', type: 'dir' }] },
        '/': { path: '/', parent: null, entries: [{ name: 'etc', path: '/etc', type: 'dir' }, { name: 'workspace', path: '/workspace', type: 'dir' }] },
        '/workspace': { path: '/workspace', parent: '/', entries: [{ name: 'min-download', path: '/workspace/min-download', type: 'dir' }] },
      };
      window.__fetches = [];
      const json = body => ({ ok: true, status: 200, json: async () => body });
      window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), 'http://localhost');
        window.__fetches.push({ path: parsed.pathname, query: parsed.searchParams.get('path'), method: options.method || 'GET' });
        if (parsed.pathname.endsWith('/workspaces/browse')) {
          const key = parsed.searchParams.get('path') || '';
          if (Object.hasOwn(tree, key)) return json({ ...tree[key], default: '/root', roots: ['/'] });
          return { ok: false, status: 400, json: async () => ({ error: 'workspace path does not exist' }) };
        }
        return json({});
      };
      await agent.openWorkspaceDialog();
      await new Promise(r => setTimeout(r, 60));
      const dialog = [...document.querySelectorAll('blora-dialog')].at(-1);
      const input = dialog.querySelector('#baWorkspacePath');
      const result = {
        tag: input?.tagName,
        className: input?.className,
        initial: input?.value,
        rows: [...dialog.querySelectorAll('.ba-folder-picker__row .ba-folder-picker__name')].map(n => n.textContent),
        goButton: Boolean(dialog.querySelector('[data-folder-go]')),
      };
      // Type root path and press Enter.
      input.value = '/';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      result.afterEnter = {
        value: input.value,
        rows: [...dialog.querySelectorAll('.ba-folder-picker__row .ba-folder-picker__name')].map(n => n.textContent),
      };
      // Click into a child, then jump by typing via the Go button.
      [...dialog.querySelectorAll('.ba-folder-picker__row')].find(row => row.textContent.includes('workspace')).click();
      await new Promise(r => setTimeout(r, 60));
      result.afterClick = input.value;
      input.value = '/root/projects';
      dialog.querySelector('[data-folder-go]').click();
      await new Promise(r => setTimeout(r, 60));
      result.badPath = {
        message: dialog.querySelector('#baWorkspaceList').textContent,
        disabled: input.disabled,
        value: input.value,
      };
      result.fetches = window.__fetches.filter(item => item.path.endsWith('/workspaces/browse')).map(item => item.query);
      dialog.close('api');
      await new Promise(r => setTimeout(r, 40));
      return result;
    });
    assert.equal(picker.tag, 'INPUT', 'address bar must be an editable input');
    assert.match(picker.className, /ba-folder-picker__path/);
    assert.equal(picker.initial, '/root');
    assert.deepEqual(picker.rows, ['上级目录', 'projects']);
    assert.equal(picker.goButton, true);
    assert.deepEqual(picker.afterEnter, { value: '/', rows: ['etc', 'workspace'] });
    assert.equal(picker.afterClick, '/workspace');
    assert.equal(picker.badPath.disabled, false, 'failed navigation must let the user keep editing');
    assert.equal(picker.badPath.value, '/root/projects');
    assert.match(picker.badPath.message, /workspace path does not exist/);
    assert.deepEqual(picker.fetches, [null, '/', '/workspace', '/root/projects']);

    // 2. Regrouping few activity rows into a summary group must not overshoot the final height.
    const regroup = await page.evaluate(async () => {
      const agent = window.BloraAgentPage;
      agent.runLocation = 'local';
      agent.connectorId = 'one';
      agent.streaming = true;
      agent.messages = [
        { role: 'user', content: 'go', connector_sequence: 1 },
        { role: 'reasoning', content: '想一想', connector_sequence: 2 },
        { role: 'tool', tool_call_id: 'c1', tool_name: 'update_plan', content: '', tool_calls: { status: 'succeeded', arguments: { steps: ['a'] } }, connector_sequence: 3 },
        { role: 'tool', tool_call_id: 'c2', tool_name: 'shell', content: 'ok', tool_calls: { status: 'succeeded', arguments: { command: 'uname -a' } }, connector_sequence: 4 },
      ];
      agent.renderThread(true);
      await new Promise(r => setTimeout(r, 450));
      const thread = document.querySelector('#baThread');
      const startHeight = thread.scrollHeight;
      const heights = [];
      let running = true;
      const sample = () => {
        if (!running) return;
        heights.push(thread.scrollHeight);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      agent.messages.push({ role: 'tool', tool_call_id: 'c3', tool_name: 'shell', content: '', tool_calls: { status: 'running', arguments: { command: 'make' } }, connector_sequence: 5, _new: true });
      agent.renderThread(true);
      await new Promise(r => setTimeout(r, 500));
      running = false;
      await new Promise(r => setTimeout(r, 30));
      const group = thread.querySelector('.ba-activity');
      return {
        startHeight,
        finalHeight: thread.scrollHeight,
        maxHeight: Math.max(...heights),
        minHeight: Math.min(...heights),
        enteredGroup: group?.dataset.enteredGroup || '',
        groupCount: thread.querySelectorAll('.ba-activity').length,
        individualRows: thread.querySelectorAll('#baThread > .ba-tool, #baThread > .ba-thinking-detail').length,
      };
    });
    assert.equal(regroup.groupCount, 1, 'three tools must collapse into one summary group');
    assert.equal(regroup.individualRows, 0, 'individual rows must be replaced by the summary group');
    assert.equal(regroup.enteredGroup, 'true', 'group replacing rows must skip the grow animation');
    assert.ok(regroup.maxHeight <= regroup.finalHeight + 1, `regroup must not overshoot (max ${regroup.maxHeight} > final ${regroup.finalHeight})`);
    assert.ok(regroup.minHeight >= Math.min(regroup.startHeight, regroup.finalHeight) - 1, `regroup must not dip below both endpoints (min ${regroup.minHeight})`);

    // 3. Connector manager: rename a device from the manage details block.
    const rename = await page.evaluate(async () => {
      window.app = window.__CR_CONSOLE_PARTS;
      const agent = window.BloraAgentPage;
      agent.streaming = false;
      agent.runLocation = 'local';
      agent.connectorId = 'one';
      agent.connectors = [{ id: 'one', name: 'one', status: 'active', online: true, tokenPrefix: 'crc_abcdefgh' }];
      const calls = [];
      const json = body => ({ ok: true, status: 200, json: async () => body });
      window.fetch = async (url, options = {}) => {
        const parsed = new URL(String(url), 'http://localhost');
        const method = options.method || 'GET';
        calls.push({ path: parsed.pathname, method, body: options.body || '' });
        if (parsed.pathname === '/api/connectors' && method === 'GET') return json(agent.connectors);
        if (parsed.pathname === '/api/connectors/one' && method === 'PATCH') {
          const body = JSON.parse(options.body || '{}');
          agent.connectors = agent.connectors.map(item => item.id === 'one' ? { ...item, name: body.name } : item);
          return json({ id: 'one', name: body.name });
        }
        return json({});
      };
      window.BloraStepUp = {
        getMethods: async () => ({ methods: [], sudo: { active: false } }),
        ensureSudo: async () => ({ active: true }),
        isStepUpRequired: () => false,
        formatRemaining: () => '10:00',
      };
      await agent.openConnectorManager();
      await new Promise(r => setTimeout(r, 60));
      let dialog = [...document.querySelectorAll('blora-dialog')].at(-1);
      dialog.querySelector('[data-connector-id="one"] summary').click();
      dialog.querySelector('[data-rename="one"]').click();
      const renameDialog = [...document.querySelectorAll('blora-dialog')].at(-1);
      const input = renameDialog.querySelector('#baRenameDeviceInput');
      const blankError = (() => {
        input.value = '   ';
        renameDialog.querySelector('[data-rename-device-save]').click();
        return renameDialog.querySelector('[data-rename-error]').textContent;
      })();
      input.value = 'Studio Mac';
      renameDialog.querySelector('[data-rename-device-save]').click();
      await new Promise(r => setTimeout(r, 80));
      const patchCalls = calls.filter(call => call.method === 'PATCH');
      const renameDialogClosed = !renameDialog.isConnected || !renameDialog.hasAttribute('open');
      const cardName = dialog.querySelector('[data-connector-id="one"] strong').textContent;
      dialog.close('close');
      await new Promise(r => setTimeout(r, 40));
      return { blankError, patchCalls, renameDialogClosed, cardName, name: agent.connectors[0].name };
    });
    assert.equal(rename.blankError, '请输入设备名称');
    assert.equal(rename.patchCalls.length, 1);
    assert.equal(rename.patchCalls[0].path, '/api/connectors/one');
    assert.deepEqual(JSON.parse(rename.patchCalls[0].body), { name: 'Studio Mac' });
    assert.equal(rename.renameDialogClosed, true);
    assert.equal(rename.cardName, 'Studio Mac');
    assert.equal(rename.name, 'Studio Mac');

    assert.deepEqual(errors, []);
    console.log('PASS: workspace picker editable address/root navigation, activity regroup layout stability and device rename');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
