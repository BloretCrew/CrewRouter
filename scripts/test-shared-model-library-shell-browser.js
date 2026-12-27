#!/usr/bin/env node
'use strict';
/**
 * 统一单壳下模型库页面本身的验收测试：
 *   1. /admin 模型库与 /console 模型库共用筛选胶囊条、供应商分组卡与模型详情卡 DOM 骨架；
 *   2. 管理端保留自身角色动作（系统/TEAM 开关、批量勾选、供应商管理、TEAM 范围），不触发 Key 绑定；
 *   3. 桌面 1440px 与移动端 390px 布局无横向溢出、供应商卡不被压缩成窄网格列、移动端卡片满宽；
 *   4. SPA 跨作用域来回切换后模型库可正常重新进入且无未捕获异常。
 *
 * 前置：18571 demo server 与 18572 Chrome（默认 BLORA_TEST_URL / BLORA_CDP_URL 可覆盖）。
 */
const assert = require('node:assert/strict');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TEST_URL = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18571';
const CDP_URL = process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572';

class CDP {
  constructor(url) {
    this.id = 0; this.pending = new Map(); this.exceptions = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject, timer } = this.pending.get(m.id);
        clearTimeout(timer); this.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async click(selector) {
    const pt = await this.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !e.disabled);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const target = el.tagName === 'BLORA-SWITCH' ? (el.querySelector('.blora-switch__track') || el) : el;
      const r = target.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!(hit === el || el.contains(hit) || hit === target || target.contains(hit))) return null;
      return { x, y };
    })()`);
    if (!pt) return false;
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pt });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pt });
    return true;
  }
}

async function main() {
  assert.equal(typeof WebSocket, 'function', '需要 Node.js 22+');
  const target = await fetch(`${CDP_URL}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
  const c = new CDP(target.webSocketDebuggerUrl);
  const waitFor = async (expr, label, timeout = 30000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (await c.evaluate(expr).catch(() => false)) return;
      await sleep(300);
    }
    throw new Error(`等待超时: ${label} -> ${expr}`);
  };
  try {
    await c.send('Page.enable');
    await c.send('Runtime.enable');
    for (const width of [1440, 390]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: width === 390 });
      await c.send('Page.navigate', { url: `${TEST_URL}/console#modelLibrary` });
      await waitFor(`!!window.CrewShell && window.CrewShell.scope === 'personal' && document.querySelectorAll('#modelLibraryPage .model-library-provider').length > 0`, `personal load ${width}`);
      await waitFor(`document.getElementById('modelLibraryFilters')?.querySelectorAll('.ml-filter-shell').length > 0`, `personal filter bar ${width}`);
      await c.evaluate(`document.querySelector('#modelLibraryPage .model-library-provider.collapsed .model-library-provider-header')?.click()`);
      await waitFor(`document.querySelectorAll('#modelLibraryPage .model-library-item.ml-model-detail-card').length > 0`, `personal cards ${width}`);
      const personalStyle = await c.evaluate(`(() => {
        const root = document.getElementById('modelLibraryPage');
        const c = [...root.querySelectorAll('.model-library-provider:not(.collapsed) .model-library-item.ml-model-detail-card')].find(el => el.getClientRects().length);
        if (!c) return null;
        const cs = getComputedStyle(c);
        const f = c.querySelector('.ml-card-footer');
        const d = c.querySelector('.model-library-item-desc');
        return {
          cardW: c.getBoundingClientRect().width,
          pad: cs.padding, radius: cs.borderRadius, bg: cs.backgroundColor,
          descSize: d ? getComputedStyle(d).fontSize : null,
          footerH: f ? f.getBoundingClientRect().height : null,
        };
      })()`);

      await c.evaluate(`window.CrewShell.switchTo('team', { page: 'adminModelLibrary' })`);
      await waitFor(`window.CrewShell.scope === 'team' && document.querySelectorAll('#adminModelLibraryPage .aml-provider').length > 0`, `admin providers ${width}`);
      await c.evaluate(`(() => { const b = document.querySelector('#adminModelLibraryPage [data-action="expand"]'); if (b && b.getAttribute('aria-expanded') !== 'true') b.click(); })()`);

      let admin = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        admin = await c.evaluate(`(() => {
          const root = document.getElementById('adminModelLibraryPage');
          if (!root) return null;
          const p = [...root.querySelectorAll('.model-library-provider:not(.collapsed)')].find(el => el.querySelector('.model-library-item'));
          if (!p) return null;
          const pr = p.getBoundingClientRect();
          const c = p.querySelector('.model-library-item');
          const cr = c.getBoundingClientRect();
          const parentW = c.parentElement.getBoundingClientRect().width;
          const active = [...document.querySelectorAll('link[data-cr-css-group]')].filter(l => !l.disabled).map(l => l.dataset.crCssGroup);
          return {
            hasScopeBar: !!root.querySelector('.aml-scope.model-library-binding-bar'),
            hasFilterShell: !!root.querySelector('.aml-filter-host .ml-filter-shell'),
            hasQuickChips: [...root.querySelectorAll('.ml-filter-chip-btn')].some(b => getComputedStyle(b).backgroundColor !== 'rgba(0, 0, 0, 0)'),
            cardHasMetrics: !!c.querySelector('.ml-card-test-metrics'),
            cardHasUptime: !!c.querySelector('.ml-card-uptime'),
            cardHasMultiplier: !!c.querySelector('.ml-mult-value'),
            cardHasSwitch: !!c.querySelector('blora-switch[data-action="toggle-model"]'),
            cardNoBind: !c.textContent.includes('绑定到当前 Key') && !c.querySelector('[onclick*="selectModel"]'),
            providerWidth: pr.width,
            cardWidth: cr.width,
            cardParentWidth: parentW,
            pad: getComputedStyle(c).padding,
            radius: getComputedStyle(c).borderRadius,
            bg: getComputedStyle(c).backgroundColor,
            descSize: c.querySelector('.model-library-item-desc') ? getComputedStyle(c.querySelector('.model-library-item-desc')).fontSize : null,
            footerH: c.querySelector('.ml-card-footer')?.getBoundingClientRect().height ?? null,
            cssGroups: active,
            noOverflow: document.documentElement.scrollWidth <= innerWidth + 1,
          };
        })()`).catch(() => null);
        if (admin) break;
        await sleep(300);
      }
      assert.ok(admin, `管理端卡片指标采集超时 (${width})`);
      assert.ok(admin.hasScopeBar, '管理端缺少 TEAM 范围栏');
      assert.ok(admin.hasFilterShell, '管理端筛选胶囊样式缺失');
      assert.equal(admin.hasQuickChips, false, '管理端筛选主区不应有常驻快捷 chips 行（与个人端一致）');
      assert.ok(admin.cardHasMetrics && admin.cardHasUptime && admin.cardHasMultiplier, '管理端卡片未复用控制台详情卡结构');
      assert.ok(admin.cardHasSwitch && admin.cardNoBind, '管理端开关/非绑定约束破坏');
      assert.ok(admin.cssGroups.includes('shared') && !admin.cssGroups.includes('personal'), '作用域 CSS 分组不正确');
      assert.ok(admin.noOverflow, `管理端横向溢出 ${width}`);
      if (width === 390) {
        assert.ok(Math.abs(admin.cardWidth - admin.cardParentWidth) < 4, `管理端移动端卡片未铺满父容器: ${admin.cardWidth} vs ${admin.cardParentWidth}`);
      } else {
        assert.ok(admin.cardWidth >= 260 && admin.cardWidth < admin.cardParentWidth, `管理端桌面卡片网格列宽异常: ${admin.cardWidth}`);
      assert.ok(personalStyle, '个人端卡片样式探针为空');
      assert.ok(Math.abs(admin.cardWidth - personalStyle.cardW) <= 2, `两端卡片宽度不一致: 管理 ${admin.cardWidth} vs 个人 ${personalStyle.cardW}`);
      assert.equal(admin.pad, personalStyle.pad, '两端卡片内边距不一致');
      assert.equal(admin.radius, personalStyle.radius, '两端卡片圆角不一致');
      assert.equal(admin.bg, personalStyle.bg, '两端卡片背景不一致');
      assert.equal(admin.descSize, personalStyle.descSize, '两端描述字号不一致');
      assert.ok(admin.footerH != null && personalStyle.footerH != null && Math.abs(admin.footerH - personalStyle.footerH) <= 2, `两端卡片页脚高度不一致: ${admin.footerH} vs ${personalStyle.footerH}`);
      }
      if (width === 1440) assert.ok(admin.providerWidth > admin.cardWidth, '桌面端供应商分组面板宽度应大于单张卡片');
      console.log(`PASS ${width}px 模型库结构、筛选胶囊与管理动作一致且卡片布局正常`);

      const swSel = '#adminModelLibraryPage blora-switch[data-action="toggle-model"]';
      const beforeChecked = await c.evaluate(`document.querySelector('${swSel}').getAttribute('aria-checked')`);
      assert.ok(await c.click(swSel), '点击模型开关失败');
      await sleep(1500);
      await c.evaluate(`document.querySelector('blora-dialog[open] [data-dialog-confirm]')?.click?.()`).catch(() => {});
      await sleep(2000);
      const afterChecked = await c.evaluate(`document.querySelector('${swSel}')?.getAttribute('aria-checked')`);
      assert.notEqual(afterChecked, beforeChecked, `模型开关状态未变更 (${beforeChecked} -> ${afterChecked})`);
      // 恢复原始开关状态
      assert.ok(await c.click(swSel), '恢复开关点击失败');
      await sleep(1500);
      await c.evaluate(`document.querySelector('blora-dialog[open] [data-dialog-confirm]')?.click?.()`).catch(() => {});
      await sleep(2000);
      console.log(`  PASS ${width}px 模型开关可正常切换并已恢复（${beforeChecked} -> ${afterChecked} -> 恢复）`);

      await c.evaluate(`window.CrewShell.switchTo('personal', { page: 'modelLibrary' })`);
      await waitFor(`window.CrewShell.scope === 'personal' && document.querySelectorAll('#modelLibraryPage .model-library-provider').length > 0`, `personal remount ${width}`);
      assert.equal(await c.evaluate(`document.querySelectorAll('#adminModelLibraryPage').length`), 0, '个人端残留管理端页面 DOM');
      await c.evaluate(`window.CrewShell.switchTo('team', { page: 'adminModelLibrary' })`);
      await waitFor(`window.CrewShell.scope === 'team' && document.querySelectorAll('#adminModelLibraryPage .aml-provider').length > 0`, `admin remount ${width}`);
      console.log(`PASS ${width}px 跨作用域来回切换后模型库正常渲染`);
    }
    assert.deepEqual(c.exceptions, [], `存在未捕获异常: ${JSON.stringify(c.exceptions.slice(0, 3))}`);
    console.log('PASS 全部通过，无未捕获异常');
  } finally {
    c.ws.close();
    await fetch(`${CDP_URL}/json/close/${target.id}`).catch(() => {});
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
