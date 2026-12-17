/* Early Liquid appearance state. Keep this synchronous so the first painted
 * frame already uses the saved theme, palette and accessibility preferences. */
(() => {
  'use strict';
  const root = document.documentElement;
  const read = (key, fallback = '') => {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  };
  let saved = {};
  try { saved = JSON.parse(read('crewrouter-liquid-appearance', '{}')) || {}; } catch { /* Use defaults. */ }

  const mode = read('theme', 'system');
  const dark = mode === 'dark' || (mode !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const scheme = dark ? 'dark' : 'light';
  root.classList.toggle('dark', dark);
  root.classList.toggle('light', !dark);
  root.setAttribute('data-blora-color-scheme', scheme);
  root.dataset.theme = scheme;
  root.style.colorScheme = scheme;
  root.dataset.skin = 'liquid';

  const palettes = new Set(['mineral', 'ice', 'sand', 'sage', 'iris', 'rose']);
  const legacyPalette = saved.palette === 'crimson' ? 'rose' : saved.palette;
  root.dataset.palette = palettes.has(legacyPalette) ? legacyPalette : 'mineral';

  const previous = saved.performance && typeof saved.performance === 'object' ? saved.performance : {};
  const legacyOff = saved.reduceEffects === true || saved.glassIntensity === 0 || saved.glassIntensity === '0';
  const performanceMode = saved.performanceMode === true || (saved.v !== 3 && (legacyOff || saved.reduceMotion === true));
  const panels = performanceMode && (typeof previous.windowGlass === 'boolean' ? previous.windowGlass : (previous.panels ?? true) === true);
  const overlays = performanceMode && (previous.overlayMode !== 'live' && previous.overlays !== false);
  const droplet = performanceMode && (typeof previous.droplet === 'boolean' ? previous.droplet : true);
  const motion = performanceMode && (typeof previous.motion === 'boolean' ? previous.motion : true);
  const shadows = performanceMode && (typeof previous.shadows === 'boolean' ? previous.shadows : true);
  const custom = typeof saved.custom === 'string' && /^(?:https?:\/\/|data:image\/|blob:|\/assets\/wallpapers\/)/i.test(saved.custom.trim());
  const wallpaper = saved.wallpaper === 'product' || (saved.wallpaper === 'custom' && custom) ? saved.wallpaper : 'theme';

  root.dataset.wallpaper = wallpaper;
  if (wallpaper === 'product') {
    root.dataset.wallProduct = palettes.has(saved.product) ? saved.product : root.dataset.palette;
  }
  root.dataset.translucency = matchMedia('(prefers-reduced-transparency: reduce)').matches ? 'off' : 'on';
  root.dataset.reduceMotion = String(motion || matchMedia('(prefers-reduced-motion: reduce)').matches);
  root.dataset.liquidPerformance = String(performanceMode);
  root.dataset.liquidPerfPanels = String(panels);
  root.dataset.liquidPerfOverlays = String(overlays);
  root.dataset.liquidPerfDroplet = String(droplet);
  root.dataset.liquidPerfMotion = String(motion);
  root.dataset.liquidPerfShadows = String(shadows);
})();
