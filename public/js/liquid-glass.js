/* CrewRouter DOM adapter for the built-in Liquid skin; visual reference BloraPanel @ acc9688. */
(() => {
  'use strict';
  const ROOT = document.documentElement;
  const NS = 'http://www.w3.org/2000/svg';
  const THEMES = window.CrewRouterThemes;
  const optics = window.CrewRouterLiquidOptics;
  if (!THEMES || !optics) return;
  const sheets = [...document.querySelectorAll('link[data-crewrouter-skin="liquid"]')];
  if (!sheets.length) return;
  const LENS = /(?:Chrome|Chromium|Edg)\/\d/.test(navigator.userAgent) && !/(?:Firefox|CriOS|EdgiOS)\//.test(navigator.userAgent) && CSS.supports('backdrop-filter', 'url(#probe)');
  const WALL_COLORS = ['--wp-bg', '--wp-1', '--wp-2', '--wp-3', '--wp-4', '--wp-5', '--wp-6'];
  let wallpaperFrame = 0, wallpaperGeneration = 0, wallpaperKey = '';
  const systemMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const transparency = matchMedia('(prefers-reduced-transparency: reduce)');
  const narrow = matchMedia('(max-width: 640px)');
  const coarse = matchMedia('(pointer: coarse)');
  const watch = matchMedia('(max-width: 380px) and (max-height: 520px)');
  let compactSuspended = false;
  let compactRecheckTimer = 0;
  const reduced = () => ROOT.dataset.reduceMotion === 'true' || systemMotion.matches;
  const PALETTES = { mineral: '青灰', ice: '冰蓝', sand: '暖砂', sage: '苔绿', iris: '雾紫', rose: '烟粉' };
  const ICONS = { frost: '磨砂', standard: '彩色', clear: '透明' };
  const PERFORMANCE = { windowGlass: true, overlayMode: 'tinted', droplet: true, motion: true, shadows: true };
  const PERF_ROWS = [
    ['windowGlass', '窗口与常驻栏模糊', '关闭常驻界面的实时折射透镜，改用轻量实时模糊以保证流畅与实时透过。'],
    ['overlayMode', '临时浮层效果', '菜单、下拉框、通知与对话框的渲染方式。'],
    ['droplet', '选中指示器折射', '关闭水滴的边缘实时折射与拖拽速度形变。'],
    ['motion', '界面过渡动效', '跳过视图切换、浮层退场与装饰过渡动效。'],
    ['shadows', '多层阴影与失焦滤镜', '简化大半径的多层阴影。'],
  ];
  const desktopLabels = {
    '主题配色': 'Color palette', '入口图标样式': 'Entry icon style', '显示效果': 'Visual effects',
    '冰蓝': 'Ice Blue', '青灰': 'Mineral', '暖砂': 'Warm Sand', '苔绿': 'Moss Green', '雾紫': 'Mist Purple', '烟粉': 'Dusty Pink',
    '磨砂': 'Frosted', '彩色': 'Color', '透明': 'Clear', '性能优先': 'Performance mode', '细项设置': 'Customize',
    '开启后统一削弱实时模糊与过渡开销，优先保障流畅度。': 'Reduce live blur and transition cost for a smoother interface.',
    '性能优先设置': 'Performance settings', '当前「性能优先」尚未开启；以下选项将在开启时生效。': 'Performance mode is off. These options apply when enabled.',
    '选择开启「性能优先」时要削弱的视觉效果：': 'Choose which visual effects to reduce:',
    '窗口与常驻栏模糊': 'Window and persistent bar blur', '临时浮层效果': 'Overlay effects', '着色表面（流畅）': 'Tinted surfaces', '保留实时模糊': 'Keep live blur',
    '选中指示器折射': 'Selection indicator refraction', '界面过渡动效': 'Interface transitions', '多层阴影与失焦滤镜': 'Layered shadows', '完成': 'Done',
    '关闭常驻界面的实时折射透镜，改用轻量实时模糊以保证流畅与实时透过。': 'Replace live refraction lenses on persistent surfaces with lightweight real-time blur.',
    '菜单、下拉框、通知与对话框的渲染方式。': 'Rendering for menus, dropdowns, notifications, and dialogs.',
    '关闭水滴的边缘实时折射与拖拽速度形变。': 'Disable droplet edge refraction and drag deformation.',
    '跳过视图切换、浮层退场与装饰过渡动效。': 'Skip view changes, overlay exits, and decorative transitions.',
    '简化大半径的多层阴影。': 'Simplify large, layered shadows.',
  };
  const t = s => {
    const translated = window.I18N?.t(s);
    return translated && translated !== s ? translated : (ROOT.lang === 'en' && desktopLabels[s]) || s;
  };
  let scope = null;
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const $ = (sel, root = document) => root.querySelector(sel);

  function isDark() {
    if (ROOT.classList.contains('dark')) return true;
    if (ROOT.classList.contains('light')) return false;
    const scheme = ROOT.getAttribute('data-blora-color-scheme');
    if (scheme === 'dark') return true;
    if (scheme === 'light') return false;
    // Pages without ThemeManager still follow changes to the operating system.
    if (window.themeManager) return window.themeManager.resolvedTheme === 'dark';
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function syncTheme() {
    const scheme = isDark() ? 'dark' : 'light';
    if (ROOT.dataset.theme !== scheme) ROOT.dataset.theme = scheme;
    if (ROOT.getAttribute('data-blora-color-scheme') !== scheme) {
      ROOT.setAttribute('data-blora-color-scheme', scheme);
    }
  }

  /* ---------- Wallpaper: copied from liquid.js ---------- */
  const paint = v => `style="fill:var(${v})"`;
  const WALLPAPER = `<svg viewBox="0 0 1800 1200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="1800" height="1200" ${paint('--wp-bg')}/>
    <path d="M-180-100H1120C997 91 844 230 613 332L-180 686Z" ${paint('--wp-1')}/>
    <path d="M-160 1200V884L514 545C835 384 1021 191 1120-100H1287C1207 255 1008 475 666 664L-160 1121Z" ${paint('--wp-2')}/>
    <path d="M-160 1200V1121L666 664C998 480 1203 260 1287-100H1370C1310 272 1112 537 765 743L-20 1200Z" ${paint('--wp-3')}/>
    <path d="M-160 1200H-20L765 743C1061 567 1246 347 1332 68C1283 398 1080 666 790 850L237 1200Z" ${paint('--wp-4')}/>
    <path d="M237 1200 790 850C983 727 1138 566 1236 374C1170 601 1012 792 817 926L419 1200Z" ${paint('--wp-5')}/>
    <path d="M1800 1200H885C1027 1098 1168 992 1311 909C1477 813 1644 774 1800 779Z" ${paint('--wp-6')}/>
  </svg>`;

  /* Theme wallpaper follows the UI palette. Original product artwork is a
   * separate wallpaper mode and never changes the UI palette. */
  const PRODUCT_WALLS = {
    mineral: ['c5b10ba57cdd-wallpaper', '5b4706a8a2f2-wallpaper-dark'],
    ice: ['58170f443f90-ice-wallpaper', '01a5888505fe-ice-wallpaper-dark'],
    sand: ['01c847f8d686-sand', '676e966140f9-sand-dark'],
    sage: ['bb8350728fcc-sage', '60dab627c474-sage-dark'],
    iris: ['8186c09057b9-iris', '19d759680e38-iris-dark'],
    rose: ['1923fad5f421-rose', 'df53c84f18aa-rose-dark'],
  };
  const APPEAR_KEY = 'crewrouter-liquid-appearance';
  // Every supported palette has matching original artwork. Unknown values use
  // the archive default so legacy or malformed storage cannot break product mode.
  const defaultProduct = palette => Object.prototype.hasOwnProperty.call(PRODUCT_WALLS, palette) ? palette : 'mineral';
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const filePage = location.protocol === 'file:';
  const appearance = loadAppearance();
  // Custom-property url() tokens are resolved against the stylesheet consuming
  // var(--product-wallpaper), so file:// pages need an absolute file URL here.
  const assets = filePage ? new URL('theme-assets/wallpapers/', document.baseURI).href : '/assets/wallpapers/';
  const LENS_DATA = ['data-palette', 'data-icon-mode', 'data-reduce-motion', 'data-translucency', 'data-liquid-performance', 'data-liquid-perf-panels', 'data-liquid-perf-overlays', 'data-liquid-perf-droplet', 'data-liquid-perf-motion', 'data-liquid-perf-shadows'];
  const LENS_STYLE = ['--lg-wall-image', '--product-wallpaper'];

  function normalizeAppearance(input) {
    const saved = input && typeof input === 'object' ? input : {};
    const custom = safeWallUrl(saved.custom);
    const wallpaper = saved.wallpaper === 'product' || (saved.wallpaper === 'custom' && custom) ? saved.wallpaper : 'theme';
    const previous = saved.performance || {};
    const legacyOff = saved.reduceEffects === true || saved.glassIntensity === 0 || saved.glassIntensity === '0';
    return {
      wallpaper, custom,
      product: own(PRODUCT_WALLS, saved.product) ? saved.product : null,
      // Crimson was a pre-archive extra. Fold it into the nearest archive
      // palette and keep only the six palettes defined by the design contract.
      palette: saved.palette === 'crimson' ? 'rose' : own(PALETTES, saved.palette) ? saved.palette : 'mineral',
      icons: own(ICONS, saved.icons) ? saved.icons : 'frost',
      // The old motion toggle is now a sub-option, not an independent override.
      performanceMode: saved.performanceMode === true || (saved.v !== 3 && (legacyOff || saved.reduceMotion === true)),
      performance: {
        windowGlass: typeof previous.windowGlass === 'boolean' ? previous.windowGlass : (previous.panels ?? PERFORMANCE.windowGlass) === true,
        overlayMode: previous.overlayMode === 'live' || previous.overlays === false ? 'live' : 'tinted',
        droplet: typeof previous.droplet === 'boolean' ? previous.droplet : PERFORMANCE.droplet,
        motion: typeof previous.motion === 'boolean' ? previous.motion : PERFORMANCE.motion,
        shadows: typeof previous.shadows === 'boolean' ? previous.shadows : PERFORMANCE.shadows,
      },
    };
  }
  function loadAppearance() {
    try { return normalizeAppearance(JSON.parse(localStorage.getItem(APPEAR_KEY) || '{}')); }
    catch { return normalizeAppearance(null); }
  }
  function saveAppearance() {
    try { localStorage.setItem(APPEAR_KEY, JSON.stringify({ v: 3, ...appearance })); } catch { /* quota */ }
  }
  function safeWallUrl(s) {
    if (filePage || typeof s !== 'string') return '';
    const v = s.trim();
    if (v.length > 2_500_000 || /[\x00-\x1f\x7f]/.test(v)) return '';
    if (/^https?:\/\//i.test(v) || /^data:image\//i.test(v) || /^blob:/i.test(v) || v.startsWith('/assets/wallpapers/')) return v;
    return '';
  }
  const cssUrl = src => `url("${src.replace(/["\\]/g, '\\$&')}")`;
  const productUrl = (id = appearance.product || defaultProduct(appearance.palette)) => `${assets}${PRODUCT_WALLS[id][isDark() ? 1 : 0]}.svg`;
  const palettePreviews = new Map();
  let previewMaterial = '';
  function palettePreview(palette) {
    const key = `${palette}/${isDark()}`;
    if (palettePreviews.has(key)) return palettePreviews.get(key);
    const svg = WALLPAPER.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200" ');
    // Reuse the actual wallpaper geometry and palette tokens in an isolated
    // SVG document. Do not load the unrelated original artwork as a preview.
    const tokens = new Set(['--hue', '--chroma', ...WALL_COLORS]);
    previewMaterial ||= sheets.flatMap(sheet => {
      try {
        return [...sheet.sheet.cssRules].flatMap(rule => {
          if (!rule.selectorText?.startsWith(':root') || !rule.style) return [];
          const declarations = [...rule.style].filter(prop => tokens.has(prop)).map(prop => `${prop}:${rule.style.getPropertyValue(prop)};`);
          return declarations.length ? [`${rule.selectorText}{${declarations.join('')}}`] : [];
        });
      } catch { return []; }
    }).join('\n');
    if (!previewMaterial) return '';
    const preview = svg.replace('aria-hidden="true">', `aria-hidden="true" data-palette="${palette}" data-theme="${isDark() ? 'dark' : 'light'}"><style>${previewMaterial.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</style>`);
    const url = cssUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(preview)}`);
    palettePreviews.set(key, url);
    return url;
  }
  const perf = key => appearance.performanceMode && (key === 'overlays' ? appearance.performance.overlayMode === 'tinted' : appearance.performance[key === 'panels' ? 'windowGlass' : key]);
  function applyEffectsState() {
    const data = {
      'data-palette': appearance.palette,
      'data-icon-mode': `liquid-${appearance.icons}`,
      'data-reduce-motion': String(perf('motion') || systemMotion.matches),
      'data-translucency': transparency.matches ? 'off' : 'on',
      'data-liquid-performance': String(appearance.performanceMode),
      ...Object.fromEntries(['panels', 'overlays', 'droplet', 'motion', 'shadows'].map(key => [`data-liquid-perf-${key}`, String(perf(key))])),
    };
    for (const [key, val] of Object.entries(data)) if (ROOT.getAttribute(key) !== val) ROOT.setAttribute(key, val);
  }
  function applyWallpaper() {
    const host = $('#lg-wallpaper');
    const mode = appearance.wallpaper === 'custom' && appearance.custom
      ? 'custom'
      : appearance.wallpaper === 'product' ? 'product' : 'theme';
    ROOT.dataset.wallpaper = mode;
    if (mode === 'product') ROOT.dataset.wallProduct = appearance.product || defaultProduct(appearance.palette);
    else delete ROOT.dataset.wallProduct;
    if (mode === 'product' || mode === 'custom') {
      const src = mode === 'product' ? productUrl() : appearance.custom;
      const css = cssUrl(filePage && src.startsWith('/assets/wallpapers/') ? `${assets}${src.split('/').pop()}` : src);
      ROOT.style.setProperty('--lg-wall-image', css);
      ROOT.style.setProperty('--product-wallpaper', css);
    } else {
      ROOT.style.removeProperty('--lg-wall-image');
      ROOT.style.removeProperty('--product-wallpaper');
    }
    if (host) host.dataset.mode = mode;
    applyEffectsState();
    if (compactSuspended) {
      clearWallpaperRaster();
      syncPickers();
      syncPerformanceControls();
      return;
    }
    if (mode !== 'theme' || (!LENS && !perf('panels')) || transparency.matches) clearWallpaperRaster();
    else scheduleWallpaperRaster();
    syncPickers();
    syncPerformanceControls();
  }
  function refreshAppearance() {
    if (!scope) return;
    applyWallpaper();
    if (compactSuspended) return;
    if (lensesDisabled()) clearLenses();
    else invalidateLenses();
    scheduleScan();
  }
  function setAppearance(patch) {
    const next = normalizeAppearance({ ...appearance, ...patch, v: 3, performance: { ...appearance.performance, ...patch.performance } });
    if (patch.wallpaper === 'product' && !next.product) next.product = defaultProduct(next.palette);
    if (patch.wallpaper === 'custom' && !next.custom) next.wallpaper = 'custom'; // allow choosing a file before one is saved
    if (JSON.stringify(next) === JSON.stringify(appearance)) return;
    const shouldRefresh = next.performanceMode !== appearance.performanceMode || JSON.stringify(next.performance) !== JSON.stringify(appearance.performance);
    Object.assign(appearance, next);
    saveAppearance();
    if (!scope) return;
    if (shouldRefresh) refreshAppearance();
    else applyWallpaper();
  }

  /* ---------- Glass surface discovery (CrewRouter markup) ---------- */
  const PAGE_PANELS = [
    '.lg-page.active > :is(.content-section, .page-glass-panel, .settings-overview, .session-panel, .suites-overview, .suites-detail, [data-liquid-surface="panel"])',
    '.lg-page.active :is(.sc-content, .sc-editor-canvas, .sc-editor-panel)[data-liquid-surface="panel"]',
    '.lg-page.active :is([data-liquid-surface="empty"], .model-library-empty)',
    '.lg-page.active.blora-agent-page :is(.ba-history, .ba-main)',
    ':is(#myUpstreamPage, #myTeamModelsPage).active > .up-body .blora-table-wrap',
  ].join(', ');
  const TEAM_PANELS = ':is(#modelLibraryPage, #adminModelLibraryPage).active .model-library-grid > .model-library-team';
  const VIEWPORT_GATED = `${PAGE_PANELS}, ${TEAM_PANELS}, .lg-page.active .cr-health-pill`;
  const PERSISTENT_PANELS = `${PAGE_PANELS}, ${TEAM_PANELS}, .auth-card, .pi-card, .oc-card, .setup-card, .purchase-card, .usage-card, .lg-page.blora-agent-page :is(.ba-history, .ba-main), [data-liquid-panel]`;
  const LEGACY_MENUS = ':is(.provider-more-dropdown, .provider-row-dropdown, .expand-dropdown-menu, .library-more-dropdown-menu, .dropdown-menu.active, .dropdown-menu.show, .admin-action-dropdown.open > .dropdown-menu, [data-liquid-surface="menu"])';
  const MODEL_PICKER_PANELS = '.provider-model-picker-dialog[open], #keyModelsModal[open], #modelPickerModal[open], .model-picker-modal, .key-model-picker-dialog[open]';
  const NATIVE_POPOVER = '.lg-native-select-popup';
  const TARGET_GROUPS = [
    ['window', '.auth-card.login-card, .login-card, .plain-card'],
    ['dock', '.mobile-bottom-tabbar'],
    ['capsule', [
      '.blora-page .app-container > .sidebar',
      '.blora-page .settings-sidebar',
      '.blora-page .mobile-topbar',
      'blora-navbar.public-navbar > .blora-navbar',
      '.public-navbar .blora-navbar',
      '.up-toolbar-slot',
      '.ml-filter-shell',
      '.cr-health-pill',
      '#modelLibraryPage .ml-model-filter-bar',
      '#modelLibraryPage .model-library-sticky-bar',
      '#modelLibraryPage .ml-library-reorder-toolbar',
      '#apiKeysPage #apiKeysStickyBar',
      '.store-header',
      '#adminModelLibraryPage .ml-model-filter-bar',
      '#adminModelLibraryPage .model-library-sticky-bar',
      '#adminModelLibraryPage .ml-library-reorder-toolbar',
      '.pg-history-panel',
      '.pg-settings-panel',
      '.pg-composer-input',
      '.pg-input-row',
      '.pg-mobile-bar',
      '.data-nav',
      '.showcase-nav',
      '.topnav',
      '.launcher__header-tools',
      '.mobile-topbar-avatar, .mobile-back-btn, #notificationsButtonMobile, #themeToggleMobile',
      '#bloraAgentPage .chat-identity > span:not(.chat-avatar)',
      '#bloraAgentPage .chat-heading > button:not(.chat-identity)',
      '#bloraAgentPage #baComposer .chat-plus',
      '#bloraAgentPage #baComposer #baInput',
      '#bloraAgentPage #baHistoryBack',
      '#bloraAgentPage #baNew',
      '#bloraAgentPage #baHistorySearch .blora-search',
    ].join(', ')],
    ['menu', [
      LEGACY_MENUS,
      NATIVE_POPOVER,
      '#bloraAgentPage #baContextPanel:not([hidden])',
      '#bloraAgentPage #baBubbleMenu:not([hidden])',
      '#bloraAgentPage #baHistoryMenu:not([hidden])',
      '.blora-dropdown__menu',
      '.blora-select__popup',
      '.library-key-bubble-menu',
      '#libraryKeyBubbleMenu',
      '.provider-tag-assign-dropdown',
      '.api-key-tag-assign-dropdown',
      '.api-key-tags-overflow-popover',
      '.api-key-route-queue-tip',
      '.blora-timepicker__panel',
      '#pgContextMenu',
      '.pg-context-menu',
      '#adminModelLibraryPage .aml-team-panel',
      '.blora-datepicker__panel[data-open]',
      '.blora-popover[data-open] .blora-popover__panel',
      '.blora-popover__panel',
    ].join(', ')],
    ['panel', [
      PAGE_PANELS,
      ':is(#modelLibraryPage, #adminModelLibraryPage) .model-library-grid > .model-library-team',
      '.lg-performance-layer[open] > .lg-performance-panel',
      '.cr-custom-dialog',
      MODEL_PICKER_PANELS,
      'blora-dialog.lg-scope[open]',
      'blora-dialog[open]',
      '.trace-report-dialog',
      '#scriptAiModelPickerOverlay > [role="dialog"]',
      '#bloraAgentPage .ba-body.ba-rp-drawer #baRightPanel:not([hidden])',
      '.script-ai-model-picker',
      '.cr-pn-card.is-active',
      '.auth-card',
      '.pi-card',
      '.oc-card',
      '.setup-card',
      '.purchase-card',
      '.store-modal',
      '.usage-card',
      '.admin-library-manager-panel',
      '.lg-page.blora-agent-page .ba-history',
      'blora-drawer.mobile-sidebar-drawer[open]',
      'blora-drawer.lg-scope[open]',
      'blora-command[open]',
      'blora-dialog.pg-history-modal[open]',
      '#pgHistoryModal[open]',
      '[data-liquid-panel]',
    ].join(', ')],
    ['toast', [
      '.blora-tooltip__bubble',
      '.app-toast',
      '.cr-pn-bubble',
      '#modelLibraryTaskBar :is(.trace-task, .session-task-bar)',
      '.sc-fab',
      '.sc-select-bar',
    ].join(', ')],
  ];
  let serial = 0;
  const lenses = new Map();
  const boxOwners = new Map();
  const targetGroups = TARGET_GROUPS.map(([profile, selector]) => [profile, selector, document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT)]);
  const viewportWalker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  const adoptedHosts = new Set();
  const managedLensVars = new WeakMap();
  const shadowDefs = new Map();
  let defs = null;
  let resizeObserver = null;

  function isShadowRoot(root) {
    return !!(root && typeof ShadowRoot === 'function' && root instanceof ShadowRoot);
  }
  function ensureDefs(root) {
    // SVG url(#id) filters inside a ShadowRoot only resolve filters living
    // in that same ShadowRoot (Chromium scopes SVG fragment refs per tree).
    if (isShadowRoot(root)) {
      const existing = shadowDefs.get(root);
      if (existing && existing.isConnected) return existing;
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('data-lg-shadow-defs', '');
      svg.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none';
      root.append(svg);
      shadowDefs.set(root, svg);
      optics.registerDefsRoot?.(svg);
      return svg;
    }
    if (defs && defs.isConnected) return defs;
    defs = document.createElementNS(NS, 'svg');
    defs.setAttribute('width', '0');
    defs.setAttribute('height', '0');
    defs.setAttribute('aria-hidden', 'true');
    defs.id = 'lg-lens-defs';
    defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    document.body.append(defs);
    return defs;
  }

  // blora-dialog / drawer / command hosts fill the viewport; the glass is the inner panel.
  function lensBox(el) {
    if (el.matches && el.matches('blora-dialog, blora-drawer')) {
      return el.querySelector(':scope > .modal-content') || el.shadowRoot?.querySelector('[part="panel"]') || null;
    }
    if (el.matches && el.matches('blora-command')) {
      const inner = el.querySelector('.blora-command, .blora-cmdk')
        || (el.shadowRoot && el.shadowRoot.querySelector('.blora-command, .blora-cmdk, [part="panel"]'));
      return inner || null;
    }
    return el;
  }

  function lensesDisabled() {
    return compactSuspended || !scope || !LENS || transparency.matches;
  }
  function profileDisabled(el, profile) {
    if (lensesDisabled()) return true;
    // Watch UI uses an opaque black canvas without glass panels; skip both
    // SVG filter generation and ResizeObserver work in this compact layout.
    if (watch.matches && el.closest?.('#bloraAgentPage') && el.matches('.ba-history, .ba-main')) return true;
    if (profile === 'capsule' && el.matches(':is(.model-library-sticky-bar, #apiKeysStickyBar, .admin-filter-bar, .ml-filter-shell:not(.is-sticky), .cr-health-pill)') && el.parentElement?.closest(PAGE_PANELS)) return true;
    // 模型库供应商分组容器可高达数千像素、内部铺满不透明卡片：整块 SVG 位移折射滤镜的
    // 多通道光栅化开销极大，改用原生 blur 回退毛玻璃（--g-fallback-clear）保证滚动流畅。
    if (profile === 'panel' && el.matches(TEAM_PANELS)) return true;
    if ((profile === 'window' || profile === 'capsule' || profile === 'dock' || (profile === 'panel' && el.matches(PERSISTENT_PANELS))) && perf('panels')) return true;
    if ((profile === 'menu' || profile === 'toast' || (profile === 'panel' && !el.matches(PERSISTENT_PANELS))) && perf('overlays')) return true;
    if (profile === 'rim' && perf('droplet')) return true;
    if (!narrow.matches && !coarse.matches) return false;
    // Explicit glass sections get a lens on touch Chromium too, but only
    // while intersecting the viewport and never in reduced panel mode.
    if (profile === 'panel' && el.matches(`${PAGE_PANELS}, ${TEAM_PANELS}`)) return false;
    if (profile === 'menu' && (el.matches('.blora-select__popup, .blora-dropdown__menu, .lg-native-select-popup') || el.matches(LEGACY_MENUS))) return false;
    // Limit live refraction to small navigation surfaces on touch/narrow screens.
    return !el.closest('.mobile-topbar, .mobile-bottom-tabbar');
  }

  function isStickyFloating(el) {
    return el.classList.contains('is-sticky') || el.matches('.model-library-sticky-bar, #apiKeysStickyBar');
  }
  function effectiveProfile(el, profile) {
    if (profile === 'capsule' && isStickyFloating(el)) return 'sticky';
    return profile;
  }
  function surfaceKind(el, profile) {
    if (profile === 'window') return 'backdrop';
    if (profile === 'panel' && el.matches(PERSISTENT_PANELS)) return 'backdrop';
    if (profile === 'capsule' && !isStickyFloating(el) && !el.matches('.mobile-topbar, .mobile-bottom-tabbar, .mobile-topbar-avatar, .mobile-back-btn, #notificationsButtonMobile, #themeToggleMobile')) {
      return 'backdrop';
    }
    return 'overlay';
  }

  function unregister(el) {
    const lens = lenses.get(el);
    if (!lens) return;
    lenses.delete(el);
    lens.filter.remove();
    if (isShadowRoot(lens.defsRoot)) {
      const svg = shadowDefs.get(lens.defsRoot);
      if (svg && !svg.childElementCount) {
        svg.remove();
        shadowDefs.delete(lens.defsRoot);
        optics.unregisterDefsRoot?.(svg);
      }
    }
    for (const node of new Set([el, lens.box, lens.shadowHost])) {
      if (node && managedLensVars.get(node) === lens.url) {
        managedLensVars.delete(node);
        const value = node.style.getPropertyValue('--lens');
        if (value === lens.url || value === `url("#${lens.filter.id}")`) node.style.removeProperty('--lens');
      }
    }
    resizeObserver?.unobserve(lens.box);
    boxOwners.delete(lens.box);
  }
  function clearLenses() {
    scanQueue.clear();
    pendingScanRoots.clear();
    for (const el of lenses.keys()) unregister(el);
  }

  function updateLens(el, options = {}) {
    if (compactSuspended) return;
    const lens = lenses.get(el);
    if (!lens) return;
    const { box, profile, filter, url, shadowHost } = lens;
    if (!el.isConnected || !box.isConnected || profileDisabled(el, profile)) { unregister(el); return; }
    const skipVisibility = options === true || !!options?.skipVisibility;
    if (profile !== 'rim' && !skipVisibility && !isVisibleGlass(el)) { unregister(el); return; }
    const optW = options && typeof options === 'object' ? options.width : 0;
    const optH = options && typeof options === 'object' ? options.height : 0;
    const w = optW > 0 ? optW : box.offsetWidth;
    const h = optH > 0 ? optH : box.offsetHeight;
    if (!w || !h) return;
    const reuseRadius = options && typeof options === 'object' && options.reuseRadius === true;
    const radius = reuseRadius && lens.radius != null ? lens.radius : getComputedStyle(box).borderTopLeftRadius;
    lens.radius = radius;
    const r = Math.min(parseFloat(radius) * (radius.endsWith('%') ? Math.min(w, h) / 100 : 1) || 0, w / 2, h / 2);
    const surface = surfaceKind(el, profile);
    const activeProfile = effectiveProfile(el, profile);
    const key = [w, h, r, surface, activeProfile].join('|');
    // Stretch the last rim map while the control changes width, then rebuild
    // the stable-size map on transition end.
    if (profile === 'rim' && lens.key && (el.parentElement.closest('.ind-drag, .is-scrubbing') || box.getAnimations().some(a => a.transitionProperty === 'width' || a.transitionProperty === 'height'))) {
      lens.stretched = true;
      filter.setAttribute('width', w); filter.setAttribute('height', h);
      const img = filter.querySelector('feImage');
      img?.setAttribute('width', w); img?.setAttribute('height', h);
      return;
    }
    if (lens.key === key && !lens.stretched) return;
    const params = optics.lensParams(activeProfile, w, h, r, { surface });
    if (!params) { unregister(el); return; }
    const map = optics.displacementMap(w, h, { ...params, r: Math.round(params.r) });
    if (!map) { unregister(el); return; }
    lens.key = key; lens.stretched = false;
    filter.setAttribute('width', w); filter.setAttribute('height', h);
    optics.patchFilter(filter, optics.filterMarkup(map, w, h, params));
    for (const node of new Set([el, box, shadowHost])) {
      if (!node) continue;
      node.style.setProperty('--lens', url);
      managedLensVars.set(node, url);
    }
  }

  function isVisibleGlass(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.matches('.blora-select__popup') && !el.hasAttribute('data-open')) return false;
    if (el.matches('.blora-dropdown__menu')) {
      const dropdown = el.closest('.blora-dropdown, blora-dropdown');
      if (dropdown && !dropdown.matches('[data-open], [open]') && !dropdown.closest('blora-dropdown[open], blora-dropdown[data-open]')) return false;
    }
    if (el.matches('.blora-tooltip__bubble')) {
      const tip = el.closest('.blora-tooltip, blora-tooltip');
      if (tip && !tip.matches(':hover, :focus-within, [data-open]')) return false;
    }
    if (el.matches && el.matches('blora-dialog, blora-drawer, blora-command')) {
      let popoverOpen = false;
      try { popoverOpen = el.matches(':popover-open'); } catch { /* old engine */ }
      if (!el.hasAttribute('open') && !popoverOpen) return false;
    }
    if (!el.offsetWidth || !el.offsetHeight) return false;
    if (el.matches(LEGACY_MENUS) && getComputedStyle(el).opacity === '0') return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
    return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  }

  function register(el, profile) {
    if (compactSuspended || !el || lenses.has(el) || profileDisabled(el, profile)) return;
    if (profile !== 'rim' && !isVisibleGlass(el)) return;
    if (el.matches?.('blora-dialog, blora-drawer')) neutralizeDialogMask(el);
    if (pageViewport && observedPagePanels.has(el) && !visiblePagePanels.has(el)) return;
    const box = lensBox(el);
    if (!box) return;
    const defsRoot = box.getRootNode();
    const filter = optics.createFilter(ensureDefs(defsRoot), `liquid-lens-${++serial}`);
    const url = `url(#${filter.id})`;
    const shadowHost = isShadowRoot(defsRoot) ? defsRoot.host : el.getRootNode()?.host;
    lenses.set(el, { filter, profile, key: '', box, url, shadowHost, defsRoot });
    boxOwners.set(box, el);
    resizeObserver.observe(box);
    try { updateLens(el, { skipVisibility: true }); } catch (err) { unregister(el); throw err; }
  }

  const scanQueue = new Map();
  let scanning = false;
  function registerQueued(el, profile) {
    if (compactSuspended) return;
    try { register(el, profile); } catch { /* The CSS fallback remains available. */ }
  }
  function pumpScan() {
    if (compactSuspended) { scanQueue.clear(); scanning = false; return; }
    const start = performance.now();
    for (const [el, profile] of scanQueue) {
      scanQueue.delete(el);
      registerQueued(el, profile);
      if (performance.now() - start >= 24) break;
    }
    if (scanQueue.size) scope?.frame(pumpScan);
    else scanning = false;
  }
  function flushScan(roots = null) {
    if (!scope || compactSuspended) return;
    const list = roots instanceof Element ? [roots]
      : Array.isArray(roots) ? roots.filter(root => root instanceof Element && root.isConnected) : null;
    if (list && list.length) {
      scanLenses(list);
      for (const [el, profile] of scanQueue) { scanQueue.delete(el); registerQueued(el, profile); }
      scanDroplets(list);
      updateIndicators(list);
      return;
    }
    scanLenses();
    for (const [el, profile] of scanQueue) { scanQueue.delete(el); registerQueued(el, profile); }
    scanDroplets();
    updateIndicators();
  }
  function shadowPopups() {
    const out = [];
    $$('blora-select, blora-dropdown, blora-timepicker, blora-datepicker, blora-popover, blora-tooltip').forEach(host => {
      const root = host.shadowRoot;
      if (!root) return;
      const popup = root.querySelector('.blora-select__popup, .blora-dropdown__menu, .blora-timepicker__panel, .blora-datepicker__panel, .blora-popover__panel, .blora-tooltip__bubble, [part="popup"], [part="panel"]');
      if (popup && (!host.matches('blora-select') || popup.hasAttribute('data-open'))) out.push([popup, host.matches('blora-tooltip') ? 'toast' : 'menu']);
    });
    return out;
  }

  function pageWantsGlass() {
    return !!(document.querySelector('.page.active.lg-page, .lg-page, body.lg-scope') || document.body?.classList.contains('lg-scope'));
  }
  function neutralizeDialogMask(host) {
    const mask = host?.shadowRoot?.querySelector('.blora-dialog__mask, .blora-drawer__mask');
    if (!mask) return;
    mask.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
    mask.style.setProperty('backdrop-filter', 'none', 'important');
  }
  // JS 动态 createElement('blora-dialog') 不会带 lg-scope，透镜和面板皮肤都对不上。
  function adoptGlassHosts() {
    if (!pageWantsGlass()) return;
    for (const host of adoptedHosts) if (!host.isConnected) adoptedHosts.delete(host);
    $$('blora-dialog:not(.lg-scope), blora-drawer:not(.lg-scope), blora-command:not(.lg-scope)').forEach(el => {
      el.classList.add('lg-scope'); adoptedHosts.add(el);
    });
  }

  let pageViewport = null;
  const observedPagePanels = new Set();
  const visiblePagePanels = new Set();
  function inViewportWithMargin(el, margin = 160) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    return r.bottom >= -margin && r.top <= innerHeight + margin && r.right >= -margin && r.left <= innerWidth + margin;
  }
  function collectMatches(selector, walker) {
    // 原生 querySelectorAll 一次性匹配整树，远快于 JS TreeWalker 逐节点 matches()。
    return [...document.querySelectorAll(selector)];
  }

  function scanLenses(roots = null) {
    if (compactSuspended) return;
    let scoped = Array.isArray(roots) ? roots.filter(root => root?.isConnected) : null;
    // A container root can include the panel itself plus descendants; scanning
    // only that subtree is sufficient. The exception is a detached/body-level
    // host that needs global glass-host adoption and shadow popup discovery.
    if (scoped?.length) {
      scoped = scoped.filter(root => root !== document.body && root !== document.documentElement);
    }
    if (!scoped || !scoped.length) adoptGlassHosts();
    const query = selector => {
      if (!scoped) return $$(selector);
      const found = new Set();
      for (const root of scoped) {
        if (root.matches?.(selector)) found.add(root);
        for (const el of root.querySelectorAll(selector)) found.add(el);
      }
      return [...found];
    };
    if (pageViewport) {
      const panels = ROOT.dataset.translucency === 'off' ? new Set() : new Set(scoped ? query(VIEWPORT_GATED) : collectMatches(VIEWPORT_GATED, viewportWalker));
      for (const el of observedPagePanels) {
        if (!scoped && !panels.has(el) || scoped && !el.isConnected) {
          pageViewport.unobserve(el);
          observedPagePanels.delete(el);
          visiblePagePanels.delete(el);
          el.removeAttribute('data-liquid-offscreen');
          unregister(el);
        }
      }
      for (const el of panels) {
        if (!observedPagePanels.has(el)) {
          observedPagePanels.add(el);
          if (inViewportWithMargin(el)) {
            visiblePagePanels.add(el);
            el.removeAttribute('data-liquid-offscreen');
          } else {
            el.setAttribute('data-liquid-offscreen', 'true');
          }
          pageViewport.observe(el);
        }
      }
    }
    if (!scoped) {
      for (const [el, lens] of lenses) {
        if (!el.isConnected || !lens.box.isConnected || profileDisabled(el, lens.profile) ||
            (lens.profile !== 'rim' && (!isVisibleGlass(el) || (el.matches('.cr-pn-card') && !el.matches('.is-active'))))) {
          unregister(el);
        } else if (lens.profile === 'capsule') {
          const expectedTail = `|${surfaceKind(el, lens.profile)}|${effectiveProfile(el, lens.profile)}`;
          if (lens.key && !lens.key.endsWith(expectedTail)) updateLens(el);
        }
      }
    } else {
      // Scoped rescans only touch the new subtree; still release lenses whose host was detached.
      for (const [el] of lenses) if (!el.isConnected) unregister(el);
    }
    if (lensesDisabled()) return;
    const queue = (el, profile) => {
      if (pageViewport && observedPagePanels.has(el) && !visiblePagePanels.has(el)) return;
      if (!lenses.has(el) && !scanQueue.has(el) && !profileDisabled(el, profile) && isVisibleGlass(el)) scanQueue.set(el, profile);
    };
    for (const [profile, selector, walker] of targetGroups) {
      (scoped ? query(selector) : collectMatches(selector, walker)).forEach(el => queue(el, profile));
    }
    if (scoped) {
      const hosts = new Set();
      for (const root of scoped) {
        if (root.matches?.('blora-select, blora-dropdown, blora-timepicker, blora-datepicker, blora-popover, blora-tooltip')) hosts.add(root);
        root.querySelectorAll('blora-select, blora-dropdown, blora-timepicker, blora-datepicker, blora-popover, blora-tooltip').forEach(host => hosts.add(host));
      }
      for (const host of hosts) {
        const root = host.shadowRoot;
        const popup = root?.querySelector('.blora-select__popup, .blora-dropdown__menu, .blora-timepicker__panel, .blora-datepicker__panel, .blora-popover__panel, .blora-tooltip__bubble, [part="popup"], [part="panel"]');
        if (popup && (!host.matches('blora-select') || popup.hasAttribute('data-open'))) queue(popup, host.matches('blora-tooltip') ? 'toast' : 'menu');
      }
    } else {
      shadowPopups().forEach(([el, profile]) => queue(el, profile));
    }
    if (!scanning && scanQueue.size) { scanning = true; pumpScan(); }
  }

  const lensRefresh = new Set();
  let lensRefreshPending = false;
  function invalidateLenses() {
    if (compactSuspended) return;
    for (const [el, lens] of lenses) {
      if (profileDisabled(el, lens.profile)) unregister(el);
      else lensRefresh.add(el);
    }
    if (!lensRefresh.size || lensRefreshPending) return;
    lensRefreshPending = true;
    const refresh = () => {
      const start = performance.now();
      for (const el of lensRefresh) {
        lensRefresh.delete(el);
        updateLens(el);
        if (performance.now() - start >= 8) break;
      }
      if (lensRefresh.size) scope?.frame(refresh);
      else lensRefreshPending = false;
    };
    scope.frame(refresh);
  }

  /* ---------- Selection indicators: copied from scaffold.js + liquid.js ---------- */
  const IND_ITEM = ':scope > :not(.indicator, .ind-rim, .view-tab-add, .blora-sidebar-nav__group-label, .blora-tabs__indicator, :disabled, [aria-disabled="true"])';
  const IND_STYLES = ['--ind-x', '--ind-y', '--ind-w', '--ind-h', '--ind-o', '--ind-along', '--ind-across'];
  const IND_SEL = ':scope > [aria-current="page"], :scope > [data-active], :scope > [aria-pressed="true"], :scope > [aria-selected="true"], :scope > .selected, :scope > .active';
  const indGeo = new WeakMap();
  const readyBoxes = new Map();
  let indicatorResize = null;

  function syncRim(box, item) {
    const isMobileBar = box.matches('.mobile-bottom-tabbar__list');
    const hasSelection = isMobileBar || indGeo.get(box)?.o === '1' || !!box.querySelector(IND_SEL)?.offsetWidth;
    const disabled = !box.offsetWidth || !box.offsetHeight || !hasSelection || profileDisabled(box, 'rim');
    const rim = item.rim;
    if (disabled) {
      if (rim) { unregister(rim); rim.remove(); item.rim = null; }
      return;
    }
    if (!rim?.isConnected) {
      item.rim = document.createElement('span');
      item.rim.className = 'ind-rim';
      item.rim.setAttribute('aria-hidden', 'true');
      box.append(item.rim);
    }
    if (!lenses.has(item.rim)) registerQueued(item.rim, 'rim');
  }

  function updateIndicator(box) {
    if (compactSuspended || !box || !box.isConnected || box.classList.contains('ind-drag')) return;
    if (readyBoxes.has(box) && !box.querySelector(':scope > .indicator')) { scheduleScan(); return; }
    const sel = box.querySelector(IND_SEL);
    const prev = indGeo.get(box);
    if (!sel || !sel.offsetWidth) {
      if (!prev || prev.o !== '0') {
        indGeo.set(box, { x: '', y: '', w: '', h: '', o: '0' });
        box.style.setProperty('--ind-o', '0');
        const item = readyBoxes.get(box);
        if (item) syncRim(box, item);
      }
      return;
    }
    const x = sel.offsetLeft + 'px';
    const y = sel.offsetTop + 'px';
    const w = sel.offsetWidth + 'px';
    const h = sel.offsetHeight + 'px';
    if (!prev || prev.sel !== sel || prev.x !== x || prev.y !== y || prev.w !== w || prev.h !== h || prev.o !== '1') {
      indGeo.set(box, { x, y, w, h, o: '1', sel });
      box.style.setProperty('--ind-x', x);
      box.style.setProperty('--ind-y', y);
      box.style.setProperty('--ind-w', w);
      box.style.setProperty('--ind-h', h);
      box.style.setProperty('--ind-o', '1');
      const item = readyBoxes.get(box);
      if (item && prev?.o !== '1') syncRim(box, item);
      const dx = parseFloat(x) - parseFloat(prev?.x), dy = parseFloat(y) - parseFloat(prev?.y);
      if (item && prev?.sel && sel !== prev.sel && !reduced() && !perf('droplet') && (Math.abs(dx) >= 1 || Math.abs(dy) >= 1)) {
        box.classList.remove('ind-moving-x', 'ind-moving-y');
        box.classList.add(Math.abs(dx) >= Math.abs(dy) ? 'ind-moving-x' : 'ind-moving-y');
        const epoch = ++item.motion;
        scope.later(() => { if (item.motion === epoch) box.classList.remove('ind-moving-x', 'ind-moving-y'); }, 210);
      }
    }
    if (!box.hasAttribute('data-ind-ready')) scope?.frame(() => { if (readyBoxes.has(box)) box.setAttribute('data-ind-ready', ''); });
  }
  function updateIndicators(roots = null) {
    const scoped = roots instanceof Element ? [roots]
      : Array.isArray(roots) ? roots.filter(root => root?.isConnected) : null;
    if (!scoped) {
      for (const box of readyBoxes.keys()) {
        if (!box.matches('.mobile-bottom-tabbar__list')) updateIndicator(box);
      }
      return;
    }
    const pending = new Set();
    if (scoped.length === 1) {
      const root = scoped[0];
      for (const box of readyBoxes.keys()) {
        if (box === root || root.contains(box)) pending.add(box);
      }
    } else {
      for (const box of readyBoxes.keys()) {
        if (scoped.some(root => root === box || root.contains(box))) pending.add(box);
      }
    }
    for (const box of pending) {
      if (!box.matches('.mobile-bottom-tabbar__list')) updateIndicator(box);
    }
  }

  function disposeBox(box, item) {
    if (item.rim) { unregister(item.rim); item.rim.remove(); }
    item.observer?.disconnect();
    indicatorResize?.unobserve(box);
    if (item.indCreated) item.indCreated.remove();
    if (item.indPromoted) {
      item.indPromoted.style.display = item.vendorDisplay || '';
      item.indPromoted.removeAttribute('data-lg-vendor-indicator');
    }
    if (!item.hadIndicator) box.removeAttribute('data-indicator');
    if (!item.hadReady) box.removeAttribute('data-ind-ready');
    if (!item.hadVertical) box.classList.remove('sidebar-list');
    box.classList.remove('ind-moving-x', 'ind-moving-y', 'ind-drag');
    if (item.styles) for (const [name, value] of item.styles) {
      if (value) box.style.setProperty(name, value); else box.style.removeProperty(name);
    }
    indGeo.delete(box);
    readyBoxes.delete(box);
  }

  function mountBox(box, vertical, mobile = false) {
    if (compactSuspended || !scope || !box?.offsetWidth || !box.offsetHeight) return;
    let item = readyBoxes.get(box);
    if (item?.indCreated?.parentElement !== box && item?.indCreated) { disposeBox(box, item); item = null; }
    if (!item) {
      item = { hadIndicator: box.hasAttribute('data-indicator'), hadReady: box.hasAttribute('data-ind-ready'), hadVertical: box.classList.contains('sidebar-list'), motion: 0 };
      readyBoxes.set(box, item);
      if (!mobile) {
        item.styles = IND_STYLES.map(name => [name, box.style.getPropertyValue(name)]);
        box.setAttribute('data-indicator', '');
        if (vertical) box.classList.add('sidebar-list');
        if (!box.querySelector(':scope > .indicator')) {
          // The vendor indicator is positioned by the component's own inline
          // transform/width, which fights our droplet geometry. Keep it in the
          // tree for the component's a11y wiring but draw our own shape.
          const vendor = box.querySelector(':scope > .blora-segmented__indicator, :scope > .blora-tabs__indicator');
          if (vendor) {
            item.indPromoted = vendor;
            item.vendorDisplay = vendor.style.display;
            vendor.style.display = 'none';
            vendor.setAttribute('data-lg-vendor-indicator', '');
          }
          item.indCreated = document.createElement('span');
          item.indCreated.className = 'indicator';
          item.indCreated.setAttribute('aria-hidden', 'true');
          box.prepend(item.indCreated);
        }
        const attributeFilter = ['aria-current', 'aria-pressed', 'aria-selected', 'data-active'];
        // Stats tabs are native buttons: their selected state changes via .active.
        if (box.matches('.stats-tab-bar')) attributeFilter.push('class');
        item.observer = new MutationObserver(records => {
          if (records.some(({ attributeName, target }) => attributeName !== 'class' || target.parentElement === box)) {
            queueIndicator(box);
          }
        });
        item.observer.observe(box, { subtree: true, attributes: true, attributeFilter });
        indicatorResize.observe(box);
      }
    }
    if (!mobile) updateIndicator(box);
    syncRim(box, item);
  }

  function disposeAllBoxes() {
    for (const [box, item] of readyBoxes) disposeBox(box, item);
  }

  const pendingIndicatorBoxes = new Set();
  let indicatorFrame = 0;
  function queueIndicator(box) {
    if (compactSuspended || !box?.isConnected) return;
    pendingIndicatorBoxes.add(box);
    if (indicatorFrame || !scope) return;
    indicatorFrame = scope.frame(() => {
      indicatorFrame = 0;
      if (compactSuspended) { pendingIndicatorBoxes.clear(); return; }
      const boxes = [...pendingIndicatorBoxes];
      pendingIndicatorBoxes.clear();
      for (const item of boxes) if (item.isConnected) updateIndicator(item);
    });
  }

  function clearPendingIndicators() {
    pendingIndicatorBoxes.clear();
    if (indicatorFrame) cancelAnimationFrame(indicatorFrame);
    indicatorFrame = 0;
  }

  function scanDroplets(roots = null) {
    if (compactSuspended) return;
    const scoped = Array.isArray(roots) ? roots.filter(root => root?.isConnected) : null;
    const query = selector => {
      if (!scoped) return $$(selector);
      const found = new Set();
      for (const root of scoped) {
        if (root.matches?.(selector)) found.add(root);
        for (const el of root.querySelectorAll(selector)) found.add(el);
      }
      return [...found];
    };
    if (!scoped) {
      for (const [box, item] of readyBoxes) if (!box.isConnected || !box.offsetWidth) disposeBox(box, item);
    } else {
      for (const [box, item] of readyBoxes) {
        if (!box.isConnected) disposeBox(box, item);
        else if (scoped.some(root => root === box || root.contains(box)) && !box.offsetWidth) disposeBox(box, item);
      }
    }
    query('.business-sidebar-navigation .blora-sidebar-nav__group, .mobile-sidebar-drawer-content .blora-sidebar-nav__group').forEach(el => mountBox(el, true));
    query('.blora-segmented, .lg-wall-seg, .ml-filter-view-toggle, .stats-tab-bar, [data-liquid-droplet="horizontal"]').forEach(el => mountBox(el, false));
    query('.settings-nav-list, [data-liquid-droplet="vertical"]').forEach(el => mountBox(el, true));
    query('.blora-tabs > .blora-tabs__nav').forEach(el => mountBox(el, el.parentElement.dataset.orientation === 'vertical'));
    query('.mobile-bottom-tabbar__list').forEach(el => mountBox(el, false, true));
  }

  /* Dragging the droplet — copied from liquid.js */
  let drag = null, swallowClick = false, releasePointerMove = null;
  const geometry = el => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });

  const NAV_LINK = ':is(.business-sidebar-navigation, .mobile-sidebar-drawer-content) a.blora-sidebar-nav__link';
  function onPointerDown(e) {
    if (e.target && e.target.closest && e.target.closest('blora-select, blora-dropdown, blora-popover, blora-datepicker, blora-timepicker, [aria-haspopup], [data-popover-trigger], .blora-tabs__tab, .blora-segmented__item')) {
      scheduleScan(e.target.closest('blora-select, blora-dropdown, blora-popover, .blora-tabs, .blora-segmented') || e.target);
    }
    if (e.button !== 0 || e.isPrimary === false || !(e.target instanceof Element)) return;
    if ((reduced() || perf('droplet')) && !e.target.closest(NAV_LINK)) return;
    const box = e.target.closest('[data-indicator]');
    if (!box || e.target.closest('.view-tab-close, .view-tab-add')) return;
    const items = [...box.querySelectorAll(IND_ITEM)].filter(el => el.offsetWidth && getComputedStyle(el).display !== 'none');
    if (items.length < 2 || !items.some(el => el.contains(e.target))) return;
    // Safari and Chromium may start a native URL drag before pointermove.
    // Cancel only the native drag gesture, never the click/navigation action.
    drag = {
      box, items, id: e.pointerId, x0: e.clientX, y0: e.clientY,
      vertical: box.classList.contains('sidebar-list') || box.closest('blora-tabs[data-orientation="vertical"]'),
      active: false, v: 0,
    };
    if (!releasePointerMove) {
      // Only monitor pointer movement during an actual drag gesture. Keeping
      // this as a non-passive document listener would otherwise make every
      // mouse move participate in hit testing.
      document.addEventListener('pointermove', onPointerMove, { passive: false });
      releasePointerMove = () => document.removeEventListener('pointermove', onPointerMove);
    }
  }
  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const { box, items, vertical } = drag;
    if (!box.isConnected) { finishDrag(false); return; }
    if (!drag.active) {
      if (Math.abs(vertical ? e.clientY - drag.y0 : e.clientX - drag.x0) < 5) return;
      drag.active = true;
      drag.geo = items.map(geometry);
      drag.centres = drag.geo.map(g => vertical ? g.y + g.h / 2 : g.x + g.w / 2);
      box.classList.remove('ind-moving-x', 'ind-moving-y');
      box.classList.add('ind-drag');
      if (e.pointerType === 'mouse') { try { box.setPointerCapture(e.pointerId); } catch { /* Detached pointer. */ } }
      getSelection()?.removeAllRanges();
    }
    e.preventDefault();
    const r = box.getBoundingClientRect();
    const { geo, centres } = drag;
    const p = vertical ? e.clientY - r.top - box.clientTop : e.clientX - r.left - box.clientLeft;
    const c = Math.min(Math.max(p, centres[0]), centres[centres.length - 1]);
    let i = 0;
    while (i < centres.length - 2 && c > centres[i + 1]) i++;
    const f = (c - centres[i]) / (centres[i + 1] - centres[i] || 1), a = geo[i], b = geo[i + 1];
    const mix = k => a[k] + (b[k] - a[k]) * f, w = mix('w'), h = mix('h');
    box.style.setProperty('--ind-w', w + 'px');
    box.style.setProperty('--ind-h', h + 'px');
    box.style.setProperty('--ind-x', (vertical ? mix('x') : c - w / 2) + 'px');
    box.style.setProperty('--ind-y', (vertical ? c - h / 2 : mix('y')) + 'px');
    const now = performance.now();
    if (drag.t) drag.v = drag.v * .6 + (c - drag.c) / Math.max(8, now - drag.t) * .4;
    drag.c = c; drag.t = now;
    const k = reduced() || perf('droplet') ? 0 : Math.min(Math.abs(drag.v) * .1, .12);
    box.style.setProperty('--ind-along', 1 + k);
    box.style.setProperty('--ind-across', 1 - k * .5);
  }
  function endDrag(e) {
    if (drag && e.pointerId === drag.id) finishDrag(e.type !== 'pointercancel');
  }
  function finishDrag(commit) {
    if (!drag) return;
    const { box, items, active, centres, c, id } = drag;
    drag = null;
    releasePointerMove?.();
    releasePointerMove = null;
    if (box.hasPointerCapture?.(id)) box.releasePointerCapture(id);
    if (!active) return;
    box.classList.remove('ind-drag');
    box.style.removeProperty('--ind-along');
    box.style.removeProperty('--ind-across');
    indGeo.delete(box);
    if (!commit) { updateIndicator(box); updateLens(readyBoxes.get(box)?.rim); return; }
    let n = 0;
    centres.forEach((v, j) => { if (Math.abs(v - c) < Math.abs(centres[n] - c)) n = j; });
    const target = items[n];
    swallowClick = true;
    scope.later(() => {
      swallowClick = false;
      if (target.isConnected && !target.matches('.selected, [aria-pressed="true"], [aria-current="page"], [data-active], [aria-selected="true"], :disabled, [aria-disabled="true"]')) {
        (target.querySelector(':scope > .view-tab-button, :scope > .blora-tabs__tab') || target).click();
      }
      updateIndicator(box);
      updateLens(readyBoxes.get(box)?.rim);
    }, 0);
  }

  /* ---------- Wallpaper host ---------- */
  function clearWallpaperRaster() {
    wallpaperGeneration++;
    wallpaperKey = '';
    $('#lg-wallpaper .lg-wallpaper-raster')?.remove();
    const svg = $('#lg-wallpaper > svg');
    if (svg) svg.style.removeProperty('display');
  }
  function scheduleWallpaperRaster() {
    if (compactSuspended || !scope || wallpaperFrame || (!LENS && !perf('panels')) || consoleStillLoading()) return;
    wallpaperFrame = scope.frame(() => { wallpaperFrame = 0; void rasterizeWallpaper(); });
  }
  async function rasterizeWallpaper() {
    if (compactSuspended) return;
    const host = $('#lg-wallpaper[data-mode="theme"]');
    if (!host || ROOT.dataset.translucency === 'off') return;
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    const scale = Math.min(devicePixelRatio || 1, 2, 2560 / Math.max(w, h));
    const width = Math.round(w * scale), height = Math.round(h * scale);
    const style = getComputedStyle(host);
    const colors = WALL_COLORS.map(token => style.getPropertyValue(token).trim());
    if (colors.some(color => !color)) return;
    const key = [width, height, ...colors].join('|');
    if (key === wallpaperKey) return;
    wallpaperKey = key;
    const version = ++wallpaperGeneration;
    const signal = scope.signal;
    // Resolve colours in a standalone SVG so Chrome samples one static layer
    // cleanly in both full Liquid mode and real-time pass-through perf mode.
    // Never decode or sample a user's custom or original wallpaper here.
    let svg = WALLPAPER.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200" ');
    for (let i = 0; i < WALL_COLORS.length; i++) {
      // Custom properties may contain unresolved calc() expressions, which
      // the SVG can resolve as long as the palette tokens are present there.
      svg = svg.replaceAll(`var(${WALL_COLORS[i]})`, colors[i]);
    }
    svg = svg.replace(/<svg ([^>]+)>/, (_, attrs) => `<svg ${attrs} style="--hue:${style.getPropertyValue('--hue').trim()};--chroma:${style.getPropertyValue('--chroma').trim()}">`);
    try {
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      await img.decode();
      if (signal.aborted || wallpaperGeneration !== version || !host.isConnected) return;
      const canvas = host.querySelector('.lg-wallpaper-raster') || document.createElement('canvas');
      canvas.className = 'lg-wallpaper-raster'; canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      const fit = Math.max(width / 1800, height / 1200);
      ctx.drawImage(img, (width - 1800 * fit) / 2, (height - 1200 * fit) / 2, 1800 * fit, 1200 * fit);
      host.append(canvas);
      const inlineSvg = host.querySelector(':scope > svg');
      if (inlineSvg) inlineSvg.style.display = 'none';
    } catch { if (wallpaperGeneration === version) clearWallpaperRaster(); }
  }

  function mountWallpaper() {
    let host = $('#lg-wallpaper');
    if (!host) {
      host = document.createElement('div');
      host.id = 'lg-wallpaper';
      host.className = 'lg-wallpaper';
      host.setAttribute('aria-hidden', 'true');
      host.innerHTML = WALLPAPER;
      document.body.prepend(host);
    }
    applyWallpaper();
  }

  function pickerMarkup() {
    const thumbnails = (ids, source) => ids.map(id => {
      const label = escToast(t(PALETTES[id]));
      return `<button type="button" class="lg-wall-thumb" data-${source}="${id}" aria-pressed="false" title="${label}" aria-label="${label}"><span>${label}</span></button>`;
    }).join('');
    return `
      <div class="lg-wall-seg" role="group" aria-label="${t('壁纸')}" data-indicator>
        <span class="indicator" aria-hidden="true"></span>
        <button type="button" data-wall="theme">${t('主题壁纸')}</button>
        <button type="button" data-wall="product">${t('原壁纸')}</button>
        <button type="button" data-wall="custom">${t('自定义')}</button>
      </div>
      <div class="lg-wall-palettes" ${appearance.wallpaper === 'theme' ? '' : 'hidden'}>${thumbnails(Object.keys(PALETTES), 'wall-palette')}</div>
      <div class="lg-wall-products" ${appearance.wallpaper === 'product' ? '' : 'hidden'}>${thumbnails(Object.keys(PRODUCT_WALLS), 'product')}</div>
      <div class="lg-wall-custom" ${appearance.wallpaper === 'custom' ? '' : 'hidden'}>
        <label class="lg-wall-file blora-button" data-variant="secondary" data-size="sm">
          <input type="file" accept="image/*" hidden>
          <span>${t('选择图片')}</span>
        </label>
        <input type="url" class="blora-input lg-wall-url" placeholder="${escToast(t('https:// 图片地址'))}" value="${escToast(/^https?:/i.test(appearance.custom) ? appearance.custom : '')}">
        <button type="button" class="blora-button lg-wall-apply" data-variant="primary" data-size="sm">${t('应用')}</button>
        <p class="lg-wall-hint">${t('图片保存在本机浏览器，不超过 1.8MB。')}</p>
        <p class="lg-wall-error" hidden></p>
      </div>`;
  }
  function bindPicker(host) {
    if (!host || host.dataset.lgBound) return;
    host.dataset.lgBound = '1';
    host.classList.add('lg-wall-picker');
    host.innerHTML = pickerMarkup();
    scope.cleanup(() => { delete host.dataset.lgBound; host.classList.remove('lg-wall-picker'); host.replaceChildren(); });
    scope.listen(host, 'click', e => {
      const wall = e.target.closest('[data-wall]');
      if (wall) {
        setAppearance({ wallpaper: wall.dataset.wall });
        scanDroplets();
        updateIndicators();
        return;
      }
      const palette = e.target.closest('[data-wall-palette]');
      if (palette) setAppearance({ wallpaper: 'theme', palette: palette.dataset.wallPalette });
      const product = e.target.closest('[data-product]');
      if (product) setAppearance({ wallpaper: 'product', product: product.dataset.product });
    });
    const file = host.querySelector('input[type="file"]');
    const url = host.querySelector('.lg-wall-url');
    const apply = host.querySelector('.lg-wall-apply');
    const err = host.querySelector('.lg-wall-error');
    const showErr = msg => { if (!err) return; err.hidden = !msg; err.textContent = msg || ''; };
    const signal = scope.signal;
    scope.listen(file, 'change', () => {
      const f = file.files && file.files[0];
      if (!f) return;
      if (!/^image\//.test(f.type)) { showErr(t('请选择图片文件')); file.value = ''; return; }
      if (f.size > 1_800_000) { showErr(t('图片超过 1.8MB')); file.value = ''; return; }
      showErr('');
      const reader = new FileReader();
      reader.onload = () => { if (!signal.aborted) setAppearance({ wallpaper: 'custom', custom: String(reader.result || '') }); };
      reader.readAsDataURL(f);
    });
    const applyUrl = () => {
      const v = (url && url.value || '').trim();
      if (!v) { showErr(t('请填写图片地址')); return; }
      if (!/^https?:\/\//i.test(safeWallUrl(v))) { showErr(t('只支持 https / http 图片地址')); return; }
      showErr('');
      setAppearance({ wallpaper: 'custom', custom: v });
    };
    scope.listen(apply, 'click', applyUrl);
    scope.listen(url, 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); applyUrl(); } });
    mountBox(host.querySelector('[data-indicator]'), false);
  }
  function syncPickers() {
    $$('.lg-wall-picker').forEach(host => {
      host.querySelectorAll('[data-wall]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.wall === appearance.wallpaper)));
      const palettes = host.querySelector('.lg-wall-palettes');
      const products = host.querySelector('.lg-wall-products');
      const custom = host.querySelector('.lg-wall-custom');
      if (palettes) palettes.hidden = appearance.wallpaper !== 'theme';
      if (products) products.hidden = appearance.wallpaper !== 'product';
      for (const b of host.querySelectorAll('[data-wall-palette]')) {
        b.setAttribute('aria-pressed', String(appearance.wallpaper === 'theme' && b.dataset.wallPalette === appearance.palette));
        if (appearance.wallpaper === 'theme') b.style.backgroundImage = palettePreview(b.dataset.wallPalette);
      }
      for (const b of host.querySelectorAll('[data-product]')) {
        b.setAttribute('aria-pressed', String(appearance.wallpaper === 'product' && b.dataset.product === (appearance.product || defaultProduct(appearance.palette))));
        if (appearance.wallpaper === 'product') b.style.backgroundImage = cssUrl(productUrl(b.dataset.product));
      }
      if (custom) custom.hidden = appearance.wallpaper !== 'custom';
      const box = host.querySelector('[data-indicator]');
      if (box) updateIndicator(box);
    });
  }
  function syncPerformanceControls() {
    $$('select[data-liquid-option]').forEach(el => { el.value = appearance[el.dataset.liquidOption]; });
    $$('[data-liquid-performance-toggle]').forEach(el => { if (el.hasAttribute('checked') !== appearance.performanceMode) el.toggleAttribute('checked', appearance.performanceMode); });
    $$('[data-liquid-perf]').forEach(el => {
      const value = appearance.performance[el.dataset.liquidPerf];
      if (el.matches('blora-switch')) { if (el.hasAttribute('checked') !== value) el.toggleAttribute('checked', value); }
      else if (el.matches('button')) {
        const pressed = String(el.value === value);
        if (el.getAttribute('aria-pressed') !== pressed) el.setAttribute('aria-pressed', pressed);
      }
    });
    $$('.lg-performance-intro').forEach(el => {
      el.dataset.liquidLabel = appearance.performanceMode ? '选择开启「性能优先」时要削弱的视觉效果：' : '当前「性能优先」尚未开启；以下选项将在开启时生效。';
      const text = t(el.dataset.liquidLabel);
      if (el.textContent !== text) el.textContent = text;
    });
  }
  function labelText(tag, name) {
    const el = document.createElement(tag);
    el.dataset.liquidLabel = name;
    el.textContent = t(name);
    return el;
  }
  function switchControl(name) {
    const control = document.createElement('blora-switch');
    control.setAttribute('aria-label', t(name));
    control.dataset.liquidAria = name;
    // The actual control in Blora 2 is a generated light-DOM input.
    const nameInput = () => {
      const input = control.querySelector('input');
      if (input) { input.setAttribute('role', 'switch'); input.setAttribute('aria-label', t(name)); }
    };
    const current = scope;
    customElements.whenDefined('blora-switch').then(() => current.frame(nameInput));
    return control;
  }
  function makePerformanceDialog(openButton) {
    const layer = document.createElement('dialog');
    layer.className = 'lg-performance-layer lg-scope';
    layer.setAttribute('aria-label', t('性能优先设置'));
    layer.dataset.liquidAria = '性能优先设置';
    const panel = document.createElement('section');
    panel.className = 'lg-performance-panel';
    const heading = labelText('h3', '性能优先设置');
    heading.tabIndex = -1;
    heading.autofocus = true;
    const intro = document.createElement('p'); intro.className = 'lg-performance-intro';
    panel.append(heading, intro);
    for (const [key, name, hint] of PERF_ROWS) {
      const row = document.createElement('div'); row.className = 'lg-performance-row';
      const copy = document.createElement('div'); copy.append(labelText('strong', name), labelText('small', hint));
      row.append(copy);
      if (key === 'overlayMode') {
        const group = document.createElement('div'); group.className = 'blora-segmented lg-performance-segmented';
        group.setAttribute('role', 'group'); group.setAttribute('aria-label', t(name)); group.dataset.liquidAria = name;
        for (const [value, label] of [['tinted', '着色表面（流畅）'], ['live', '保留实时模糊']]) {
          const button = labelText('button', label); button.type = 'button'; button.value = value; button.dataset.liquidPerf = key;
          button.className = 'blora-segmented__item';
          group.append(button);
        }
        scope.listen(group, 'click', e => {
          const button = e.target.closest('button[data-liquid-perf]');
          if (button) setAppearance({ performance: { overlayMode: button.value } });
        });
        row.append(group);
      } else {
        const control = switchControl(name); control.dataset.liquidPerf = key;
        if (key === 'motion') control.dataset.switchKeepMotion = '';
        scope.listen(control, 'change', e => setAppearance({ performance: { [key]: e.target.checked } }));
        row.append(control);
      }
      panel.append(row);
    }
    const close = labelText('button', '完成'); close.type = 'button'; close.className = 'blora-button lg-performance-done'; close.dataset.variant = 'primary';
    panel.append(close); layer.append(panel); document.body.append(layer);
    scope.listen(close, 'click', () => layer.close());
    scope.listen(layer, 'click', e => { if (e.target === layer) layer.close(); });
    scope.listen(layer, 'close', () => { scheduleScan(); if (openButton.isConnected) openButton.focus(); });
    scope.listen(openButton, 'click', () => {
      if (layer.open) return;
      syncPerformanceControls();
      layer.showModal();
      heading.focus({ preventScroll: true });
      scheduleScan();
    });
    scope.cleanup(() => { if (layer.open) layer.close(); layer.remove(); });
  }

  function mountAppearanceOptions() {
    $$('[data-liquid-settings]').forEach(host => {
      if (host.dataset.lgBound) return;
      host.dataset.lgBound = '1';
      host.hidden = false;
      const row = (key, name, choices) => {
        const label = document.createElement('label');
        const text = document.createElement('span');
        text.dataset.liquidLabel = name;
        text.textContent = t(name);
        const select = document.createElement('select');
        select.className = 'blora-input';
        select.dataset.liquidOption = key;
        for (const [id, value] of Object.entries(choices)) {
          const option = new Option(t(value), id);
          option.dataset.liquidLabel = value;
          select.add(option);
        }
        label.append(text, select); host.append(label);
      };
      row('palette', '主题配色', PALETTES);
      row('icons', '入口图标样式', ICONS);
      const perfRow = document.createElement('div'); perfRow.className = 'lg-performance-row';
      const copy = document.createElement('div');
      copy.append(labelText('strong', '性能优先'), labelText('small', '开启后统一削弱实时模糊与过渡开销，优先保障流畅度。'));
      const actions = document.createElement('div'); actions.className = 'lg-performance-actions';
      const customize = labelText('button', '细项设置'); customize.type = 'button'; customize.className = 'blora-button'; customize.dataset.variant = 'secondary'; customize.dataset.size = 'sm';
      const toggle = switchControl('性能优先'); toggle.dataset.liquidPerformanceToggle = ''; toggle.dataset.switchKeepMotion = '';
      actions.append(customize, toggle); perfRow.append(copy, actions); host.append(perfRow);
      scope.listen(toggle, 'change', e => setAppearance({ performanceMode: e.target.checked }));
      makePerformanceDialog(customize);
      scope.listen(host, 'change', e => {
        const { liquidOption } = e.target.dataset;
        if (liquidOption) setAppearance({ [liquidOption]: e.target.value });
      });
      scope.cleanup(() => { delete host.dataset.lgBound; host.hidden = true; host.replaceChildren(); });
    });
  }
  function mountPickers() {
    mountAppearanceOptions();
    $$('#lgWallpaperPicker, .lg-wallpaper-picker-host').forEach(bindPicker);
    syncPickers();
    syncPerformanceControls();
  }

  /* ---------- Boot ---------- */
  let scanTimer = 0;
  let pendingScanOptions = null;
  const pendingScanRoots = new Set();
  const pendingScopedScans = new Map();
  const pendingFullScans = new Set();
  const consoleStillLoading = () => ROOT.dataset.consoleBoot === 'loading' || ROOT.dataset.consoleBoot === 'waiting';

  function scanBatchKey(options = {}) {
    return [
      options.skipLenses === true ? 1 : 0,
      options.skipDroplets === true ? 1 : 0,
      options.skipIndicators === true ? 1 : 0,
    ].join('');
  }

  function enqueueScanRequest(target, options) {
    if (target instanceof Element) {
      const key = scanBatchKey(options);
      let scan = pendingScopedScans.get(key);
      if (!scan) {
        scan = { options: { ...options }, roots: new Set() };
        pendingScopedScans.set(key, scan);
      }
      scan.roots.add(target);
      return;
    }
    if (Array.isArray(target)) {
      const roots = target.filter(root => root instanceof Element);
      if (!roots.length) return;
      const key = scanBatchKey(options);
      let scan = pendingScopedScans.get(key);
      if (!scan) {
        scan = { options: { ...options }, roots: new Set() };
        pendingScopedScans.set(key, scan);
      }
      for (const root of roots) scan.roots.add(root);
      return;
    }
    const key = scanBatchKey(options);
    if (pendingFullScans.has(key)) return;
    const existing = pendingScanOptions;
    if (existing) {
      for (const name of ['skipLenses', 'skipDroplets', 'skipIndicators']) {
        existing[name] = existing[name] && options[name] === true;
      }
    } else {
      pendingScanOptions = {
        skipLenses: options.skipLenses === true,
        skipDroplets: options.skipDroplets === true,
        skipIndicators: options.skipIndicators === true,
      };
    }
    pendingFullScans.add(key);
  }

  function runScanBatch(roots, options) {
    const list = roots?.length ? roots : null;
    if (!options.skipLenses) scanLenses(list);
    if (!options.skipDroplets) scanDroplets(list);
    if (!options.skipIndicators) updateIndicators(list);
  }

  function flushScheduledScan() {
    scanTimer = 0;
    if (compactSuspended) {
      pendingScanRoots.clear();
      pendingScopedScans.clear();
      pendingFullScans.clear();
      pendingScanOptions = null;
      return;
    }
    const fullOptions = pendingScanOptions;
    const scoped = [...pendingScopedScans.values()];
    pendingScanOptions = null;
    pendingFullScans.clear();
    pendingScopedScans.clear();
    if (fullOptions) {
      const roots = pendingScanRoots.size ? [...pendingScanRoots] : null;
      pendingScanRoots.clear();
      runScanBatch(roots, fullOptions);
    }
    for (const scan of scoped) {
      const roots = [...scan.roots].filter(root => root.isConnected);
      if (roots.length) runScanBatch(roots, scan.options);
    }
  }

  function scheduleScan(target = null, options = {}) {
    if (compactSuspended || !scope || consoleStillLoading()) return;
    enqueueScanRequest(target, options);
    if (scanTimer) return;
    scanTimer = scope.frame(flushScheduledScan);
  }

  function requestScan(roots = null, options = {}) {
    if (compactSuspended || !scope) return;
    if (roots instanceof Element) scheduleScan(roots, options);
    else if (Array.isArray(roots)) scheduleScan(roots.filter(root => root instanceof Element), options);
    else scheduleScan(null, options);
  }

  // Content boards mount after the first scan (async model/prompt lists). Watch
  // only those hosts' direct children so a late board still gets its lens
  // without a document-wide observer.
  const CONTENT_HOSTS = '#adminModelLibraryPage, .model-library-grid, .aml-directory, .models-table, #promptsList, #usageLogsList, .stats-tab-content, .up-body, #suitesDetail';
  const contentObserved = new WeakSet();
  let contentObserver = null;
  function disposeElement(el) {
    if (lenses.has(el)) unregister(el);
    if (readyBoxes.has(el)) disposeBox(el, readyBoxes.get(el));
    if (observedPagePanels.has(el)) {
      pageViewport?.unobserve(el);
      observedPagePanels.delete(el);
      visiblePagePanels.delete(el);
    }
  }
  function disposeDetachedNode(node) {
    if (!node || node.nodeType !== 1) return;
    if (!lenses.size && !readyBoxes.size && !observedPagePanels.size) return;
    disposeElement(node);
    if (!node.firstElementChild) return;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    let current;
    while ((current = walker.nextNode())) disposeElement(current);
  }
  function watchContentHosts() {
    if (!scope || compactSuspended) return;
    if (!contentObserver) contentObserver = new MutationObserver(records => {
      const added = new Set();
      for (const record of records) {
        if (!record.addedNodes.length && !record.removedNodes.length) continue;
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            added.add(node);
          }
        }
        for (const node of record.removedNodes) disposeDetachedNode(node);
      }
      if (!added.size) return;
      for (const node of added) pendingScanRoots.add(node);
      scheduleScan();
    });
    for (const host of $$(CONTENT_HOSTS)) {
      if (contentObserved.has(host)) continue;
      contentObserved.add(host);
      contentObserver.observe(host, { childList: true });
    }
  }

  function mountAnchoredLayers() {
    const opened = new Map();
    const selectStyles = new Map();
    function styleSelect(host) {
      const root = host.shadowRoot;
      if (!root || selectStyles.has(host)) return;
      // A shadow rule can reliably match option attributes and states; a CSS
      // ::part selector cannot cross into the internal listbox to do that.
      const sheet = document.createElement('style');
      sheet.textContent = `
        :host { --blora-color-action-primary-tint: transparent; }
        .blora-select__trigger[aria-expanded="true"] { border-color: transparent; }
        .blora-select__popup { outline:0 !important; color:var(--lg-fg); -webkit-backdrop-filter:var(--lens, var(--g-fallback-menu)); backdrop-filter:var(--lens, var(--g-fallback-menu)); }
        .blora-select__popup:popover-open { inset:var(--lg-select-top,8px) auto auto var(--lg-select-left,8px) !important; transform:none; }
        .blora-select__option { box-sizing:border-box; position:relative; min-height:32px; border-radius:12px; line-height:18px; padding:7px 12px 7px 34px; word-break:normal; }
        .blora-select__option[aria-selected="true"] { color:var(--lg-accent-ink) !important; }
        .blora-select__option[data-selected] { background:transparent; }
        .blora-select__option[data-active] { background:var(--accent) !important; color:var(--lg-menu-active-ink, var(--on-accent)) !important; }
        .blora-select__option:hover:not([data-active]) { background:var(--accent) !important; color:var(--lg-menu-active-ink, var(--on-accent)) !important; }
        .blora-select__option[aria-selected="true"]::before { content:'✓'; position:absolute; inset-inline-start:12px; color:inherit; }
        :host(.blora-language-select) .blora-select__trigger { padding:0 25px 0 12px !important; }
        :host(.blora-language-select) .blora-select__trigger::after { inset-inline-end:10px; }
        :host(.blora-language-select) .blora-select__option { white-space:nowrap; }
        .blora-select__option[aria-disabled="true"] { opacity:.55; }
      `;
      root.append(sheet);
      selectStyles.set(host, sheet);
    }
    let native = null;
    let optionSerial = 0;
    const triggerFor = host => host.matches('select') ? host : host.matches('blora-select')
      ? host.shadowRoot?.querySelector('[part="trigger"]') : host.querySelector('[data-dropdown-trigger]');
    function place(host, popup) {
      const trigger = triggerFor(host);
      if (!host.isConnected || !trigger?.getClientRects().length) { demote(host); host.close?.('anchor-hidden'); return; }
      const rect = trigger.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
      const right = left + (viewport?.width || innerWidth), bottom = top + (viewport?.height || innerHeight);
      if (rect.bottom < top || rect.top > bottom) { demote(host); host.close?.('anchor-hidden'); return; }
      const compact = host.matches('.blora-language-select, .auth-lang-select, #langToggle');
      const isAnchoredMenu = host.matches('blora-dropdown, select');
      const defaultWidth = compact ? 122 : (isAnchoredMenu ? 176 : 0);
      const hardLimit = Math.max(48, right - left - 16);
      const naturalWidth = popup.getAttribute('data-lg-optimal-width');
      const measured = naturalWidth === null ? measureOptions(popup, hardLimit) : Number(naturalWidth);
      if (naturalWidth === null) popup.setAttribute('data-lg-optimal-width', measured);
      const width = Math.min(Math.max(76, rect.width, defaultWidth, measured), hardLimit);
      const below = bottom - rect.bottom - 14, above = rect.top - top - 14;
      const showAbove = below < Math.min(240, popup.scrollHeight + 12) && above > below;
      const limit = Math.max(24, Math.min(288, showAbove ? above : below));
      const height = Math.min(limit, popup.scrollHeight || limit);
      const preferred = showAbove ? rect.top - 6 - height : rect.bottom + 6;
      Object.assign(popup.style, {
        width: `${width}px`, maxHeight: `${limit}px`,
      });
      const preferredX = compact ? rect.right - width : !host.matches('blora-dropdown') ? rect.left
        : host.getAttribute('align') === 'end' ? rect.right - width
          : host.getAttribute('align') === 'center' ? rect.left + (rect.width - width) / 2 : rect.left;
      popup.style.setProperty('--lg-select-left', `${Math.max(left + 8, Math.min(preferredX, right - width - 8))}px`);
      popup.style.setProperty('--lg-select-top', `${Math.max(top + 8, Math.min(preferred, bottom - height - 8))}px`);
      popup.dataset.liquidSide = showAbove ? 'top' : 'bottom';
    }
    function measureOptions(popup, limit) {
      // Sample the longest label without laying out a second copy of the menu.
      // Cap wide labels (e.g. model IDs); longer contents may wrap normally.
      const options = [...popup.querySelectorAll('[role="option"], .blora-dropdown__item')];
      const longest = options.reduce((prev, item) => item.textContent.trim().length > (prev?.textContent.trim().length || 0) ? item : prev, null);
      if (!longest) return 0;
      const ctx = document.createElement('canvas').getContext('2d');
      if (!ctx) return 0;
      const style = getComputedStyle(longest);
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return Math.min(Math.ceil(ctx.measureText(longest.textContent.trim()).width) + 62, 360, limit);
    }
    function demote(host) {
      const item = opened.get(host);
      if (!item) return;
      opened.delete(host);
      const { popup, oldStyles } = item;
      unregister(popup);
      if (native?.host === host) {
        for (const [name, value] of native.oldAria) {
          if (value == null) host.removeAttribute(name); else host.setAttribute(name, value);
        }
        delete host.dataset.liquidNativeOpen;
        native = null;
      }
      try { popup.hidePopover(); } catch { /* Already closed or disconnected. */ }
      popup.removeAttribute('popover');
      popup.removeAttribute('data-liquid-menu-plate');
      popup.removeAttribute('data-lg-optimal-width');
      if (host.matches('select')) popup.remove();
      delete popup.dataset.liquidSide;
      for (const [name, value] of oldStyles) { if (value) popup.style.setProperty(name, value); else popup.style.removeProperty(name); }
    }
    function show(host, popup) {
      if (!popup || typeof popup.showPopover !== 'function') return false;
      for (const previous of opened.keys()) if (previous !== host) { previous.close?.('another-menu'); demote(previous); }
      const oldStyles = ['width', 'max-height', '--lg-select-left', '--lg-select-top', '--lg-menu-active-ink'].map(name => [name, popup.style.getPropertyValue(name)]);
      popup.setAttribute('popover', 'manual');
      try { popup.showPopover(); } catch { popup.removeAttribute('popover'); return false; }
      popup.setAttribute('data-liquid-menu-plate', '');
      opened.set(host, { popup, oldStyles });
      place(host, popup);
      scheduleScan();
      return opened.has(host);
    }
    function syncBloraSelection(host, popup) {
      const options = [...popup.querySelectorAll('[role="option"]')];
      if (!options.length) return;
      if (host.multiple) {
        const raw = Array.isArray(host.values) ? host.values.map(String) : String(host.value ?? '').split(',').map(s => s.trim()).filter(Boolean);
        const selectedSet = new Set(raw);
        for (const option of options) {
          option.id ||= `lg-menu-option-${++optionSerial}`;
          const selected = selectedSet.has(String(option.dataset.value ?? ''));
          option.toggleAttribute('data-selected', selected);
          option.setAttribute('aria-selected', String(selected));
        }
        return;
      }
      let curVal = host.value == null || host.value === 'undefined' ? '' : String(host.value);
      let matched = options.some(o => String(o.dataset.value ?? '') === curVal);
      if (!matched) {
        const declared = host.querySelector('blora-option[selected]');
        if (declared) {
          curVal = String(declared.getAttribute('value') ?? declared.textContent.trim());
          matched = options.some(o => String(o.dataset.value ?? '') === curVal);
        }
      }
      if (!matched) {
        const trigger = triggerFor(host);
        const trigText = trigger && !trigger.hasAttribute('data-placeholder') ? trigger.textContent.trim() : '';
        if (trigText) {
          const byLabel = options.find(o => o.textContent.trim() === trigText);
          if (byLabel) {
            curVal = String(byLabel.dataset.value ?? '');
            matched = true;
          }
        }
      }
      for (const option of options) {
        option.id ||= `lg-menu-option-${++optionSerial}`;
        const selected = matched && String(option.dataset.value ?? '') === curVal;
        option.toggleAttribute('data-selected', selected);
        option.setAttribute('aria-selected', String(selected));
      }
    }
    function syncDropdownSelection(host, popup) {
      const items = [...popup.querySelectorAll('.blora-dropdown__item')];
      if (!items.length) return;
      const hasAttrVal = host.hasAttribute('data-selected-value') || host.hasAttribute('value');
      if (hasAttrVal) {
        const cur = String(host.getAttribute('data-selected-value') ?? host.getAttribute('value') ?? '');
        for (const item of items) {
          const sel = String(item.dataset.value ?? '') === cur;
          item.toggleAttribute('data-selected', sel);
          item.setAttribute('aria-checked', String(sel));
        }
      }
      const hasCheck = items.some(item => item.matches('[data-selected], [aria-checked="true"], [aria-selected="true"]'));
      popup.toggleAttribute('data-has-checkmarks', hasCheck);
    }
    function promote(host) {
      if (!host.matches?.('blora-select, blora-dropdown') || opened.has(host)) return;
      const isSelect = host.matches('blora-select');
      const popup = isSelect ? host.shadowRoot?.querySelector('[part="popup"]') : host.querySelector('.blora-dropdown__menu');
      if (!popup) return;
      if (isSelect) { styleSelect(host); syncBloraSelection(host, popup); }
      else syncDropdownSelection(host, popup);
      // Blora focuses the current value on open, which would paint a second
      // filled row next to the hovered one. Keep the check only, and let the
      // first pointer move or arrow key take over the fill.
      popup.querySelectorAll('[data-active]').forEach(option => option.removeAttribute('data-active'));
      if (show(host, popup) && isSelect) {
        const contentScope = host.closest('.lg-page, .lg-scope') || document.documentElement;
        // The popover lives in the top layer, but its palette follows its
        // page. Do not resolve the shared Blora fallback's foreground.
        const palette = getComputedStyle(contentScope);
        popup.style.setProperty('--lg-menu-active-ink', palette.getPropertyValue('--lg-on-accent').trim() || '#fff');
        registerQueued(popup, 'menu');
        const trigger = triggerFor(host);
        const active = popup.querySelector('[data-active], [aria-selected="true"]');
        if (active) trigger?.setAttribute('aria-activedescendant', active.id);
      } else if (opened.has(host)) registerQueued(popup, 'menu');
    }
    function clearOptionFocus(popup) {
      // Blora selects the current value on open, which also makes it the
      // keyboard focus. A menu-pointer hover should take over that role so
      // only one row is filled instead of two stacked accent blocks.
      popup.querySelectorAll('[data-active]').forEach(option => option.removeAttribute('data-active'));
    }
    const nativeHost = target => target instanceof HTMLSelectElement && !target.multiple && target.size <= 1 && !target.matches(':disabled, [data-native-select]') ? target : null;
    function choose(index) {
      if (!native || index < 0) return;
      const { host, entries } = native;
      if (entries[index]?.disabled !== false) return;
      const before = host.selectedIndex;
      host.selectedIndex = entries[index].index;
      demote(host);
      if (before !== host.selectedIndex) {
        host.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        host.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    function selectActive(index, scroll = true) {
      if (!native || index < 0 || !native.entries[index] || native.entries[index].disabled) return;
      native.entries[native.active]?.row.removeAttribute('data-active');
      const row = native.entries[index].row;
      row.setAttribute('data-active', '');
      native.host.setAttribute('aria-activedescendant', row.id);
      native.active = index;
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
    function openNative(host) {
      if (!host.options.length || typeof HTMLElement.prototype.showPopover !== 'function') return false;
      const popup = document.createElement('div');
      popup.className = 'lg-native-select-popup lg-scope';
      popup.id = `lg-native-menu-${++optionSerial}`;
      popup.setAttribute('role', 'listbox');
      popup.setAttribute('aria-label', host.getAttribute('aria-label') || host.labels?.[0]?.textContent.trim() || host.title || t('选择'));
      const entries = [];
      let group;
      for (const opt of host.options) {
        if (opt.hidden || opt.closest('optgroup[hidden]')) continue;
        const nextGroup = opt.closest('optgroup');
        if (nextGroup !== group && nextGroup) {
          const label = document.createElement('div'); label.className = 'lg-native-select-group'; label.textContent = nextGroup.label;
          label.setAttribute('role', 'presentation'); popup.append(label);
        }
        group = nextGroup;
        const row = document.createElement('div');
        row.setAttribute('role', 'option');
        row.id = `lg-menu-option-${++optionSerial}`;
        const disabled = opt.disabled || !!group?.disabled;
        row.setAttribute('aria-selected', String(opt.selected));
        row.setAttribute('aria-disabled', String(disabled));
        row.textContent = opt.label;
        row.dataset.optionIndex = String(entries.length);
        entries.push({ index: opt.index, row, label: opt.label, disabled });
        popup.append(row);
      }
      if (!entries.length) return false;
      document.body.append(popup);
      if (!show(host, popup)) { popup.remove(); return false; }
      native = { host, popup, entries, active: -1, buffer: '', lastKey: 0,
        oldAria: ['aria-expanded', 'aria-controls', 'aria-activedescendant'].map(name => [name, host.getAttribute(name)]) };
      host.dataset.liquidNativeOpen = '';
      host.setAttribute('aria-expanded', 'true');
      host.setAttribute('aria-controls', popup.id);
      registerQueued(popup, 'menu');
      // Popup options are ephemeral; do not attach one scope listener per opening.
      popup.onpointerdown = e => { if (e.pointerType === 'mouse') e.preventDefault(); };
      popup.onclick = e => { const row = e.target.closest('[data-option-index]'); if (row) choose(Number(row.dataset.optionIndex)); };
      popup.onpointerover = e => { const row = e.target.closest('[data-option-index]'); if (row) selectActive(Number(row.dataset.optionIndex), false); };
      const selected = entries.findIndex(item => item.index === host.selectedIndex && !item.disabled);
      if (selected >= 0) entries[selected].row.scrollIntoView({ block: 'nearest' });
      return true;
    }
    scope.listen(document, 'pointerdown', e => {
      if (native && !e.composedPath().includes(native.host) && !e.composedPath().includes(native.popup)) demote(native.host);
      const host = nativeHost(e.target);
      if (!host || e.button !== 0) return;
      if (opened.has(host)) { e.preventDefault(); demote(host); return; }
      host.focus({ preventScroll: true });
      if (openNative(host)) e.preventDefault();
    }, true);
    scope.listen(document, 'keydown', e => {
      const host = nativeHost(e.target);
      if (!host) return;
      if (!native || native.host !== host) {
        if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key) && openNative(host)) e.preventDefault();
        return;
      }
      if (e.key === 'Tab') { demote(host); return; }
      if (e.key === 'Escape') return; // shared Escape handler below
      const { entries, active } = native;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(active); return; }
      if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        const forward = e.key === 'ArrowDown' || e.key === 'Home';
        const fallbackIdx = entries.findIndex(item => item.index === host.selectedIndex && !item.disabled);
        const base = active >= 0 ? active : fallbackIdx;
        const start = e.key === 'Home' ? 0 : e.key === 'End' ? entries.length - 1 : base < 0 ? (forward ? 0 : entries.length - 1) : (forward ? base + 1 : base - 1);
        for (let i = start; i >= 0 && i < entries.length; i += forward ? 1 : -1) if (!entries[i].disabled) { selectActive(i); break; }
        return;
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const now = performance.now();
        native.buffer = (now - native.lastKey > 600 ? '' : native.buffer) + e.key.toLocaleLowerCase();
        native.lastKey = now;
        selectActive(entries.findIndex(item => !item.disabled && item.label.toLocaleLowerCase().startsWith(native.buffer)));
      }
    }, true);
    scope.listen(document, 'pointerover', e => {
      if (!opened.size) return;
      const target = e.composedPath?.()[0] || e.target;
      const row = target instanceof Element ? target.closest('.blora-select__option') : null;
      const popup = row?.closest('[part="popup"]');
      if (popup) clearOptionFocus(popup);
    }, true);
    scope.listen(document, 'blora-open', e => promote(e.target), true);
    scope.listen(document, 'keydown', e => {
      const host = e.target;
      const popup = opened.get(host)?.popup;
      if (!popup || !host.matches?.('blora-select') || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      scope.frame(() => {
        if (!opened.has(host)) return;
        const active = popup.querySelector('[data-active]');
        if (active) {
          active.id ||= `lg-menu-option-${++optionSerial}`;
          triggerFor(host)?.setAttribute('aria-activedescendant', active.id);
        }
      });
    });
    scope.listen(document, 'blora-close', e => demote(e.target), true);
    // Blora's light-DOM dropdown toggles data-open but emits only blora-select,
    // unlike the select element, which sends explicit lifecycle events.
    scope.listen(document, 'crewrouter:dropdown-state', e => {
      if (e.detail.open) promote(e.target);
      else demote(e.target);
    }, true);
    // Keyboard navigation for select menus: the vendor only listens on the
    // trigger, so once focus moves into the popover the rows would never move.
    scope.listen(document, 'keydown', e => {
      const host = [...opened.keys()].find(item => item.matches?.('blora-select'));
      if (!host) return;
      const popup = opened.get(host).popup;
      const rows = [...popup.querySelectorAll('[role="option"], .blora-select__option')];
      if (!rows.length) return;
      if (e.key === 'Enter') {
        const active = popup.querySelector('[data-active]');
        if (!active) return;
        e.preventDefault(); e.stopPropagation();
        active.click();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      const current = rows.findIndex(row => row.hasAttribute('data-active'));
      const forward = e.key === 'ArrowDown' || e.key === 'Home';
      let next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : forward ? current + 1 : current - 1;
      next = Math.max(0, Math.min(rows.length - 1, next));
      rows.forEach(row => row.removeAttribute('data-active'));
      const row = rows[next];
      row.setAttribute('data-active', '');
      row.id ||= `lg-menu-option-${++optionSerial}`;
      triggerFor(host)?.setAttribute('aria-activedescendant', row.id);
      row.scrollIntoView({ block: 'nearest' });
    }, true);
    scope.listen(document, 'keydown', e => {
      if (e.key !== 'Escape' || !opened.size) return;
      const host = [...opened.keys()].at(-1);
      e.preventDefault(); e.stopImmediatePropagation();
      host.close?.('escape');
      demote(host);
      triggerFor(host)?.focus();
    }, true);
    let queued = false;
    const align = () => {
      if (queued || !opened.size) return;
      queued = true;
      scope.frame(() => {
        queued = false;
        for (const [host, { popup }] of opened) place(host, popup);
      });
    };
    scope.listen(document, 'focusin', e => {
      if (native && e.target !== native.host && !native.popup.contains(e.target)) demote(native.host);
    }, true);
    scope.listen(window, 'crewrouter:page', () => { for (const host of opened.keys()) { host.close?.('page-change'); demote(host); } });
    scope.listen(window, 'scroll', align, { passive: true, capture: true });
    scope.listen(window, 'resize', align, { passive: true });
    scope.listen(window.visualViewport, 'resize', align, { passive: true });
    scope.listen(document, 'crewrouter:glass-content', () => {
      for (const [host, sheet] of selectStyles) if (!host.isConnected) { sheet.remove(); selectStyles.delete(host); }
    });
    scope.cleanup(() => {
      for (const host of opened.keys()) { host.close?.('skin-switch'); demote(host); }
      for (const sheet of selectStyles.values()) sheet.remove();
      selectStyles.clear();
    });
  }

  function mount(activeScope) {
    scope = activeScope;
    Object.assign(appearance, loadAppearance());
    const rootValues = [...LENS_DATA, 'data-wallpaper', 'data-wall-product'].map(key => [key, ROOT.getAttribute(key)]);
    const rootStyles = LENS_STYLE.map(key => [key, ROOT.style.getPropertyValue(key)]);
    const pendingResize = new Map();
    let resizeFrame = 0;
    const isWatchPageActive = () => watch.matches && !!document.querySelector('#bloraAgentPage.active');
    // The watch UI renders opaque surfaces throughout, including dialogs and
    // popovers. Keep expensive lens scans and indicator work suspended for the
    // entire active watch page instead of resuming under an overlay.
    const needsCompactSuspend = () => isWatchPageActive();
    function translateSettings() {
      if (compactSuspended) return;
      $$('[data-liquid-label]').forEach(el => {
        const text = t(el.dataset.liquidLabel);
        if (el.textContent !== text) el.textContent = text;
      });
      $$('[data-liquid-aria]').forEach(el => {
        const text = t(el.dataset.liquidAria);
        el.setAttribute('aria-label', text);
        if (el.matches('blora-switch')) el.querySelector('input')?.setAttribute('aria-label', text);
      });
      syncPerformanceControls();
    }
    function suspendCompactWatch() {
      if (!scope) return;
      const wasSuspended = compactSuspended;
      compactSuspended = true;
      for (const sheet of sheets) sheet.disabled = true;
      for (const el of lenses.keys()) unregister(el);
      scanQueue.clear();
      pendingScanRoots.clear();
      pendingScanOptions = null;
      pendingScopedScans.clear();
      pendingFullScans.clear();
      clearPendingIndicators();
      lensRefresh.clear();
      lensRefreshPending = false;
      scanning = false;
      clearTimeout(scanTimer); scanTimer = 0;
      clearTimeout(compactRecheckTimer); compactRecheckTimer = 0;
      disposeAllBoxes();
      pendingResize.clear(); resizeFrame = 0;
      finishDrag(false);
      clearWallpaperRaster();
      const host = $('#lg-wallpaper');
      if (host) host.style.setProperty('display', 'none', 'important');
      document.documentElement.dataset.watchCompact = 'true';
      return wasSuspended;
    }
    function resumeCompactWatch() {
      if (!scope || !compactSuspended) return;
      compactSuspended = false;
      for (const sheet of sheets) sheet.disabled = false;
      const host = $('#lg-wallpaper');
      if (host) host.style.removeProperty('display');
      document.documentElement.removeAttribute('data-watch-compact');
      if (!host) mountWallpaper();
      mountAppearanceOptions();
      translateSettings();
      mountPickers();
      watchContentHosts();
      toastStack();
      applyWallpaper();
      scheduleScan();
      scope.frame(() => { if (scope && !compactSuspended) flushScan(); });
    }
    function syncCompactWatch() {
      if (!scope) return;
      const wantSuspend = needsCompactSuspend();
      if (wantSuspend && !compactSuspended) suspendCompactWatch();
      else if (!wantSuspend && compactSuspended) resumeCompactWatch();
    }
    function scheduleCompactRecheck(delay = 260) {
      clearTimeout(compactRecheckTimer);
      compactRecheckTimer = scope.later(() => {
        compactRecheckTimer = 0;
        syncCompactWatch();
      }, delay);
    }
    resizeObserver = new ResizeObserver(entries => {
      if (compactSuspended) return;
      for (const entry of entries) {
        const owner = boxOwners.get(entry.target);
        if (!owner || owner.getAttribute('data-liquid-offscreen') === 'true') continue;
        const bs = Array.isArray(entry.borderBoxSize) ? entry.borderBoxSize[0] : entry.borderBoxSize;
        const size = bs && (bs.inlineSize || bs.blockSize)
          ? { width: bs.inlineSize, height: bs.blockSize }
          : entry.contentRect?.width || entry.contentRect?.height
            ? { width: entry.contentRect.width, height: entry.contentRect.height }
            : null;
        const prev = pendingResize.get(owner);
        pendingResize.set(owner, size || prev || null);
      }
      if (!pendingResize.size || resizeFrame || !scope) return;
      resizeFrame = scope.frame(() => {
        resizeFrame = 0;
        const batch = [...pendingResize];
        pendingResize.clear();
        // ResizeObserver already proves the element is laid out; reuse its
        // border-box size instead of forcing a synchronous layout flush.
        for (const [el, size] of batch) updateLens(el, { skipVisibility: true, width: size?.width, height: size?.height, reuseRadius: true });
      });
    });
    indicatorResize = new ResizeObserver(entries => {
      if (compactSuspended) return;
      entries.forEach(e => updateIndicator(e.target));
    });
    if (typeof IntersectionObserver !== 'undefined') pageViewport = new IntersectionObserver(entries => {
      if (compactSuspended) return;
      const missing = [];
      for (const entry of entries) {
        const el = entry.target;
        if (entry.isIntersecting && observedPagePanels.has(el)) {
          el.removeAttribute('data-liquid-offscreen');
          if (!visiblePagePanels.has(el)) {
            visiblePagePanels.add(el);
            if (lenses.has(el)) updateLens(el, { skipVisibility: true });
            else missing.push(el);
          }
        } else if (observedPagePanels.has(el)) {
          // 滚出视口只由 CSS 关闭 backdrop-filter，保留已生成的透镜与滤镜映射，
          // 避免滚动回来反复销毁/重建 SVG filter 与 displacement 贴图。
          visiblePagePanels.delete(el);
          el.setAttribute('data-liquid-offscreen', 'true');
        }
      }
      // 仅对确实缺失透镜的面板做局部扫描，不做全文档扫描。
      if (missing.length) scheduleScan(missing);
    }, { rootMargin: '160px 0px' });
    scope.cleanup(() => {
      finishDrag(false); swallowClick = false;
      clearTimeout(compactRecheckTimer); compactRecheckTimer = 0;
      compactSuspended = false;
      for (const sheet of sheets) sheet.disabled = false;
      ROOT.removeAttribute('data-watch-compact');
      pendingScanRoots.clear();
      pendingScanOptions = null;
      pendingScopedScans.clear();
      pendingFullScans.clear();
      clearPendingIndicators();
      clearLenses();
      for (const [box, item] of readyBoxes) disposeBox(box, item);
      resizeObserver.disconnect(); indicatorResize.disconnect();
      pendingResize.clear(); resizeFrame = 0;
      for (const el of observedPagePanels) el.removeAttribute('data-liquid-offscreen');
      pageViewport?.disconnect(); pageViewport = null; observedPagePanels.clear(); visiblePagePanels.clear();
      contentObserver?.disconnect(); contentObserver = null;
      for (const host of adoptedHosts) host.classList.remove('lg-scope');
      adoptedHosts.clear();
      defs?.remove(); defs = null;
      for (const svg of shadowDefs.values()) { svg.remove(); optics.unregisterDefsRoot?.(svg); }
      shadowDefs.clear();
      optics.clearCache(); palettePreviews.clear(); previewMaterial = '';
      clearWallpaperRaster(); wallpaperFrame = 0;
      $('#lg-wallpaper')?.remove();
      toastStackEl?.remove(); toastStackEl = null;
      for (const [key, val] of rootValues) { if (val == null) ROOT.removeAttribute(key); else ROOT.setAttribute(key, val); }
      for (const [key, val] of rootStyles) { if (val) ROOT.style.setProperty(key, val); else ROOT.style.removeProperty(key); }
      lensRefresh.clear(); scanning = false; lensRefreshPending = false; scanTimer = 0; scope = null;
    });
    const watchPage = document.getElementById('bloraAgentPage');
    if (watchPage) {
      scope.observe(new MutationObserver(() => {
        syncCompactWatch();
      }), watchPage, { attributes: true, attributeFilter: ['class'] });
    }
    syncTheme();
    mountAnchoredLayers();
    syncCompactWatch();
    if (!compactSuspended) {
      mountAppearanceOptions();
      mountWallpaper();
      mountPickers();
      watchContentHosts();
      toastStack();
      flushScan();
    }

    scope.listen(document, 'dragstart', e => {
      if (e.target.closest?.(NAV_LINK)) e.preventDefault();
    }, true);
    scope.listen(document, 'pointerdown', onPointerDown, { passive: true });
    scope.listen(document, 'click', e => {
      const target = e.target.closest?.('blora-dropdown, blora-select, .blora-popover, .blora-tooltip, [aria-haspopup], .provider-row-actions, .provider-more-menu');
      if (target) scheduleScan(target.closest('.blora-dropdown, blora-select, .blora-popover, .blora-tooltip, .admin-action-dropdown, .expand-dropdown, .provider-row-actions') || target);
    }, true);
    scope.listen(document, 'pointerup', endDrag);
    scope.listen(document, 'pointercancel', endDrag);
    scope.listen(window, 'blur', () => finishDrag(false));
    scope.listen(document, 'click', e => {
      if (swallowClick && e.detail) { e.stopImmediatePropagation(); e.preventDefault(); }
    }, true);
    scope.listen(document, 'transitionend', e => {
      if (e.target.matches?.('.ind-rim') && ['width', 'height'].includes(e.propertyName)) updateLens(e.target);
      if (e.target.matches?.('blora-dialog, blora-drawer, .blora-dropdown__menu, .blora-popover__panel')) scheduleScan(e.target);
    }, true);
    // Blora dialogs emit lifecycle events for static and dynamically created hosts.
    // Open joins the existing scoped scan; close releases the host lens immediately.
    scope.listen(document, 'blora-open', e => {
      const target = e.target;
      if (target?.matches?.('blora-dialog, blora-drawer, blora-command')) {
        neutralizeDialogMask(target);
        scheduleScan(target);
      }
    }, true);
    scope.listen(document, 'blora-close', e => {
      const target = e.target;
      if (!target?.matches?.('blora-dialog, blora-drawer, blora-command')) return;
      scanQueue.delete(target);
      if (lenses.has(target)) unregister(target);
    }, true);
    window.CrewRouterLiquidSwitch?.mount(scope,
      () => !reduced() && ROOT.dataset.translucency !== 'off' && !perf('droplet'),
      () => LENS && !narrow.matches && !coarse.matches ? ensureDefs() : null);

    let lastDark = isDark();
    const onTheme = () => {
      syncTheme();
      const dark = isDark();
      if (dark === lastDark) return;
      lastDark = dark;
      applyWallpaper();
    };
    scope.observe(new MutationObserver(onTheme), ROOT, { attributes: true, attributeFilter: ['data-blora-color-scheme', 'class'] });
    const os = matchMedia('(prefers-color-scheme: dark)');
    scope.listen(os, 'change', () => {
      if (!window.themeManager && !ROOT.classList.contains('dark') && !ROOT.classList.contains('light') && !filePage) {
        ROOT.setAttribute('data-blora-color-scheme', os.matches ? 'dark' : 'light');
      }
      onTheme();
    });
    for (const query of [narrow, coarse, transparency, watch]) scope.listen(query, 'change', refreshAppearance);
    scope.listen(watch, 'change', () => { syncCompactWatch(); if (!compactSuspended) scheduleWallpaperRaster(); });
    [400, 1500].forEach(ms => scope.later(() => {
      if (compactSuspended) return;
      mountPickers(); watchContentHosts(); scheduleScan();
    }, ms));
    const syncPage = () => { syncCompactWatch(); };
    const activePageRoot = () => document.querySelector('.main-content > .page.active');
    scope.listen(window, 'hashchange', () => {
      syncPage();
      if (compactSuspended) return;
      const page = activePageRoot();
      if (page) scheduleScan(page); else scheduleScan();
      mountPickers();
    });
    scope.listen(window, 'popstate', syncPage);
    scope.listen(window, 'pageshow', syncPage);
    scope.listen(window, 'crewrouter:page', () => {
      syncCompactWatch();
      if (compactSuspended) return;
      watchContentHosts();
      // 页面切换只扫描当前激活页面子树；侧边栏/顶栏/弹窗保持不变，
      // 壁纸尺寸也不随页面变化，无需重新栅格化。
      const page = activePageRoot();
      if (page) requestScan(page); else requestScan();
    });
    scope.listen(document, 'crewrouter:glass-content', (event) => {
      if (compactSuspended) return;
      watchContentHosts();
      const detail = event?.detail || {};
      // 很多派发方只派发不带 detail 的 Event：优先回退到 event.target，避免一次吸顶/局部刷新退化成全文档扫描。
      const fallback = event.target instanceof Element && event.target !== document.documentElement && event.target !== document.body ? [event.target] : null;
      const roots = detail.roots || (detail.root ? [detail.root] : fallback);
      const scopedRoots = Array.isArray(roots) ? roots.filter(root => root instanceof Element && root.isConnected) : null;
      requestScan(scopedRoots && scopedRoots.length ? scopedRoots : null);
    });
    let resizeWallTimer = 0, resizeScanTimer = 0;
    scope.listen(window, 'resize', () => {
      syncCompactWatch();
      if (compactSuspended) return;
      // 已挂载透镜的尺寸由 ResizeObserver 逐帧更新；全局补扫放到停止缩放后再做，避免拖动窗口每帧全扫。
      clearTimeout(resizeScanTimer);
      resizeScanTimer = setTimeout(() => { resizeScanTimer = 0; scheduleScan(); }, 160);
      clearTimeout(resizeWallTimer);
      resizeWallTimer = setTimeout(() => { resizeWallTimer = 0; scheduleWallpaperRaster(); }, 120);
    }, { passive: true });
    scope.cleanup(() => {
      clearTimeout(resizeWallTimer); resizeWallTimer = 0;
      clearTimeout(resizeScanTimer); resizeScanTimer = 0;
    });
    scope.listen(document, 'beforetoggle', (event) => {
      if (event.newState === 'open') {
        clearTimeout(compactRecheckTimer); compactRecheckTimer = 0;
        syncCompactWatch();
      } else {
        scheduleCompactRecheck(260);
      }
    }, true);
    scope.listen(document, 'toggle', (event) => {
      const target = event.target;
      if (target?.matches?.('#baDetails, #chat-tools')) {
        if (target.matches(':popover-open')) syncCompactWatch();
        else scheduleCompactRecheck(260);
      }
    }, true);
    scope.listen(document, 'blora-open', () => {
      clearTimeout(compactRecheckTimer); compactRecheckTimer = 0;
      syncCompactWatch();
    }, true);
    scope.listen(document, 'blora-close', () => {
      scheduleCompactRecheck(260);
    }, true);
    scope.listen(document, 'crewrouter:dropdown-state', e => {
      if (e.detail?.open) {
        clearTimeout(compactRecheckTimer); compactRecheckTimer = 0;
        syncCompactWatch();
      } else {
        scheduleCompactRecheck(260);
      }
    }, true);
    scope.listen(document, 'blora-change', e => {
      if (compactSuspended) return;
      const el = e.target instanceof Element
        ? (e.target.closest('blora-select, blora-dropdown, .blora-select, .ml-filter-shell') || e.target)
        : null;
      if (el) scheduleScan(el); else scheduleScan();
    }, true);
    const scanInteractive = e => {
      if (compactSuspended) return;
      const tip = e.target.closest?.('.blora-tooltip, blora-tooltip');
      if (tip) {
        const bubble = tip.querySelector('.blora-tooltip__bubble') || tip.shadowRoot?.querySelector('.blora-tooltip__bubble');
        if (bubble && !lenses.has(bubble)) scope.frame(() => registerQueued(bubble, 'toast'));
        return;
      }
      if (e.type === 'focusin' && e.target.closest?.('blora-select, blora-dropdown, .admin-action-dropdown, .expand-dropdown, .provider-row-actions, .provider-more-menu')) {
        scheduleScan(e.target.closest('blora-select, blora-dropdown, .admin-action-dropdown, .expand-dropdown, .provider-row-actions, .provider-more-menu'));
      }
    };
    scope.listen(document, 'focusin', scanInteractive, true);
    scope.listen(document, 'pointerover', scanInteractive, { passive: true });
    scope.listen(document, 'i18n:ready', translateSettings);
    scope.observe(new MutationObserver(translateSettings), ROOT, { attributes: true, attributeFilter: ['lang'] });
    scope.listen(window, 'storage', e => {
      if (e.key !== APPEAR_KEY && e.key !== null) return;
      Object.assign(appearance, loadAppearance());
      refreshAppearance();
    });
  }

  /* ---------- Toast: copied from scaffold.js + liquid.css .app-toast ---------- */
  const TOAST_TITLE = { info: t('提示'), success: t('已完成'), warning: t('需要注意'), error: t('操作结果尚未确认') };
  /* defer 脚本执行时 readyState 已是 interactive，晶液挂载早于后面的 fluent-icons.js；
     因此图标必须在弹出时惰性取值，并准备内联兜底，避免只画出一个空色块圆点。 */
  const TOAST_FALLBACK_SVG = {
    success: '<path d="M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15Zm3.6 5.6a.6.6 0 0 1 0 .85l-4 4a.6.6 0 0 1-.85 0l-1.7-1.7a.6.6 0 0 1 .85-.85l1.28 1.28 3.57-3.58a.6.6 0 0 1 .85 0Z" fill="currentColor"/>',
    info: '<path d="M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15ZM10 8a.9.9 0 0 1 .9.9v3.6a.9.9 0 1 1-1.8 0V8.9A.9.9 0 0 1 10 8Zm0-3.2a1.05 1.05 0 1 1 0 2.1 1.05 1.05 0 0 1 0-2.1Z" fill="currentColor"/>',
    warning: '<path d="M10 2.5 18 16H2Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 7.2v4.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="10" cy="13.8" r="1" fill="currentColor"/>',
    error: '<path d="M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15ZM6.8 6.8a.7.7 0 0 1 1 0L10 9l2.2-2.2a.7.7 0 1 1 1 1L11 10l2.2 2.2a.7.7 0 1 1-1 1L10 11l-2.2 2.2a.7.7 0 0 1-1-1L9 10 6.8 7.8a.7.7 0 0 1 0-1Z" fill="currentColor"/>',
    x: '<path d="M4.2 4.2a.8.8 0 0 1 1.13 0L10 8.87l4.67-4.67a.8.8 0 0 1 1.13 1.13L11.13 10l4.67 4.67a.8.8 0 0 1-1.13 1.13L10 11.13l-4.67 4.67a.8.8 0 0 1-1.13-1.13L8.87 10 4.2 5.33a.8.8 0 0 1 0-1.13Z" fill="currentColor"/>',
  };
  const TOAST_Fluent_KEY = { success: 'checkmark-20-regular', info: 'info-20-regular', warning: 'warning-20-regular', error: 'error-circle-20-regular', x: 'dismiss-20-regular' };
  function toastIco(kind, size) {
    const k = Object.prototype.hasOwnProperty.call(TOAST_FALLBACK_SVG, kind) ? kind : 'info';
    const px = size || 16;
    if (window.FluentIcons?.svg) {
      const svg = window.FluentIcons.svg(TOAST_Fluent_KEY[k], px, 'ico');
      if (svg) return svg;
    }
    return `<svg class="ico" width="${px}" height="${px}" viewBox="0 0 20 20" aria-hidden="true" focusable="false">${TOAST_FALLBACK_SVG[k]}</svg>`;
  }
  function escToast(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  let toastStackEl = null;
  const toastObserved = new WeakSet();
  function toastStack() {
    if (toastStackEl?.isConnected) return toastStackEl;
    toastStackEl = $('#lg-toast-stack');
    if (!toastStackEl) {
      toastStackEl = document.createElement('div');
      toastStackEl.id = 'lg-toast-stack';
      toastStackEl.className = 'toast-stack';
      toastStackEl.setAttribute('aria-live', 'polite');
      toastStackEl.setAttribute('aria-label', t('操作反馈'));
      document.body.append(toastStackEl);
    }
    if (scope && !toastObserved.has(toastStackEl)) {
      toastObserved.add(toastStackEl);
      scope.observe(new MutationObserver(records => {
        const added = [];
        for (const record of records) {
          for (const node of record.removedNodes) {
            disposeDetachedNode(node);
          }
          for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.matches?.('.app-toast')) added.push(node);
            else added.push(...node.querySelectorAll?.('.app-toast') || []);
          }
        }
        if (added.length) {
          // Let the card paint with its CSS fallback first. Mounting a live
          // backdrop lens synchronously here forces a full style recalc on the
          // large board that only changed the binding state.
          scope.frame(() => {
            for (const node of added) if (node.isConnected) registerQueued(node, 'toast');
          });
        }
      }), toastStackEl, { childList: true });
    }
    return toastStackEl;
  }
  function toast(message, kind = 'info', opts = {}) {
    const k = ['success', 'error', 'warning', 'info'].includes(kind) ? kind : 'info';
    if (!scope) {
      // Toasts are business feedback: an alternate skin must not hide the message.
      const note = document.createElement('output');
      note.className = 'cr-fallback-toast';
      note.style.cssText = 'position:fixed;inset:auto 16px 16px auto;max-width:min(360px,calc(100vw - 32px));z-index:10000;padding:12px 16px;background:Canvas;color:CanvasText;border:1px solid currentColor;border-radius:12px';
      $('.cr-fallback-toast')?.remove();
      note.setAttribute('role', k === 'error' ? 'alert' : 'status');
      note.textContent = message;
      document.body.append(note);
      setTimeout(() => note.remove(), 5200);
      return note;
    }
    const card = document.createElement('section');
    card.className = 'app-toast';
    card.dataset.kind = k;
    card.setAttribute('role', k === 'error' ? 'alert' : 'status');
    card.innerHTML = `<span class="toast-symbol">${toastIco(k, 16)}</span><div class="toast-body"><strong>${escToast(opts.title || TOAST_TITLE[k])}</strong><p>${escToast(message)}</p></div><button type="button" class="toast-close" aria-label="${t('关闭提示')}">${toastIco('x', 14)}</button>`;
    const dismiss = () => {
      if (!card.isConnected || card.classList.contains('leaving')) return;
      card.classList.add('leaving');
      setTimeout(() => card.remove(), reduced() ? 0 : 180);
    };
    card.querySelector('.toast-close').addEventListener('click', dismiss);
    const stack = toastStack();
    while (stack.children.length >= 3) stack.firstElementChild.remove();
    stack.append(card);
    if (k !== 'error') setTimeout(dismiss, 5200);
    return card;
  }

  window.CrewRouterLiquid = { mount: () => THEMES.activate('liquid'), updateIndicators, updateLens, register, scan: flushScan, requestScan, setAppearance, appearance, toast };
  THEMES.register('liquid', { label: '晶液', sheets, mount });

  const boot = () => THEMES.start();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
