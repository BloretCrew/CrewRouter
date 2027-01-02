/*!
 * BloraLoader — 全站统一加载器（移植自 Blora Agent 的 mountBloraLoader / BA_LOADER_SHAPES）
 * 42 个星形/几何 SVG 图形按 420ms 周期切换（easeOutBack 入场 → 停留 → 淡出），默认色 #fecb3e。
 * 自带 DOM 扫描与 MutationObserver：现有 .loading-spinner / .blora-spinner / .ml-loading-spinner
 * 等类名仅作为挂载点与尺寸钩子保留，渲染层统一为 Blora 形变星形加载器。
 */
(function (global) {
  'use strict';

  const BA_LOADER_INTERVAL = 420;

  const BA_LOADER_SHAPES = (() => {
    const starD = (n, outer = 44, inner = 18, start = -90) => {
      const pts = [];
      for (let i = 0; i < n * 2; i += 1) {
        const r = i % 2 === 0 ? outer : inner;
        const a = (start + i * 180 / n) * Math.PI / 180;
        pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
      }
      return `M${pts.join(' L')} Z`;
    };
    const polyD = (n, r = 40, start = -90) => {
      const pts = [];
      for (let i = 0; i < n; i += 1) {
        const a = (start + i * 360 / n) * Math.PI / 180;
        pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
      }
      return `M${pts.join(' L')} Z`;
    };
    const burstD = (count, innerR, outerR) => {
      const parts = [];
      for (let i = 0; i < count; i += 1) {
        const a = i * (360 / count) * Math.PI / 180;
        parts.push(`M${(50 + innerR * Math.cos(a)).toFixed(2)} ${(50 + innerR * Math.sin(a)).toFixed(2)} L${(50 + outerR * Math.cos(a)).toFixed(2)} ${(50 + outerR * Math.sin(a)).toFixed(2)}`);
      }
      return parts.join(' ');
    };
    const circleD = (r) => `M50 ${50 - r} a${r} ${r} 0 1 0 0.01 0 Z`;
    const hexagramD = () => {
      const up = [];
      const dn = [];
      for (let i = 0; i < 3; i += 1) {
        const a1 = (-90 + i * 120) * Math.PI / 180;
        up.push(`${(50 + 42 * Math.cos(a1)).toFixed(2)} ${(50 + 42 * Math.sin(a1)).toFixed(2)}`);
        const a2 = (30 + i * 120) * Math.PI / 180;
        dn.push(`${(50 + 42 * Math.cos(a2)).toFixed(2)} ${(50 + 42 * Math.sin(a2)).toFixed(2)}`);
      }
      return `M${up.join(' L')} Z M${dn.join(' L')} Z`;
    };
    const gearD = (teeth, outerR, innerR) => {
      const total = teeth * 4;
      const pts = [];
      for (let i = 0; i < total; i += 1) {
        const m = i % 4;
        const r = m === 0 || m === 1 ? outerR : innerR;
        const a = (i * 360 / total) * Math.PI / 180;
        pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
      }
      return `M${pts.join(' L')} Z`;
    };
    const map = {
      star4: { d: starD(4, 45, 14), mode: 'stroke', sw: 5 },
      star5: { d: starD(5, 45, 18), mode: 'stroke', sw: 5 },
      star6: { d: starD(6, 44, 20), mode: 'stroke', sw: 5 },
      star7: { d: starD(7, 44, 21), mode: 'stroke', sw: 4.5 },
      star8: { d: starD(8, 44, 22), mode: 'stroke', sw: 4.5 },
      star9: { d: starD(9, 44, 24), mode: 'stroke', sw: 4 },
      star10: { d: starD(10, 44, 26), mode: 'stroke', sw: 4 },
      star12: { d: starD(12, 44, 30), mode: 'stroke', sw: 3.5 },
      star15: { d: starD(15, 44, 34), mode: 'stroke', sw: 3 },
      star3f: { d: starD(3, 45, 20), mode: 'fill' },
      star4f: { d: starD(4, 45, 14), mode: 'fill' },
      star5f: { d: starD(5, 45, 18), mode: 'fill' },
      star6f: { d: starD(6, 44, 20), mode: 'fill' },
      star8f: { d: starD(8, 44, 22), mode: 'fill' },
      star10f: { d: starD(10, 44, 26), mode: 'fill' },
      star12f: { d: starD(12, 44, 30), mode: 'fill' },
      sharp3: { d: starD(3, 47, 10), mode: 'stroke', sw: 4.5 },
      sharp5: { d: starD(5, 47, 12), mode: 'stroke', sw: 4.5 },
      sharp8: { d: starD(8, 47, 15), mode: 'stroke', sw: 4 },
      fat5: { d: starD(5, 40, 28), mode: 'stroke', sw: 5 },
      fat8: { d: starD(8, 40, 30), mode: 'stroke', sw: 5 },
      cross: { d: 'M50 6 L57 43 L94 50 L57 57 L50 94 L43 57 L6 50 L43 43 Z', mode: 'fill' },
      sparkle: { d: 'M50 6 Q54 46 94 50 Q54 54 50 94 Q46 54 6 50 Q46 46 50 6 Z', mode: 'fill' },
      hexagram: { d: hexagramD(), mode: 'stroke', sw: 4.5 },
      david: { d: hexagramD(), mode: 'fill' },
      burst4: { d: burstD(4, 12, 42), mode: 'stroke', sw: 6 },
      burst6: { d: burstD(6, 14, 42), mode: 'stroke', sw: 5 },
      burst8: { d: burstD(8, 15, 41), mode: 'stroke', sw: 5.5 },
      burst12: { d: burstD(12, 20, 42), mode: 'stroke', sw: 3.5 },
      burst16: { d: burstD(16, 22, 42), mode: 'stroke', sw: 3 },
      tri: { d: polyD(3, 42), mode: 'stroke', sw: 5 },
      sq: { d: polyD(4, 40, -45), mode: 'stroke', sw: 5 },
      penta: { d: polyD(5, 42), mode: 'stroke', sw: 5 },
      hexa: { d: polyD(6, 42), mode: 'stroke', sw: 5 },
      octa: { d: polyD(8, 42), mode: 'stroke', sw: 5 },
      deca: { d: polyD(10, 42), mode: 'stroke', sw: 5 },
      dot: { d: circleD(28), mode: 'fill' },
      circle: { d: circleD(38), mode: 'stroke', sw: 5 },
      ring: { d: circleD(36), mode: 'stroke', sw: 5.5, dash: [18, 12] },
      ringdot: { d: `${circleD(38)} ${circleD(12)}`, mode: 'fill', fillRule: 'evenodd' },
      gear6: { d: gearD(6, 42, 34), mode: 'fill' },
      gear8: { d: gearD(8, 42, 34), mode: 'fill' },
      gear12: { d: gearD(12, 42, 36), mode: 'stroke', sw: 3.5 },
    };
    const ids = ['star4', 'star5', 'star6', 'star7', 'star8', 'star9', 'star10', 'star12', 'star15', 'star3f', 'star4f', 'star5f', 'star6f', 'star8f', 'star10f', 'star12f', 'sharp3', 'sharp5', 'sharp8', 'fat5', 'fat8', 'cross', 'sparkle', 'hexagram', 'david', 'burst4', 'burst6', 'burst8', 'burst12', 'burst16', 'tri', 'sq', 'penta', 'hexa', 'octa', 'deca', 'dot', 'circle', 'ring', 'ringdot', 'gear6', 'gear8', 'gear12'];
    return ids.map(id => {
      const s = map[id];
      if (s.mode === 'fill') {
        const fr = s.fillRule === 'evenodd' ? ' fill-rule="evenodd"' : '';
        return `<path d="${s.d}" fill="currentColor" stroke="none"${fr}/>`;
      }
      const dash = s.dash ? ` stroke-dasharray="${s.dash.join(' ')}"` : '';
      return `<path d="${s.d}" fill="none" stroke="currentColor" stroke-width="${s.sw || 5}" stroke-linejoin="round" stroke-linecap="round"${dash}/>`;
    });
  })();

  function motion() {
    if (typeof window === 'undefined') return true;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    if (typeof document !== 'undefined' && document.documentElement &&
        document.documentElement.getAttribute('data-reduce-motion') === 'true') return false;
    return true;
  }

  function isHidden(el) {
    return !el || el.hidden === true || (el.getAttribute && el.getAttribute('hidden') !== null);
  }

  function hasBox(el) {
    if (!el || typeof el.getClientRects !== 'function') return true;
    try { return el.getClientRects().length > 0; } catch (_) { return true; }
  }

  function stopLoader(icon) {
    if (!icon) return;
    icon._bloraLoaderActive = false;
    if (icon._bloraLoaderRaf != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(icon._bloraLoaderRaf);
    }
    if (icon._bloraLoaderTimer != null && typeof clearTimeout === 'function') {
      clearTimeout(icon._bloraLoaderTimer);
    }
    icon._bloraLoaderRaf = null;
    icon._bloraLoaderTimer = null;
  }

  // 在 SVG 元素上复刻 Blora Agent 的形变动画（逐帧写 transform/opacity 到 icon 本身）
  function mountBloraLoader(icon, active, hostEl) {
    if (!icon) return;
    stopLoader(icon);
    if (!active || !BA_LOADER_SHAPES.length) return;
    let idx = 0;
    let phase = 0;
    let lastNow = 0;
    let frames = 0;
    icon.innerHTML = BA_LOADER_SHAPES[0];
    icon.style.transformOrigin = '50% 50%';
    if (!motion() || typeof requestAnimationFrame !== 'function') {
      icon.style.transform = 'scale(1)';
      icon.style.opacity = '1';
      icon._bloraLoaderStatic = true;
      return;
    }
    icon._bloraLoaderStatic = false;
    icon._bloraLoaderActive = true;

    const easeOutBack = (t) => {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      return 1 + c3 * ((t - 1) ** 3) + c1 * ((t - 1) ** 2);
    };

    const schedule = () => {
      icon._bloraLoaderRaf = requestAnimationFrame(tick);
    };

    const scheduleWake = () => {
      if (typeof setTimeout !== 'function') return;
      icon._bloraLoaderTimer = setTimeout(() => {
        icon._bloraLoaderTimer = null;
        if (!icon._bloraLoaderActive) return;
        if (isHidden(icon) || !icon.isConnected || (hostEl && (!hostEl.isConnected || isHidden(hostEl)))) {
          icon._bloraLoaderActive = false;
          return;
        }
        lastNow = 0;
        schedule();
      }, 360);
    };

    const tick = (now) => {
      icon._bloraLoaderRaf = null;
      if (!icon._bloraLoaderActive || isHidden(icon) || !icon.isConnected ||
          (hostEl && (!hostEl.isConnected || isHidden(hostEl)))) {
        icon._bloraLoaderActive = false;
        return;
      }
      frames += 1;
      if (frames % 15 === 1 && (!hasBox(icon) || (hostEl && !hasBox(hostEl)))) {
        scheduleWake();
        return;
      }
      if (!lastNow) lastNow = now;
      const dt = Math.min(64, now - lastNow);
      lastNow = now;
      phase += dt / BA_LOADER_INTERVAL;
      while (phase >= 1) {
        phase -= 1;
        idx = (idx + 1) % BA_LOADER_SHAPES.length;
        icon.innerHTML = BA_LOADER_SHAPES[idx];
      }
      const local = phase * BA_LOADER_INTERVAL;
      const enterEnd = BA_LOADER_INTERVAL * 0.473;
      const holdEnd = enterEnd + BA_LOADER_INTERVAL * 0.255;
      let scale;
      let op;
      if (local < enterEnd) {
        const p = local / enterEnd;
        scale = easeOutBack(p);
        op = Math.min(1, p * 3);
      } else if (local < holdEnd) {
        scale = 1;
        op = 1;
      } else {
        const e = (local - holdEnd) / (BA_LOADER_INTERVAL - holdEnd);
        scale = 1 - e * e * e;
        op = 1 - e * e;
      }
      icon.style.transform = `scale(${scale.toFixed(4)})`;
      icon.style.opacity = op.toFixed(3);
      schedule();
    };

    schedule();
  }

  function ensureInnerSvg(host) {
    const children = host.children || [];
    for (let i = 0; i < children.length; i += 1) {
      const c = children[i];
      if (c.tagName && c.tagName.toLowerCase() === 'svg' && c.classList.contains('cr-blora-loader-svg')) {
        return c;
      }
    }
    if (typeof document === 'undefined') return null;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'blora-loader-svg cr-blora-loader-svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    host.textContent = '';
    host.appendChild(svg);
    return svg;
  }

  // 幂等挂载：宿主可以是 <span>/<div>（内部自动放入 <svg>），也可以直接是 <svg>
  function attach(host, active = true) {
    if (!host || host.nodeType !== 1) return null;
    const isSvg = host.tagName && host.tagName.toLowerCase() === 'svg';
    if (isSvg && !host.getAttribute('viewBox')) host.setAttribute('viewBox', '0 0 100 100');
    if (isSvg && active && (host._bloraLoaderActive || host._bloraLoaderStatic) && host.querySelector('path')) return host;

    let target = host;
    if (!isSvg) {
      target = ensureInnerSvg(host);
      if (!target) return null;
      if (active && (target._bloraLoaderActive || target._bloraLoaderStatic) && target.querySelector('path')) {
        host.classList.add('cr-blora-mounted');
        return target;
      }
    }
    host.classList.add('cr-blora-mounted');
    mountBloraLoader(target, active, host);
    return target;
  }

  const HOST_SELECTOR = [
    '.loading-spinner',
    '.blora-spinner',
    '.ml-loading-spinner',
    '.trace-spinner',
    '.notifications-loading__spinner',
    '.sc-loading__spinner',
    '.desktop-settings-spinner',
    'svg.blora-loader-svg:not(.cr-blora-loader-svg)',
    '.model-library-loading > span[aria-hidden="true"]',
    '.library-inline-loading > span[aria-hidden="true"]'
  ].join(',');

  function directChildByClass(el, cls) {
    const kids = el.children || [];
    for (let i = 0; i < kids.length; i += 1) {
      if (kids[i].classList && kids[i].classList.contains(cls)) return kids[i];
    }
    return null;
  }

  function syncButtonLoading(btn) {
    if (!btn || btn.nodeType !== 1) return;
    const active = btn.hasAttribute('data-loading') && btn.getAttribute('data-loading') !== 'false';
    let slot = directChildByClass(btn, 'cr-blora-btn-slot');
    if (active) {
      if (!slot) {
        slot = document.createElement('span');
        slot.className = 'cr-blora-btn-slot cr-blora-slot';
        slot.setAttribute('aria-hidden', 'true');
        btn.insertBefore(slot, btn.firstChild);
      }
      attach(slot, true);
    } else if (slot) {
      stopLoader(slot.querySelector('svg'));
      slot.remove();
    }
  }

  function processRoot(root) {
    if (!root || root.nodeType !== 1 || typeof root.querySelectorAll !== 'function') return;
    if (root.matches && root.matches(HOST_SELECTOR)) attach(root, true);
    const nodes = root.querySelectorAll(HOST_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) attach(nodes[i], true);

    const projectLoading = [];
    if (root.matches && root.matches('.project-work-loading')) projectLoading.push(root);
    root.querySelectorAll('.project-work-loading').forEach(el => projectLoading.push(el));
    projectLoading.forEach(el => {
      let slot = directChildByClass(el, 'cr-blora-project-slot');
      if (!slot) {
        slot = document.createElement('span');
        slot.className = 'cr-blora-project-slot cr-blora-slot';
        slot.setAttribute('aria-hidden', 'true');
        el.insertBefore(slot, el.firstChild);
      }
      attach(slot, true);
    });

    if (root.matches && root.matches('button, .blora-button')) syncButtonLoading(root);
    root.querySelectorAll('button[data-loading], .blora-button[data-loading]').forEach(btn => syncButtonLoading(btn));
  }

  function svgHtml(className, size) {
    const cls = 'blora-loader-svg' + (className ? ' ' + className : '');
    const sizeAttr = size ? ` width="${size}" height="${size}"` : '';
    return `<svg class="${cls}" viewBox="0 0 100 100"${sizeAttr} aria-hidden="true">${BA_LOADER_SHAPES[0]}</svg>`;
  }

  const api = {
    shapes: BA_LOADER_SHAPES,
    interval: BA_LOADER_INTERVAL,
    mount: mountBloraLoader,
    attach,
    stop: stopLoader,
    svgHtml
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.BloraLoader = api;

  if (typeof document !== 'undefined' && document.documentElement && typeof MutationObserver === 'function') {
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          m.addedNodes.forEach((node) => {
            if (node && node.nodeType === 1) processRoot(node);
          });
        } else if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
          if (m.target.matches && m.target.matches('button, .blora-button')) syncButtonLoading(m.target);
        }
      }
    });

    const start = () => {
      processRoot(document.documentElement);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-loading']
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
