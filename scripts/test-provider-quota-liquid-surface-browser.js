'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18571';
const browserPath = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';
(async () => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
    page.setDefaultTimeout(15000);
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
    await page.route('**/api/admin/stats/provider-quota**', route => {
      const pathname = new URL(route.request().url()).pathname;
      const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (pathname.endsWith('/cycles')) return json({ total: 0, rows: [], page: 1, limit: 20 });
      if (pathname.endsWith('/provider-quota')) return json({ summary: { success: 1, total: 1 }, accounts: [
        { provider_id: 'deepseek', provider_name: 'DeepSeek', account_id: 'acct-1', label: 'Key 1', kind: 'window', unit: 'percent', window_key: 'monthly', used_percent: 42, status: 'success', observed_at: new Date().toISOString(), resets_at: '2026-12-24T12:30:00Z' }
      ], trend: [], usage_trend: [], coverage: {} });
      return route.continue();
    });
    await page.goto(`${base}/admin#adminModelLibrary`, { waitUntil: 'commit', timeout: 30000 });
    await page.waitForFunction(() => window.CrewRouterThemes?.active === 'liquid' && document.documentElement.dataset.consoleBoot === 'ready', undefined, { timeout: 60000 });
    const scope = '#adminModelLibraryPage';
    await page.waitForSelector(`${scope} [data-quota-context="overview"] .quota-provider-card`, { timeout: 60000 });
    const panel = page.locator(`${scope} .ml-model-quota-section`).first();
    await panel.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      const lens = el?.style.getPropertyValue('--lens');
      const id = lens?.match(/#([\w-]+)/)?.[1];
      return !!id && !!document.getElementById(id)?.querySelector('feDisplacementMap') && getComputedStyle(el).backdropFilter.includes(id);
    }, `${scope} .ml-model-quota-section`);
    const result = await panel.evaluate(el => {
      const root = el.querySelector('[data-quota-context="overview"]');
      const card = root?.querySelector('.quota-provider-card');
      const row = card?.querySelector('.quota-overview-row');
      const reset = row?.querySelector('.quota-overview-reset');
      const style = getComputedStyle(el);
      return {
        panelLens: el.style.getPropertyValue('--lens'),
        panelBackdropFilter: style.backdropFilter,
        resetText: reset?.textContent,
        resetTitle: reset?.title,
        rowBackdropFilter: row ? getComputedStyle(row).backdropFilter : null,
        rowFilter: row ? getComputedStyle(row).filter : null,
        rowBackdropInline: row?.style.backdropFilter || '',
        rowFilterInline: row?.style.filter || ''
      };
    });
    assert.match(result.panelLens, /^url\(#liquid-lens-/ , JSON.stringify(result));
    assert.ok(result.panelBackdropFilter.includes('liquid-lens-'), JSON.stringify(result));
    assert.ok(result.resetText?.includes('重置') && result.resetTitle, JSON.stringify(result));
    assert.equal(result.rowBackdropFilter, 'none', JSON.stringify(result));
    assert.equal(result.rowFilter, 'none', JSON.stringify(result));
    assert.equal(result.rowBackdropInline, '', JSON.stringify(result));
    assert.equal(result.rowFilterInline, '', JSON.stringify(result));
    console.log('PASS quota Liquid surface: live parent-panel lens, reset content/title, no quota-row backdrop or filter: ' + JSON.stringify(result));
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
