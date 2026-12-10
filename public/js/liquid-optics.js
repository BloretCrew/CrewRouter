/* Liquid material geometry adapted from BloraPanel @ acc9688, web/src/theme/skins/liquid/skin.ts.
 * See docs/liquid-glass.md for source and license information. No DOM discovery or business state. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const profiles = Object.freeze({
    window: { bezel: 28, blur: 3, res: .5 },
    capsule: { bezel: 16, blur: 1.4, res: 1 },
    dock: { bezel: 16, blur: 1.4, res: 1 },
    menu: { bezel: 16, blur: 3.8, res: 1 },
    panel: { bezel: 26, blur: 3, res: .5 },
    toast: { bezel: 16, blur: 3, res: 1 },
    rim: { bezel: 7, depth: 3, blur: 0, res: 1 },
  });
  const splitProfiles = new Set(['window', 'panel', 'rim']);
  const endian = new Uint8Array(new Uint32Array([1]).buffer)[0];
  const neutral = endian ? 0xff808080 : 0x808080ff;
  const expoDivisor = Math.expm1(3);
  const maps = new Map();
  const MAX_MAPS = 128;
  const PIXEL_BUDGET = 8_000_000;
  let pixels = 0;

  function lensParams(name, w, h, radius) {
    const p = profiles[name];
    if (!p || w <= 0 || h <= 0) return null;
    const small = Math.min(w, h);
    const rim = name === 'rim';
    const r = Math.min(radius, small / 2);
    const bezel = Math.min(p.bezel * (rim ? 1 : 1.2), small / 2);
    const depth = Math.min(rim ? p.depth : p.bezel * 1.15, small * .4);
    // Half-res large surfaces, with a cap only for oversized dimensions.
    const res = Math.min(p.res, 1280 / Math.max(w, h));
    const band = Math.ceil(Math.max(bezel, r) + 2 / res) + 1;
    const split = splitProfiles.has(name) && w > 2 * band && h > 2 * band && (w - 2 * band) * (h - 2 * band) > .35 * w * h;
    return { bezel, depth, blur: p.blur * .5, post: p.blur * .4, res, shape: rim ? 'pow' : 'expo', r, band: split ? band : 0 };
  }

  function displacementMap(w, h, { r, bezel, res, shape }) {
    const key = [w, h, r, bezel, res, shape].join('|');
    const prev = maps.get(key);
    if (prev) { maps.delete(key); maps.set(key, prev); return prev.url; }
    const W = Math.max(2, Math.round(w * res)), H = Math.max(2, Math.round(h * res));
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    const img = ctx.createImageData(W, H), d = img.data;
    new Uint32Array(d.buffer).fill(neutral);
    const hw = w / 2, hh = h / 2;
    const k = Math.max(bezel, r);
    const x0 = Math.ceil(k * res) + 1, x1 = Math.floor((w - k) * res) - 2;
    const y0 = Math.ceil(k * res) + 1, y1 = Math.floor((h - k) * res) - 2;
    for (let y = 0; y < H; y++) {
      const py = (y + .5) / res - hh, ay = Math.abs(py), sy = py < 0 ? -1 : 1;
      const inner = y >= y0 && y < y1 && x1 > x0;
      for (let x = 0; x < W; x++) {
        if (inner && x === x0) { x = x1 - 1; continue; }
        const px = (x + .5) / res - hw, ax = Math.abs(px), sx = px < 0 ? -1 : 1;
        const qx = ax - (hw - r), qy = ay - (hh - r);
        let dist, nx, ny;
        if (qx > 0 && qy > 0) { const len = Math.hypot(qx, qy) || 1; dist = r - len; nx = qx / len; ny = qy / len; }
        else if (qx > qy) { dist = r - qx; nx = 1; ny = 0; }
        else { dist = r - qy; nx = 0; ny = 1; }
        const t = Math.max(0, Math.min(1, 1 - dist / bezel));
        const m = shape === 'pow' ? t ** 1.6 : Math.expm1(3 * t) / expoDivisor;
        const i = (y * W + x) * 4;
        d[i] = 128 - sx * nx * m * 127;
        d[i + 1] = 128 - sy * ny * m * 127;
      }
    }
    ctx.putImageData(img, 0, 0);
    const url = canvas.toDataURL();
    while (maps.size && (maps.size >= MAX_MAPS || pixels + W * H > PIXEL_BUDGET)) {
      const first = maps.keys().next().value;
      pixels -= maps.get(first).size; maps.delete(first);
    }
    maps.set(key, { url, size: W * H }); pixels += W * H;
    return url;
  }

  function filterMarkup(url, w, h, p) {
    const disp = (name, region = '') => `<feDisplacementMap in="${p.blur ? 'blur' : 'SourceGraphic'}" in2="map"${region} scale="${(2 * p.depth).toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${name}"/>`;
    const b = p.band;
    let body = disp('disp');
    if (b) {
      const strips = [[0, 0, w, b], [0, h - b, w, b], [0, b, b, h - 2 * b], [w - b, b, b, h - 2 * b]];
      body = strips.map(([x, y, sw, sh], i) => disp(`edge${i}`, ` x="${x}" y="${y}" width="${sw}" height="${sh}"`)).join('') +
        `<feMerge result="disp"><feMergeNode in="${p.blur ? 'blur' : 'SourceGraphic'}"/>${strips.map((_, i) => `<feMergeNode in="edge${i}"/>`).join('')}</feMerge>`;
    }
    return `${p.blur ? `<feGaussianBlur in="SourceGraphic" stdDeviation="${p.blur}" edgeMode="duplicate" result="blur"/>` : ''}
      <feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      ${body}${p.post ? `<feGaussianBlur in="disp" stdDeviation="${p.post.toFixed(2)}" edgeMode="duplicate"/>` : ''}`;
  }

  let scratch;
  function patchFilter(filter, markup) {
    scratch ||= document.createElementNS(NS, 'filter');
    scratch.innerHTML = markup;
    const next = [...scratch.children], current = [...filter.children];
    if (next.length !== current.length || next.some((el, i) => el.tagName !== current[i].tagName || el.innerHTML !== current[i].innerHTML)) {
      filter.innerHTML = markup;
      return;
    }
    next.forEach((src, i) => {
      const dst = current[i];
      for (const { name, value } of src.attributes) if (dst.getAttribute(name) !== value) dst.setAttribute(name, value);
      for (const { name } of [...dst.attributes]) if (!src.hasAttribute(name)) dst.removeAttribute(name);
    });
  }

  function createFilter(defs, id) {
    const filter = document.createElementNS(NS, 'filter');
    filter.id = id;
    for (const [k, v] of Object.entries({ x: 0, y: 0, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' })) filter.setAttribute(k, v);
    defs.append(filter);
    return filter;
  }

  window.CrewRouterLiquidOptics = Object.freeze({ lensParams, displacementMap, filterMarkup, patchFilter, createFilter,
    clearCache() { maps.clear(); pixels = 0; scratch = null; },
  });
})();
