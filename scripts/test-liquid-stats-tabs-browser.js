'use strict';
// Run with the isolated --server fixture in verify-blora-correction-browser.js.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 960 }, reducedMotion: 'no-preference' });
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
    for (const [path, root] of [['/console#stats', '#statsPage'], ['/admin#adminStats', '#adminStatsPage']]) {
      await page.goto(base + path, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(`${root}.active .stats-tab-bar[data-ind-ready]`, { timeout: 30000 });
      const bar = page.locator(`${root} .stats-tab-bar`);
      const buttons = bar.locator(':scope > button');
      const count = await buttons.count();
      assert.ok(count > 2);
      const assertSelection = async button => {
        const tab = await button.getAttribute('onclick');
        const key = tab.match(/switchStatsTab\('([^']+)'\)/)[1];
        const panelId = `statsTab${key[0].toUpperCase()}${key.slice(1)}`;
        assert.equal(await bar.locator('.active').count(), 1);
        assert.equal(await button.evaluate(el => el.classList.contains('active')), true, tab);
        assert.equal(await page.locator(`#${panelId}`).isVisible(), true, tab);
        await button.evaluate(el => {
          const bar = el.parentElement;
          const x = parseFloat(bar.style.getPropertyValue('--ind-x'));
          const width = parseFloat(bar.style.getPropertyValue('--ind-w'));
          if (x !== el.offsetLeft || width !== el.offsetWidth) throw new Error(`选中胶囊未跟随 ${el.textContent.trim()} (left: ${x} vs ${el.offsetLeft}, width: ${width} vs ${el.offsetWidth})`);
        });
        await page.waitForFunction(({ root }) => {
          const box = document.querySelector(`${root} .stats-tab-bar`);
          const selected = box.querySelector(':scope > .active');
          const pill = box.querySelector(':scope > .indicator');
          return Math.abs(pill.getBoundingClientRect().left - selected.getBoundingClientRect().left) < 1;
        }, { root });
      };
      // Go directly from overview to an interior tab before any drag or resize.
      const order = [2, ...Array.from({ length: count }, (_, index) => index).filter(index => index !== 2)];
      for (const i of order) {
        const button = buttons.nth(i);
        await button.click();
        await assertSelection(button);
      }
      const keyboardTarget = buttons.nth(1);
      await keyboardTarget.focus();
      await page.keyboard.press('Enter');
      await assertSelection(keyboardTarget);
      const dragTarget = buttons.nth(3);
      await keyboardTarget.scrollIntoViewIfNeeded();
      const from = await keyboardTarget.boundingBox();
      const to = await dragTarget.boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
      await page.mouse.up();
      await bar.locator(':scope > button.active').filter({ hasText: await dragTarget.innerText() }).waitFor();
      await assertSelection(dragTarget);
      console.log(`PASS ${root}: all ${count} tabs move the glass indicator on click; keyboard activation and drag also work`);
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
