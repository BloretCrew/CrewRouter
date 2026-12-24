#!/usr/bin/env node
"use strict";
// 共享延迟统计 feature（stats-latency）双 scope 验证测试。
// 前置：BLORA_TEST_URL / BLORA_CDP_URL demo 服务与 Chrome。
const assert = require('node:assert/strict');
const sleep = ms => new Promise(r => setTimeout(r, ms));
class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => { const id = ++this.id; const timer = setTimeout(() => reject(new Error('timeout')), 20000); this.pending.set(id, { resolve, reject, timer }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}
(async () => {
  const target = await fetch('http://127.0.0.1:18572/json/new?about:blank', {method:'PUT'}).then(r=>r.json());
  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    for (const [page, hash, app] of [['console', 'stats', 'app'], ['admin', 'adminStats', 'adminApp']]) {
      for (const width of [1440, 390]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {width, height: 900, deviceScaleFactor: 1, mobile: width === 390});
        await cdp.send('Page.navigate', {url: `http://127.0.0.1:18571/${page}?lt=${width}#${hash}`});
        for (let i=0;i<100;i++) { if (await cdp.evaluate(`typeof ${app} !== 'undefined' && !!${app}.user`)) break; await sleep(100); }
        await sleep(1200);
        await cdp.evaluate(`${app}.switchStatsTab('latency')`);
        for (let i=0;i<50;i++) { if (await cdp.evaluate(`document.querySelectorAll('#${page==='admin'?'adminLatencySummaryCards':'latencySummaryCards'} .stats-overview-card').length >= 6`)) break; await sleep(100); }
        const prefix = page === 'admin' ? 'adminLatency' : 'latency';
        const cards = await cdp.evaluate(`document.querySelectorAll('#${prefix}SummaryCards .stats-overview-card').length`);
        assert.ok(cards >= 6, `${page} cards ${cards}`);
        assert.ok(await cdp.evaluate(`document.getElementById('${page === 'admin' ? 'adminLatencyNotice' : 'latencyStatsNotice'}').textContent.length > 5`), 'notice');
        assert.ok(await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`), 'no overflow');
        console.log(`PASS stats-latency shared feature ${page} ${width}px cards=${cards}`);
      }
    }
  } finally {
    cdp.ws.close();
    await fetch(`http://127.0.0.1:18572/json/close/${target.id}`);
  }
})().catch(e => { console.error(e); process.exit(1); });
