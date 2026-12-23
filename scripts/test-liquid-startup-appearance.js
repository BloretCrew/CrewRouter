'use strict';

// Run against the isolated demo started by verify-blora-correction-browser.js.
// Requires Playwright resolvable in the local test environment; no production login.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = new URL(process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581').origin;
const browserPath = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';

(async () => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] });
  try {
    for (const [route, width, height] of [['/admin#adminSettings', 1440, 900], ['/console?settings=interface', 390, 620]]) {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'light' });
      const exceptions = [];
      page.on('pageerror', err => exceptions.push(err.message));
      page.setDefaultTimeout(12000);
      await page.addInitScript(() => {
        if (!sessionStorage.getItem('cr-settings-boot-fixture')) {
          localStorage.setItem('theme', 'light');
          localStorage.setItem('crewrouter-liquid-appearance', JSON.stringify({ v: 3, palette: 'mineral', wallpaper: 'theme', product: 'mineral' }));
          sessionStorage.setItem('cr-settings-boot-fixture', '1');
        }
      });
      let release;
      const authGate = new Promise(resolve => { release = resolve; });
      await page.route('**/*', async req => {
        const url = new URL(req.request().url());
        if (url.origin !== base) return req.abort();
        if (url.pathname === '/auth/me') await authGate;
        return req.continue();
      });
      try {
        await page.goto(base + route, { waitUntil: 'domcontentloaded' });
        await page.locator('.cr-console-loading').waitFor({ state: 'visible' });
        await page.waitForFunction(() => {
          if (document.documentElement.dataset.consoleBoot !== 'loading') return false;
          if (!document.documentElement.classList.contains('cr-boot-shell')) return false;
          const active = document.querySelector('.main-content > .page.active');
          if (!active) return false;
          const visible = el => !el || getComputedStyle(el).display === 'none' || parseFloat(getComputedStyle(el).opacity) > 0.95;
          const sections = [...active.children].filter(el => getComputedStyle(el).display !== 'none');
          return visible(document.querySelector('.app-container > .sidebar'))
            && visible(document.querySelector('.content-header'))
            && sections.length > 0
            && sections.every(el => parseFloat(getComputedStyle(el).opacity) > 0.95);
        });
        const before = await page.evaluate(() => {
          const loader = document.querySelector('.cr-console-loading');
          const box = loader?.getBoundingClientRect();
          const active = document.querySelector('.main-content > .page.active');
          const skeleton = document.querySelector('.cr-boot-skeleton');
          const retry = document.querySelector('.cr-console-loading__retry');
          return {
            state: document.documentElement.dataset.consoleBoot,
            shell: document.documentElement.classList.contains('cr-boot-shell'),
            covered: !!box && box.width >= innerWidth && box.height >= innerHeight,
            slim: !!box && box.width >= innerWidth && box.height <= 6,
            retry: retry ? getComputedStyle(retry).display : 'none',
            skeleton: skeleton ? getComputedStyle(skeleton).display : 'none',
            activePage: active?.id || null,
          };
        });
        assert.equal(before.state, 'loading');
        assert.equal(before.shell, true);
        assert.equal(before.covered, false);
        assert.equal(before.slim, true);
        assert.equal(before.retry, 'none');
        assert.equal(before.skeleton, 'none');
        assert.ok(before.activePage, 'active page should render before the auth request settles');
        release();
        await page.waitForFunction(() => document.documentElement.dataset.consoleBoot === 'ready' && window.CrewRouterThemes?.active === 'liquid');
        assert.equal(await page.locator('.cr-console-loading').count(), 0);

        if (route.startsWith('/admin')) await page.locator('[data-admin-settings-category="appearance"]').click();
        else await page.evaluate(() => { if (!document.querySelector('#lgWallpaperPicker')?.getClientRects().length) document.querySelector('[data-settings-category="interface"]')?.click(); });
        const picker = page.locator('#lgWallpaperPicker');
        try { await picker.locator('.lg-wall-palettes [aria-pressed="true"]').waitFor({ state: 'visible' }); }
        catch (error) {
          const state = await picker.evaluate(el => [el.innerHTML.slice(0, 900), el.offsetHeight, CrewRouterLiquid.appearance]);
          throw new Error(`Wallpaper picker did not finish: ${JSON.stringify(state)}; ${exceptions.join('; ')}`, { cause: error });
        }
        const state = await picker.evaluate(el => {
          const selected = el.querySelector('.lg-wall-palettes [aria-pressed="true"]');
          const uri = selected.style.backgroundImage;
          const svg = decodeURIComponent(uri.slice(uri.indexOf(',') + 1, -2));
          return {
            selected: selected.dataset.wallPalette,
            original: getComputedStyle(el.querySelector('.lg-wall-products')).display,
            custom: getComputedStyle(el.querySelector('.lg-wall-custom')).display,
            template: svg.includes('data-palette="mineral"') && svg.includes('M-180-100H1120') && svg.includes('--wp-6'),
            count: el.querySelectorAll('[data-wall-palette]').length,
          };
        });
        assert.deepEqual(state, { selected: 'mineral', original: 'none', custom: 'none', template: true, count: 6 });
        // Make sure a preview is a decodable image, not just a dangling CSS URL.
        assert.equal(await picker.locator('[data-wall-palette="mineral"]').evaluate(async el => {
          const img = new Image(); img.src = el.style.backgroundImage.slice(5, -2); await img.decode();
          return img.naturalWidth === 1800;
        }), true);
        await picker.locator('[data-wall-palette="rose"]').click();
        assert.equal(await page.locator('[data-liquid-option="palette"]').inputValue(), 'rose');
        await picker.locator('[data-wall="product"]').click();
        await picker.locator('.lg-wall-products').waitFor({ state: 'visible' });
        assert.equal(await picker.locator('[data-product][aria-pressed="true"]').getAttribute('data-product'), 'mineral');
        assert.equal(await page.locator('[data-liquid-option="palette"]').inputValue(), 'rose');
        await picker.locator('[data-wall="custom"]').click();
        await picker.locator('.lg-wall-custom').waitFor({ state: 'visible' });
        assert.equal(await picker.locator('.lg-wall-products').isVisible(), false);
        await picker.locator('[data-wall="theme"]').click();
        assert.equal(await picker.locator('[data-wall-palette][aria-pressed="true"]').getAttribute('data-wall-palette'), 'rose');

        const opener = page.locator('.lg-performance-actions .blora-button');
        await opener.click();
        const dialog = page.locator('dialog.lg-performance-layer[open]');
        await dialog.waitFor({ state: 'visible' });
        const center = await dialog.evaluate(el => {
          const r = el.getBoundingClientRect();
          return [Math.abs(r.left + r.width / 2 - innerWidth / 2), Math.abs(r.top + r.height / 2 - innerHeight / 2), r.bottom <= innerHeight];
        });
        assert.ok(center[0] < 2 && center[1] < 2 && center[2], JSON.stringify(center));
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.activeElement?.matches('.lg-performance-actions .blora-button'));
        const shape = await opener.evaluate(el => {
          const cs = getComputedStyle(el), r = el.getBoundingClientRect();
          const range = document.createRange(); range.selectNodeContents(el);
          return [parseFloat(cs.paddingInlineStart), r.width - range.getBoundingClientRect().width, r.width > r.height];
        });
        assert.ok(shape[0] >= 10 && shape[1] >= 20 && shape[2], JSON.stringify(shape));
        await page.evaluate(() => document.getElementById('usageDetailModal').show());
        const usage = page.locator('#usageDetailModal[open]');
        await usage.waitFor({ state: 'visible' });
        assert.equal(await usage.evaluate(el => {
          const panel = el.shadowRoot.querySelector('[part="panel"]');
          const title = el.shadowRoot.querySelector('[part="header"]');
          const bounds = panel.getBoundingClientRect(), header = title.getBoundingClientRect();
          return !el.querySelector('.modal-content') && header.width > 0 && header.top >= bounds.top && header.bottom <= bounds.bottom;
        }), true);
        await page.keyboard.press('Escape');
        assert.deepEqual(exceptions.filter(error => /liquid|not defined/.test(error)), []);
        console.log(`PASS: ${route} ${width}px stable slow start, correct palette artwork and centered settings dialog`);
      } finally {
        release();
        await page.close();
      }
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
