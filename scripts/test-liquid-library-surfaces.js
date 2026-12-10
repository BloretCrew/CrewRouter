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
    const toolbar = page.locator(`${scope} .ml-filter-shell`);
    await toolbar.locator('[data-ml-action="toggle-more"]').click();
    const provider = toolbar.locator('blora-select[data-ml-filter="provider"]');
    const selects = await toolbar.locator('.ml-filter-field:visible blora-select').evaluateAll(items => items.map(el => el.shadowRoot?.querySelector('[part="trigger"]')?.textContent.trim()));
    assert.ok(selects.length > 2 && selects.every(Boolean), `advanced dropdown captions: ${JSON.stringify(selects)}`);
    await toolbar.locator('blora-select[data-ml-filter="sort"] [part="trigger"]').click();
    const sort = toolbar.locator('blora-select[data-ml-filter="sort"]');
    await page.waitForFunction(() => {
      const popup = document.querySelector('#adminModelLibraryPage blora-select[data-ml-filter="sort"]')?.shadowRoot?.querySelector('[part="popup"]');
      return popup?.matches(':popover-open') && getComputedStyle(popup).backdropFilter.includes('url(') && getComputedStyle(popup).outlineStyle === 'none';
    });
    await page.keyboard.press('Escape');
    assert.equal(await sort.evaluate(el => el.shadowRoot.querySelector('[part="popup"]').matches(':popover-open')), false);
    if (await provider.count()) {
      await provider.locator('[part="trigger"]').click();
      assert.equal(await provider.evaluate(el => el.shadowRoot.querySelector('[part="popup"] [aria-selected="true"]')?.dataset.value), '');
      await page.keyboard.press('Escape');
    }
    await page.locator(`${scope} .cr-health-pill`).first().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('#adminModelLibraryPage .cr-health-pill')?.style.getPropertyValue('--lens'));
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
    const nav = page.locator('.sidebar .business-sidebar-navigation a.blora-sidebar-nav__link:visible');
    const first = nav.filter({ hasText: '模型库' }).first();
    const second = nav.filter({ hasText: /API Key/ }).first();
    const drag = await first.evaluate(link => {
      const event = new DragEvent('dragstart', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(drag, true, 'sidebar prevents native URL drag');
    const a = await first.boundingBox(), b = await second.boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('#apiKeysPage')?.classList.contains('active'));
    await page.keyboard.press('Tab');
    await second.focus();
    const outline = await second.evaluate(el => getComputedStyle(el).outlineStyle);
    assert.equal(outline, 'solid', 'selected sidebar keyboard focus remains visible');
    await page.evaluate(() => {
      const select = document.createElement('select');
      select.id = 'fixture-native-select'; select.name = 'model'; select.setAttribute('aria-label', 'Model');
      select.style.cssText = 'position:fixed;top:30px;right:20px;z-index:999;width:180px';
      select.innerHTML = '<option value="a">Model A</option><optgroup label="Provider"><option value="b" disabled>Model B</option><option value="c">Model C</option></optgroup>';
      select.addEventListener('change', () => { select.dataset.changed = String(Number(select.dataset.changed || 0) + 1); });
      document.body.append(select);
    });
    const native = page.locator('#fixture-native-select');
    await native.click();
    await page.waitForFunction(() => document.querySelector('.lg-native-select-popup:popover-open')?.style.getPropertyValue('--lens'));
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.deepEqual(await native.evaluate(el => [el.value, el.dataset.changed, el.hasAttribute('aria-expanded')]), ['c', '1', false]);
    await native.click();
    await page.locator('.lg-native-select-popup [role="option"]').first().click();
    assert.deepEqual(await native.evaluate(el => [el.value, el.dataset.changed]), ['a', '2']);
    await page.setViewportSize({ width: 390, height: 844 });
    await native.click();
    await page.waitForFunction(() => document.querySelector('.lg-native-select-popup:popover-open')?.style.getPropertyValue('--lens'));
    const bounds = await page.locator('.lg-native-select-popup').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391 && bounds.y + bounds.height <= 845);
    await page.keyboard.press('Escape');
    console.log('PASS: shared library surfaces, filter labels, dropdown optics, native select keyboard/pointer, glass status pills and performance fallback');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
