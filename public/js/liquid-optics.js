/* Liquid material geometry adapted from BloraPanel @ acc9688, web/src/theme/skins/liquid/skin.ts.
 * See docs/liquid-glass.md for source and license information. No DOM discovery or business state. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const profiles = Object.freeze({
    window: { bezel: 28, blur: 3, res: .5 },
    capsule: { bezel: 16, blur: 1.4, res: 1 },
    sticky: { bezel: 16, blur: 7.5, res: 1 },
    dock: { bezel: 16, blur: 1.4, res: 1 },
    menu: { bezel: 16, blur: 3.8, res: 1 },
    panel: { bezel: 26, blur: 3, res: .5 },
    toast: { bezel: 16, blur: 3, res: 1 },
    rim: { bezel: 7, depth: 3, blur: 0, res: 1 },
  });
  const splitProfiles = new Set(['window', 'panel', 'rim', 'capsule', 'sticky']);
  const expoDivisor = Math.expm1(3);
  const LUT_SIZE = 256;
  const expoLut = new Float32Array(LUT_SIZE + 1);
  const powLut = new Float32Array(LUT_SIZE + 1);
  for (let i = 0; i <= LUT_SIZE; i++) {
    const t = i / LUT_SIZE;
    expoLut[i] = Math.expm1(3 * t) / expoDivisor;
    powLut[i] = t ** 1.6;
  }
  const canBlobUrl = typeof Blob === 'function' && typeof URL === 'function' && typeof URL.createObjectURL === 'function';
  const maps = new Map();
  const MAX_MAPS = 128;
  const PIXEL_BUDGET = 4_000_000;
  let pixels = 0;

  function revokeEntry(entry) {
    if (entry?.blob && typeof URL?.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(entry.url); } catch { /* already revoked */ }
    }
  }
  const defsRoots = new Set();
  function registerDefsRoot(el) { if (el) defsRoots.add(el); }
  function unregisterDefsRoot(el) { if (el) defsRoots.delete(el); }
  function isUrlInUse(url) {
    const mainDefs = document.getElementById('lg-lens-defs');
    if (mainDefs) {
      for (const img of mainDefs.querySelectorAll('feImage')) {
        if (img.getAttribute('href') === url) return true;
      }
    }
    for (const root of defsRoots) {
      if (!root?.isConnected) { defsRoots.delete(root); continue; }
      for (const img of root.querySelectorAll('feImage')) {
        if (img.getAttribute('href') === url) return true;
      }
    }
    return false;
  }

  function encodeBmpUrl(W, H, bytes) {
    if (canBlobUrl) {
      return { url: URL.createObjectURL(new Blob([bytes], { type: 'image/bmp' })), blob: true };
    }
    let bin = '';
    const CHUNK = 8192;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return { url: `data:image/bmp;base64,${btoa(bin)}`, blob: false };
  }

  function cachePut(key, bytes, W, H) {
    const encoded = encodeBmpUrl(W, H, bytes);
    let attempts = maps.size;
    while (attempts-- > 0 && maps.size && (maps.size >= MAX_MAPS || pixels + W * H > PIXEL_BUDGET)) {
      const first = maps.keys().next().value;
      const evicted = maps.get(first);
      maps.delete(first);
      if (evicted.blob && isUrlInUse(evicted.url)) {
        maps.set(first, evicted);
        continue;
      }
      pixels -= evicted.size;
      revokeEntry(evicted);
    }
    maps.set(key, { url: encoded.url, blob: encoded.blob, size: W * H });
    pixels += W * H;
    return encoded.url;
  }

  function initBmp(W, H) {
    const stride = (W * 3 + 3) & ~3;
    const bodySize = stride * H;
    const bytes = new Uint8Array(54 + bodySize);
    bytes.fill(128, 54);
    const view = new DataView(bytes.buffer);
    bytes[0] = 66; bytes[1] = 77; // 'BM'
    view.setUint32(2, bytes.length, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, W, true);
    view.setInt32(22, H, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    view.setUint32(34, bodySize, true);
    return { bytes, stride };
  }

  function lensParams(name, w, h, radius, options) {
    const p = profiles[name];
    if (!p || w <= 0 || h <= 0) return null;
    const small = Math.min(w, h);
    const large = Math.max(w, h);
    const rim = name === 'rim';
    const r = Math.min(radius, small / 2);
    const bezel = Math.min(p.bezel * (rim ? 1 : 1.2), small / 2);
    const depth = Math.min(rim ? p.depth : p.bezel * 1.15, small * .4);
    const cap = (name === 'capsule' || name === 'sticky') && large > 240 ? Math.min(.5, 480 / w) : Math.min(p.res, 480 / Math.max(w, 1));
    // Keep vertical/bezel resolution crisp (>= 0.35 for split panels; tall panels use compact sliced maps).
    const res = rim ? Math.min(p.res, 512 / large) : Math.min(p.res, Math.max(.35, cap));
    const band = Math.ceil(Math.max(bezel, r) + 2 / res) + 1;
    const split = splitProfiles.has(name) && w > 2 * band && h > 2 * band && (w - 2 * band) * (h - 2 * band) > .35 * w * h;
    const surface = options?.surface || 'overlay';
    return { bezel, depth, blur: p.blur * .5, post: p.blur * .4, res, shape: rim ? 'pow' : 'expo', r, band: split ? band : 0, surface };
  }

  function buildRectMap(w, h, r, bezel, res, shape) {
    const mw = w > 240 ? Math.max(4, Math.round(w / 4) * 4) : w;
    const mh = h > 240 ? Math.max(4, Math.round(h / 4) * 4) : h;
    const W = Math.max(2, Math.round(mw * res));
    const H = Math.max(2, Math.round(mh * res));
    const key = ['rect', W, H, Math.round(r), Math.round(bezel * 2), shape].join('|');
    const prev = maps.get(key);
    if (prev) { maps.delete(key); maps.set(key, prev); return prev.url; }

    const { bytes, stride } = initBmp(W, H);
    const lut = shape === 'pow' ? powLut : expoLut;
    const hw = mw / 2, hh = mh / 2;
    const rr = Math.min(r, hw, hh);
    const invResX = mw / W, invResY = mh / H;
    const invBezel = bezel > 0 ? 1 / bezel : 0;
    const k = Math.max(bezel, rr);
    const xLimit = Math.min(Math.ceil(W / 2), Math.ceil(k / invResX) + 1);
    const yLimit = Math.min(Math.ceil(H / 2), Math.ceil(k / invResY) + 1);
    const halfW = Math.ceil(W / 2), halfH = Math.ceil(H / 2);
    const innerX = hw - rr, innerY = hh - rr;

    for (let y = 0; y < halfH; y++) {
      const ay = hh - (y + .5) * invResY;
      const qy = ay - innerY;
      const rowTop = 54 + (H - 1 - y) * stride;
      const yMir = H - 1 - y;
      const rowBot = 54 + (H - 1 - yMir) * stride;
      const rowSpan = y < yLimit ? halfW : xLimit;
      for (let x = 0; x < rowSpan; x++) {
        const ax = hw - (x + .5) * invResX;
        const qx = ax - innerX;
        let dist, nx, ny;
        if (qx > 0 && qy > 0) {
          const len = Math.hypot(qx, qy) || 1;
          dist = rr - len; nx = qx / len; ny = qy / len;
        } else if (qx > qy) {
          dist = rr - qx; nx = 1; ny = 0;
        } else {
          dist = rr - qy; nx = 0; ny = 1;
        }
        const t = 1 - dist * invBezel;
        if (t <= 0) continue;
        const idx = t >= 1 ? LUT_SIZE : (t * LUT_SIZE + .5) | 0;
        const m = lut[idx] * 127;
        const dx = (nx * m + .5) | 0;
        const dy = (ny * m + .5) | 0;
        const rL = 128 + dx, rR = 128 - dx;
        const gT = 128 + dy, gB = 128 - dy;
        const xMir = W - 1 - x;
        const oTL = rowTop + x * 3;
        bytes[oTL + 1] = gT; bytes[oTL + 2] = rL;
        if (xMir !== x) {
          const oTR = rowTop + xMir * 3;
          bytes[oTR + 1] = gT; bytes[oTR + 2] = rR;
        }
        if (yMir !== y) {
          const oBL = rowBot + x * 3;
          bytes[oBL + 1] = gB; bytes[oBL + 2] = rL;
          if (xMir !== x) {
            const oBR = rowBot + xMir * 3;
            bytes[oBR + 1] = gB; bytes[oBR + 2] = rR;
          }
        }
      }
    }
    return cachePut(key, bytes, W, H);
  }

  // 2-row horizontal-only displacement map for tall panel side strips:
  // full bezel precision horizontally, stretched vertically across any panel height.
  function buildHorizontalStripMap(w, bezel, res, shape) {
    const mw = w > 240 ? Math.max(4, Math.round(w / 4) * 4) : w;
    const W = Math.max(2, Math.round(mw * res));
    const H = 2;
    const key = ['hstrip', W, Math.round(bezel * 2), shape].join('|');
    const prev = maps.get(key);
    if (prev) { maps.delete(key); maps.set(key, prev); return prev.url; }

    const { bytes, stride } = initBmp(W, H);
    const lut = shape === 'pow' ? powLut : expoLut;
    const invResX = mw / W;
    const invBezel = bezel > 0 ? 1 / bezel : 0;
    const xLimit = Math.min(Math.ceil(W / 2), Math.ceil(bezel / invResX) + 1);
    for (let x = 0; x < xLimit; x++) {
      const dist = (x + .5) * invResX;
      const t = 1 - dist * invBezel;
      if (t <= 0) continue;
      const idx = t >= 1 ? LUT_SIZE : (t * LUT_SIZE + .5) | 0;
      const dx = (lut[idx] * 127 + .5) | 0;
      const rL = 128 + dx, rR = 128 - dx;
      const xMir = W - 1 - x;
      for (let row = 0; row < H; row++) {
        const base = 54 + row * stride;
        bytes[base + x * 3 + 2] = rL;
        if (xMir !== x) bytes[base + xMir * 3 + 2] = rR;
      }
    }
    return cachePut(key, bytes, W, H);
  }

  function displacementMap(w, h, { r, bezel, res, shape, band }) {
    // Tall split panels (e.g. 1077x4302 stats/model boards): avoid allocating a huge
    // full-height map or squashing bezel precision. Return a compact cap map (height = 2*band+8)
    // plus a 2px-tall horizontal strip map for the vertical sides.
    if (band && h > 2 * band + 64) {
      const capH = 2 * band + 8;
      return {
        sliced: true,
        capH,
        cap: buildRectMap(w, capH, r, bezel, res, shape),
        mid: buildHorizontalStripMap(w, bezel, res, shape),
      };
    }
    return buildRectMap(w, h, r, bezel, res, shape);
  }

  function clampBox(w, h, x, y, sw, sh, pad) {
    const bx = Math.max(0, x - pad);
    const by = Math.max(0, y - pad);
    return ` x="${bx}" y="${by}" width="${Math.min(w, x + sw + pad) - bx}" height="${Math.min(h, y + sh + pad) - by}"`;
  }

  function filterMarkup(mapRef, w, h, p) {
    const b = p.band;
    const scale = (2 * p.depth).toFixed(2);
    const backdrop = p.surface === 'backdrop';
    const sliced = mapRef && typeof mapRef === 'object' && mapRef.sliced;
    const url = sliced ? mapRef.cap : mapRef;
    const mergedSigma = p.blur || p.post ? Math.hypot(p.blur || 0, p.post || 0) : 0;

    if (b) {
      const strips = [[0, 0, w, b], [0, h - b, w, b], [0, b, b, h - 2 * b], [w - b, b, b, h - 2 * b]];
      const mapSources = sliced
        ? `<feImage href="${mapRef.cap}" x="0" y="0" width="${w}" height="${mapRef.capH}" preserveAspectRatio="none" result="map0"/>` +
          `<feImage href="${mapRef.cap}" x="0" y="${h - mapRef.capH}" width="${w}" height="${mapRef.capH}" preserveAspectRatio="none" result="map1"/>` +
          `<feImage href="${mapRef.mid}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="mapSide"/>`
        : `<feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>`;
      const mapFor = i => (!sliced ? 'map' : i === 0 ? 'map0' : i === 1 ? 'map1' : 'mapSide');

      if (mergedSigma > 0) {
        const edgeSigma = (backdrop ? (p.post || mergedSigma * .65) : mergedSigma).toFixed(2);
        const pad = Math.ceil(Number(edgeSigma) * 3);
        const edges = strips.map(([x, y, sw, sh], i) =>
          `<feDisplacementMap in="SourceGraphic" in2="${mapFor(i)}"${clampBox(w, h, x, y, sw, sh, pad)} scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="d${i}"/>` +
          `<feGaussianBlur in="d${i}" x="${x}" y="${y}" width="${sw}" height="${sh}" stdDeviation="${edgeSigma}" edgeMode="duplicate" result="edge${i}"/>`
        ).join('');
        if (backdrop) {
          return `${mapSources}${edges}<feMerge><feMergeNode in="SourceGraphic"/>${strips.map((_, i) => `<feMergeNode in="edge${i}"/>`).join('')}</feMerge>`;
        }
        const center = `<feGaussianBlur in="SourceGraphic" x="${b}" y="${b}" width="${w - 2 * b}" height="${h - 2 * b}" stdDeviation="${mergedSigma.toFixed(2)}" edgeMode="duplicate" result="center"/>`;
        return `${mapSources}${center}${edges}<feMerge><feMergeNode in="center"/>${strips.map((_, i) => `<feMergeNode in="edge${i}"/>`).join('')}</feMerge>`;
      }
      const edges = strips.map(([x, y, sw, sh], i) =>
        `<feDisplacementMap in="SourceGraphic" in2="${mapFor(i)}" x="${x}" y="${y}" width="${sw}" height="${sh}" scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="edge${i}"/>`
      ).join('');
      return `${mapSources}${edges}<feMerge><feMergeNode in="SourceGraphic"/>${strips.map((_, i) => `<feMergeNode in="edge${i}"/>`).join('')}</feMerge>`;
    }

    if (backdrop && mergedSigma > 0) {
      return `<feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>` +
        `<feDisplacementMap in="SourceGraphic" in2="map" scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="disp"/>` +
        `<feGaussianBlur in="disp" stdDeviation="${(p.post || mergedSigma * .65).toFixed(2)}" edgeMode="duplicate"/>`;
    }

    const disp = `<feDisplacementMap in="${p.blur ? 'blur' : 'SourceGraphic'}" in2="map" scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="disp"/>`;
    return `${p.blur ? `<feGaussianBlur in="SourceGraphic" stdDeviation="${p.blur}" edgeMode="duplicate" result="blur"/>` : ''}
      <feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      ${disp}${p.post ? `<feGaussianBlur in="disp" stdDeviation="${p.post.toFixed(2)}" edgeMode="duplicate"/>` : ''}`;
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
    registerDefsRoot, unregisterDefsRoot,
    clearCache() {
      for (const entry of maps.values()) revokeEntry(entry);
      maps.clear(); pixels = 0; scratch = null;
    },
  });
})();
