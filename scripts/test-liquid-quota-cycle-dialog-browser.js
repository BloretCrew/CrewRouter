'use strict';
// Run against the isolated --server fixture from verify-blora-correction-browser.js.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';
const cycle = { id: 'fixture', provider_id: 'p', provider_name: 'OpenCode Go', account_id: 'a', account_label: 'OpenCode Go', state: 'open', window_key: 'rolling', started_at: '2026-12-11T06:29:21+08:00' };
const translucent = value => /\/ 0\.[\d]+\)/.test(value);

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 850 }, reducedMotion: 'reduce' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(base).origin) return route.abort();
      if (url.pathname.endsWith('/stats/provider-quota/cycles')) return route.fulfill({ json: { page: 1, total: 20, limit: 20, rows: Array.from({ length: 20 }, (_, i) => ({ ...cycle, id: String(i) })) } });
      if (/\/cycles\/\d+\/(intervals|requests)$/.test(url.pathname)) return route.fulfill({ json: { page: 1, total: 0, rows: [] } });
      if (/\/cycles\/\d+$/.test(url.pathname)) return route.fulfill({ json: { cycle, summary: {} } });
      return route.continue();
    });
    for (const [path, scope, width, color] of [['/console#stats', 'user', 1440, 'light'], ['/admin#adminStats', 'admin', 390, 'dark']]) {
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ colorScheme: color });
      await page.goto(base + path, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.CrewRouterQuotaCycleReport && document.documentElement.dataset.consoleBoot === 'ready');
      await page.evaluate(scope => CrewRouterQuotaCycleReport.open(scope, { provider_id: 'p' }, [{ provider_id: 'p', provider_name: 'OpenCode Go', account_id: 'a', label: 'OpenCode Go', window_key: 'rolling' }]), scope);
      const dialog = page.locator('#quotaCycleDialog[open]');
      const panel = dialog.locator('[part="panel"]');
      const header = dialog.locator('[part="header"]');
      const body = dialog.locator('[part="body"]');
      const card = dialog.locator('.cycle-list-card').first();
      await card.waitFor();
      assert.equal(await dialog.locator(':scope > .modal-content').count(), 0);
      assert.equal(await header.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
      assert.ok(translucent(await panel.evaluate(el => getComputedStyle(el).backgroundColor)));
      const surface = await card.evaluate(el => {
        const s = getComputedStyle(el);
        return { background: s.backgroundColor, radius: s.borderRadius, backdrop: s.backdropFilter };
      });
      assert.ok(translucent(surface.background));
      assert.equal(surface.radius, '20px');
      assert.equal(surface.backdrop, 'none');
      assert.equal(await card.locator('.cycle-list-card-heading > div span').count(), 0);
      assert.match(await card.locator('.cycle-list-facts').innerText(), /滚动窗口/);
      for (const [name, text] of [['account_id', '全部账户'], ['window_key', '全部窗口']]) {
        const trigger = dialog.locator(`blora-select[name="${name}"] [part="trigger"]`);
        assert.match(await trigger.innerText(), new RegExp(text));
        assert.equal(await trigger.evaluate(el => getComputedStyle(el).borderRadius), '999px');
      }
      const headerTop = await header.evaluate(el => el.getBoundingClientRect().top);
      const scroller = await body.evaluate(el => {
        el.scrollTop = 320;
        const right = el.getBoundingClientRect().right;
        const content = el.querySelector('slot').assignedElements()[0];
        const clipped = [...content.querySelectorAll('.cycle-list-card, .cycle-filters label, .cycle-filters > button')].some(node => node.getBoundingClientRect().right > right);
        return { top: el.scrollTop, overflowX: getComputedStyle(el).overflowX, clipped };
      });
      assert.ok(scroller.top > 0 && scroller.overflowX === 'hidden' && !scroller.clipped, JSON.stringify(scroller));
      assert.equal(await header.evaluate(el => el.getBoundingClientRect().top), headerTop);
      const box = await panel.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 1 && box.height < 850);
      await card.locator('[data-cycle-action="report"]').click();
      await dialog.locator('.cycle-quota-visual').waitFor();
      assert.equal(await dialog.locator('.cycle-quota-visual').evaluate(el => getComputedStyle(el).backgroundColor), surface.background);
      await dialog.locator('[part="close-button"]').click();
      await dialog.waitFor({ state: 'hidden' });
      console.log(`PASS cycle dialog: ${scope}, ${width}px, ${color}`);
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
