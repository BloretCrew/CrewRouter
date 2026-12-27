// public/js/shared/model-library-filter-bar.js — 统一模型库筛选器组件（控制台 & 管理后台共用）
(function (global) {
  'use strict';

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  const safeIcon = (value) => {
    if (typeof global.ModelIcon?.safeIconUrl === 'function') return global.ModelIcon.safeIconUrl(value);
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
      return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
      const url = new URL(raw);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
    } catch (_) {
      return '';
    }
  };
  const optionIcon = (item) => {
    if (!item || typeof item !== 'object') return '';
    const resolved = global.ModelIcon?.resolveModelIconUrl?.(item, { fallback: false });
    if (resolved) return safeIcon(resolved);
    return safeIcon(item.icon)
      || safeIcon(item.series_icon_url)
      || safeIcon(item.model_series_icon_url)
      || safeIcon(item.seriesIconUrl)
      || safeIcon(item.modelSeriesIconUrl)
      || safeIcon(item.model_icon_url)
      || safeIcon(item.icon_url)
      || safeIcon(item.current_model_series_icon_url)
      || safeIcon(item.current_model_icon_url)
      || '';
  };
  const hasModelIdentity = (item) => !!item && typeof item === 'object' && [
    item.id, item.model_id, item.modelId, item.name, item.alias,
    item.current_model_id, item.current_model_name, item.upstream_model_id,
    item.series, item.model_series, item.provider_name, item.provider_base_url
  ].some(Boolean);
  const optionIconAttr = (item, options = {}) => {
    const model = item && typeof item === 'object' ? item : {};
    const hasIdentity = hasModelIdentity(model);
    const icon = optionIcon(model)
      || (options.fallback && hasIdentity
        ? safeIcon(global.ModelIcon?.GENERIC_MODEL_ICON) || '/icons/series/generic-model.svg'
        : '');
    return icon ? ` data-icon="${esc(icon)}"` : '';
  };

  class ModelLibraryFilterBar {
    /**
     * @param {Object} config
     * @param {HTMLElement} config.container 挂载锚点容器
     * @param {Function} [config.t] i18n 翻译函数
     * @param {Object} config.defaults 默认筛选值字典
     * @param {Array} config.quickChips 快捷胶囊配置 [{ key, value, label, activeValue?, visible? }]
     * @param {string[]} [config.requiredQuickKeys] 必须保留一个选项的快捷筛选字段
     * @param {boolean} [config.showReset] 是否显示清空筛选按钮
     * @param {Array} config.sortOptions 排序选项 [{ value, label }]
     * @param {Array} config.advancedFields 次级筛选字段 [{ key, label, allLabel, options?, visible?, getLabel? }]
     * @param {string} [config.searchPlaceholder] 搜索占位符
     * @param {string} [config.searchLabel] 搜索无障碍标签
     * @param {number} [config.searchDebounceMs] 搜索输入防抖毫秒数
     * @param {boolean} [config.showViewToggle] 是否显示视图切换（providers / models）
     * @param {Function} [config.onChange] (state, meta) => void
     * @param {Function} [config.onViewChange] (view) => void
     * @param {string} [config.stickyRightHtml] 吸顶态右侧额外插槽 HTML（如控制台 Key 切换按钮）
     * @param {string} [config.primaryExtraHtml] 主栏右侧额外插槽 HTML（如后台批量操作菜单）
     * @param {string} [config.hashPrefix] URL hash 前缀，用于筛选状态同步
     */
    constructor(config) {
      this.config = config || {};
      this.container = typeof config.container === 'string'
        ? document.querySelector(config.container)
        : config.container;
      this.t = typeof config.t === 'function' ? config.t : (k => k);
      this.defaults = { q: '', sort: 'default', ...(config.defaults || {}) };
      this.state = { ...this.defaults };
      this.optionsMap = {};
      this.advancedOpen = false;
      this.sticky = false;
      this.view = config.view || 'providers';
      this.resultText = '';
      this._searchTimer = null;
      this._stickyRaf = 0;
      this._searchDebounceMs = Math.max(0, Number(config.searchDebounceMs ?? 260) || 0);
      this._observer = null;
      this._sentinel = null;
      this._stickyTop = 12;
      this._mounted = false;

      this._onInput = this._handleInput.bind(this);
      this._onChange = this._handleChange.bind(this);
      this._onClick = this._handleClick.bind(this);
      this._onKeydown = this._handleKeydown.bind(this);
      this._onResize = () => {
        const prev = this._stickyTop;
        if (this._measureStickyTop() !== prev) this._initStickyObserver();
        else this.recheckSticky();
      };
      this._onScroll = () => this._scheduleStickyCheck();
    }

    mount() {
      if (!this.container) return this;
      this.restoreFromHash();
      this.render();
      this._bindEvents();
      this._initStickyObserver();
      this._mounted = true;
      return this;
    }

    destroy() {
      clearTimeout(this._searchTimer);
      if (this._stickyRaf) {
        (global.cancelAnimationFrame || clearTimeout)(this._stickyRaf);
        this._stickyRaf = 0;
      }
      this._observer?.disconnect?.();
      this._observer = null;
      this._sentinel?.remove?.();
      this._sentinel = null;
      if (this.container) {
        this.container.classList?.remove?.('ml-filter-host--sticky');
        this.container.removeEventListener('input', this._onInput);
        this.container.removeEventListener('change', this._onChange);
        this.container.removeEventListener('blora-change', this._onChange);
        this.container.removeEventListener('blora-clear', this._onInput);
        this.container.removeEventListener('click', this._onClick);
        this.container.removeEventListener('keydown', this._onKeydown);
      }
      window.removeEventListener('resize', this._onResize);
      window.removeEventListener('scroll', this._onScroll);
      this._mounted = false;
    }

    getState() {
      return { ...this.state };
    }

    setState(patch, { silent = false, syncHash = true } = {}) {
      this.state = { ...this.state, ...patch };
      this.syncControls();
      if (syncHash) this.syncToHash();
      if (!silent && typeof this.config.onChange === 'function') {
        this.config.onChange(this.getState(), { source: 'api' });
      }
    }

    setOptions(key, items) {
      this.optionsMap[key] = Array.isArray(items) ? items : [];
      const select = this.container?.querySelector(`[data-ml-filter="${key}"]`);
      if (!select) return;
      const field = (this.config.advancedFields || []).find(f => f.key === key);
      const allLabel = field?.allLabel ? this.t(field.allLabel) : this.t('全部');
      const allValue = this.defaults[key] ?? '';
      const cur = String(this.state[key] ?? '');
      let currentLabel = '';
      const parts = [`<blora-option value="${esc(allValue)}">${esc(allLabel)}</blora-option>`];
      for (const item of this.optionsMap[key]) {
        const val = typeof item === 'string' ? item : String(item.value ?? '');
        const lbl = typeof item === 'string' ? item : String(item.label ?? val);
        if (val === cur) currentLabel = lbl;
        parts.push(`<blora-option value="${esc(val)}"${optionIconAttr(item, { fallback: key === 'model_id' || key === 'series' })}>${esc(lbl)}</blora-option>`);
      }
      // 保留当前选中值（即使暂不在列表内也不丢失）
      if (cur && cur !== String(allValue) && !this.optionsMap[key].some(i => String(typeof i === 'string' ? i : i.value) === cur)) {
        const fallbackIcon = key === 'model_id' || key === 'series'
          ? ` data-icon="${safeIcon(global.ModelIcon?.GENERIC_MODEL_ICON) || '/icons/series/generic-model.svg'}"`
          : '';
        parts.push(`<blora-option value="${esc(cur)}"${fallbackIcon}>${esc(cur)}</blora-option>`);
        currentLabel = cur;
      }
      const optsHtml = parts.join('');
      const placeholder = currentLabel || allLabel;
      const prev = select._mlOptionsCache;
      if (prev && prev.html === optsHtml && prev.cur === cur) return;
      select._mlOptionsCache = { html: optsHtml, cur, placeholder };
      select.innerHTML = optsHtml;
      global.BloraSelectIcons?.setOptions?.(select, this.optionsMap[key]);
      select.setAttribute('placeholder', placeholder);
      select.value = cur;
      this.renderActiveBar();
    }

    setView(view, { silent = true } = {}) {
      if (view !== 'providers' && view !== 'models') return;
      this.view = view;
      this.container?.querySelectorAll('[data-ml-view]').forEach(btn => {
        const active = btn.dataset.mlView === view;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.classList.toggle('is-active', active);
      });
      if (!silent && typeof this.config.onViewChange === 'function') {
        this.config.onViewChange(view);
      }
    }

    setResultCount(text) {
      this.resultText = text || '';
      const el = this.container?.querySelector('.ml-filter-result-count');
      if (el) {
        el.textContent = this.resultText;
        el.hidden = !this.resultText;
        const page = this.container.closest('#modelLibraryPage, #adminModelLibraryPage');
        const duplicate = page?.querySelector('#modelLibraryCount, #adminModelLibraryCount');
        if (duplicate) duplicate.toggleAttribute('data-cr-count-duplicate', !!this.resultText);
      }
      if (this.config.showReset === false) this.renderActiveBar();
    }

    refreshVisibility() {
      if (!this.container) return;
      (this.config.quickChips || []).forEach(chip => {
        const el = this.container.querySelector(`[data-ml-chip="${chip.id || chip.key}"]`);
        if (el && typeof chip.visible === 'function') {
          el.hidden = !chip.visible(this.state);
        }
      });
      (this.config.advancedFields || []).forEach(field => {
        const wrap = this.container.querySelector(`[data-ml-field-wrap="${field.key}"]`);
        if (wrap && typeof field.visible === 'function') {
          wrap.hidden = !field.visible(this.state);
        }
      });
      this.syncControls();
    }

    hasActiveFilters() {
      return Object.keys(this.defaults).some(k => String(this.state[k] ?? '') !== String(this.defaults[k] ?? ''));
    }

    countAdvancedActive() {
      return (this.config.advancedFields || []).filter(f => {
        if (typeof f.visible === 'function' && !f.visible(this.state)) return false;
        return String(this.state[f.key] ?? '') !== String(this.defaults[f.key] ?? '');
      }).length;
    }

    reset({ silent = false } = {}) {
      this.state = { ...this.defaults };
      this.syncControls();
      this.syncToHash();
      if (!silent && typeof this.config.onChange === 'function') {
        this.config.onChange(this.getState(), { source: 'reset' });
      }
    }

    render() {
      if (!this.container) return;
      const t = this.t;
      const sortOpts = (this.config.sortOptions || []).map(opt =>
        `<blora-option value="${esc(opt.value)}"${optionIconAttr(opt)}>${esc(t(opt.label))}</blora-option>`
      ).join('');
      const showSearch = !this.config.hideSearch;
      const showSort = (this.config.sortOptions || []).length > 0;
      const hasAdvFields = (this.config.advancedFields || []).length > 0;

      const quickChipsHtml = (this.config.quickChips || []).map(chip => {
        const chipId = chip.id || `${chip.key}:${chip.value}`;
        const hiddenAttr = typeof chip.visible === 'function' && !chip.visible(this.state) ? 'hidden' : '';
        return `<button type="button" class="ml-filter-chip-btn" data-ml-chip="${esc(chipId)}" data-ml-chip-key="${esc(chip.key)}" data-ml-chip-val="${esc(chip.value)}" aria-pressed="false" ${hiddenAttr}>${esc(t(chip.label))}</button>`;
      }).join('');

      const viewToggleHtml = this.config.showViewToggle ? `
        <div class="ml-filter-view-toggle" role="group" aria-label="${esc(t('视图模式'))}">
          <button type="button" class="ml-filter-view-btn" data-ml-view="providers" aria-pressed="${this.view === 'providers'}" title="${esc(t('按供应商分组'))}">
            <span data-fluent-icon="folder-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            <span>${esc(t('分组'))}</span>
          </button>
          <button type="button" class="ml-filter-view-btn" data-ml-view="models" aria-pressed="${this.view === 'models'}" title="${esc(t('按模型平铺'))}">
            <span data-fluent-icon="grid-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            <span>${esc(t('平铺'))}</span>
          </button>
        </div>` : '';

      const advFieldsHtml = (this.config.advancedFields || []).map(field => {
        const hiddenAttr = typeof field.visible === 'function' && !field.visible(this.state) ? 'hidden' : '';
        if (field.type === 'date-range') {
          const sk = field.startKey || 'start';
          const ek = field.endKey || 'end';
          return `
            <div class="ml-filter-field ml-filter-field--daterange" data-ml-field-wrap="${esc(field.key || sk)}" ${hiddenAttr}>
              <span class="ml-filter-field-label">${esc(t(field.label || '日期范围'))}</span>
              <div class="ml-filter-daterange-inputs">
                <input type="date" class="blora-input ml-filter-date" data-ml-filter="${esc(sk)}" aria-label="${esc(t('开始日期'))}">
                <span class="ml-filter-date-sep">${esc(t('至'))}</span>
                <input type="date" class="blora-input ml-filter-date" data-ml-filter="${esc(ek)}" aria-label="${esc(t('结束日期'))}">
              </div>
            </div>`;
        }
        const defaultVal = this.defaults[field.key] ?? '';
        const baseOpts = [
          `<blora-option value="${esc(defaultVal)}">${esc(t(field.allLabel || '全部'))}</blora-option>`,
          ...(field.options || []).map(o => `<blora-option value="${esc(o.value)}"${optionIconAttr(o)}>${esc(t(o.label))}</blora-option>`)
        ].join('');
        return `
          <div class="ml-filter-field" data-ml-field-wrap="${esc(field.key)}" ${hiddenAttr}>
            <span class="ml-filter-field-label">${esc(t(field.label))}</span>
            <blora-select data-ml-filter="${esc(field.key)}" aria-label="${esc(t(field.label))}" placeholder="${esc(t(field.allLabel || '全部'))}">${baseOpts}</blora-select>
          </div>`;
      }).join('');

      const inlineQuick = !showSearch && !showSort && quickChipsHtml;
      const resultBarHtml = `
            <div class="ml-filter-result-bar" hidden>
              <span class="ml-filter-result-count" hidden></span>
              ${this.config.showReset === false ? '' : `<button type="button" class="blora-button ml-filter-clear-btn" data-variant="ghost" data-size="sm" data-ml-action="reset">
                ${esc(t('清空筛选'))}
              </button>`}
            </div>`;
      this.container.innerHTML = `
        <div class="ml-filter-anchor${this.config.compact ? ' is-compact' : ''}">
          <div class="ml-filter-shell ${this.sticky ? 'is-sticky' : ''}">
            <div class="ml-filter-primary">
              ${this.config.primaryLeftHtml ? `<div class="ml-filter-left">${this.config.primaryLeftHtml}</div>` : ''}
              ${inlineQuick ? `<div class="ml-filter-quick-row ml-filter-quick-row--inline">${quickChipsHtml}${resultBarHtml}</div>` : ''}
              ${showSearch ? `<blora-search class="ml-filter-search" data-ml-filter="q"
                label="${esc(t(this.config.searchLabel || '搜索'))}"
                placeholder="${esc(t(this.config.searchPlaceholder || '搜索...'))}"></blora-search>` : ''}
              ${showSort ? `<div class="ml-filter-sort-wrap">
                <blora-select class="ml-filter-sort" data-ml-filter="sort" aria-label="${esc(t('排序'))}">
                  ${sortOpts}
                </blora-select>
              </div>` : ''}
              ${hasAdvFields ? `<button type="button" class="blora-button ml-filter-more-btn" data-variant="secondary" data-size="sm"
                data-ml-action="toggle-more" aria-expanded="${this.advancedOpen}" aria-pressed="false">
                <span data-fluent-icon="options-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span class="ml-filter-more-text">${esc(t(this.config.moreLabel || '更多筛选'))}</span>
                <span class="ml-filter-more-badge" hidden>0</span>
              </button>` : ''}
              ${viewToggleHtml}
              ${this.config.primaryExtraHtml ? `<div class="ml-filter-extra">${this.config.primaryExtraHtml}</div>` : ''}
              ${this.config.stickyRightHtml ? `<div class="ml-filter-sticky-right" ${this.sticky ? '' : 'hidden'}>${this.config.stickyRightHtml}</div>` : ''}
            </div>
            ${!inlineQuick && quickChipsHtml ? `<div class="ml-filter-quick-row">${quickChipsHtml}${resultBarHtml}</div>` : ''}
            ${hasAdvFields ? `<div class="ml-filter-advanced" ${this.advancedOpen ? '' : 'hidden'}>
              <div class="ml-filter-advanced-grid">${advFieldsHtml}</div>
            </div>` : ''}
            ${!quickChipsHtml ? resultBarHtml : ''}
          </div>
        </div>
      `;
      this._anchorEl = this.container.querySelector('.ml-filter-anchor');
      if (this.config.sticky !== false) {
        this.container.classList?.add?.('ml-filter-host--sticky');
        this._ensureStickySentinel();
      } else {
        this.container.classList?.remove?.('ml-filter-host--sticky');
        this._sentinel?.remove?.();
        this._sentinel = null;
      }

      // 恢复已有动态 options
      for (const [k, items] of Object.entries(this.optionsMap)) {
        this.setOptions(k, items);
      }
      this.syncControls();
      this.setView(this.view, { silent: true });
      global.FluentIcons?.mount?.(this.container);
      if (typeof CustomEvent === 'function' && typeof this.container.dispatchEvent === 'function') {
        this.container.dispatchEvent(new CustomEvent('crewrouter:glass-content', { bubbles: true, detail: { roots: [this.container] } }));
      }
    }

    syncControls() {
      if (!this.container) return;
      this.container.querySelectorAll('[data-ml-filter]').forEach(el => {
        const key = el.dataset.mlFilter;
        const val = String(this.state[key] ?? this.defaults[key] ?? '');
        if (el.value !== val) el.value = val;
      });
      this.container.querySelectorAll('[data-ml-chip]').forEach(btn => {
        const key = btn.dataset.mlChipKey;
        const val = btn.dataset.mlChipVal;
        const active = String(this.state[key] ?? '') === String(val);
        const nextPressed = active ? 'true' : 'false';
        if (btn.getAttribute('aria-pressed') !== nextPressed) btn.setAttribute('aria-pressed', nextPressed);
        if (btn.classList.contains('is-active') !== active) btn.classList.toggle('is-active', active);
      });
      const advCount = this.countAdvancedActive();
      const moreBtn = this.container.querySelector('[data-ml-action="toggle-more"]');
      const badge = this.container.querySelector('.ml-filter-more-badge');
      if (moreBtn) {
        const expanded = String(this.advancedOpen);
        const pressed = String(this.advancedOpen || advCount > 0);
        if (moreBtn.getAttribute('aria-expanded') !== expanded) moreBtn.setAttribute('aria-expanded', expanded);
        if (moreBtn.getAttribute('aria-pressed') !== pressed) moreBtn.setAttribute('aria-pressed', pressed);
      }
      if (badge) {
        const text = String(advCount);
        if (badge.textContent !== text) badge.textContent = text;
        if (badge.hidden !== (advCount === 0)) badge.hidden = advCount === 0;
      }
      const advPanel = this.container.querySelector('.ml-filter-advanced');
      if (advPanel && advPanel.hidden !== !this.advancedOpen) advPanel.hidden = !this.advancedOpen;
      this.renderActiveBar();
    }

    renderActiveBar() {
      // Active filters are already readable from the selected controls
      // themselves. This bar only carries the result count and Reset.
      const bar = this.container?.querySelector('.ml-filter-result-bar');
      if (!bar) return;
      const active = this.hasActiveFilters();
      const barHidden = this.config.showReset === false ? !this.resultText : !active;
      const stateKey = `${barHidden}|${this.resultText}|${active}`;
      if (bar._mlActiveStateKey === stateKey) return;
      bar._mlActiveStateKey = stateKey;
      bar.hidden = barHidden;
      const count = bar.querySelector('.ml-filter-result-count');
      if (count) { count.hidden = !this.resultText; count.textContent = this.resultText || ''; }
      const clearBtn = bar.querySelector('[data-ml-action="reset"]');
      if (clearBtn) clearBtn.hidden = !active;
      this.container?.querySelector('.ml-filter-shell')?.classList.toggle('has-active-filters', active);
    }

    _bindEvents() {
      this.container.addEventListener('input', this._onInput);
      this.container.addEventListener('change', this._onChange);
      this.container.addEventListener('blora-change', this._onChange);
      this.container.addEventListener('blora-clear', this._onInput);
      this.container.addEventListener('click', this._onClick);
      this.container.addEventListener('keydown', this._onKeydown);
      window.addEventListener('resize', this._onResize, { passive: true });
      if (this.config.sticky !== false) {
        window.addEventListener('scroll', this._onScroll, { passive: true });
      }
    }

    _handleInput(e) {
      const target = e.target?.closest?.('[data-ml-filter="q"]');
      if (!target) return;
      const val = target.value ?? '';
      this.state.q = val;
      this.renderActiveBar();
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
      const emitChange = () => {
        this.syncToHash();
        this.config.onChange?.(this.getState(), { source: 'search' });
      };
      if (this._searchDebounceMs > 0) {
        this._searchTimer = setTimeout(emitChange, this._searchDebounceMs);
      } else {
        emitChange();
      }
    }

    _handleKeydown(e) {
      const target = e.target?.closest?.('[data-ml-filter="q"]');
      if (!target) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(this._searchTimer);
        this.state.q = target.value ?? '';
        this.syncToHash();
        this.renderActiveBar();
        this.config.onChange?.(this.getState(), { source: 'search' });
      }
    }

    _handleChange(e) {
      const target = e.target?.closest?.('[data-ml-filter]');
      if (!target) return;
      const key = target.dataset.mlFilter;
      const nextVal = e.detail?.value !== undefined ? e.detail.value : (target.value ?? '');
      if (key === 'q') {
        clearTimeout(this._searchTimer);
        this.state.q = nextVal;
        this.syncControls();
        this.syncToHash();
        this.config.onChange?.(this.getState(), { source: 'search' });
        return;
      }
      if (String(this.state[key] ?? '') === String(nextVal)) return;
      this.state[key] = nextVal;
      this.syncControls();
      this.syncToHash();
      this.config.onChange?.(this.getState(), { source: key });
    }

    _handleClick(e) {
      if (e.target?.closest?.('.blora-search__clear')) {
        const searchEl = e.target.closest('[data-ml-filter="q"]');
        if (searchEl) {
          setTimeout(() => {
            const val = searchEl.value ?? '';
            if (this.state.q !== val) {
              this.state.q = val;
              this.renderActiveBar();
              this.syncToHash();
              this.config.onChange?.(this.getState(), { source: 'search' });
            }
          }, 0);
          return;
        }
      }
      const chip = e.target?.closest?.('[data-ml-chip]');
      if (chip) {
        const key = chip.dataset.mlChipKey;
        const val = chip.dataset.mlChipVal;
        const cur = String(this.state[key] ?? '');
        if (cur === String(val) && this.config.requiredQuickKeys?.includes(key)) return;
        this.state[key] = cur === String(val) ? String(this.defaults[key] ?? '') : val;
        this.syncControls();
        this.syncToHash();
        this.config.onChange?.(this.getState(), { source: 'chip', key });
        return;
      }
      const viewBtn = e.target?.closest?.('[data-ml-view]');
      if (viewBtn) {
        this.setView(viewBtn.dataset.mlView, { silent: false });
        return;
      }
      const actionBtn = e.target?.closest?.('[data-ml-action]');
      if (!actionBtn) return;
      const action = actionBtn.dataset.mlAction;
      if (action === 'toggle-more') {
        this.advancedOpen = !this.advancedOpen;
        this.syncControls();
        this._syncStickyHeight();
      } else if (action === 'reset') {
        this.reset();
      }
    }

    _ensureStickySentinel() {
      const parent = this.container?.parentNode;
      if (!parent || typeof document === 'undefined') return null;
      if (this._sentinel && this._sentinel.parentNode === parent && this._sentinel.nextSibling === this.container) {
        return this._sentinel;
      }
      this._sentinel?.remove?.();
      const sentinel = document.createElement('div');
      sentinel.className = 'ml-filter-sticky-sentinel';
      sentinel.setAttribute('aria-hidden', 'true');
      parent.insertBefore(sentinel, this.container);
      this._sentinel = sentinel;
      return sentinel;
    }

    _measureStickyTop() {
      if (!this.container || typeof getComputedStyle !== 'function') {
        this._stickyTop = 12;
        return 12;
      }
      const parsed = parseFloat(getComputedStyle(this.container).top);
      this._stickyTop = Number.isFinite(parsed) ? parsed : 12;
      return this._stickyTop;
    }

    _isVisibleForSticky() {
      const anchor = this._anchorEl?.isConnected ? this._anchorEl : this.container?.querySelector('.ml-filter-anchor');
      this._anchorEl = anchor || null;
      if (!anchor || anchor.offsetParent === null) return false;
      const rect = anchor.getBoundingClientRect();
      return rect.width > 0;
    }

    _scheduleStickyCheck() {
      if (this._stickyRaf) return;
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame.bind(window) : (fn => setTimeout(fn, 16));
      this._stickyRaf = raf(() => {
        this._stickyRaf = 0;
        this.recheckSticky();
      });
    }

    recheckSticky() {
      if (this.config.sticky === false) {
        this._applySticky(false);
        return;
      }
      if (this.container?.closest?.('.page:not(.active)')) {
        this._applySticky(false);
        return;
      }
      const visible = this._isVisibleForSticky();
      if (!visible) {
        this._applySticky(false);
        return;
      }
      const sentinel = this._ensureStickySentinel();
      if (!sentinel) return;
      const top = this._stickyTop ?? this._measureStickyTop();
      const sRect = sentinel.getBoundingClientRect();
      const hostRect = this.container.getBoundingClientRect();
      this._applySticky(sRect.bottom <= top + 0.5 && hostRect.bottom > top + 4);
    }

    _initStickyObserver() {
      this._observer?.disconnect?.();
      if (this.config.sticky === false) return;
      const sentinel = this._ensureStickySentinel();
      if (!sentinel) return;
      const top = this._measureStickyTop();
      if (typeof IntersectionObserver === 'function') {
        this._observer = new IntersectionObserver(() => {
          this.recheckSticky();
        }, { rootMargin: `-${Math.round(top)}px 0px 0px 0px`, threshold: [0, 1] });
        this._observer.observe(sentinel);
      }
      this.recheckSticky();
    }

    _setSticky(flag) {
      this._applySticky(!!flag && this._isVisibleForSticky());
    }

    _applySticky(next) {
      if (next === this.sticky) return;
      this.sticky = next;
      const shell = this.container?.querySelector('.ml-filter-shell');
      const stickyRight = this.container?.querySelector('.ml-filter-sticky-right');
      if (!shell) return;
      shell.classList.toggle('is-sticky', next);
      if (stickyRight) stickyRight.hidden = !next;
      if (global.CrewRouterLiquid?.requestScan) {
        if (next) global.CrewRouterLiquid.requestScan(shell);
      } else if (global.CrewRouterLiquid?.scan && next) {
        global.CrewRouterLiquid.scan(shell);
      }
      if (typeof CustomEvent === 'function' && typeof shell.dispatchEvent === 'function') {
        shell.dispatchEvent(new CustomEvent('crewrouter:glass-content', { bubbles: true, detail: { roots: [shell] } }));
      }
    }

    _syncStickyHeight() {
      // Native position: sticky keeps the filter bar in document flow; no placeholder height needed.
    }

    _syncStickyPosition() {
      this._measureStickyTop();
      this.recheckSticky();
    }

    restoreFromHash() {
      const prefix = this.config.hashPrefix;
      if (!prefix || typeof window === 'undefined') return;
      const hash = window.location?.hash || '';
      if (!hash.startsWith(prefix)) return;
      const qIdx = hash.indexOf('?');
      if (qIdx < 0) return;
      const params = new URLSearchParams(hash.slice(qIdx + 1));
      for (const key of Object.keys(this.defaults)) {
        if (!params.has(key)) continue;
        const value = params.get(key);
        if (this.config.requiredQuickKeys?.includes(key) && !this.config.quickChips?.some(chip => chip.key === key && String(chip.value) === value)) continue;
        this.state[key] = value;
      }
    }

    syncToHash() {
      const prefix = this.config.hashPrefix;
      if (!prefix || typeof window === 'undefined' || !window.history?.replaceState) return;
      const hash = window.location?.hash || '';
      if (!hash.startsWith(prefix)) return;
      const qIdx = hash.indexOf('?');
      const base = qIdx >= 0 ? hash.slice(0, qIdx) : hash;
      const params = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : '');
      for (const key of Object.keys(this.defaults)) {
        const val = String(this.state[key] ?? '');
        const def = String(this.defaults[key] ?? '');
        if (val !== def && val !== '') params.set(key, val);
        else params.delete(key);
      }
      const qs = params.toString();
      const nextHash = qs ? `${base}?${qs}` : base;
      if (nextHash !== hash) {
        window.history.replaceState(null, '', nextHash);
      }
    }
  }

  global.ModelLibraryFilterBar = ModelLibraryFilterBar;
  global.PageFilterBar = ModelLibraryFilterBar;
})(typeof window !== 'undefined' ? window : globalThis);
