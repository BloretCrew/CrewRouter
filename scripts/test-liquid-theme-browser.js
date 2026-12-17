#!/usr/bin/env node
'use strict';

// Isolated CDP regression. Start verify-blora-correction-browser.js --server
// and --chrome first, or supply matching BLORA_TEST_URL / BLORA_CDP_URL.
const assert = require('node:assert/strict');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18571';
const debug = process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const origin = new URL(base).origin;
  const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  const exceptions = [];
  let serial = 0;
  ws.onmessage = event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown') exceptions.push(packet.params.exceptionDetails.exception?.description || packet.params.exceptionDetails.text);
    if (pending.has(packet.id)) pending.get(packet.id)(packet);
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method} ${params.url || params.expression?.slice(0, 180) || ''}`)); }, 20000);
    pending.set(id, packet => {
      clearTimeout(timer); pending.delete(id);
      if (packet.error) reject(Error(packet.error.message)); else resolve(packet.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const run = async (fn, ...args) => {
    const expression = `(${fn})(...${JSON.stringify(args)})`;
    const packet = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (packet.exceptionDetails) throw Error(packet.exceptionDetails.exception?.description || packet.exceptionDetails.text);
    return packet.result.value;
  };
  const until = async fn => {
    const expiry = Date.now() + 12000;
    do {
      try {
        const value = await run(fn);
        if (value) return value;
      } catch (error) {
        if (!/navigated or closed|context was destroyed|Cannot find context/i.test(error.message)) throw error;
      }
      await wait(70);
    } while (Date.now() < expiry);
    throw Error(`Timed out waiting for ${fn}`);
  };
  const size = (width, mobile) => command('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile, deviceScaleFactor: 1 });
  try {
    await command('Page.enable');
    await size(1440, false);
    await command('Page.addScriptToEvaluateOnNewDocument', { source: `
      if (location.origin === ${JSON.stringify(origin)} && !sessionStorage.getItem('cr-liquid-test-initialized')) {
        localStorage.setItem('crewrouter-liquid-appearance', JSON.stringify({ v: 1, wallpaper: 'theme', product: 'rose', glassIntensity: 100, reduceMotion: false }));
        localStorage.setItem('crewrouter-builtin-skin', 'removed-skin');
        localStorage.setItem('theme', 'light');
        sessionStorage.setItem('cr-liquid-test-initialized', 'true');
      }` });
    try { await command('Page.navigate', { url: `${base}/console` }); }
    catch (err) {
      if (!String(err).includes('CDP timeout')) throw err;
      // Cold Chromium renderer/network startup can stall its first navigation.
      await command('Page.navigate', { url: `${base}/console` });
    }
    await command('Runtime.enable');
    await until(() => document.querySelector('.sidebar')?.style.getPropertyValue('--lens'));
    await until(() => document.querySelector('#lg-wallpaper canvas')?.width > 100);
    const lightWallpaper = await run(() => {
      const ctx = document.querySelector('#lg-wallpaper canvas').getContext('2d');
      return Array.from(ctx.getImageData(4, 4, 1, 1).data).slice(0, 3);
    });
    assert.ok(lightWallpaper.every(value => value > 100), 'resolved light palette, not a black canvas');
    console.log('Loaded desktop console, palette wallpaper and live sidebar lens');
    // Palette and product wallpaper are independent. This legacy profile only
    // chose rose artwork, so the interface starts on the archive default mineral.
    assert.deepEqual(await run(() => [document.documentElement.dataset.skin, document.documentElement.dataset.palette, CrewRouterLiquid.appearance.product, document.documentElement.dataset.iconMode]), ['liquid', 'mineral', 'rose', 'liquid-frost']);

    const optics = await run(() => {
      const { lensParams, filterMarkup } = CrewRouterLiquidOptics;
      const make = (name, w, h, radius) => { const p = lensParams(name, w, h, radius); return { p, svg: filterMarkup('data:', w, h, p) }; };
      const menu = make('menu', 220, 160, 18), capsule = make('capsule', 90, 28, 14), panel = make('panel', 480, 380, 32), rim = make('rim', 90, 32, 16);
      return { before: menu.p.blur, after: menu.p.post, menuPasses: menu.svg.match(/<feDisplacementMap/g).length, depth: capsule.p.depth, panelPasses: panel.svg.match(/<feDisplacementMap/g).length, res: panel.p.res, rimCurve: rim.p.shape, rimBlur: rim.svg.includes('feGaussianBlur') };
    });
    assert.deepEqual({ ...optics, after: Number(optics.after.toFixed(2)), depth: Number(optics.depth.toFixed(2)) }, {
      before: 1.9, after: 1.52, menuPasses: 1, depth: 11.2, panelPasses: 4, res: .5, rimCurve: 'pow', rimBlur: false,
    });

    const selectInfo = await run(() => {
      const el = document.querySelector('select[data-liquid-option="palette"]');
      el.value = 'iris'; el.dispatchEvent(new Event('change', { bubbles: true }));
      const icon = document.querySelector('select[data-liquid-option="icons"]');
      icon.value = 'clear'; icon.dispatchEvent(new Event('change', { bubbles: true }));
      return [el.options.length, getComputedStyle(document.documentElement).getPropertyValue('--hue').trim(), document.documentElement.dataset.iconMode, JSON.parse(localStorage.getItem('crewrouter-liquid-appearance')).product];
    });
    assert.deepEqual(selectInfo, [6, '292', 'liquid-clear', 'rose']);
    console.log('Aligned mineral-default palette set and settings');
    assert.equal(await run(() => getComputedStyle(document.querySelector('.lg-page')).getPropertyValue('--accent').trim()), 'oklch(.58 calc(.1 * 1.3) 292)');
    assert.equal(await run(() => !!document.querySelector('#lgGlassIntensity, #lgReduceEffects, #lgAppearancePreview')), false);
    await run(() => window.themeManager.toggle());
    await until(() => {
      const canvas = document.querySelector('#lg-wallpaper canvas');
      return document.documentElement.dataset.theme === 'dark' && canvas && canvas.getContext('2d').getImageData(4, 4, 1, 1).data[0] < 100;
    });

    await run(() => {
      const fixture = document.createElement('section');
      fixture.id = 'theme-fixture'; fixture.className = 'lg-scope';
      fixture.style.cssText = 'position:fixed;top:20px;right:20px;z-index:9000;background:var(--sheet);padding:12px;display:grid;gap:14px';
      fixture.innerHTML = `<div class="blora-segmented" style="display:flex;min-width:240px"><button aria-pressed="true">One</button><button aria-pressed="false">Two</button></div><blora-switch id="theme-switch" label="Test switch"></blora-switch>
        <div class="blora-dropdown__menu" style="display:block;width:200px;height:100px;border-radius:18px">Menu</div>`;
      const buttons = fixture.querySelectorAll('button');
      buttons[1].addEventListener('click', () => { buttons[0].setAttribute('aria-pressed', 'false'); buttons[1].setAttribute('aria-pressed', 'true'); });
      document.body.append(fixture);
      CrewRouterLiquid.scan();
    });
    await until(() => document.querySelector('#theme-fixture .ind-rim')?.style.getPropertyValue('--lens'));
    assert.equal(await run(() => {
      const menu = document.querySelector('#theme-fixture .blora-dropdown__menu');
      const lens = () => document.querySelector(menu.style.getPropertyValue('--lens').slice(4, -1));
      const image = lens().querySelector('feImage');
      menu.style.width = '210px';
      CrewRouterLiquid.updateLens(menu);
      return image === lens().querySelector('feImage') && lens().querySelectorAll('feDisplacementMap').length === 1;
    }), true, 'menu resize retains the same SVG image node');
    await run(() => document.querySelector('#theme-fixture button:nth-of-type(2)').click());
    await until(() => document.querySelector('#theme-fixture .blora-segmented').style.getPropertyValue('--ind-x') !== '0px');
    const xy = await until(() => {
      const el = document.querySelector('#theme-switch .blora-switch__track');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + 15, y: r.top + r.height / 2 };
    });
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...xy, button: 'left', buttons: 1, clickCount: 1 });
    assert.equal(await run(() => document.querySelector('#theme-switch .blora-switch__track').hasAttribute('data-switch-held') && document.querySelectorAll('#crewrouter-liquid-switch feDisplacementMap').length === 3), true);
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xy.x + 20, y: xy.y, button: 'left', buttons: 1 });
    assert.equal(await run(() => document.querySelector('#theme-switch .blora-switch__track').dataset.switchPreview), 'on');
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xy.x + 20, y: xy.y, button: 'left', clickCount: 1 });
    await until(() => document.querySelector('#theme-switch').checked);

    console.log('Checked live droplet and switch');
    await run(() => document.querySelector('[data-liquid-performance-toggle] input').click());
    await until(() => !document.querySelector('#theme-fixture .ind-rim') && !document.querySelector('#theme-fixture .blora-dropdown__menu').style.getPropertyValue('--lens'));
    assert.equal(await run(() => getComputedStyle(document.querySelector('#theme-fixture .blora-dropdown__menu')).backdropFilter), 'none');
    await until(() => {
      const sb = document.querySelector('.sidebar');
      return sb && !sb.style.getPropertyValue('--lens') && !sb.hasAttribute('data-liquid-baked') && /blur\(/.test(getComputedStyle(sb).backdropFilter);
    });
    console.log('Checked real-time pass-through performance material');
    await run(() => document.querySelector('.lg-performance-actions button').click());
    await until(() => !!document.querySelector('.lg-performance-layer[open]'));
    await run(() => document.querySelector('.lg-performance-layer[open] button[data-liquid-perf="overlayMode"][value="live"]').click());
    await until(() => document.querySelector('#theme-fixture .blora-dropdown__menu').style.getPropertyValue('--lens'));
    assert.equal(await run(() => document.querySelector('.sidebar').style.getPropertyValue('--lens')), '');
    await run(() => document.querySelector('.lg-performance-done').click());
    await run(() => document.querySelector('[data-liquid-performance-toggle] input').click());
    await until(() => document.querySelector('.sidebar').style.getPropertyValue('--lens'));
    await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] });
    await until(() => document.documentElement.dataset.translucency === 'off' && !document.querySelector('.sidebar').style.getPropertyValue('--lens'));
    await command('Emulation.setEmulatedMedia', { features: [] });
    await until(() => document.querySelector('.sidebar').style.getPropertyValue('--lens'));

    // Test-only alternate skin exercises the production registry without shipping
    // a second, incomplete production theme. The switch must be reversible.
    const alternate = await run(async () => {
      const sheet = document.createElement('link'); sheet.rel = 'stylesheet'; sheet.media = 'not all';
      sheet.href = 'data:text/css,:root%7B--test-skin:1%7D';
      document.head.append(sheet);
      window.testSkinEvents = 0;
      CrewRouterThemes.register('fixture', { label: 'Fixture', sheets: [sheet], mount(scope) {
        scope.listen(document, 'fixture-event', () => window.testSkinEvents++);
      } });
      const ok = await CrewRouterThemes.activate('fixture');
      document.dispatchEvent(new Event('fixture-event'));
      return { ok, skin: document.documentElement.dataset.skin, lens: !!document.querySelector('#lg-lens-defs, .ind-rim, #lg-wallpaper'), palette: document.documentElement.dataset.palette, picked: document.querySelector('[data-skin-picker] select')?.value,
        style: getComputedStyle(document.documentElement).getPropertyValue('--test-skin').trim(), events: window.testSkinEvents,
        activeSheets: [...document.querySelectorAll('link[data-crewrouter-skin="liquid"]')].filter(link => link.media !== 'not all').length };
    });
    assert.deepEqual(alternate, { ok: true, skin: 'fixture', lens: false, palette: 'mineral', picked: 'fixture', style: '1', events: 1, activeSheets: 0 });
    await run(() => CrewRouterThemes.activate('liquid'));
    await until(() => document.querySelector('#theme-fixture .ind-rim')?.style.getPropertyValue('--lens'));
    assert.deepEqual(await run(() => { document.dispatchEvent(new Event('fixture-event')); return [window.testSkinEvents, document.documentElement.dataset.palette, document.querySelectorAll('#lg-wallpaper, #lg-lens-defs').length]; }), [1, 'iris', 2]);
    await run(() => document.querySelector('#theme-fixture').remove());
    await command('Page.navigate', { url: `${base}/admin#adminStats` });
    await until(() => location.pathname === '/admin' && document.documentElement?.dataset.consoleBoot === 'ready' && !!window.Chart);
    console.log('Checked admin boot and on-demand local Chart.js');
    await until(() => document.querySelector('#adminStatsPage > .content-section')?.style.getPropertyValue('--lens'));
    const select = await run(() => {
      document.querySelector('#statsTabLogs').style.display = 'block';
      const host = document.querySelector('#usageLogRequestTypeFilter');
      host.scrollIntoView({ block: 'center', behavior: 'instant' });
      host.open(); CrewRouterLiquid.scan();
      const popup = host.shadowRoot.querySelector('[part="popup"]');
      const bg = getComputedStyle(host).backgroundColor;
      return { top: popup.matches(':popover-open'), lens: popup.style.getPropertyValue('--lens'), bg, shadow: getComputedStyle(host).boxShadow,
        visible: popup.getBoundingClientRect().bottom <= innerHeight, panel: document.querySelector('#adminStatsPage > .content-section').style.getPropertyValue('--lens') };
    });
    assert.deepEqual({ ...select, lens: /^url\(/.test(select.lens), panel: /^url\(/.test(select.panel) }, { top: true, lens: true, bg: 'rgba(0, 0, 0, 0)', shadow: 'none', visible: true, panel: true });
    console.log('Checked one-layer trigger and visible glass menu');
    await run(() => { document.querySelector('#usageLogRequestTypeFilter').close(); });
    await command('Page.navigate', { url: `${base}/console` });
    await until(() => location.pathname === '/console' && document.documentElement?.dataset.palette === 'iris' && !!window.CrewRouterLiquid);
    await size(390, true);
    await until(() => !!window.CrewRouterLiquid && innerWidth <= 640 && document.querySelector('.mobile-bottom-tabbar')?.offsetWidth);
    await run(() => CrewRouterLiquid.scan());
    await until(() => document.querySelector('.mobile-bottom-tabbar')?.style.getPropertyValue('--lens'));
    assert.equal(await run(() => document.querySelector('.mobile-bottom-tabbar__list > .ind-rim')?.style.getPropertyValue('--lens')?.startsWith('url(')), true);
    assert.equal(await run(() => document.documentElement.scrollWidth <= innerWidth + 2), true);
    assert.deepEqual(exceptions.filter(message => /liquid-|theme-runtime|CrewRouterLiquid/.test(message)), []);
    console.log('PASS: latest Liquid optics, palette migration, live switch/selection, reduced effects, skin teardown and mobile navigation');
  } finally {
    ws.close();
    await fetch(`${debug}/json/close/${target.id}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
