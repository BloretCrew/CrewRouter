/* SPDX-License-Identifier: GPL-3.0-or-later */
/* 晶液 Liquid — behaviour layer for Blora Agent Web UI
 * Adapted from BloraDesign3-ARCHIVE/themes/skins/liquid/liquid.js
 *  · Wallpaper: 青灰 diagonal-band inline SVG driven by --wp-* palette tokens.
 *  · Lens refraction: Chromium SVG feDisplacementMap + RGB dispersion for glass control surfaces;
 *    non-Chromium engines fall back to CSS backdrop-filter declared in liquid.css.
 *  · Droplet indicator: sliding glass capsule with velocity stretch & bloom.
 *  · Toast stack: floating Liquid glass notifications.
 */
(() => {
  'use strict';

  const ROOT = document.documentElement;
  const NS = 'http://www.w3.org/2000/svg';
  const isMobileOrTouch =
    typeof matchMedia === 'function' &&
    matchMedia('(max-width: 640px), (pointer: coarse)').matches;
  const LENS =
    /Chrome\/\d/.test(navigator.userAgent) &&
    !/Firefox\//.test(navigator.userAgent) &&
    !isMobileOrTouch;
  const reduced = () =>
    ROOT.dataset.reduceMotion === 'true' ||
    (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  const paint = (v) => `style="fill:var(${v})"`;
  const WALLPAPER = `<svg viewBox="0 0 1800 1200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="1800" height="1200" ${paint('--wp-bg')}/>
    <path d="M-180-100H1120C997 91 844 230 613 332L-180 686Z" ${paint('--wp-1')}/>
    <path d="M-160 1200V884L514 545C835 384 1021 191 1120-100H1287C1207 255 1008 475 666 664L-160 1121Z" ${paint('--wp-2')}/>
    <path d="M-160 1200V1121L666 664C998 480 1203 260 1287-100H1370C1310 272 1112 537 765 743L-20 1200Z" ${paint('--wp-3')}/>
    <path d="M-160 1200H-20L765 743C1061 567 1246 347 1332 68C1283 398 1080 666 790 850L237 1200Z" ${paint('--wp-4')}/>
    <path d="M237 1200 790 850C983 727 1138 566 1236 374C1170 601 1012 792 817 926L419 1200Z" ${paint('--wp-5')}/>
    <path d="M1800 1200H885C1027 1098 1168 992 1311 909C1477 813 1644 774 1800 779Z" ${paint('--wp-6')}/>
  </svg>`;

  const PROFILES = {
    window:  { bezel: 28, depth: 28, blur: 3,   sat: 1.8, bright: 1.02, disp: [1, 1.07, 1.14], res: 0.5 },
    capsule: { bezel: 16, depth: 16, blur: 1.4, sat: 1.9, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
    menu:    { bezel: 16, depth: 16, blur: 3,   sat: 2,   bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
    panel:   { bezel: 26, depth: 24, blur: 3,   sat: 1.9, bright: 1.02, disp: [1, 1.07, 1.14], res: 0.5 },
    toast:   { bezel: 16, depth: 16, blur: 3,   sat: 2,   bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
  };

  const TARGETS = [
    ['.ba-toolbar.liq-glass-bar', 'capsule'],
    ['.ba-workbench.liq-glass-bar', 'capsule'],
    ['.ba-composer.liq-glass-bar', 'capsule'],
    ['.ba-right-panel.liq-glass', 'panel'],
    ['.ba-slash.liq-glass-menu', 'menu'],
    ['.ba-mentions.liq-glass-menu', 'menu'],
    ['.ba-workbench__menu.liq-glass-menu', 'menu'],
  ];

  const maps = new Map();
  const lenses = new Map();
  let defs = null;
  let serial = 0;

  function displacementMap(w, h, r, bezel, res) {
    const key = [w, h, r, bezel, res].join('|');
    if (maps.has(key)) return maps.get(key);
    const W = Math.max(2, Math.round(w * res));
    const H = Math.max(2, Math.round(h * res));
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    if (!ctx) return '';
    const img = ctx.createImageData(W, H);
    const d = img.data;
    const hw = w / 2;
    const hh = h / 2;
    const rr = Math.min(r, hw, hh);
    for (let y = 0; y < H; y++) {
      const py = (y + 0.5) / res - hh;
      const ay = Math.abs(py);
      const sy = py < 0 ? -1 : 1;
      for (let x = 0; x < W; x++) {
        const px = (x + 0.5) / res - hw;
        const ax = Math.abs(px);
        const sx = px < 0 ? -1 : 1;
        const qx = ax - (hw - rr);
        const qy = ay - (hh - rr);
        let dist, nx, ny;
        if (qx > 0 && qy > 0) {
          const L = Math.hypot(qx, qy) || 1;
          dist = rr - L;
          nx = qx / L;
          ny = qy / L;
        } else if (qx > qy) {
          dist = rr - qx;
          nx = 1;
          ny = 0;
        } else {
          dist = rr - qy;
          nx = 0;
          ny = 1;
        }
        let t = 1 - dist / bezel;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const m = Math.pow(t, 1.6);
        const i = (y * W + x) * 4;
        d[i] = 128 - sx * nx * m * 127;
        d[i + 1] = 128 - sy * ny * m * 127;
        d[i + 2] = 128;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const url = c.toDataURL();
    maps.set(key, url);
    return url;
  }

  function filterMarkup(url, w, h, p) {
    const disp = (k, out) =>
      `<feDisplacementMap in="blur" in2="map" scale="${(2 * p.depth * k).toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${out}"/>`;
    const only = (inp, row, out) =>
      `<feColorMatrix in="${inp}" type="matrix" values="${row}" result="${out}"/>`;
    const body = !p.disp
      ? disp(1, 'disp')
      : disp(p.disp[0], 'dr') +
        disp(p.disp[1], 'dg') +
        disp(p.disp[2], 'db') +
        only('dr', '1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0', 'r') +
        only('dg', '0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0', 'g') +
        only('db', '0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0', 'b') +
        '<feBlend in="r" in2="g" mode="screen" result="rg"/><feBlend in="rg" in2="b" mode="screen" result="disp"/>';
    return `<feGaussianBlur in="SourceGraphic" stdDeviation="${p.blur}" edgeMode="duplicate" result="blur"/>
      <feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      ${body}
      <feColorMatrix in="disp" type="saturate" values="${p.sat}" result="sat"/>
      <feComponentTransfer in="sat"><feFuncR type="linear" slope="${p.bright}"/><feFuncG type="linear" slope="${p.bright}"/><feFuncB type="linear" slope="${p.bright}"/></feComponentTransfer>`;
  }

  const pendingLensUpdates = new Set();
  let lensRaf = 0;

  function scheduleLensUpdate(el) {
    if (!el || !lenses.has(el)) return;
    pendingLensUpdates.add(el);
    if (lensRaf) return;
    lensRaf = requestAnimationFrame(() => {
      lensRaf = 0;
      const batch = Array.from(pendingLensUpdates);
      pendingLensUpdates.clear();
      batch.forEach((node) => updateLens(node));
    });
  }

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((entries) => entries.forEach((e) => scheduleLensUpdate(e.target)))
      : null;

  function isDark() {
    return (
      ROOT.getAttribute('data-blora-color-scheme') === 'dark' ||
      ROOT.dataset.theme === 'dark'
    );
  }

  function updateLens(el) {
    const lens = lenses.get(el);
    if (!lens) return;
    if (!el.isConnected) {
      lens.filter.remove();
      lenses.delete(el);
      return;
    }
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (!w || !h) return;
    const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
    const p = PROFILES[lens.profile];
    const dark = isDark();
    const key = [w, h, r, dark].join('|');
    if (lens.key === key) return;
    lens.key = key;
    const prof = dark ? { ...p, bright: p.bright * 0.8 } : p;
    const url = displacementMap(w, h, Math.round(r), Math.min(p.bezel, w / 2, h / 2), p.res);
    if (!url) return;
    lens.filter.setAttribute('width', String(w));
    lens.filter.setAttribute('height', String(h));
    lens.filter.innerHTML = filterMarkup(url, w, h, prof);
    el.style.setProperty('--lens', `url(#${lens.filter.id})`);
  }

  function registerLens(el, profile = 'panel') {
    if (!LENS || !el || !defs || lenses.has(el)) return;
    const filter = document.createElementNS(NS, 'filter');
    filter.id = 'liquid-lens-' + ++serial;
    for (const [k, v] of Object.entries({
      x: 0,
      y: 0,
      filterUnits: 'userSpaceOnUse',
      primitiveUnits: 'userSpaceOnUse',
      'color-interpolation-filters': 'sRGB',
    })) {
      filter.setAttribute(k, String(v));
    }
    defs.append(filter);
    lenses.set(el, { filter, profile, key: '' });
    if (resizeObserver) resizeObserver.observe(el);
    updateLens(el);
  }

  function updateDroplet(track, activeTab) {
    if (!track || !activeTab) return;
    const ind = track.querySelector('.ba-droplet-indicator');
    if (!ind) return;
    const x = activeTab.offsetLeft;
    const w = activeTab.offsetWidth;
    const prevX = parseFloat(track.style.getPropertyValue('--ind-x')) || 0;
    track.style.setProperty('--ind-x', `${x}px`);
    track.style.setProperty('--ind-w', `${w}px`);
    if (!reduced() && Math.abs(x - prevX) >= 1 && track.dataset.indReady === 'true') {
      track.classList.remove('ind-moving-x', 'ind-bloom');
      void track.offsetWidth;
      track.classList.add('ind-moving-x', 'ind-bloom');
      clearTimeout(track._liqTimer);
      track._liqTimer = setTimeout(() => track.classList.remove('ind-moving-x'), 210);
      clearTimeout(track._bloomTimer);
      track._bloomTimer = setTimeout(() => track.classList.remove('ind-bloom'), 360);
    }
    track.dataset.indReady = 'true';
  }

  function initDropletTracks(root = document) {
    root.querySelectorAll('.ba-droplet-track').forEach((track) => {
      const active = track.querySelector('.ba-droplet-tab[aria-selected="true"]') || track.querySelector('.ba-droplet-tab');
      if (active) updateDroplet(track, active);
    });
  }

  function showToast(message, tone = 'neutral', timeoutMs = 3200) {
    const stack = document.getElementById('toast-stack');
    if (!stack || !message) return;
    const card = document.createElement('div');
    card.className = 'ba-toast liq-glass-menu';
    card.dataset.tone = tone;
    const text = document.createElement('span');
    text.textContent = String(message);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'blora-button';
    close.dataset.variant = 'ghost';
    close.dataset.size = 'sm';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭提示');
    close.addEventListener('click', () => card.remove());
    card.append(text, close);
    stack.append(card);
    registerLens(card, 'toast');
    if (timeoutMs > 0) {
      setTimeout(() => {
        if (card.isConnected) card.remove();
      }, timeoutMs);
    }
  }

  function mount() {
    const wp = document.getElementById('ba-wallpaper');
    if (wp && !wp.innerHTML.trim()) {
      wp.innerHTML = WALLPAPER;
    }

    if (LENS && !defs) {
      defs = document.createElementNS(NS, 'svg');
      defs.setAttribute('width', '0');
      defs.setAttribute('height', '0');
      defs.setAttribute('aria-hidden', 'true');
      defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
      document.body.append(defs);

      TARGETS.forEach(([sel, profile]) => {
        document.querySelectorAll(sel).forEach((el) => registerLens(el, profile));
      });

      const bodyObserver = new MutationObserver((mutations) => {
        let hasRemoved = false;
        for (const m of mutations) {
          if (m.removedNodes && m.removedNodes.length) {
            hasRemoved = true;
          }
          if (m.target instanceof Element && m.target.closest('#messages')) {
            continue;
          }
          m.addedNodes.forEach((node) => {
            if (!(node instanceof Element)) return;
            if (node.matches('dialog.ba-dialog, .ba-window')) registerLens(node, 'panel');
            if (node.classList?.contains('ba-window-layer')) {
              node.querySelectorAll('.ba-window').forEach((w) => registerLens(w, 'panel'));
            }
            if (node.matches('.ba-toast')) registerLens(node, 'toast');
          });
        }
        if (hasRemoved) {
          lenses.forEach((lens, el) => {
            if (!el.isConnected) {
              lens.filter.remove();
              lenses.delete(el);
            }
          });
        }
      });
      bodyObserver.observe(document.body, { childList: true, subtree: true });

      const attrObserver = new MutationObserver(() => {
        lenses.forEach((_, el) => scheduleLensUpdate(el));
      });
      attrObserver.observe(ROOT, {
        attributes: true,
        attributeFilter: ['data-blora-color-scheme', 'data-blora-theme', 'data-theme'],
      });
    }

    initDropletTracks(document);
  }

  window.BloraLiquid = {
    registerLens,
    updateLens,
    updateDroplet,
    initDropletTracks,
  };

  window.BloraToast = {
    show: showToast,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
