'use strict';

// Targeted integration check. Start the isolated demo with
// BLORA_TEST_URL=http://127.0.0.1:18581 node scripts/verify-blora-correction-browser.js --server
// Run with Playwright resolvable (NODE_PATH may point to the local test installation).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';
const browserPath = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';

(async () => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
    page.setDefaultTimeout(10000);
    // Never let an external image, font, or collector contend with this rendering check.
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
    const navigate = async path => {
      await page.goto(base + path, { waitUntil: 'commit', timeout: 15000 });
      await page.waitForFunction(() => window.CrewRouterThemes?.active === 'liquid' && document.documentElement.dataset.consoleBoot === 'ready', undefined, { timeout: 20000 });
    };
    const scope = '#adminModelLibraryPage';
    const panels = ['.model-library-header', '.model-library-binding-bar', '.ml-model-quota-section'];
    await navigate('/admin#adminModelLibrary');
    await page.waitForSelector(`${scope}.active > [data-liquid-surface="panel"]`);
    const styles = [];
    for (const selector of panels) {
      const panel = page.locator(`${scope} > ${selector}`);
      await panel.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
      const target = `${scope} > ${selector}`;
      try {
        await page.waitForFunction(sel => {
          const el = document.querySelector(sel);
          const filter = el?.style.getPropertyValue('--lens');
          const id = filter?.match(/#([\w-]+)/)?.[1];
          return !!id && !!document.getElementById(id)?.querySelector('feDisplacementMap') && getComputedStyle(el).backdropFilter.includes(id);
        }, target);
      } catch (error) {
        const state = await panel.evaluate(el => ({ html: el.outerHTML.slice(0, 270), top: el.getBoundingClientRect().top, height: el.offsetHeight, filter: getComputedStyle(el).backdropFilter, mode: CrewRouterLiquid.appearance.performanceMode }));
        throw new Error(`${target} did not receive a live lens: ${JSON.stringify(state)}`, { cause: error });
      }
      styles.push(await panel.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.backgroundColor, style.borderTopWidth, style.borderTopLeftRadius, style.boxShadow];
      }));
    }
    assert.deepEqual(styles[0], styles[1]);
    assert.deepEqual(styles[2], styles[1]);
    assert.equal(styles[0][1], '0px');
    assert.equal(await page.locator(`${scope} .aml-quota-host .quota-heading`).count(), 0);
    await page.locator(`${scope} .model-library-header .ml-library-more-trigger`).click();
    const menu = page.locator(`${scope} .model-library-header .blora-dropdown__menu`);
    await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      return el?.matches(':popover-open') && getComputedStyle(el).backdropFilter.includes('url(');
    }, `${scope} .model-library-header .blora-dropdown__menu`);
    await page.keyboard.press('Escape');
    assert.equal(await menu.evaluate(el => el.matches(':popover-open')), false);
    const signOut = await page.locator('#logoutBtn').evaluate(el => [getComputedStyle(el).borderRadius, getComputedStyle(el).borderTopWidth]);
    assert.deepEqual(signOut, ['50%', '0px']);
    await page.evaluate(() => CrewRouterLiquid.setAppearance({ performanceMode: true }));
    await page.waitForFunction(() => {
      const plate = document.querySelector('#adminModelLibraryPage .ml-model-quota-section');
      return plate && !plate.style.getPropertyValue('--lens') && getComputedStyle(plate).backdropFilter === 'none';
    });
    await page.evaluate(() => CrewRouterLiquid.setAppearance({ performanceMode: false }));
    await navigate('/console#modelLibrary');
    await page.waitForFunction(() => {
      const header = document.querySelector('#modelLibraryPage.active > .model-library-header');
      return header && getComputedStyle(header).backdropFilter.includes('url(');
    });
    console.log('PASS: dark admin library outer plates share one optical recipe, account action is neutral, performance fallback and user library work');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
