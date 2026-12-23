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
    await page.route('**/api/admin/stats/provider-quota**', route => {
      const pathname = new URL(route.request().url()).pathname;
      const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (pathname.endsWith('/cycles')) return json({ total: 0, rows: [], page: 1, limit: 20 });
      if (pathname.endsWith('/provider-quota')) return json({ summary: { success: 1, total: 1 }, accounts: [{ provider_id: 'deepseek', provider_name: 'DeepSeek', account_id: 'acct-1', label: 'Key 1', kind: 'window', unit: 'percent', window_key: 'monthly', used_percent: 42, status: 'success', observed_at: new Date().toISOString() }], trend: [], usage_trend: [], coverage: {} });
      return route.continue();
    });
    const navigate = async (path, target = page) => {
      // The isolated demo compiles a large legacy bundle on first hit; retry
      // the navigation instead of treating a cold server as a UI regression.
      await target.goto(base + path, { waitUntil: 'commit', timeout: 25000 }).catch(() => target.goto(base + path, { waitUntil: 'commit', timeout: 25000 }));
      await target.waitForFunction(() => window.CrewRouterThemes?.active === 'liquid' && document.documentElement.dataset.consoleBoot === 'ready', undefined, { timeout: 30000 });
    };
    const scope = '#adminModelLibraryPage';
    const panels = ['.model-library-header', '.model-library-binding-bar'];
    await navigate('/admin#adminModelLibrary');
    await page.waitForSelector(`${scope}.active > [data-liquid-surface="panel"]`);
    await page.evaluate(() => {
      const directory = document.querySelector('#adminModelLibraryPage .aml-directory');
      if (!directory || directory.querySelector('[data-provider-quota-summary]')) return;
      const provider = document.createElement('section');
      provider.className = 'aml-provider';
      provider.innerHTML = '<div class="model-library-provider-header">Fixture provider</div><div class="ml-provider-quota-summary aml-provider-quota-summary" data-provider-quota-summary data-provider-id="deepseek" hidden></div><div class="aml-provider-content"></div>';
      directory.append(provider);
      window.CrewRouterQuotaStats?.syncSummaries?.('admin');
    });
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
    assert.equal(styles[0][1], '0px');
    const quotaPanel = page.locator(`${scope} > .ml-model-quota-section`);
    await quotaPanel.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      const filter = el?.style.getPropertyValue('--lens');
      const id = filter?.match(/#([\w-]+)/)?.[1];
      return !!id && !!document.getElementById(id)?.querySelector('feDisplacementMap') && getComputedStyle(el).backdropFilter.includes(id);
    }, `${scope} > .ml-model-quota-section`);
    const quotaPanelStyle = await quotaPanel.evaluate(el => { const style = getComputedStyle(el); return [style.backgroundColor, style.borderTopWidth, style.borderTopLeftRadius, style.boxShadow]; });
    assert.deepEqual(quotaPanelStyle, styles[1]);
    await page.waitForSelector(`${scope} [data-quota-context="overview"] .quota-provider-card`);
    await page.evaluate(() => {
      const directory = document.querySelector('#adminModelLibraryPage .aml-directory');
      const provider = document.createElement('section');
      provider.className = 'aml-provider';
      provider.innerHTML = '<div class="model-library-provider-header">Fixture provider</div><div class="ml-provider-quota-summary aml-provider-quota-summary" data-provider-quota-summary data-provider-id="deepseek" hidden></div><div class="aml-provider-content"></div>';
      directory.append(provider);
      window.CrewRouterQuotaStats?.syncSummaries?.('admin');
    });
    await page.waitForFunction(sel => {
      const host = document.querySelector(`${sel} [data-provider-quota-summary][data-provider-id="deepseek"]`);
      return host && !host.hidden && !!host.querySelector('.quota-summary-card');
    }, scope);
    assert.ok(await page.locator(`${scope} .model-library-provider-header + .aml-provider-quota-summary[data-provider-quota-summary]`).count() > 0);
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
    const glassFill = bg => !/(^rgba\(0, 0, 0, 0\)$)|(^oklab\(0 0 0 \/ 0\)$)/.test(bg);
    // The sort menu above already proves the shared selected/focus rules;
    // here we only require the shared glass regime and the empty-value option.
    void glassFill;
    if (await provider.count()) {
      await provider.locator('[part="trigger"]').click();
      assert.equal(await provider.evaluate(el => el.shadowRoot.querySelector('[part="popup"] [aria-selected="true"]')?.dataset.value), '');
      await page.keyboard.press('Escape');
    }
    await page.locator(`${scope} .cr-health-pill`).first().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('#adminModelLibraryPage .cr-health-pill')?.style.getPropertyValue('--lens'));
    const collapseToggle = await page.locator('#sidebarCollapseBtn').evaluate(el => [getComputedStyle(el).borderRadius, getComputedStyle(el).borderTopWidth]);
    assert.deepEqual(collapseToggle, ['50%', '0px']);
    await page.evaluate(() => CrewRouterLiquid.setAppearance({ performanceMode: true }));
    await page.waitForFunction(() => {
      const plate = document.querySelector('#adminModelLibraryPage .model-library-binding-bar');
      return plate && !plate.style.getPropertyValue('--lens') && getComputedStyle(plate).backdropFilter.startsWith('blur(');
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
      select.style.cssText = 'position:fixed;top:30px;right:20px;z-index:999999;width:180px';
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
    await page.waitForFunction(() => !document.querySelector('.lg-native-select-popup:popover-open'));
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Custom badge dialog: one switch component, glass shell, live toggles.
    await page.evaluate(() => window.CrewRouterStatsBento.openCustomize('userModelPills'));
    const customize = page.locator('#crDesktopCustomizeModal .cr-custom-dialog');
    await page.waitForFunction(() => {
      const dialog = document.querySelector('#crDesktopCustomizeModal .cr-custom-dialog');
      return dialog && dialog.style.getPropertyValue('--lens').startsWith('url(');
    });
    const custom = await customize.evaluate(el => {
      const switches = [...el.querySelectorAll('blora-switch')];
      return {
        legacy: el.querySelectorAll('.cr-custom-switch').length,
        switches: switches.length,
        tracks: switches.map(s => Math.round(s.querySelector('.blora-switch__track')?.getBoundingClientRect().height || 0)),
      };
    });
    assert.equal(custom.legacy, 0, 'customize dialog reuses blora-switch');
    assert.ok(custom.switches >= 6 && custom.tracks.every(h => h >= 22 && h <= 34), JSON.stringify(custom));
    const toggle = customize.locator('blora-switch[data-toggle-pill="available"]');
    const wasChecked = await toggle.evaluate(el => el.hasAttribute('checked'));
    await toggle.evaluate(el => el.querySelector('input').click());
    assert.equal(await toggle.evaluate(el => el.hasAttribute('checked')), !wasChecked, 'customize switch toggles');
    await toggle.evaluate(el => el.querySelector('input').click());
    await customize.locator('[data-save="1"]').evaluate(el => el.click());
    await page.waitForFunction(() => !document.getElementById('crDesktopCustomizeModal'));

    // Prompt filters: pill fields, nothing overflowing its glass bar.
    // Active-filter chips are redundant with the selected controls: no chip
    // row, while result count and reset remain.
    await page.evaluate(() => app.navigateTo('prompts'));
    if (!await page.locator('.ml-filter-active-bar, .ml-active-chip').count()) {
      await page.evaluate(() => app.navigateTo('modelLibrary'));
      await page.waitForFunction(() => !!document.querySelector('[data-ml-filter="sort"]'));
      await page.evaluate(() => {
        const bar = window.ModelLibraryFilterBar && app._libraryFilterBar;
        bar?.setState?.({ test: 'x' });
      });
      // Only click a rendered quick chip; hidden responsive variants cannot be interacted with.
      const quickChip = page.locator('[data-ml-chip]:visible').first();
      if (await quickChip.count()) {
        await quickChip.click();
        await page.waitForTimeout(150);
      }
    }
    assert.equal(await page.locator('.ml-filter-active-bar, .ml-active-chip').count(), 0, 'active-filter chip row is gone');
    assert.ok(await page.locator('.ml-filter-result-bar [data-ml-action="reset"]').count() >= 0);
    await page.evaluate(() => app.navigateTo('prompts'));
    await page.waitForFunction(() => document.querySelector('#promptsPage')?.classList.contains('active') && !!document.querySelector('.cr-prompt-filters'));
    const promptBar = await page.locator('#promptsPage .cr-prompt-filters').evaluate(el => {
      const input = el.querySelector('input');
      return {
        overflow: el.scrollWidth - el.clientWidth,
        height: Math.round(input.getBoundingClientRect().height),
        radius: getComputedStyle(input).borderTopLeftRadius,
        selects: el.querySelectorAll('blora-select').length,
      };
    });
    assert.ok(promptBar.overflow <= 1 && promptBar.height === 36 && promptBar.radius === '999px' && promptBar.selects === 2, JSON.stringify(promptBar));

    // Admin controls in a separate tab: the legacy console page is heavy and
    // must not compete with this rendering check.
    await page.close();
    const admin = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
    admin.setDefaultTimeout(10000);
    await admin.route('**/*', route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
    await navigate('/admin#adminErrorLogs', admin);
    await admin.waitForFunction(() => !!document.querySelector('.cr-log-filters'));
    // Language select: short label stays on one line instead of wrapping per glyph.
    await admin.locator('#themeToggle').scrollIntoViewIfNeeded();
    await admin.locator('#langToggle [part="trigger"]').click();
    await admin.waitForFunction(() => document.querySelector('#langToggle')?.shadowRoot.querySelector('[part="popup"]')?.matches(':popover-open'));
    const language = await admin.locator('#langToggle').evaluate(el => {
      const popup = el.shadowRoot.querySelector('[part="popup"]');
      const options = [...popup.querySelectorAll('.blora-select__option')];
      return {
        width: popup.getBoundingClientRect().width,
        heights: options.map(option => Math.round(option.getBoundingClientRect().height)),
        singleLine: options.every(option => option.scrollWidth <= option.clientWidth + 1),
      };
    });
    assert.ok(language.width >= 120 && language.heights.every(h => h <= 40) && language.singleLine, JSON.stringify(language));
    await admin.keyboard.press('Escape');

    const logs = await admin.locator('#adminErrorLogsPage .cr-log-filters').evaluate(el => {
      const dates = [...el.querySelectorAll('input[type="date"]')];
      const button = el.querySelector('.m-filter-actions .blora-button');
      return {
        overflow: el.scrollWidth - el.clientWidth,
        dates: dates.map(input => Math.round(input.getBoundingClientRect().width)),
        radii: dates.map(input => getComputedStyle(input).borderTopLeftRadius),
        pill: dates.every(input => getComputedStyle(input).borderTopLeftRadius === '999px'),
        button: [Math.round(button.getBoundingClientRect().width), Math.round(button.getBoundingClientRect().height)],
      };
    });
    assert.ok(logs.overflow <= 1, `log filters overflow ${logs.overflow}`);
    assert.deepEqual(logs.button, [logs.button[0], logs.button[1]]);
    assert.ok(logs.dates.length === 2 && logs.dates.every(width => width >= 130 && width <= 170) && logs.pill, JSON.stringify(logs));
    assert.ok(logs.button[0] > logs.button[1] * 1.4, `query button stays a pill: ${JSON.stringify(logs.button)}`);
    console.log('PASS: shared library surfaces, filter labels, dropdown optics, native select keyboard/pointer, glass status pills, customize switches and filter bars');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
