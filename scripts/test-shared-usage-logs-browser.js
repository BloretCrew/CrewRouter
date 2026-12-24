#!/usr/bin/env node
"use strict";
// 共享调用记录 feature（public/js/features/usage-logs）双 scope 回归测试。
// 前置：demo server（BLORA_TEST_URL）与 headless Chrome（BLORA_CDP_URL）。
const assert = require('node:assert/strict');
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => reject(new Error('timeout ' + method)), 20000);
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

(async () => {
  const target = await fetch(`${process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572'}/json/new?about:blank`, {method:'PUT'}).then(r=>r.json());
  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    for (const [page, hash, app, scope] of [['console', 'stats', 'app', 'personal'], ['admin', 'adminStats', 'adminApp', 'team']]) {
      for (const width of [1440, 390]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {width, height: 900, deviceScaleFactor: 1, mobile: width === 390});
        await cdp.send('Page.navigate', {url: `${process.env.BLORA_TEST_URL || "http://127.0.0.1:18571"}/${page}?uf2=${Date.now()}#${hash}`});
        for (let i=0;i<100;i++) { if (await cdp.evaluate(`typeof ${app} !== 'undefined' && !!${app}.user`)) break; await sleep(100); }
        await sleep(1500);
        // Now override fetch cleanly after initial load finished
        await cdp.evaluate(`(() => {
          const orig = window.fetch.bind(window);
          window.__ufCalls = [];
          const baseLog = (i) => ({id: i+1, model_id:'gpt-test', model_name:'GPT Test <img src=x>', prompt_tokens:100, completion_tokens:20, cached_tokens:50, tokens_used:120, cost:0.001234, created_at:'2026-12-24T10:00:00Z', request_source:'codex', request_type:'chat', series:'gpt', key_prefix:'sk-test', key_name:'k', latency_ms:120, user_id: i%2+1, username:'User'+i});
          window.fetch = async (url, opts) => {
            const u = String(url);
            if (u.includes('/usage-logs/export')) return orig(url, opts);
            if (/\\/api\\/(user|admin)\\/usage-logs(\\?|$)/.test(u)) {
              window.__ufCalls.push(u);
              const usp = new URL(u, location.origin).searchParams;
              const p = Number(usp.get('page') || 1);
              const mq = usp.get('model_q');
              if (mq === 'empty') return new Response(JSON.stringify({logs:[], total:0, page:1, limit:50}), {status:200});
              const count = p === 2 ? 1 : 50;
              return new Response(JSON.stringify({logs: Array.from({length:count}, (_,i)=>baseLog(i)), total:51, page:p, limit:50}), {status:200});
            }
            if (/\\/api\\/(user|admin)\\/usage-logs\\/\\d+/.test(u)) {
              return new Response(JSON.stringify({log:{id:1, model_id:'gpt-test', model_name:'GPT Detail Model', prompt_tokens:10, completion_tokens:5, tokens_used:15, cost:0, messages:[{role:'user',content:'hi'}], response:'ok'}}), {status:200});
            }
            return orig(url, opts);
          };
        })()`);
        await cdp.evaluate(`${app}.switchStatsTab('logs'); ${app}.loadUsageLogs(1)`);
        for (let i=0;i<40;i++) { if (await cdp.evaluate(`window.__ufCalls.length > 0 && document.querySelectorAll('#usageLogsList tbody tr').length===50`)) break; await sleep(100); }
        const info = await cdp.evaluate(`JSON.stringify({calls:window.__ufCalls, rows:document.querySelectorAll('#usageLogsList tbody tr').length, sample:document.querySelector('#usageLogsList tbody tr')?.textContent?.slice(0,60)})`);
        console.log(page, width, info);
        assert.ok(await cdp.evaluate(`document.querySelector('#usageLogsList').textContent.includes('GPT Test')`), 'fixture list rendered');
        assert.equal(await cdp.evaluate(`document.querySelectorAll('#usageLogsList thead th').length`), scope === 'team' ? 10 : 8, 'column count');
        assert.equal(await cdp.evaluate(`!!document.querySelector('#usageLogsList img[src="x"]')`), false, 'list escaped');

        await cdp.evaluate(`document.querySelector('#usageLogsList tbody tr').click()`);
        for (let i=0;i<30;i++) { if (await cdp.evaluate(`document.getElementById('usageDetailContent').textContent.includes('GPT Detail Model')`)) break; await sleep(100); }
        assert.ok(await cdp.evaluate(`document.getElementById('usageDetailContent').textContent.includes('GPT Detail Model')`), 'detail model');
        await cdp.evaluate(`document.getElementById('usageDetailModal').close()`);

        await cdp.evaluate(`document.getElementById('usageLogNextBtn').click()`);
        for (let i=0;i<30;i++) { if (await cdp.evaluate(`document.querySelectorAll('#usageLogsList tbody tr').length===1`)) break; await sleep(100); }
        assert.equal(await cdp.evaluate(`document.querySelectorAll('#usageLogsList tbody tr').length`), 1, 'page 2');

        await cdp.evaluate(`document.getElementById('usageLogModelFilter').value='foo'; ${app}.clearUsageLogFilters()`);
        for (let i=0;i<30;i++) { if (await cdp.evaluate(`document.getElementById('usageLogModelFilter').value==='' && document.querySelectorAll('#usageLogsList tbody tr').length===50`)) break; await sleep(100); }
        assert.equal(await cdp.evaluate(`document.getElementById('usageLogModelFilter').value`), '', 'cleared filter');
        assert.ok(await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`), 'no horizontal overflow');
        console.log(`PASS usage-logs shared feature ${page} ${width}px`);
      }
    }
  } finally {
    cdp.ws.close();
    await fetch(`${process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572'}/json/close/${target.id}`, {method:'PUT'}).then(r=>r.json());
    await fetch(`${process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572'}/json/close/${target.id}`);
})().catch(e => { console.error(e); process.exit(1); });
