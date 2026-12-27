'use strict';

/* CrewRouter Desktop Liquid chrome helpers.
 * 24x24 stroke icons aligned with BloraDesign3-ARCHIVE themes/core/scaffold.js `I`,
 * built exclusively with DOM createElementNS nodes (no HTML string parsing).
 */
(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PALETTES = Object.freeze(['mineral', 'ice', 'sand', 'sage', 'iris', 'rose']);
  const APPEARANCE_KEY = 'crewrouter-liquid-appearance';

  // Element tuples: [tagName, attributePairs][]
  const ICONS = Object.freeze({
    home: [['path', { d: 'M4 11 12 4l8 7' }], ['path', { d: 'M6 9.5V20h12V9.5' }]],
    globe: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5s-1.3 6.2-3.8 8.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5Z' }]],
    settings: [['circle', { cx: '12', cy: '12', r: '3' }], ['path', { d: 'M12 3.2v2.1M12 18.7v2.1M3.2 12h2.1M18.7 12h2.1M5.8 5.8l1.5 1.5M16.7 16.7l1.5 1.5M18.2 5.8l-1.5 1.5M7.3 16.7l-1.5 1.5' }]],
    'chevron-right': [['path', { d: 'm9 18 6-6-6-6' }]],
    'chevron-left': [['path', { d: 'm15 18-6-6 6-6' }]],
    'chevron-down': [['path', { d: 'm6 9 6 6 6-6' }]],
    'arrow-right': [['path', { d: 'M4 12h15M14 7l5 5-5 5' }]],
    'arrow-up-right': [['path', { d: 'M7.5 16.5 16.5 7.5M8.5 7.5h8v8' }]],
    open: [['path', { d: 'M13.5 4.5H19.5V10.5' }], ['path', { d: 'M19 5 11 13' }], ['path', { d: 'M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4' }]],
    refresh: [['path', { d: 'M20.5 12a8.5 8.5 0 1 1-2.5-6l2.5 2.5' }], ['path', { d: 'M20.5 3.5v5h-5' }]],
    more: [['circle', { cx: '5', cy: '12', r: '1.1' }], ['circle', { cx: '12', cy: '12', r: '1.1' }], ['circle', { cx: '19', cy: '12', r: '1.1' }]],
    search: [['circle', { cx: '11', cy: '11', r: '6.5' }], ['path', { d: 'm20 20-4.2-4.2' }]],
    plus: [['path', { d: 'M12 5v14M5 12h14' }]],
    shield: [['path', { d: 'M12 21s7.5-3.5 7.5-9.5V6L12 3 4.5 6v5.5C4.5 17.5 12 21 12 21' }]],
    terminal: [['path', { d: 'm5 17 5-5-5-5M12.5 18H19' }]],
    copy: [['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }], ['path', { d: 'M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3' }]],
    power: [['path', { d: 'M12 3.5v8' }], ['path', { d: 'M6.5 6.2a8 8 0 1 0 11 0' }]],
    server: [['rect', { x: '4', y: '4', width: '16', height: '7', rx: '2' }], ['rect', { x: '4', y: '13', width: '16', height: '7', rx: '2' }], ['path', { d: 'M8 7.5h.01M8 16.5h.01' }]],
    sliders: [['path', { d: 'M5 20v-6M5 10V4M12 20v-8M12 8V4M19 20v-4M19 12V4M2.5 14h5M9.5 8h5M16.5 16h5' }]],
    sun: [['circle', { cx: '12', cy: '12', r: '4' }], ['path', { d: 'M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4' }]],
    monitor: [['rect', { x: '3', y: '4', width: '18', height: '12.5', rx: '2' }], ['path', { d: 'M8.5 20h7M12 16.5V20' }]],
    info: [['circle', { cx: '12', cy: '12', r: '8.5' }], ['path', { d: 'M12 16v-4.5M12 8h.01' }]],
    check: [['path', { d: 'm5 12.5 4.5 4.5L19 7.5' }]],
    x: [['path', { d: 'M17 7 7 17M7 7l10 10' }]],
    trash: [['path', { d: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l.9 12.5h9.2L17.5 7' }]],
    pencil: [['path', { d: 'M4 20h4l11-11-4-4L4 16v4Z' }], ['path', { d: 'm13.5 6.5 4 4' }]],
  });

  function isSupportedPalette(value) {
    return PALETTES.indexOf(value) !== -1;
  }

  function iconSpec(name) {
    return ICONS[name] || ICONS.info;
  }

  function icon(name, size = 18) {
    const px = Math.max(10, Number(size) || 18);
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attrs = {
      class: 'lg-icon',
      viewBox: '0 0 24 24',
      width: String(px),
      height: String(px),
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.75',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    };
    for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, value);
    for (const [tag, attrMap] of iconSpec(name)) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrMap)) node.setAttribute(key, value);
      svg.appendChild(node);
    }
    return svg;
  }

  function mountIcons(root) {
    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc) return 0;
    const scope = root && root.querySelectorAll ? root : doc;
    const targets = [...(scope.querySelectorAll('[data-lg-icon]'))];
    if (scope.nodeType === 1 && scope.hasAttribute?.('data-lg-icon')) targets.unshift(scope);
    let count = 0;
    for (const el of targets) {
      const size = Number(el.getAttribute('data-lg-size')) || 18;
      if (el.firstChild?.tagName?.toLowerCase() === 'svg' && el.getAttribute('data-lg-rendered') === `${el.getAttribute('data-lg-icon')}@${size}`) continue;
      while (el.firstChild) el.removeChild(el.firstChild);
      el.appendChild(icon(el.getAttribute('data-lg-icon'), size));
      el.setAttribute('data-lg-rendered', `${el.getAttribute('data-lg-icon')}@${size}`);
      count += 1;
    }
    return count;
  }

  function currentPalette() {
    const source = window.CrewRouterLiquid?.appearance;
    const fromApi = typeof source === 'function' ? source()?.palette : source?.palette;
    const fromDom = typeof document !== 'undefined' ? document.documentElement?.dataset?.palette : '';
    return isSupportedPalette(fromApi) ? fromApi : isSupportedPalette(fromDom) ? fromDom : 'mineral';
  }

  function refreshSummary() {
    if (typeof document === 'undefined') return;
    const palette = currentPalette();
    const label = window.CrewRouterDesktopI18n ? window.CrewRouterDesktopI18n.t(`palette.${palette}`) : palette;
    document.querySelectorAll('[data-liquid-appearance-summary]').forEach((el) => {
      el.setAttribute('data-palette', palette);
      el.setAttribute('aria-label', label);
      el.querySelectorAll('[data-liquid-palette-label]').forEach((node) => { node.textContent = label; });
    });
  }

  // Archive default is mineral. Apply it once only when the user has not saved an
  // appearance yet; setAppearance merges with defaults and persists the choice.
  function applyInitialPalette() {
    try {
      const saved = window.localStorage?.getItem(APPEARANCE_KEY);
      if (saved) return false;
      if (typeof window.CrewRouterLiquid?.setAppearance === 'function') {
        window.CrewRouterLiquid.setAppearance({ palette: 'mineral' });
        refreshSummary();
        return true;
      }
    } catch { /* localStorage unavailable */ }
    return false;
  }

  const api = Object.freeze({ PALETTES, ICON_NAMES: Object.freeze(Object.keys(ICONS)), isSupportedPalette, iconSpec, icon, mountIcons, refreshSummary, applyInitialPalette });
  if (typeof window !== 'undefined') window.CrewRouterDesktopChrome = api;
  if (typeof globalThis !== 'undefined') globalThis.CrewRouterDesktopChrome = api;

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    mountIcons(document);
    const boot = () => {
      mountIcons(document);
      applyInitialPalette();
      refreshSummary();
      if (typeof MutationObserver === 'function') {
        const observer = new MutationObserver(() => refreshSummary());
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-palette', 'data-theme', 'lang'] });
      }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
  }
})();
