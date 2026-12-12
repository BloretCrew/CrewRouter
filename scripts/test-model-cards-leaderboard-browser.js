'use strict';
// Run against the isolated demo from verify-blora-correction-browser.js --server.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { calculateCost } = require('../server/utils/billing');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', args: ['--no-sandbox'] });
  try {
    const widths = process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [1440, 390, 320];
    for (const width of widths) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' });
      try {
        await page.addInitScript(() => { localStorage.setItem('language', 'zh'); });
        const leaderboardRequests = [];
        await page.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.origin !== new URL(base).origin) return route.abort();
          if (url.pathname === '/api/user/leaderboard') leaderboardRequests.push(url.searchParams.get('days'));
          return route.continue();
        });
        await page.goto(base + '/console#modelLibrary', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#modelLibraryPage.active .ml-model-detail-card', { timeout: 30000 });
        await page.waitForFunction(() => document.documentElement.dataset.consoleBoot === 'ready');
        await page.evaluate(() => {
          const list = document.createElement('div');
          list.id = 'fixture-model-cards';
          list.className = 'model-library-list';
          const success = { id: 'fixture-card-passed', name: 'muse-spark-1.2-contributor', model_multiplier: '50', test_ok: true, test_latency_ms: 5270, test_tokens_per_second: 195.6 };
          const fail = { id: 'fixture-card-failed', name: 'Other model', model_multiplier: '0', test_ok: false, test_latency_ms: 123, test_tokens_per_second: 7 };
          list.innerHTML = [success, fail].map(model => app._renderModelLibraryItem(model, { team_id: 'fixture' }, success, false, { showProvider: false })).join('');
          document.getElementById('modelLibraryContent').prepend(list);
          window.fixtureUptimeOpened = 0;
          app.showModelUptimeDetail = id => { if (id === success.id) window.fixtureUptimeOpened++; };
          app._uptimeCache ||= {};
          app._uptimeCache[success.id] = { uptime_pct: 100, label: 'Normal', spark: Array(96).fill('ok') };
          app._applyUptimeCacheToDom([success.id]);
        });
        const success = page.locator('[data-model-id="fixture-card-passed"]');
        const fail = page.locator('[data-model-id="fixture-card-failed"]');
        await success.evaluate(card => card.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await success.locator('.ml-mult-value').focus();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('#fixture-model-cards .ml-mult-tip')).opacity === '1');
        const tip = await success.locator('.ml-mult-tip').boundingBox();
        assert.ok(tip.x >= 0 && tip.x + tip.width <= width, `倍率提示在 ${width}px 下完整显示`);
        const billed = [
          { promptTokens: 1e6 }, { completionTokens: 1e6 }, { promptTokens: 1e6, cachedTokens: 1e6 }
        ].map(usage => calculateCost({ model_multiplier: 50 }, usage).pointsCost);
        assert.deepEqual((await success.locator('.ml-card-pricing ~ .ml-mult-tip-row b').allTextContents()).map(Number), billed);
        assert.deepEqual(await fail.locator('.ml-card-pricing ~ .ml-mult-tip-row b').allTextContents(), ['0', '0', '0']);
        assert.deepEqual(await success.locator('.ml-card-test-metrics dd').allTextContents(), ['5.27 s', '195.6 t/s']);
        assert.deepEqual(await fail.locator('.ml-card-test-metrics dd').allTextContents(), ['—', '—']);
        assert.equal(await fail.locator('.ml-model-test-badge.fail').count(), 1);
        assert.equal(await success.locator('.ml-uptime-seg[data-status="ok"]').count(), 24);
        assert.equal(await success.locator('.ml-model-uptime-pct').innerText(), '100.00%');
        assert.equal(await fail.locator('.ml-model-uptime-pct').innerText(), '—');
        await success.locator('button.ml-card-uptime').press('Enter');
        assert.equal(await page.evaluate(() => window.fixtureUptimeOpened), 1);
        await success.locator('.ml-library-more-trigger').click();
        await success.locator('.blora-dropdown__menu').waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        const fits = await success.evaluate(card => {
          const r = card.getBoundingClientRect();
          const info = card.querySelector('.model-library-item-info');
          if (info.querySelector('.ml-card-uptime').clientWidth !== info.clientWidth) return false;
          return ['.model-library-item-name .ml-mult-value', '.ml-card-uptime', '.ml-card-test-metrics', '.model-library-item-actions'].every(selector => {
            const child = card.querySelector(selector), box = child.getBoundingClientRect();
            return box.width > 0 && box.left >= r.left && box.right <= r.right && child.scrollWidth <= child.clientWidth + 1;
          });
        });
        assert.ok(fits, `模型卡片在 ${width}px 下不横向溢出`);
        await page.evaluate(() => {
          history.replaceState(null, '', '#leaderboard?days=invalid');
          void app.navigateTo('leaderboard', { skipHash: true });
        });
        const filters = page.locator('#leaderboardFilterHost');
        await filters.locator('.ml-filter-result-count:visible').waitFor();
        assert.equal(await filters.locator('[data-ml-action="reset"]').count(), 0);
        const active = filters.locator('[data-ml-chip][aria-pressed="true"]');
        assert.equal(await active.getAttribute('data-ml-chip-val'), '30');
        const today = filters.locator('[data-ml-chip="lb-1"]');
        await today.click();
        assert.equal(await active.getAttribute('data-ml-chip-val'), '1');
        const before = leaderboardRequests.length;
        await today.click();
        assert.equal(await active.getAttribute('data-ml-chip-val'), '1');
        assert.equal(leaderboardRequests.length, before);
        await filters.locator('[data-ml-chip="lb-all"]').click();
        assert.equal(await active.count(), 1);
        assert.equal(await active.getAttribute('data-ml-chip-val'), 'all');
        console.log(`PASS ${width}px: model card rates, metrics, uptime, menu and leaderboard single selection`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
