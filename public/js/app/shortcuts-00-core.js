// public/js/app/shortcuts-00-core.js — 快捷指令：Apple 风格工作台、列表、模板、AI 生成与 API。
(function (parts) {
  'use strict';

  const TRIGGER_NAMES = {
    manual: '手动运行',
    schedule: '定时触发',
    webhook: 'Webhook / API',
    gateway: '网关请求条件',
    virtual_model: '虚拟模型请求',
  };

  const ACTION_NAMES = {
    route: '路由 / 模型包',
    generate: '调用模型生成内容',
    if: '条件分支',
    set_variable: '设置变量',
    format_text: '格式化文本',
    delay: '延迟',
    http: 'HTTP 请求',
    notify: '发送通知',
    plugin_tool: '调用插件工具',
    modify_request: '改写请求',
  };

  const ACTION_VISUAL = {
    route: { color: '#5e5ce6', icon: 'branch-16-regular' },
    generate: { color: '#0a84ff', icon: 'sparkle-20-filled' },
    if: { color: '#30d158', icon: 'branch-16-regular' },
    set_variable: { color: '#64d2ff', icon: 'cube-20-regular' },
    format_text: { color: '#ff9f0a', icon: 'document-text-20-regular' },
    delay: { color: '#ff453a', icon: 'clock-20-regular' },
    http: { color: '#32ade6', icon: 'globe-20-regular' },
    notify: { color: '#ff375f', icon: 'alert-20-regular' },
    plugin_tool: { color: '#bf5af2', icon: 'puzzle-piece-20-regular' },
    modify_request: { color: '#5ac8fa', icon: 'options-20-regular' },
  };

  const TRIGGER_VISUAL = {
    manual: { color: '#0a84ff', icon: 'play' },
    schedule: { color: '#ff9f0a', icon: 'clock-20-regular' },
    webhook: { color: '#30d158', icon: 'send-20-regular' },
    gateway: { color: '#bf5af2', icon: 'plug-connected-20-regular' },
    virtual_model: { color: '#ff375f', icon: 'sparkle-20-filled' },
  };

  const TILE_GRADIENTS = [
    'linear-gradient(180deg, #f57cda 0%, #e666c7 100%)',
    'linear-gradient(180deg, #ff8f5e 0%, #fa7150 100%)',
    'linear-gradient(180deg, #45a3ff 0%, #2888f5 100%)',
    'linear-gradient(180deg, #4fd693 0%, #2bb674 100%)',
    'linear-gradient(180deg, #f9c846 0%, #efa021 100%)',
    'linear-gradient(180deg, #fb758d 0%, #eb526f 100%)',
    'linear-gradient(180deg, #8b8cf8 0%, #6766e8 100%)',
    'linear-gradient(180deg, #4ccfdc 0%, #24aebf 100%)',
  ];
  const ICON_GRADIENT_INDEX = [
    [/rocket|flash|bolt/, 0],
    [/wand|sparkle|clock|schedule|timer/, 1],
    [/image|photo|picture/, 2],
    [/leaf|tree|plant|check/, 3],
    [/sun|star|bookmark/, 4],
    [/heart/, 5],
    [/book|cube|box/, 6],
    [/globe|cloud|weather/, 7],
  ];

  const ICON_SVGS = {
    panelLeft: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.2" y="4.5" width="17.6" height="15" rx="3.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M9.2 4.8v14.4" stroke="currentColor" stroke-width="1.8"/><path d="M5.4 8h1.6M5.4 11.5h1.6M5.4 15h1.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    folderPlus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5a2.5 2.5 0 0 1 2.5-2.5h3.4l2.1 2h6.5A2.5 2.5 0 0 1 20 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-12A2.5 2.5 0 0 1 3 16.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M18 2v4.6M15.7 4.3h4.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    squares: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
    listRows: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="4.8" cy="6" r="1.5" fill="currentColor"/><circle cx="4.8" cy="12" r="1.5" fill="currentColor"/><circle cx="4.8" cy="18" r="1.5" fill="currentColor"/><path d="M9 6h10.5M9 12h10.5M9 18h10.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.8 11a6.2 6.2 0 0 0 12.4 0M12 17.2V21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.5 8.5 4.2L12 11.9 3.5 7.7 12 3.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="m4.2 12.4 7.8 3.8 7.8-3.8M4.2 16.5l7.8 3.8 7.8-3.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    share: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14.5V3m0 0L7.8 7.2M12 3l4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 8.5H6.5A2.5 2.5 0 0 0 4 11v8.5A2.5 2.5 0 0 0 6.5 22h11a2.5 2.5 0 0 0 2.5-2.5V11a2.5 2.5 0 0 0-2.5-2.5H16" transform="translate(0 -1.5)" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 11v5.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><circle cx="12" cy="7.8" r="1.15" fill="currentColor"/></svg>',
    undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 3.5 4 8l4.5 4.5M4.5 8H14a5.5 5.5 0 0 1 0 11h-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    redo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15.5 3.5 4.5 4.5-4.5 4.5M19.5 8H10a5.5 5.5 0 0 0 0 11h2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    chevronRight: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 14.2A7.8 7.8 0 0 1 9.8 4.5a8 8 0 1 0 9.7 9.7Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
    monitor: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M9 20h6M12 16.5V20" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    comment: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M4 12h16M4 17.5h10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  };

  const PLAY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.6c0-1.1 1.2-1.8 2.2-1.2l9.5 5.9c1 .6 1 2 0 2.6l-9.5 5.9c-1 .6-2.2-.1-2.2-1.2V5.6Z" fill="currentColor"/></svg>';
  const ROCKET_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M39.8 8.2c-6.5.2-12.5 2.7-17.1 7.3l-3.3 3.3-5.6-.9c-1-.2-2 .2-2.7.9l-4 4c-.8.8-.6 2.1.4 2.6l5.8 2.7 5.7 5.7 2.7 5.8c.5 1 1.8 1.2 2.6.4l4-4c.7-.7 1.1-1.7.9-2.7l-.9-5.6 3.3-3.3c4.6-4.6 7.1-10.6 7.3-17.1 0-1.7-1.4-3.1-3.1-3.1ZM31.5 21.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Z" fill="currentColor"/><path d="M12.4 31.4c-2.3 1-4.1 3.4-4.8 6.9 3.5-.7 5.9-2.5 6.9-4.8l-2.1-2.1ZM18.6 35.6c-1 2.3-3.4 4.1-6.9 4.8.7-3.5 2.5-5.9 4.8-6.9l2.1 2.1Z" fill="currentColor" opacity=".72"/></svg>';
  const WAND_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M27.6 9.4 38.6 20.4 19.4 39.6a2 2 0 0 1-2.8 0l-8.2-8.2a2 2 0 0 1 0-2.8L27.6 9.4Z" fill="currentColor" opacity=".35"/><path d="m29 8 11 11-3 3-11-11 3-3ZM11.8 7.2 13 10l2.8 1.2L13 12.4l-1.2 2.8-1.2-2.8L7.8 11.2 10.6 10l1.2-2.8ZM36.2 29.2 37.4 32l2.8 1.2-2.8 1.2-1.2 2.8-1.2-2.8-2.8-1.2 2.8-1.2 1.2-2.8ZM17.2 14.2l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8.8-1.9Z" fill="currentColor"/></svg>';
  const PHOTO_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="7" y="10" width="34" height="28" rx="7" fill="currentColor" opacity=".28"/><circle cx="17" cy="19" r="3" fill="currentColor"/><path d="m11 34 8.4-8.4a2 2 0 0 1 2.8 0L26 29.4l3.6-3.6a2 2 0 0 1 2.8 0L37 30.4V34H11Z" fill="currentColor"/></svg>';
  const SEARCH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16 16 4.2 4.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  const PHONE_BACK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.8 4.8 7.6 12l7.2 7.2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const PLUS_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  const MENU_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  let tileMenuBound = false;
  const TILE_GRADIENT_CACHE = new WeakMap();
  const SEARCH_INDEX_CACHE = new WeakMap();
  const SHORTCUT_SIG_CACHE = new WeakMap();

  parts._SC_ICONS = ICON_SVGS;

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function hashString(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return Math.abs(hash);
  }

  function tileGradient(item) {
    if (!item || typeof item !== 'object') return TILE_GRADIENTS[0];
    const cached = TILE_GRADIENT_CACHE.get(item);
    if (cached) return cached;
    const icon = String(item.icon || '').toLowerCase();
    let result = null;
    for (const [re, idx] of ICON_GRADIENT_INDEX) {
      if (re.test(icon)) { result = TILE_GRADIENTS[idx]; break; }
    }
    if (!result) {
      if (item.id || item.name) {
        const seed = `${item.name || ''}|${item.icon || ''}`;
        result = TILE_GRADIENTS[hashString(seed) % TILE_GRADIENTS.length];
      } else {
        result = TILE_GRADIENTS[0];
      }
    }
    TILE_GRADIENT_CACHE.set(item, result);
    return result;
  }

  function searchHaystack(item) {
    let hay = SEARCH_INDEX_CACHE.get(item);
    if (hay === undefined) {
      hay = `${item?.name || ''} ${item?.description || ''} ${item?.id || ''}`.toLowerCase();
      SEARCH_INDEX_CACHE.set(item, hay);
    }
    return hay;
  }

  function shortcutSignature(item) {
    if (!item || typeof item !== 'object') return '';
    const cached = SHORTCUT_SIG_CACHE.get(item);
    if (cached !== undefined) return cached;
    const triggers = Array.isArray(item.triggers) ? item.triggers.map(tr => tr.type).join(',') : '';
    const actions = Array.isArray(item.config?.actions) ? item.config.actions.length : 0;
    const last = item.last_run?.status || '';
    const sig = `${item.id ?? ''}|${item.name || ''}|${item.description || ''}|${item.icon || ''}|${item.enabled !== false ? 1 : 0}|${item.virtual_model ? 1 : 0}|${triggers}|${actions}|${last}`;
    SHORTCUT_SIG_CACHE.set(item, sig);
    return sig;
  }

  function isEmojiIcon(icon) {
    const value = String(icon || '').trim();
    if (!value) return false;
    if (/^[a-z0-9-]+(?:-(?:regular|filled))?$/i.test(value)) return false;
    return true;
  }

  function triggerSummaryText(tr) {
    const cfg = tr?.config || {};
    if (tr?.type === 'schedule') {
      const st = cfg.type || 'daily';
      if (st === 'interval') return `每 ${Number(cfg.minutes) || 60} 分钟`;
      if (st === 'weekly') {
        const days = (cfg.days || []).map(d => ({ mon: '一', tue: '二', wed: '三', thu: '四', fri: '五', sat: '六', sun: '日' }[d] || d)).join('、');
        return `每周${days || '一'} ${cfg.time || '09:00'}`;
      }
      if (st === 'monthly') return `每月 ${Number(cfg.day_of_month) || 1} 日 ${cfg.time || '09:00'}`;
      return `每天 ${cfg.time || '09:00'}`;
    }
    if (tr?.type === 'webhook') return tr.webhook_url ? 'Webhook URL 已生成' : 'Webhook';
    if (tr?.type === 'virtual_model') return cfg.name || '虚拟模型请求';
    if (tr?.type === 'gateway') {
      const cond = cfg.conditions || {};
      const bits = [];
      if ((cond.models || []).length) bits.push(`${cond.models.length} 个模型`);
      if ((cond.keywords || []).length) bits.push(`${cond.keywords.length} 个关键词`);
      if (cond.images) bits.push('图片');
      if (cond.compact) bits.push('压缩');
      return bits.join(' · ') || '匹配网关请求';
    }
    return cfg.note || '手动运行';
  }

  Object.assign(parts, {
    _scThemeMode() {
      return window.themeManager?.theme || localStorage.getItem('theme') || 'system';
    },

    _scResolvedTheme() {
      const mode = this._scThemeMode();
      if (mode === 'light' || mode === 'dark') return mode;
      return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
    },

    _scApplyTheme() {
      const page = document.getElementById('shortcutsPage');
      if (!page) return;
      const resolved = this._scResolvedTheme();
      const mode = this._scThemeMode();
      const colorScheme = page.style.colorScheme;
      if (page.dataset.scTheme !== resolved) page.dataset.scTheme = resolved;
      if (page.dataset.scThemeMode !== mode) page.dataset.scThemeMode = mode;
      if (!colorScheme || colorScheme !== resolved) page.style.colorScheme = resolved;
      if (document.body && document.body.dataset.scTheme !== resolved) document.body.dataset.scTheme = resolved;
      const iconSvg = mode === 'light' ? ICON_SVGS.sun : (mode === 'dark' ? ICON_SVGS.moon : ICON_SVGS.monitor);
      const label = mode === 'light' ? t('浅色模式') : (mode === 'dark' ? t('深色模式') : t('跟随系统'));
      const tip = `${label}（点击切换）`;
      page.querySelectorAll('[data-sc-theme-btn]').forEach(btn => {
        if (btn.classList.contains('sc-theme-foot-btn')) {
          const iconHost = btn.querySelector('.sc-theme-foot-btn__icon');
          const lbl = btn.querySelector('.sc-theme-btn__label');
          if (iconHost) iconHost.innerHTML = iconSvg;
          if (lbl) lbl.textContent = label;
        } else if (btn.dataset.scLastMode !== mode || !btn.querySelector('svg')) {
          btn.innerHTML = iconSvg + (btn.classList.contains('sc-theme-btn--labeled') ? `<span class="sc-theme-btn__label">${esc(label)}</span>` : '');
          btn.dataset.scLastMode = mode;
        }
        btn.title = tip;
        btn.setAttribute('aria-label', tip);
      });
    },

    _scCycleTheme() {
      if (window.themeManager?.toggle) {
        window.themeManager.toggle();
      } else {
        const order = ['light', 'dark', 'system'];
        const cur = this._scThemeMode();
        const next = order[(order.indexOf(cur) + 1) % order.length];
        try { localStorage.setItem('theme', next); } catch (_) {}
        const root = document.documentElement;
        const resolved = next === 'system' ? (window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light') : next;
        root.dataset.theme = resolved;
        root.setAttribute('data-blora-color-scheme', resolved);
        root.classList.remove('light', 'dark');
        root.classList.add(resolved);
      }
      this._scApplyTheme();
    },

    _scThemeBtnHtml(extraClass = '') {
      const mode = this._scThemeMode();
      const iconSvg = mode === 'light' ? ICON_SVGS.sun : (mode === 'dark' ? ICON_SVGS.moon : ICON_SVGS.monitor);
      const label = mode === 'light' ? t('浅色模式') : (mode === 'dark' ? t('深色模式') : t('跟随系统'));
      return `<button type="button" class="sc-theme-btn ${extraClass}" data-sc-theme-btn data-sc-last-mode="${mode}" title="${esc(label)}（点击切换）" aria-label="${esc(label)}" onclick="event.stopPropagation();app._scCycleTheme()">${iconSvg}</button>`;
    },

    _scScheduleApplyTheme() {
      if (this._scThemeRaf) return;
      const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
      this._scThemeRaf = raf(() => {
        this._scThemeRaf = 0;
        this._scApplyTheme();
      });
    },

    _scBindThemeSync() {
      if (this._scThemeObserver) return;
      const root = document.documentElement;
      this._scThemeObserver = new MutationObserver(() => this._scScheduleApplyTheme());
      this._scThemeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-blora-color-scheme', 'class'] });
      window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => this._scScheduleApplyTheme());
    },

    _scState() {
      if (!this._shortcutsState) {
        this._shortcutsState = {
          data: null,
          loading: false,
          error: '',
          search: '',
          view: 'all',
          layout: 'grid',
          sidebarOpen: false,
          sidebarCollapsed: false,
          selectMode: false,
          selected: new Set(),
        };
      }
      return this._shortcutsState;
    },

    _rgState() {
      return this._scState();
    },

    _rgApi(path, options = {}) {
      return this._scApi(path, options);
    },

    _scTriggerName(type) {
      return t(TRIGGER_NAMES[type] || type || '触发器');
    },

    _scActionName(type) {
      return t(ACTION_NAMES[type] || type || '动作');
    },

    _scActionVisual(type) {
      return ACTION_VISUAL[type] || { color: '#8e8e93', icon: 'flash-20-regular' };
    },

    _scTriggerVisual(type) {
      return TRIGGER_VISUAL[type] || { color: '#8e8e93', icon: 'flash-20-regular' };
    },

    _scIconGlyphHtml(icon, className = '') {
      const raw = String(icon || '').trim() || 'flash-20-regular';
      if (isEmojiIcon(raw)) {
        return `<span class="sc-glyph sc-glyph--emoji ${className}" aria-hidden="true">${esc(raw)}</span>`;
      }
      const lower = raw.toLowerCase();
      if (lower.includes('rocket')) return `<span class="sc-glyph sc-glyph--svg ${className}" aria-hidden="true">${ROCKET_SVG}</span>`;
      if (lower.includes('wand') || lower.includes('sparkle')) return `<span class="sc-glyph sc-glyph--svg ${className}" aria-hidden="true">${WAND_SVG}</span>`;
      if (lower.includes('image') || lower.includes('photo')) return `<span class="sc-glyph sc-glyph--svg ${className}" aria-hidden="true">${PHOTO_SVG}</span>`;
      if (lower === 'play') return `<span class="sc-glyph sc-glyph--svg sc-glyph--play ${className}" aria-hidden="true">${PLAY_SVG}</span>`;
      return `<span class="sc-glyph ${className}" aria-hidden="true"><span data-fluent-icon="${esc(raw)}" data-fluent-size="24"></span></span>`;
    },

    _scTileIconHtml(item, className = '') {
      const icon = item?.icon || 'flash-20-regular';
      const lower = String(icon).toLowerCase();
      if (lower.includes('flash') || !icon) {
        return `<span class="sc-glyph sc-glyph--svg sc-glyph--rocket ${className}" aria-hidden="true">${ROCKET_SVG}</span>`;
      }
      return this._scIconGlyphHtml(icon, className);
    },

    async _scApi(path, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const headers = { ...(options.headers || {}) };
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      const init = {
        method,
        credentials: 'same-origin',
        headers: isWrite && typeof this._csrfHeaders === 'function' ? await this._csrfHeaders(headers) : headers,
      };
      if (options.body !== undefined) init.body = JSON.stringify(options.body);
      const res = await fetch(path, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error || t('请求失败'));
        error.status = res.status;
        error.data = data;
        throw error;
      }
      return data;
    },

    async loadShortcuts() {
      const state = this._scState();
      const hadData = !!state.data;
      state.error = '';
      if (!hadData) {
        state.loading = true;
        this._renderShortcuts();
      }
      try {
        state.data = await this._scApi('/api/user/shortcuts');
        state._scDataVersion = (state._scDataVersion || 0) + 1;
        state._scViewCache = null;
        const liveIds = new Set((Array.isArray(state.data?.shortcuts) ? state.data.shortcuts : []).map(item => String(item.id)));
        const nodeCache = state._scNodeCache;
        if (nodeCache?.layouts) {
          for (const layoutKey of ['grid', 'list']) {
            const map = nodeCache.layouts[layoutKey];
            if (!map) continue;
            for (const key of Array.from(map.keys())) {
              if (!liveIds.has(key)) map.delete(key);
            }
          }
        }
        state.error = '';
      } catch (error) {
        state.error = error.message || t('加载快捷指令失败');
      } finally {
        state.loading = false;
        const root = document.getElementById('shortcutsRoot');
        const canLocalRefresh = hadData && !state.error && !this._shortcutEditor
          && root?.querySelector('.sc-workbench--library')
          && !root.querySelector('.sc-inline-error');
        if (canLocalRefresh) this._scRefreshLibraryData(state.data);
        else this._renderShortcuts();
      }
    },

    _scRefreshLibraryData(data) {
      const root = document.getElementById('shortcutsRoot');
      if (!root) { this._renderShortcuts(); return; }
      this._scApplyTheme();
      const items = Array.isArray(data?.shortcuts) ? data.shortcuts : [];
      const counts = this._scCounts(items);
      root.querySelectorAll('[data-sc-count]').forEach(el => {
        const key = el.dataset.scCount;
        if (key && Object.prototype.hasOwnProperty.call(counts, key)) el.textContent = String(counts[key]);
      });
      const host = document.getElementById('scGridHost');
      if (!host) { this._renderShortcuts(); return; }
      host.classList.add('sc-no-entry-anim');
      this._scRenderContent(host, data || { shortcuts: [], templates: [] }, items);
    },

    async loadRoutingGroups() { return this.loadShortcuts(); },

    async copyShortcutRef(id) {
      const text = `virtual/${id}`;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        this.showToast(t('已复制请求名'), 'success');
      } catch (_) {
        this.showToast(t('复制失败，请手动复制'), 'error');
      }
    },

    /* ---------- 工作台：侧栏、视图与卡片 ---------- */

    _scCounts(items) {
      const list = Array.isArray(items) ? items : [];
      let automation = 0;
      let shared = 0;
      let quick = 0;
      for (const item of list) {
        const triggers = Array.isArray(item.triggers) ? item.triggers : [];
        if (triggers.some(tr => tr.type !== 'manual')) automation += 1;
        if (triggers.some(tr => tr.type === 'webhook')) shared += 1;
        if (triggers.some(tr => tr.type === 'manual')) quick += 1;
      }
      return { all: list.length, automation, shared, quick };
    },

    _scViewTitle(view) {
      if (view === 'center') return t('快捷指令中心');
      if (view === 'automation') return t('自动化');
      if (view === 'shared') return t('共享表单');
      if (view === 'quick') return t('快速操作');
      return t('所有快捷指令');
    },

    _scViewFilter(items, view) {
      const list = Array.isArray(items) ? items : [];
      if (view === 'automation') return list.filter(item => (item.triggers || []).some(tr => tr.type !== 'manual'));
      if (view === 'shared') return list.filter(item => (item.triggers || []).some(tr => tr.type === 'webhook'));
      if (view === 'quick') return list.filter(item => (item.triggers || []).some(tr => tr.type === 'manual'));
      return list;
    },

    _scViewItems(items, view) {
      if (!view || view === 'all' || view === 'center') return items;
      const state = this._scState();
      const version = state._scDataVersion || 0;
      if (!state._scViewCache || state._scViewCache.items !== items || state._scViewCache.version !== version) {
        state._scViewCache = { items, version, map: new Map() };
      }
      let cached = state._scViewCache.map.get(view);
      if (!cached) {
        cached = this._scViewFilter(items, view);
        state._scViewCache.map.set(view, cached);
      }
      return cached;
    },

    _scFilterShortcutsBySearch(items, query) {
      const q = String(query || '').trim().toLowerCase();
      if (!q) return items;
      return items.filter(item => searchHaystack(item).includes(q));
    },

    _scShortcutTileHtml(item, index = 0) {
      const state = this._scState();
      const id = esc(item.id);
      const enabled = item.enabled !== false;
      const selected = state.selected?.has(String(item.id));
      const bg = tileGradient(item);
      const stagger = Math.min(index, 12);
      const titleTip = [item.name || id, item.description || '', item.virtual_model ? `virtual/${item.id}` : ''].filter(Boolean).join(' · ');
      return `
        <article class="sc-tile sc-tile--shortcut${enabled ? '' : ' is-disabled'}${selected ? ' is-selected' : ''}" style="--sc-tile-bg:${bg};--sc-stagger:${stagger}" data-sc-id="${id}" title="${esc(titleTip)}">
          <button type="button" class="sc-tile__main" onclick="app._scTileClick(event, '${id}')" aria-label="${esc(item.name || id)}">
            <span class="sc-tile__top">
              <span class="sc-tile__icon">${this._scTileIconHtml(item)}</span>
              ${state.selectMode ? `<span class="sc-tile__check${selected ? ' is-checked' : ''}">${selected ? '✓' : ''}</span>` : ''}
            </span>
            <span class="sc-tile__name">${esc(item.name || id)}</span>
            ${!enabled ? `<span class="sc-tile__badge">${t('已停用')}</span>` : ''}
          </button>
          ${!state.selectMode ? `
            <button type="button" class="sc-tile__play" title="${esc(t('运行'))}" aria-label="${esc(t('运行'))}" onclick="event.stopPropagation();app.openShortcutRun('${id}')">${PLAY_SVG}</button>
            <button type="button" class="sc-tile__more" title="${esc(t('更多'))}" aria-label="${esc(t('更多'))}" onclick="app._scToggleTileMenu(event, '${id}')">⋯</button>
            <div class="sc-tile__menu" hidden>
              <button type="button" onclick="event.stopPropagation();app._scCloseTileMenus();app.openShortcutEditor('${id}')">${t('编辑')}</button>
              <button type="button" onclick="event.stopPropagation();app._scCloseTileMenus();app.openShortcutRun('${id}')">${t('运行')}</button>
              <button type="button" onclick="event.stopPropagation();app._scCloseTileMenus();app.openShortcutRuns('${id}')">${t('运行历史')}</button>
              <button type="button" onclick="event.stopPropagation();app._scCloseTileMenus();app.toggleShortcutEnabled('${id}', ${enabled ? 'false' : 'true'})">${enabled ? t('停用') : t('启用')}</button>
              <button type="button" class="is-danger" onclick="event.stopPropagation();app._scCloseTileMenus();app.deleteShortcut('${id}')">${t('删除')}</button>
            </div>` : ''}
        </article>`;
    },

    _scShortcutRowHtml(item) {
      const state = this._scState();
      const id = esc(item.id);
      const enabled = item.enabled !== false;
      const triggers = Array.isArray(item.triggers) ? item.triggers : [];
      const actionCount = (item.config?.actions || []).length;
      const last = item.last_run;
      const selected = state.selected?.has(String(item.id));
      const bg = tileGradient(item);
      return `
        <article class="sc-row${enabled ? '' : ' is-disabled'}${selected ? ' is-selected' : ''}" data-sc-id="${id}">
          <button type="button" class="sc-row__main" onclick="app._scTileClick(event, '${id}')">
            <span class="sc-row__icon" style="--sc-tile-bg:${bg}">${this._scTileIconHtml(item)}</span>
            <span class="sc-row__body">
              <span class="sc-row__name">${esc(item.name || id)}${item.virtual_model ? ` <span class="sc-row__ref">virtual/${esc(item.id)}</span>` : ''}</span>
              <span class="sc-row__meta">${esc(item.description || '')}</span>
              <span class="sc-row__chips">${triggers.length ? triggers.map(tr => `<span class="sc-tile__chip">${esc(tr.type === 'virtual_model' ? t('虚拟模型') : this._scTriggerName(tr.type))}</span>`).join('') : `<span class="sc-tile__chip">${t('仅手动')}</span>`}${actionCount ? `<span class="sc-tile__chip">${t('动作')} ${actionCount}</span>` : ''}</span>
            </span>
            ${state.selectMode ? `<span class="sc-tile__check${selected ? ' is-checked' : ''}">${selected ? '✓' : ''}</span>` : ''}
            ${last ? `<span class="sc-row__status ${last.status === 'success' ? 'is-ok' : (last.status === 'running' ? 'is-running' : 'is-fail')}">${last.status === 'success' ? t('成功') : (last.status === 'running' ? t('运行中') : t('失败'))}</span>` : ''}
          </button>
          ${!state.selectMode ? `
            <div class="sc-row__actions">
              <button type="button" class="sc-icon-btn" title="${esc(t('运行'))}" onclick="app.openShortcutRun('${id}')">${PLAY_SVG}</button>
              <button type="button" class="sc-icon-btn" title="${esc(t('编辑'))}" onclick="app.openShortcutEditor('${id}')"><span data-fluent-icon="edit-16-regular" data-fluent-size="16"></span></button>
              <button type="button" class="sc-icon-btn" title="${esc(t('运行历史'))}" onclick="app.openShortcutRuns('${id}')"><span data-fluent-icon="clock-20-regular" data-fluent-size="16"></span></button>
              <button type="button" class="sc-icon-btn" title="${enabled ? esc(t('停用')) : esc(t('启用'))}" onclick="app.toggleShortcutEnabled('${id}', ${enabled ? 'false' : 'true'})"><span data-fluent-icon="${enabled ? 'record-stop-20-regular' : 'play'}" data-fluent-size="16"></span></button>
              <button type="button" class="sc-icon-btn is-danger" title="${esc(t('删除'))}" onclick="app.deleteShortcut('${id}')"><span data-fluent-icon="delete-16-regular" data-fluent-size="16"></span></button>
            </div>` : ''}
        </article>`;
    },

    _scShortcutCardHtml(item) { return this._scShortcutTileHtml(item); },

    _scTemplateTileHtml(template) {
      const ready = !!(template.group && template.group.members && template.group.members.length);
      const kind = esc(template.kind);
      const fakeItem = { id: template.kind, name: template.name, icon: 'sparkle-20-regular' };
      const bg = tileGradient(fakeItem);
      if (!ready) {
        return `
          <article class="sc-tile sc-tile--template is-missing" style="--sc-tile-bg:${bg}">
            <span class="sc-tile__top"><span class="sc-tile__icon">${this._scTileIconHtml(fakeItem)}</span></span>
            <span class="sc-tile__name">${esc(t(template.name))}</span>
            <span class="sc-tile__desc">${esc(this._rgTemplateNeedText(template))}</span>
          </article>`;
      }
      return `
        <article class="sc-tile sc-tile--template" style="--sc-tile-bg:${bg}">
          <div class="sc-tile__main">
            <span class="sc-tile__top"><span class="sc-tile__icon">${this._scTileIconHtml(fakeItem)}</span></span>
            <span class="sc-tile__name">${esc(t(template.name))}</span>
            <span class="sc-tile__desc">${esc(t(template.desc || ''))}</span>
            <span class="sc-tile__chips">
              ${(template.group.members || []).slice(0, 3).map(m => `<span class="sc-tile__chip">${esc(typeof m === 'string' ? m : (m.name || m.model_id || ''))}</span>`).join('')}
            </span>
          </div>
          <div class="sc-template-actions">
            <button type="button" class="sc-template-btn" onclick="app.addShortcutFromTemplate('${kind}')">${t('添加')}</button>
            <button type="button" class="sc-template-btn sc-template-btn--ghost" onclick="app.openShortcutEditorFromTemplate('${kind}')">${t('编辑后添加')}</button>
          </div>
        </article>`;
    },

    _scTemplateCardHtml(template) { return this._scTemplateTileHtml(template); },

    _scChainHtml(members, options = {}) {
      const list = Array.isArray(members) ? members : [];
      if (!list.length) return '';
      return list.map((member, index) => {
        const item = typeof member === 'string' ? { model_id: member, name: member } : member;
        const label = item.name || item.model_id || '';
        const disabled = item.enabled === false || item.available === false;
        const status = item.available === false ? t('不可用') : (item.enabled === false ? t('已停用') : '');
        const title = [label, item.provider_name, status].filter(Boolean).join(' · ');
        const arrow = index > 0 ? `<span class="rg-chain__arrow" aria-hidden="true">→</span>` : '';
        const badge = options.weights && item.weight > 1 ? ` ×${item.weight}` : '';
        const icon = window.ModelIcon?.modelIconHtml(item, { className: 'rg-chain__icon', escape: escapeHtml }) || '';
        return `${arrow}<span class="rg-chain__item${disabled ? ' is-disabled' : ''}" title="${esc(title)}">${icon}<span>${esc(label)}${badge}</span></span>`;
      }).join('');
    },

    _rgChainHtml(members, options = {}) { return this._scChainHtml(members, options); },

    _rgTemplateCardHtml(template) { return this._scTemplateTileHtml(template); },

    _rgTemplateNeedText(template) {
      const state = this._scState();
      const needs = state.data?.template_needs || {};
      const text = needs[template.need] || template.why || '';
      return t(String(text).replace('{name}', template.of || ''));
    },

    _rgTemplatesGridHtml() {
      const templates = this._scState().data?.templates || [];
      if (!templates.length) return '';
      return `<div class="sc-grid sc-grid--templates">${templates.map(template => this._scTemplateTileHtml(template)).join('')}</div>`;
    },

    _scContentHtml(data, items) {
      const state = this._scState();
      const view = state.view || 'all';
      const layout = state.layout || 'grid';
      const query = String(state.search || '').trim().toLowerCase();
      if (view === 'center') {
        const templates = (data.templates || []).filter(tp => !query || `${tp.name || ''} ${tp.desc || ''} ${tp.kind || ''}`.toLowerCase().includes(query));
        const centerHead = `
          <div class="sc-center-head">
            <div>
              <h2>${t('快捷指令中心')}</h2>
              <p>${esc(t('从模板快速开始，或让 Blora Agent 根据你的需求生成草稿。'))}</p>
            </div>
            <button type="button" class="sc-pill-btn sc-pill-btn--accent" onclick="app.openShortcutGenerateDialog()">
              <span data-fluent-icon="sparkle-20-regular" data-fluent-size="18" aria-hidden="true"></span>
              <span>${t('由 Blora Agent 生成')}</span>
            </button>
          </div>`;
        if (!templates.length) {
          return `${centerHead}<div class="sc-empty"><div class="sc-empty__art">${WAND_SVG}</div><p class="sc-empty__title">${t('没有匹配的模板')}</p><p class="sc-empty__desc">${t('试试其他关键词，或直接新建快捷指令')}</p></div>`;
        }
        return `${centerHead}<div class="sc-grid sc-grid--templates">${templates.map(tp => this._scTemplateTileHtml(tp)).join('')}</div>`;
      }
      const filtered = this._scFilterShortcutsBySearch(this._scViewItems(items, view), query);
      if (!filtered.length) {
        const hasAny = items.length > 0;
        const emptyTitle = hasAny ? t('没有匹配的快捷指令') : t('还没有快捷指令');
        const emptyDesc = hasAny
          ? t('试试其他关键词，或切换左侧资料库视图')
          : t('用触发器和动作链把模型、路由、通知与 HTTP 自动化串起来，发布为虚拟模型后可直接作为模型请求。');
        return `<div class="sc-empty">
          <div class="sc-empty__art">${ROCKET_SVG}</div>
          <p class="sc-empty__title">${emptyTitle}</p>
          <p class="sc-empty__desc">${esc(emptyDesc)}</p>
          <div class="sc-empty__actions">
            <button type="button" class="sc-pill-btn sc-pill-btn--accent" onclick="app.openShortcutEditor(null)">${t('新建快捷指令')}</button>
            <button type="button" class="sc-pill-btn" onclick="app.openShortcutGenerateDialog()">${t('由 Blora Agent 生成')}</button>
            <button type="button" class="sc-pill-btn" onclick="app._scSetView('center')">${t('浏览模板')}</button>
          </div>
        </div>`;
      }
      if (layout === 'list') {
        return `<div class="sc-list">${filtered.map(item => this._scShortcutRowHtml(item)).join('')}</div>`;
      }
      return `<div class="sc-grid">${filtered.map((item, idx) => this._scShortcutTileHtml(item, idx)).join('')}</div>`;
    },

    _scSidebarItemHtml(view, icon, label, count, countClass = '') {
      const state = this._scState();
      const active = (state.view || 'all') === view;
      const customIcons = {
        squares: ICON_SVGS.squares,
        list: ICON_SVGS.listRows,
      };
      const iconHtml = customIcons[icon]
        ? customIcons[icon]
        : `<span data-fluent-icon="${icon}" data-fluent-size="20"></span>`;
      return `<button type="button" class="sc-sidebar__item${active ? ' is-active' : ''}" data-sc-view="${esc(view)}" onclick="app._scSetView('${view}')">
        <span class="sc-sidebar__icon" aria-hidden="true">${iconHtml}</span>
        <span class="sc-sidebar__label">${esc(label)}</span>
        ${count != null ? `<span class="sc-sidebar__count ${countClass}" data-sc-count="${esc(view)}">${esc(count)}</span>` : ''}
      </button>`;
    },

    _renderShortcuts() {
      const root = document.getElementById('shortcutsRoot');
      if (!root) return;
      this._scApplyTheme();
      this._scBindThemeSync();
      if (this._shortcutEditor) return;
      try {
        this._renderShortcutsInner(root);
      } catch (error) {
        console.error('[快捷指令] 渲染失败:', error);
        setHTML(root, `<div class="sc-workbench"><div class="sc-load-error">
          <p>${esc(error?.message || t('渲染快捷指令失败'))}</p>
          <button type="button" class="sc-pill-btn sc-pill-btn--accent" onclick="app._shortcutsState = null; app.loadShortcuts()">${t('重试')}</button>
        </div></div>`);
      }
    },

    _renderShortcutsInner(root) {
      const state = this._scState();
      if (state.loading && !state.data) {
        setHTML(root, `<div class="sc-workbench sc-workbench--loading"><div class="sc-loading"><span class="sc-loading__spinner"></span><span>${t('加载中...')}</span></div></div>`);
        return;
      }
      if (state.error && !state.data) {
        setHTML(root, `<div class="sc-workbench"><div class="sc-load-error">
          <p>${esc(state.error)}</p>
          <button type="button" class="sc-pill-btn sc-pill-btn--accent" onclick="app.loadShortcuts()">${t('重试')}</button>
        </div></div>`);
        return;
      }
      const data = state.data || { shortcuts: [], templates: [] };
      const items = Array.isArray(data.shortcuts) ? data.shortcuts : [];
      const counts = this._scCounts(items);
      const view = state.view || 'all';
      const title = this._scViewTitle(view);
      const contentHtml = this._scContentHtml(data, items);
      const selectedCount = state.selected?.size || 0;
      const selectBar = state.selectMode ? `
        <div class="sc-select-bar">
          <button type="button" class="sc-pill-btn" onclick="app._scSelectAllVisible()">${t('全选')}</button>
          <span class="sc-select-bar__count">${t('已选择')} ${selectedCount}</span>
          <button type="button" class="sc-pill-btn sc-pill-btn--danger" onclick="app._scBatchDeleteSelected()" ${selectedCount ? '' : 'disabled'}>${t('删除')}</button>
          <button type="button" class="sc-pill-btn" onclick="app._scToggleSelectMode()">${t('完成')}</button>
        </div>` : '';

      setHTML(root, `
        <div class="sc-workbench sc-workbench--library${state.sidebarCollapsed ? ' is-sidebar-collapsed' : ''}">
          <aside class="sc-sidebar${state.sidebarOpen ? ' is-open' : ''}">
            <div class="sc-sidebar__inner">
              <div class="sc-sidebar__top">
                <div class="sc-window-dots" aria-hidden="true"><span class="is-red" onclick="app.navigateTo('modelLibrary')" title="${esc(t('返回控制台'))}"></span><span class="is-yellow" onclick="app._scToggleSidebar(false)" title="${esc(t('收起侧栏'))}"></span><span class="is-green"></span></div>
                <div class="sc-sidebar__tools">
                  <button type="button" class="sc-sidebar__tool" title="${esc(t('新建快捷指令'))}" aria-label="${esc(t('新建快捷指令'))}" onclick="app.openShortcutEditor(null)">${ICON_SVGS.folderPlus}</button>
                  <button type="button" class="sc-sidebar__tool sc-sidebar__collapse" title="${esc(t('收起侧栏'))}" aria-label="${esc(t('收起侧栏'))}" onclick="app._scToggleSidebar(false)">${ICON_SVGS.panelLeft}</button>
                </div>
              </div>
              <nav class="sc-sidebar__nav">
                ${this._scSidebarItemHtml('center', 'squares', t('快捷指令中心'), null)}
                ${this._scSidebarItemHtml('automation', 'clock-20-regular', t('自动化'), counts.automation)}
                <div class="sc-sidebar__section">${t('资料库')}</div>
                ${this._scSidebarItemHtml('all', 'list', t('所有快捷指令'), counts.all)}
                ${this._scSidebarItemHtml('shared', 'arrow-upload-20-regular', t('共享表单'), counts.shared)}
                ${this._scSidebarItemHtml('quick', 'options-20-regular', t('快速操作'), counts.quick)}
              </nav>
              <div class="sc-sidebar__footer">
                <button type="button" class="sc-sidebar__foot-btn" onclick="app.openShortcutGenerateDialog()">
                  <span data-fluent-icon="sparkle-20-regular" data-fluent-size="18"></span>
                  <span>${t('由 Blora Agent 生成')}</span>
                </button>
                <button type="button" class="sc-sidebar__foot-btn sc-theme-foot-btn" data-sc-theme-btn onclick="app._scCycleTheme()">
                  <span class="sc-theme-foot-btn__icon">${ICON_SVGS.monitor}</span>
                  <span class="sc-theme-btn__label">${esc(this._scThemeMode() === 'light' ? t('浅色模式') : (this._scThemeMode() === 'dark' ? t('深色模式') : t('跟随系统')))}</span>
                </button>
                <button type="button" class="sc-sidebar__foot-btn" onclick="app.navigateTo('modelLibrary')">
                  <span data-fluent-icon="chevron-left-16-regular" data-fluent-size="18"></span>
                  <span>${t('返回控制台')}</span>
                </button>
              </div>
            </div>
          </aside>
          <button type="button" class="sc-sidebar-overlay${state.sidebarOpen ? ' is-open' : ''}" aria-label="${esc(t('关闭侧栏'))}" onclick="app._scToggleSidebar(false)"></button>
          <main class="sc-main">
            <div class="sc-mobile-topbar">
              <button type="button" class="sc-mobile-round" aria-label="${esc(t('菜单'))}" onclick="app._scToggleSidebar(true)">${PHONE_BACK_SVG}</button>
              <div class="sc-mobile-topbar__right">
                ${this._scThemeBtnHtml('sc-theme-btn--circle')}
                <button type="button" class="sc-mobile-select-btn" onclick="app._scToggleSelectMode()">${state.selectMode ? t('完成') : t('选择')}</button>
              </div>
            </div>
            <header class="sc-toolbar">
              <button type="button" class="sc-toolbar__expand" title="${esc(t('展开侧栏'))}" aria-label="${esc(t('展开侧栏'))}" onclick="app._scToggleSidebar(true)">${ICON_SVGS.panelLeft}</button>
              <h1 class="sc-toolbar__title" id="scToolbarTitle">${esc(title)}</h1>
              <div class="sc-toolbar__actions">
                ${this._scThemeBtnHtml('sc-theme-btn--circle')}
                <button type="button" class="sc-toolbar__add" title="${esc(t('新建快捷指令'))}" aria-label="${esc(t('新建快捷指令'))}" onclick="app.openShortcutEditor(null)">${PLUS_SVG}</button>
                <div class="sc-view-toggle" role="group" aria-label="${esc(t('视图'))}">
                  <span class="sc-view-toggle__thumb${state.layout === 'list' ? ' is-right' : ''}" aria-hidden="true"></span>
                  <button type="button" class="${(state.layout || 'grid') === 'grid' ? 'is-active' : ''}" title="${esc(t('网格视图'))}" aria-label="${esc(t('网格视图'))}" onclick="app._scSetLayout('grid')">${ICON_SVGS.squares}</button>
                  <button type="button" class="${state.layout === 'list' ? 'is-active' : ''}" title="${esc(t('列表视图'))}" aria-label="${esc(t('列表视图'))}" onclick="app._scSetLayout('list')">${ICON_SVGS.listRows}</button>
                </div>
                <label class="sc-search">
                  <span class="sc-search__icon" aria-hidden="true">${SEARCH_SVG}</span>
                  <input id="scSearchInput" type="search" value="${esc(state.search)}" placeholder="${esc(t('搜索'))}" aria-label="${esc(t('搜索快捷指令'))}" autocomplete="off" oninput="app.filterShortcuts(this.value)">
                </label>
              </div>
            </header>
            <div class="sc-mobile-title">
              <h1>${esc(title)}</h1>
            </div>
            <div class="sc-mobile-search">
              <label class="sc-search">
                <span class="sc-search__icon" aria-hidden="true">${SEARCH_SVG}</span>
                <input type="search" value="${esc(state.search)}" placeholder="${esc(t('搜索'))}" aria-label="${esc(t('搜索快捷指令'))}" autocomplete="off" oninput="app.filterShortcuts(this.value)">
                <span class="sc-search__mic" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.8 11a6.2 6.2 0 0 0 12.4 0M12 17.2V21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>
              </label>
            </div>
            ${state.error ? `<div class="sc-inline-error">${esc(state.error)}</div>` : ''}
            <section class="sc-content" id="scGridHost">${contentHtml}</section>
            ${state.selectMode ? '' : `<button type="button" class="sc-fab" title="${esc(t('新建快捷指令'))}" aria-label="${esc(t('新建快捷指令'))}" onclick="app.openShortcutEditor(null)">${PLUS_SVG}</button>`}
            ${selectBar}
          </main>
        </div>`);
      window.FluentIcons?.mount?.(root);
      this._scHydrateNodeCache(document.getElementById('scGridHost'), items);
    },

    _scHydrateNodeCache(host, items) {
      const state = this._scState();
      if (!host) return;
      const view = state.view || 'all';
      if (view === 'center') { state._scNodeCache = null; return; }
      const layout = state.layout === 'list' ? 'list' : 'grid';
      const selector = layout === 'list' ? '.sc-row[data-sc-id]' : '.sc-tile[data-sc-id]';
      const sigById = new Map();
      for (const item of (Array.isArray(items) ? items : [])) sigById.set(String(item.id), shortcutSignature(item));
      const stateSelectMode = !!state.selectMode;
      let cache = state._scNodeCache;
      if (!cache || cache.selectMode !== stateSelectMode) {
        cache = { selectMode: stateSelectMode, layouts: { grid: new Map(), list: new Map() } };
        state._scNodeCache = cache;
      }
      const nodes = cache.layouts[layout] || (cache.layouts[layout] = new Map());
      let count = 0;
      host.querySelectorAll(selector).forEach(el => {
        nodes.set(el.dataset.scId, el);
        const sig = sigById.get(el.dataset.scId);
        if (sig !== undefined) el._scSig = sig;
        count += 1;
      });
      if (!count) {
        cache.layouts[layout] = new Map();
        if (!cache.layouts[layout === 'list' ? 'grid' : 'list'].size) state._scNodeCache = null;
      }
    },

    _scRenderContent(host, data, items) {
      if (!host) return;
      const state = this._scState();
      const view = state.view || 'all';
      const layout = state.layout === 'list' ? 'list' : 'grid';
      if (view === 'center') {
        setHTML(host, this._scContentHtml(data, items));
        window.FluentIcons?.mount?.(host);
        state._scNodeCache = null;
        return;
      }
      const filtered = this._scFilterShortcutsBySearch(this._scViewItems(items, view), state.search);
      if (!filtered.length) {
        setHTML(host, this._scContentHtml(data, items));
        window.FluentIcons?.mount?.(host);
        return;
      }
      const selectMode = !!state.selectMode;
      let cache = state._scNodeCache;
      if (!cache || cache.selectMode !== selectMode) {
        cache = { selectMode, layouts: { grid: new Map(), list: new Map() } };
        state._scNodeCache = cache;
      }
      const nodes = cache.layouts[layout] || (cache.layouts[layout] = new Map());
      const resolved = new Array(filtered.length);
      const missing = [];
      for (let i = 0; i < filtered.length; i += 1) {
        const item = filtered[i];
        const id = String(item.id);
        const sig = shortcutSignature(item);
        const el = nodes.get(id);
        if (el && el._scSig === sig) {
          if (selectMode) {
            const on = !!state.selected?.has(id);
            if (el.classList.contains('is-selected') !== on) {
              el.classList.toggle('is-selected', on);
              const check = el.querySelector('.sc-tile__check');
              if (check) { check.classList.toggle('is-checked', on); check.textContent = on ? '✓' : ''; }
            }
          }
          resolved[i] = el;
        } else {
          missing.push({ index: i, id, sig, item });
        }
      }
      if (missing.length) {
        // 一次性批量解析缺失卡片，比逐张创建 template 更快
        const tpl = document.createElement('template');
        tpl.innerHTML = missing.map(m => (layout === 'list' ? this._scShortcutRowHtml(m.item) : this._scShortcutTileHtml(m.item, 0))).join('');
        const parsed = Array.from(tpl.content.children);
        for (let j = 0; j < missing.length; j += 1) {
          const el = parsed[j];
          if (!el) continue;
          el._scSig = missing[j].sig;
          nodes.set(missing[j].id, el);
          resolved[missing[j].index] = el;
        }
      }
      // 顺序与现有 DOM 完全一致时跳过重排，避免 loadShortcuts 刷新时无谓移动节点
      let sameOrder = host.childNodes.length === resolved.length;
      if (sameOrder) {
        for (let i = 0; i < resolved.length; i += 1) {
          if (host.childNodes[i] !== resolved[i]) { sameOrder = false; break; }
        }
      }
      if (!sameOrder) {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < resolved.length; i += 1) {
          if (resolved[i]) frag.appendChild(resolved[i]);
        }
        if (missing.length) window.FluentIcons?.mount?.(frag);
        host.replaceChildren(frag);
      } else if (missing.length) {
        window.FluentIcons?.mount?.(host);
      }
    },

    filterShortcuts(value) {
      const state = this._scState();
      state.search = String(value || '');
      this._scScheduleFilter();
    },

    _scScheduleFilter() {
      if (this._scFilterRaf) return;
      const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
      this._scFilterRaf = raf(() => {
        this._scFilterRaf = 0;
        this._scApplyFilterNow();
      });
    },

    _scFlushFilterNow() {
      if (this._scFilterRaf) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(this._scFilterRaf);
        clearTimeout?.(this._scFilterRaf);
        this._scFilterRaf = 0;
      }
      this._scApplyFilterNow();
    },

    _scApplyFilterNow() {
      const state = this._scState();
      const host = document.getElementById('scGridHost');
      if (!host) return;
      host.classList.add('sc-no-entry-anim');
      const data = state.data || { shortcuts: [], templates: [] };
      const items = Array.isArray(data.shortcuts) ? data.shortcuts : [];
      this._scRenderContent(host, data, items);
    },

    filterRoutingGroups(value) { this.filterShortcuts(value); },

    _scSetView(view) {
      const state = this._scState();
      const order = ['center', 'automation', 'all', 'shared', 'quick'];
      const next = order.includes(view) ? view : 'all';
      const dir = order.indexOf(next) >= order.indexOf(state.view || 'all') ? 1 : -1;
      const sameView = state.view === next;
      const prevSelectMode = state.selectMode;
      state.view = next;
      state.sidebarOpen = false;
      if (!sameView) {
        state.selectMode = false;
        state.selected = new Set();
      }
      const root = document.getElementById('shortcutsRoot');
      const host = document.getElementById('scGridHost');
      const titleEl = document.getElementById('scToolbarTitle');
      const wb = root?.querySelector('.sc-workbench--library');
      if (!root || !host || !wb || (prevSelectMode && !sameView) || !this._scState().data) {
        this._renderShortcuts();
        const nextHost = document.getElementById('scGridHost');
        const nextTitle = document.getElementById('scToolbarTitle');
        if (!sameView) {
          nextHost?.classList.add(dir > 0 ? 'sc-slide-in-right' : 'sc-slide-in-left');
          nextTitle?.classList.add('sc-title-in');
        }
        return;
      }
      wb.querySelectorAll('.sc-sidebar__item').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.scView === next);
      });
      wb.querySelector('.sc-sidebar.is-open')?.classList.remove('is-open');
      wb.querySelector('.sc-sidebar-overlay.is-open')?.classList.remove('is-open');
      if (!sameView) {
        const title = this._scViewTitle(next);
        const mobileTitle = wb.querySelector('.sc-mobile-title h1');
        if (titleEl) {
          titleEl.textContent = title;
          titleEl.classList.remove('sc-title-in');
          this._scPlayEnterAnim(titleEl, [
            { opacity: 0, transform: 'translateY(8px)' },
            { opacity: 1, transform: 'none' },
          ], { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        }
        if (mobileTitle) mobileTitle.textContent = title;
        host.classList.add('sc-no-entry-anim');
        host.classList.remove('sc-slide-in-right', 'sc-slide-in-left');
        const fromX = dir > 0 ? 'translateX(28px)' : 'translateX(-28px)';
        const data = state.data || { shortcuts: [], templates: [] };
        const items = Array.isArray(data.shortcuts) ? data.shortcuts : [];
        this._scRenderContent(host, data, items);
        this._scPlayEnterAnim(host, [
          { opacity: 0, transform: fromX },
          { opacity: 1, transform: 'none' },
        ], { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      }
    },

    _scPlayEnterAnim(el, keyframes, options) {
      if (!el?.animate) return;
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (reduceMotion) return;
      try { el.animate(keyframes, options); } catch (_) {}
    },

    _scSetLayout(layout) {
      const state = this._scState();
      const next = layout === 'list' ? 'list' : 'grid';
      if (state.layout === next) return;
      state.layout = next;
      const host = document.getElementById('scGridHost');
      const buttons = document.querySelectorAll('.sc-view-toggle button');
      const thumb = document.querySelector('.sc-view-toggle__thumb');
      buttons.forEach((b, i) => b.classList.toggle('is-active', (i === 0 && next === 'grid') || (i === 1 && next === 'list')));
      thumb?.classList.toggle('is-right', next === 'list');
      if (host) {
        const data = state.data || { shortcuts: [], templates: [] };
        const items = Array.isArray(data.shortcuts) ? data.shortcuts : [];
        host.classList.add('sc-no-entry-anim');
        host.classList.remove('sc-slide-in-right', 'sc-slide-in-left', 'sc-layout-fade');
        this._scRenderContent(host, data, items);
        this._scPlayEnterAnim(host, [
          { opacity: 0.25, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'none' },
        ], { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      } else {
        this._renderShortcuts();
      }
    },

    _scToggleSidebar(open) {
      const state = this._scState();
      const isMobile = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 900px)').matches;
      const wb = document.querySelector('#shortcutsRoot .sc-workbench--library');
      if (isMobile) {
        state.sidebarOpen = open === undefined ? !state.sidebarOpen : !!open;
        if (wb) {
          wb.querySelector('.sc-sidebar')?.classList.toggle('is-open', state.sidebarOpen);
          wb.querySelector('.sc-sidebar-overlay')?.classList.toggle('is-open', state.sidebarOpen);
          return;
        }
      } else {
        state.sidebarCollapsed = open === undefined ? !state.sidebarCollapsed : !open;
        if (wb) {
          wb.classList.toggle('is-sidebar-collapsed', state.sidebarCollapsed);
          return;
        }
      }
      this._renderShortcuts();
    },

    _scToggleSelectMode() {
      const state = this._scState();
      state.selectMode = !state.selectMode;
      state.selected = new Set();
      this._renderShortcuts();
    },

    _scTileClick(event, id) {
      const state = this._scState();
      if (state.selectMode) {
        const key = String(id);
        if (state.selected.has(key)) state.selected.delete(key);
        else state.selected.add(key);
        const card = document.querySelector(`#shortcutsRoot [data-sc-id="${CSS.escape(key)}"]`);
        if (card) {
          const on = state.selected.has(key);
          card.classList.toggle('is-selected', on);
          const check = card.querySelector('.sc-tile__check');
          if (check) { check.classList.toggle('is-checked', on); check.textContent = on ? '✓' : ''; }
        }
        const countEl = document.querySelector('.sc-select-bar__count');
        if (countEl) countEl.textContent = `${t('已选择')} ${state.selected.size}`;
        const delBtn = document.querySelector('.sc-select-bar .is-danger');
        if (delBtn) delBtn.disabled = state.selected.size === 0;
        return;
      }
      this.openShortcutEditor(id);
    },

    _scSelectAllVisible() {
      const state = this._scState();
      const data = state.data || {};
      const items = this._scFilterShortcutsBySearch(this._scViewItems(Array.isArray(data.shortcuts) ? data.shortcuts : [], state.view || 'all'), state.search);
      const next = new Set();
      for (const item of items) next.add(String(item.id));
      state.selected = next;
      this._renderShortcuts();
    },

    async _scBatchDeleteSelected() {
      const state = this._scState();
      const ids = Array.from(state.selected || []);
      if (!ids.length) return;
      const ok = await Dialog.confirm(t('删除快捷指令'), `${t('确定删除所选的')} ${ids.length} ${t('条快捷指令')}？${t('使用这些虚拟模型的 API Key 队列会回退到下一个模型。')}`, { danger: true, confirmText: t('删除') });
      if (!ok) return;
      let deleted = 0;
      for (const id of ids) {
        try {
          await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          deleted += 1;
        } catch (error) {
          this.showToast(error.message || t('删除失败'), 'error');
          break;
        }
      }
      state.selected = new Set();
      state.selectMode = false;
      this.showToast(`${t('已删除')} ${deleted} ${t('条快捷指令')}`, 'success');
      await this.loadShortcuts();
    },

    _scCloseTileMenus() {
      document.querySelectorAll('.sc-tile__menu:not([hidden])').forEach(menu => { menu.hidden = true; });
    },

    _scToggleTileMenu(event, id) {
      event.stopPropagation();
      const button = event.currentTarget;
      const menu = button?.parentElement?.querySelector('.sc-tile__menu');
      if (!menu) return;
      const willOpen = menu.hidden;
      this._scCloseTileMenus();
      menu.hidden = !willOpen;
      if (!tileMenuBound) {
        tileMenuBound = true;
        document.addEventListener('click', () => {
          document.querySelectorAll('.sc-tile__menu:not([hidden])').forEach(el => { el.hidden = true; });
        });
      }
    },

    async addShortcutFromTemplate(kind) {
      try {
        const result = await this._scApi('/api/user/shortcuts', { method: 'POST', body: { fromTemplate: kind } });
        this.showToast(`${t('已创建快捷指令')}：${result.shortcut?.name || ''}`, 'success');
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('添加失败'), 'error');
      }
    },

    async addRoutingGroupFromTemplate(kind) { return this.addShortcutFromTemplate(kind); },

    openShortcutGenerateDialog() {
      const sample = this._shortcutGeneratePrompt || '';
      const dialog = Dialog.showModal({
        title: `<span>${esc(t('由 Blora Agent 生成快捷指令'))}</span>`,
        width: 'min(640px, 96vw)',
        content: `<div class="sc-generate">
          <p class="sc-generate__hint">${esc(t('描述你希望自动化的流程，Blora Agent 会使用你的可用模型生成草稿，展示在编辑器中供确认后再保存。'))}</p>
          <textarea id="scGeneratePrompt" class="sc-generate__textarea" rows="5" placeholder="${esc(t('例如：每天早上 9 点总结我昨天的使用情况并发 Bark 通知；或把带图片的请求路由到视觉模型，否则按速度优先使用模型'))}">${esc(sample)}</textarea>
          <label class="sc-generate__field">
            <span>${t('生成模型（可选）')}</span>
            <select id="scGenerateModel" class="sc-generate__select">
              <option value="">${esc(t('自动选择'))}</option>
              ${(this._scState().data?.catalog || []).map(m => `<option value="${esc(m.id)}">${esc(m.name)}${m.provider_name ? ` · ${esc(m.provider_name)}` : ''}</option>`).join('')}
            </select>
          </label>
          <div id="scGenerateError" class="sc-generate__error" style="display:none;"></div>
          <div class="sc-generate__actions">
            <button type="button" class="sc-pill-btn" onclick="this.closest('blora-dialog')?.close?.()">${esc(t('取消'))}</button>
            <button type="button" class="sc-pill-btn sc-pill-btn--accent" id="scGenerateBtn" onclick="app._submitShortcutGenerate()">${esc(t('生成草稿'))}</button>
          </div>
        </div>`,
      });
      this._shortcutGenerateDialog = dialog;
      dialog.promise.finally(() => { if (this._shortcutGenerateDialog === dialog) this._shortcutGenerateDialog = null; });
    },

    async _submitShortcutGenerate() {
      const dialog = this._shortcutGenerateDialog;
      const promptEl = dialog?.element?.querySelector('#scGeneratePrompt');
      const modelEl = dialog?.element?.querySelector('#scGenerateModel');
      const errorEl = dialog?.element?.querySelector('#scGenerateError');
      const btn = dialog?.element?.querySelector('#scGenerateBtn');
      const prompt = String(promptEl?.value || '').trim();
      if (!prompt) {
        if (errorEl) { errorEl.style.display = ''; errorEl.textContent = t('请输入需求描述'); }
        return;
      }
      this._shortcutGeneratePrompt = prompt;
      if (btn) { btn.disabled = true; btn.textContent = t('生成中...'); }
      if (errorEl) errorEl.style.display = 'none';
      try {
        const result = await this._scApi('/api/user/shortcuts/generate', {
          method: 'POST',
          body: { prompt, ...(modelEl?.value ? { model_id: modelEl.value } : {}) },
        });
        dialog?.close?.();
        const draft = result.draft || {};
        if (Array.isArray(result.warnings) && result.warnings.length) {
          this.showToast(`${t('已生成草稿')}（${result.warnings.length} ${t('条提示')}）：${String(result.warnings[0]).slice(0, 120)}`, 'info');
        }
        this.openShortcutEditor(draft, { isNew: true });
      } catch (error) {
        if (errorEl) { errorEl.style.display = ''; errorEl.textContent = error.message || t('生成失败'); }
        if (btn) { btn.disabled = false; btn.textContent = t('生成草稿'); }
      }
    },

    async toggleShortcutEnabled(id, enabled) {
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(id));
      if (!item) return;
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}`, {
          method: 'PUT',
          body: {
            name: item.name,
            description: item.description || '',
            icon: item.icon || 'flash-20-regular',
            enabled: !!enabled,
            config: item.config,
            triggers: (item.triggers || []).map(tr => ({ id: tr.id, type: tr.type, enabled: tr.enabled !== false, config: tr.config || {} })),
          },
        });
        this.showToast(enabled ? t('已启用') : t('已停用'), 'success');
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async toggleRoutingGroupEnabled(id, enabled) { return this.toggleShortcutEnabled(id, enabled); },

    async deleteShortcut(id) {
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(id));
      const ok = await Dialog.confirm(t('删除快捷指令'), `${t('确定删除快捷指令')}「${item?.name || id}」？${t('使用该虚拟模型的 API Key 队列会回退到下一个模型。')}`, { danger: true, confirmText: t('删除') });
      if (!ok) return;
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.showToast(t('快捷指令已删除'), 'success');
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('删除失败'), 'error');
      }
    },

    async deleteRoutingGroup(id) { return this.deleteShortcut(id); },

    _rgStrategyHint(routing) {
      const hints = {
        order: '按成员列表顺序依次尝试，失败自动回退',
        fastest: '根据最近响应速度排序，优先使用较快的成员',
        rotate: '每次请求轮换首位成员，均衡分配请求',
        weighted: '按成员权重随机选择首位',
      };
      return t(hints[routing] || hints.order);
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
