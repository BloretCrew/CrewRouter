'use strict';
// Run against the isolated --server fixture in verify-blora-correction-browser.js.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(base).origin) return route.abort();
      if (url.pathname === '/api/admin/error-logs') return route.fulfill({ json: { total: 1, page: 1, logs: [{ id: 1, created_at: '2026-12-11T11:00:00Z', model_name: 'Demo', status_code: 502, error_message: 'Test error', is_final: true }] } });
      return route.continue();
    });
    async function navigate(path, target) {
      await page.goto(base + path, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(target, { timeout: 30000 });
      assert.equal(await page.locator('html').getAttribute('data-skin'), 'liquid');
    }
    async function material(locator) {
      return locator.evaluate(el => {
        const cs = getComputedStyle(el);
        return { fill: cs.backgroundColor, filter: cs.backdropFilter, rim: cs.boxShadow };
      });
    }
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.addInitScript(value => localStorage.setItem('theme', value), scheme);
      await navigate('/console#stats', '#statsPage.active .cr-health-card');
      assert.equal(await page.locator('html').getAttribute('data-blora-color-scheme'), scheme);
      const reference = await material(page.locator('.cr-health-card').first());
      assert.equal(reference.filter, 'none');
      assert.notEqual(reference.rim, 'none');
      assert.notEqual(await page.locator('#statsPage > .content-section').evaluate(el => getComputedStyle(el).backgroundColor), reference.fill);
      for (const [path, selector] of [
        ['/console#modelLibrary', '#modelLibraryPage.active .model-library-item:not(.selected)'],
        ['/console#apiKeys', '#apiKeysPage.active .api-key-card'],
        ['/console#suites', '#suitesPage.active .suite-item-card'],
        ['/console#policyCenter', '#policyCenterPage.active #policyCenterPolicies.blora-table-wrap'],
        ['/admin#adminErrorLogs', '#adminErrorLogsPage.active #errorLogsList'],
      ]) {
        await navigate(path, selector);
        const target = page.locator(selector).first();
        assert.deepEqual(await material(target), reference, `${scheme}: ${selector}`);
        if (await target.locator('table').count()) {
          assert.equal(await target.locator('tbody td').first().evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
        }
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const row = page.locator('#errorLogsList .m-card-table tbody tr').first();
      await row.waitFor();
      await row.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
      assert.deepEqual(await material(row), reference, `mobile ${scheme}: error log cards`);
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
    await navigate('/console#policyCenter', '#policyCenterPolicies table');
    await page.waitForFunction(() => document.documentElement.dataset.translucency === 'off');
    const opaque = await material(page.locator('#policyCenterPolicies'));
    assert.equal(opaque.filter, 'none');
    assert.doesNotMatch(opaque.fill, /\//);
    console.log('PASS shared liquid inset material: stats, models, keys, suites, policy/error tables, mobile rows and reduced transparency');
  } finally {
    await browser.close();
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
