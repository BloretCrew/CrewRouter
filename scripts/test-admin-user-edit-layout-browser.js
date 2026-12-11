'use strict';
// Run against verify-blora-correction-browser.js --server.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    let saved;
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== new URL(base).origin) return route.abort();
      if (url.pathname === '/api/admin/teams') return route.fulfill({ json: [{ id: 7, name: 'Fixture team' }] });
      if (/^\/api\/admin\/users\/[^/]+$/.test(url.pathname) && req.method() === 'PUT') {
        saved = req.postDataJSON();
        return route.fulfill({ json: {} });
      }
      return route.continue();
    });
    await page.goto(base + '/admin#adminUsers', { waitUntil: 'domcontentloaded' });
    const trigger = page.locator('#adminUsersPage.active button[onclick*="editUserById"]').first();
    await trigger.waitFor({ timeout: 30000 });
    const dialog = page.locator('#editUserModal');
    const panel = dialog.locator('[part="panel"]');
    const body = dialog.locator('[part="body"]');
    const save = dialog.locator('#saveUserBtn');
    for (const [width, height] of [[1440, 900], [390, 580]]) {
      await page.setViewportSize({ width, height });
      await trigger.click();
      await panel.waitFor({ state: 'visible' });
      const bounds = await panel.boundingBox();
      assert.ok(bounds.width <= Math.min(601, width - 31), JSON.stringify(bounds));
      assert.ok(Math.abs(bounds.x + bounds.width / 2 - width / 2) < 2, '弹窗水平居中');
      assert.ok(bounds.height < height * .89);
      assert.equal(await dialog.locator(':scope > .modal-content').count(), 0);
      assert.equal(await dialog.locator('.edit-user-fields').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), width > 520 ? 2 : 1);
      if (height < 600) {
        const initialSave = await save.boundingBox();
        assert.ok(await body.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop > 0; }));
        assert.equal((await save.boundingBox()).y, initialSave.y, '短屏只滚动表单，保存按钮固定');
      }
      if (width > 520) {
        await dialog.locator('.edit-user-actions button[data-variant="secondary"]').click();
      } else {
        await dialog.locator('#editUserEmail').fill('fixture@example.com');
        await save.click();
        assert.equal(saved?.email, 'fixture@example.com');
      }
      await panel.waitFor({ state: 'hidden' });
      console.log(`PASS edit user dialog ${width}×${height}`);
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
