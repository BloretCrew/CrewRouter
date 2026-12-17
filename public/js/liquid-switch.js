/* Pressed switch optics adapted from BloraPanel @ acc9688 (liquid/skin.ts). */
(() => {
  'use strict';
  const W = 48, H = 30, RES = 4, R = H / 2;
  const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

  const switchBlobUrls = [];
  function makeMap(edge) {
    const bw = W * RES, bh = H * RES;
    const stride = (bw * 3 + 3) & ~3;
    const bodySize = stride * bh;
    const bytes = new Uint8Array(54 + bodySize);
    const view = new DataView(bytes.buffer);
    bytes[0] = 66; bytes[1] = 77;
    view.setUint32(2, bytes.length, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, bw, true);
    view.setInt32(22, bh, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    view.setUint32(34, bodySize, true);
    const max = edge ? 1.65 : 6.5, bezel = edge ? 5 : 6;
    for (let y = 0; y < bh; y++) {
      const row = 54 + (bh - 1 - y) * stride;
      const cy = (y + .5) / RES, py = cy - H / 2;
      for (let x = 0; x < bw; x++) {
        const cx = (x + .5) / RES, px = cx - W / 2;
        const vx = px - clamp(px, -9, 9), len = Math.hypot(vx, py);
        const nx = len > 1e-4 ? vx / len : 0, ny = len > 1e-4 ? py / len : 0;
        const t = clamp(1 - Math.max(0, R - len) / bezel, 0, 1);
        const bend = (t * t * (3 - 2 * t)) ** 2 * (edge ? max : 1.6);
        const dx = nx * bend + (edge ? 0 : px * .18);
        const dy = ny * bend + (edge ? 0 : py * .34);
        const o = row + x * 3;
        bytes[o] = 128;
        bytes[o + 1] = clamp(Math.round(127.5 + (clamp(cy + dy, .5, H - .5) - cy) / max * 127.5), 0, 255);
        bytes[o + 2] = clamp(Math.round(127.5 + (clamp(cx + dx, .5, W - .5) - cx) / max * 127.5), 0, 255);
      }
    }
    if (typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/bmp' }));
      switchBlobUrls.push(url);
      return url;
    }
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return `data:image/bmp;base64,${btoa(bin)}`;
  }

  function createLens(defs) {
    const pinch = makeMap(false), edge = makeMap(true);
    if (!pinch || !edge) return null;
    const f = window.CrewRouterLiquidOptics.createFilter(defs, 'crewrouter-liquid-switch');
    f.setAttribute('width', W); f.setAttribute('height', H);
    const map = (url, result) => `<feImage href="${url}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="none" result="${result}"/>`;
    const bend = (src, image, scale, result) => `<feDisplacementMap in="${src}" in2="${image}" scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="${result}"/>`;
    f.innerHTML = `<feGaussianBlur in="SourceGraphic" stdDeviation=".36" edgeMode="duplicate" result="pre"/>
      ${map(pinch, 'pinch')}${bend('pre', 'pinch', 13, 'pinched')}${map(edge, 'edge')}
      ${bend('pinched', 'edge', 1.65, 'dg')}${bend('pinched', 'edge', 3.3, 'db')}
      <feColorMatrix in="pinched" type="matrix" values="1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0" result="r"/>
      <feColorMatrix in="dg" type="matrix" values="0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0" result="g"/>
      <feColorMatrix in="db" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0" result="b"/>
      <feBlend in="r" in2="g" mode="screen" result="rg"/><feBlend in="rg" in2="b" mode="screen" result="disp"/>
      <feGaussianBlur in="disp" stdDeviation=".24" edgeMode="duplicate"/>`;
    return f;
  }

  function mount(scope, enabled, getDefs) {
    let active = null, swallow = null, lens = null;
    let releaseDrag = null;
    const resolve = target => {
      if (!(target instanceof Element)) return null;
      const track = target.closest('.blora-switch__track');
      const input = track?.previousElementSibling;
      return input?.matches('input[type="checkbox"]:enabled') && track.closest('.lg-page, .lg-scope') ? { track, input } : null;
    };
    const cancel = () => {
      if (!active) return;
      const { track } = active;
      delete track.dataset.switchHeld;
      delete track.dataset.switchDragging;
      delete track.dataset.switchPreview;
      track.style.removeProperty('--switch-drag-x');
      track.style.removeProperty('--switch-lens');
      active = null;
      releaseDrag?.();
      releaseDrag = null;
    };
    const move = e => {
      if (!active || e.pointerId !== active.pointer) return;
      if (!e.buttons || !enabled() || !active.track.isConnected || active.input.disabled) { cancel(); return; }
      const dx = e.clientX - active.x;
      if (!active.dragging && Math.abs(dx) < 4) return;
      const pos = clamp(active.base + dx, -7, 9);
      active.dragging = true;
      active.preview = pos >= 1;
      active.track.dataset.switchDragging = '';
      active.track.dataset.switchPreview = active.preview ? 'on' : 'off';
      active.track.style.setProperty('--switch-drag-x', `${pos}px`);
    };
    const beginDragTracking = () => {
      if (releaseDrag) return;
      // Only monitor pointer movement while a switch is actually held. A
      // document-wide non-passive move listener otherwise participates in
      // every pointer move on every page.
      document.addEventListener('pointermove', move, { capture: true, passive: false });
      releaseDrag = () => document.removeEventListener('pointermove', move, true);
    };
    scope.listen(document, 'pointerdown', e => {
      if (e.button !== 0 || e.isPrimary === false || !enabled()) return;
      const resolved = resolve(e.target);
      if (!resolved) return;
      cancel();
      const { track, input } = resolved;
      const base = input.checked ? 9 : -7;
      active = { track, input, pointer: e.pointerId, x: e.clientX, base, initial: input.checked, preview: input.checked, dragging: false };
      track.dataset.switchHeld = '';
      if (!lens?.isConnected) {
        const defs = getDefs();
        lens = defs ? createLens(defs) : null;
      }
      if (lens) track.style.setProperty('--switch-lens', `url(#${lens.id})`);
      beginDragTracking();
    }, true);
    const finish = e => {
      if (!active || e.pointerId !== active.pointer) return;
      const current = active;
      cancel();
      if (!current.dragging || e.type === 'pointercancel') return;
      swallow = current;
      scope.later(() => {
        if (swallow !== current) return;
        swallow = null;
        const { input, initial, preview } = current;
        if (input.isConnected && !input.disabled && initial !== preview && input.checked === initial && enabled()) input.click();
      }, 0);
    };
    scope.listen(document, 'pointerup', finish, true);
    scope.listen(document, 'pointercancel', finish, true);
    scope.listen(document, 'click', e => {
      if (swallow && e.detail && e.target instanceof Node && swallow.track.parentElement?.contains(e.target)) {
        e.preventDefault(); e.stopImmediatePropagation();
      }
    }, true);
    scope.listen(window, 'blur', cancel);
    scope.cleanup(() => {
      cancel(); swallow = null; lens?.remove();
      while (switchBlobUrls.length) {
        const u = switchBlobUrls.pop();
        try { URL.revokeObjectURL(u); } catch { /* revoked */ }
      }
    });
  }
  window.CrewRouterLiquidSwitch = Object.freeze({ mount });
})();
