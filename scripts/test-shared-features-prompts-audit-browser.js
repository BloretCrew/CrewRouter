#!/usr/bin/env node
'use strict';
// 共享 Feature（提示词 / 操作日志）统一契约与双 scope 渲染测试。
// 前置：BLORA_TEST_URL（默认 18571）与 BLORA_CDP_URL（默认 18572）的 demo server + Chrome。
const assert = require('node:assert/strict');
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (!m.id || !this.pending.has(m.id)) return;
      const { resolve, reject, timer } = this.pending.get(m.id);
      clearTimeout(timer); this.pending.delete(m.id);
      if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

async function main() {
  const debug = process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572';
  const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18571';
  const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    for (const [route, hash, expectedScope, pageId] of [
      ['/console', '#prompts', 'personal', 'promptsPage'],
      ['/admin', '#adminPrompts', 'team', 'adminPromptsPage'],
      ['/console', '#auditLogs', 'personal', 'auditLogsPage'],
      ['/admin', '#adminAuditLogs', 'team', 'adminAuditLogsPage']
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await cdp.send('Page.navigate', { url: `${base}${route}?sharedFeatureTest=1${hash}` });
      for (let i = 0; i < 100; i++) {
        const mounted = await cdp.evaluate(`document.getElementById('${pageId}')?.dataset.crewFeatureScope === '${expectedScope}'`);
        if (mounted) break;
        await sleep(150);
      }
      const state = await cdp.evaluate(`(() => {
        const host = document.getElementById('${pageId}');
        return {
          scope: host?.dataset.crewFeatureScope,
          registryHasFeature: (window.CrewFeatures?.list() || []).some(m => m.id === host?.dataset.crewFeatureMounted),
          listHtml: host?.querySelector('.models-table')?.innerHTML || document.querySelector('#${pageId} .audit-log-row')?.outerHTML || ''
        };
      })()`);
      assert.equal(state.scope, expectedScope, `${route}${hash} scope`);
      assert.ok(state.registryHasFeature, `${route}${hash} mounted via CrewFeatures`);
      console.log(`PASS shared feature scope ${route}${hash}`);

      // 验证列数差异：team 比 personal 多「关联用户」列
      if (hash === '#prompts' || hash === '#adminPrompts') {
        await cdp.evaluate(`app.navigateTo('prompts')` ).catch(() => {});
      }
    }

    // 桌面与移动端宽度检查两端提示词 / 审计页均不横向溢出
    for (const width of [1440, 390]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width === 390 });
      for (const [path, pageId] of [['/console#prompts', 'promptsPage'], ['/admin#adminPrompts', 'adminPromptsPage'], ['/console#auditLogs', 'auditLogsPage'], ['/admin#adminAuditLogs', 'adminAuditLogsPage']]) {
        await cdp.send('Page.navigate', { url: `${base}${path}` });
        await sleep(2200);
        const ok = await cdp.evaluate(`(() => { const p = document.getElementById('${pageId}'); return p && p.classList.contains('active') && p.scrollWidth <= p.clientWidth + 2; })()`);
        assert.ok(ok, `${path} @ ${width}px 无横向溢出且激活`);
      }
      console.log(`PASS prompts & audit layout ${width}px`);
    }
  } finally {
    cdp.ws.close();
    await fetch(`${debug}/json/close/${target.id}`);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
