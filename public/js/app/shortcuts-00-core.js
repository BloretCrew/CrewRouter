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
    'linear-gradient(135deg, #f18be3 0%, #d18cff 48%, #a87bff 100%)',
    'linear-gradient(135deg, #ffa37d 0%, #ff8a67 50%, #ff7451 100%)',
    'linear-gradient(135deg, #5bb5ff 0%, #3d92ff 50%, #2875f5 100%)',
    'linear-gradient(135deg, #5fe0a6 0%, #35c98a 55%, #1cae73 100%)',
    'linear-gradient(135deg, #ffd86b 0%, #ffbe3a 55%, #f3a018 100%)',
    'linear-gradient(135deg, #ff8d9e 0%, #ff6b82 55%, #ef4e6d 100%)',
    'linear-gradient(135deg, #8e9bff 0%, #6c7bff 55%, #4d5cf0 100%)',
    'linear-gradient(135deg, #63e2e8 0%, #35c9d6 55%, #1aa9bd 100%)',
  ];

  const PLAY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.6c0-1.1 1.2-1.8 2.2-1.2l9.5 5.9c1 .6 1 2 0 2.6l-9.5 5.9c-1 .6-2.2-.1-2.2-1.2V5.6Z" fill="currentColor"/></svg>';
  const ROCKET_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M39.8 8.2c-6.5.2-12.5 2.7-17.1 7.3l-3.3 3.3-5.6-.9c-1-.2-2 .2-2.7.9l-4 4c-.8.8-.6 2.1.4 2.6l5.8 2.7 5.7 5.7 2.7 5.8c.5 1 1.8 1.2 2.6.4l4-4c.7-.7 1.1-1.7.9-2.7l-.9-5.6 3.3-3.3c4.6-4.6 7.1-10.6 7.3-17.1 0-1.7-1.4-3.1-3.1-3.1ZM31.5 21.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Z" fill="currentColor"/><path d="M12.4 31.4c-2.3 1-4.1 3.4-4.8 6.9 3.5-.7 5.9-2.5 6.9-4.8l-2.1-2.1ZM18.6 35.6c-1 2.3-3.4 4.1-6.9 4.8.7-3.5 2.5-5.9 4.8-6.9l2.1 2.1Z" fill="currentColor" opacity=".72"/></svg>';
  const WAND_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M27.6 9.4 38.6 20.4 19.4 39.6a2 2 0 0 1-2.8 0l-8.2-8.2a2 2 0 0 1 0-2.8L27.6 9.4Z" fill="currentColor" opacity=".35"/><path d="m29 8 11 11-3 3-11-11 3-3ZM11.8 7.2 13 10l2.8 1.2L13 12.4l-1.2 2.8-1.2-2.8L7.8 11.2 10.6 10l1.2-2.8ZM36.2 29.2 37.4 32l2.8 1.2-2.8 1.2-1.2 2.8-1.2-2.8-2.8-1.2 2.8-1.2 1.2-2.8ZM17.2 14.2l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8.8-1.9Z" fill="currentColor"/></svg>';
  const PHOTO_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="7" y="10" width="34" height="28" rx="7" fill="currentColor" opacity=".28"/><circle cx="17" cy="19" r="3" fill="currentColor"/><path d="m11 34 8.4-8.4a2 2 0 0 1 2.8 0L26 29.4l3.6-3.6a2 2 0 0 1 2.8 0L37 30.4V34H11Z" fill="currentColor"/></svg>';
  const SEARCH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16 16 4.2 4.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  const PHONE_BACK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.8 4.8 7.6 12l7.2 7.2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const PLUS_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  const MENU_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  let tileMenuBound = false;

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function hashString(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return Math.abs(hash);
  }

  function tileGradient(item) {
    const seed = `${item?.id || ''}|${item?.name || ''}|${item?.icon || ''}`;
    return TILE_GRADIENTS[hashString(seed) % TILE_GRADIENTS.length];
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
      state.loading = true;
      state.error = '';
      this._renderShortcuts();
      try {
        state.data = await this._scApi('/api/user/shortcuts');
        state.error = '';
      } catch (error) {
        state.error = error.message || t('加载快捷指令失败');
      } finally {
        state.loading = false;
        this._renderShortcuts();
      }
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

    _scFilterShortcutsBySearch(items, query) {
      const q = String(query || '').trim().toLowerCase();
      if (!q) return items;
      return items.filter(item => `${item.name || ''} ${item.description || ''} ${item.id || ''}`.toLowerCase().includes(q));
    },

    _scShortcutTileHtml(item) {
      const state = this._scState();
      const id = esc(item.id);
      const enabled = item.enabled !== false;
      const triggers = Array.isArray(item.triggers) ? item.triggers : [];
      const actionCount = (item.config?.actions || []).length;
      const last = item.last_run;
      const selected = state.selected?.has(String(item.id));
      const vm = item.virtual_model;
      const bg = tileGradient(item);
      return `
        <article class="sc-tile sc-tile--shortcut${enabled ? '' : ' is-disabled'}${selected ? ' is-selected' : ''}" style="--sc-tile-bg:${bg}" data-sc-id="${id}">
          <button type="button" class="sc-tile__main" onclick="app._scTileClick(event, '${id}')" aria-label="${esc(item.name || id)}">
            <span class="sc-tile__top">
              <span class="sc-tile__icon">${this._scTileIconHtml(item)}</span>
              ${state.selectMode ? `<span class="sc-tile__check${selected ? ' is-checked' : ''}">${selected ? '✓' : ''}</span>` : ''}
            </span>
            <span class="sc-tile__name">${esc(item.name || id)}</span>
            ${item.description ? `<span class="sc-tile__desc">${esc(item.description)}</span>` : ''}
            <span class="sc-tile__chips">
              ${vm ? `<span class="sc-tile__chip">virtual/${esc(item.id)}</span>` : ''}
              ${triggers.length ? triggers.slice(0, 2).map(tr => `<span class="sc-tile__chip">${esc(tr.type === 'virtual_model' ? t('虚拟模型') : this._scTriggerName(tr.type))}</span>`).join('') : `<span class="sc-tile__chip">${t('仅手动')}</span>`}
              ${actionCount ? `<span class="sc-tile__chip">${t('动作')} ${actionCount}</span>` : ''}
            </span>
            ${!enabled ? `<span class="sc-tile__badge">${t('已停用')}</span>` : ''}
            ${last ? `<span class="sc-tile__status ${last.status === 'success' ? 'is-ok' : (last.status === 'running' ? 'is-running' : 'is-fail')}" title="${esc(last.status || '')}"></span>` : ''}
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
      const filtered = this._scFilterShortcutsBySearch(this._scViewFilter(items, view), query);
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
      return `<div class="sc-grid">${filtered.map(item => this._scShortcutTileHtml(item)).join('')}</div>`;
    },

    _scSidebarItemHtml(view, icon, label, count, countClass = '') {
      const state = this._scState();
      const active = (state.view || 'all') === view;
      return `<button type="button" class="sc-sidebar__item${active ? ' is-active' : ''}" onclick="app._scSetView('${view}')">
        <span class="sc-sidebar__icon" aria-hidden="true"><span data-fluent-icon="${icon}" data-fluent-size="20"></span></span>
        <span class="sc-sidebar__label">${esc(label)}</span>
        ${count != null ? `<span class="sc-sidebar__count ${countClass}">${esc(count)}</span>` : ''}
      </button>`;
    },

    _renderShortcuts() {
      const root = document.getElementById('shortcutsRoot');
      if (!root) return;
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
        <div class="sc-workbench sc-workbench--library">
          <aside class="sc-sidebar${state.sidebarOpen ? ' is-open' : ''}">
            <div class="sc-sidebar__top">
              <div class="sc-window-dots" aria-hidden="true"><span class="is-red"></span><span class="is-yellow"></span><span class="is-green"></span></div>
              <div class="sc-sidebar__tools">
                <button type="button" class="sc-sidebar__tool" title="${esc(t('新建快捷指令'))}" aria-label="${esc(t('新建快捷指令'))}" onclick="app.openShortcutEditor(null)"><span data-fluent-icon="folder-20-regular" data-fluent-size="18"></span></button>
                <button type="button" class="sc-sidebar__tool sc-sidebar__collapse" title="${esc(t('收起侧栏'))}" aria-label="${esc(t('收起侧栏'))}" onclick="app._scToggleSidebar(false)"><span data-fluent-icon="board-20-regular" data-fluent-size="18"></span></button>
              </div>
            </div>
            <nav class="sc-sidebar__nav">
              ${this._scSidebarItemHtml('center', 'library-20-regular', t('快捷指令中心'), null)}
              ${this._scSidebarItemHtml('automation', 'arrow-clockwise-20-regular', t('自动化'), counts.automation)}
              <div class="sc-sidebar__section">${t('资料库')}</div>
              ${this._scSidebarItemHtml('all', 'board-20-regular', t('所有快捷指令'), counts.all)}
              ${this._scSidebarItemHtml('shared', 'share-20-regular', t('共享表单'), counts.shared)}
              ${this._scSidebarItemHtml('quick', 'flash-20-regular', t('快速操作'), counts.quick)}
            </nav>
            <div class="sc-sidebar__footer">
              <button type="button" class="sc-sidebar__foot-btn" onclick="app.openShortcutGenerateDialog()">
                <span data-fluent-icon="sparkle-20-regular" data-fluent-size="18"></span>
                <span>${t('由 Blora Agent 生成')}</span>
              </button>
              <button type="button" class="sc-sidebar__foot-btn" onclick="app.navigateTo('modelLibrary')">
                <span data-fluent-icon="home-20-regular" data-fluent-size="18"></span>
                <span>${t('返回控制台')}</span>
              </button>
            </div>
          </aside>
          <button type="button" class="sc-sidebar-overlay${state.sidebarOpen ? ' is-open' : ''}" aria-label="${esc(t('关闭侧栏'))}" onclick="app._scToggleSidebar(false)"></button>
          <main class="sc-main">
            <div class="sc-mobile-topbar">
              <button type="button" class="sc-mobile-round" aria-label="${esc(t('菜单'))}" onclick="app._scToggleSidebar(true)">${PHONE_BACK_SVG}</button>
              <button type="button" class="sc-mobile-select-btn" onclick="app._scToggleSelectMode()">${state.selectMode ? t('完成') : t('选择')}</button>
            </div>
            <header class="sc-toolbar">
              <button type="button" class="sc-toolbar__menu" aria-label="${esc(t('菜单'))}" onclick="app._scToggleSidebar(true)">${MENU_SVG}</button>
              <h1 class="sc-toolbar__title">${esc(title)}</h1>
              <div class="sc-toolbar__actions">
                <button type="button" class="sc-toolbar__add" title="${esc(t('新建快捷指令'))}" aria-label="${esc(t('新建快捷指令'))}" onclick="app.openShortcutEditor(null)">${PLUS_SVG}</button>
                <div class="sc-view-toggle" role="group" aria-label="${esc(t('视图'))}">
                  <button type="button" class="${(state.layout || 'grid') === 'grid' ? 'is-active' : ''}" title="${esc(t('网格视图'))}" onclick="app._scSetLayout('grid')"><span data-fluent-icon="grid-20-regular" data-fluent-size="18"></span></button>
                  <button type="button" class="${state.layout === 'list' ? 'is-active' : ''}" title="${esc(t('列表视图'))}" onclick="app._scSetLayout('list')"><span data-fluent-icon="list-20-regular" data-fluent-size="18"></span></button>
                </div>
                <label class="sc-search">
                  <span class="sc-search__icon" aria-hidden="true">${SEARCH_SVG}</span>
                  <input id="scSearchInput" type="search" value="${esc(state.search)}" placeholder="${esc(t('搜索'))}" aria-label="${esc(t('搜索快捷指令'))}" autocomplete="off" oninput="app.filterShortcuts(this.value)">
                </label>
              </div>
            </header>
            <div class="sc-mobile-title">
              <h1>${esc(title)}</h1>
              <button type="button" class="sc-view-toggle sc-view-toggle--mobile" role="group">
                <button type="button" class="${(state.layout || 'grid') === 'grid' ? 'is-active' : ''}" onclick="app._scSetLayout('grid')"><span data-fluent-icon="grid-20-regular" data-fluent-size="18"></span></button>
                <button type="button" class="${state.layout === 'list' ? 'is-active' : ''}" onclick="app._scSetLayout('list')"><span data-fluent-icon="list-20-regular" data-fluent-size="18"></span></button>
              </button>
            </div>
            <div class="sc-mobile-search">
              <label class="sc-search">
                <span class="sc-search__icon" aria-hidden="true">${SEARCH_SVG}</span>
                <input type="search" value="${esc(state.search)}" placeholder="${esc(t('搜索'))}" aria-label="${esc(t('搜索快捷指令'))}" autocomplete="off" oninput="app.filterShortcuts(this.value)">
              </label>
            </div>
            ${state.error ? `<div class="sc-inline-error">${esc(state.error)}</div>` : ''}
            <section class="sc-content" id="scGridHost">${contentHtml}</section>
            ${state.selectMode ? '' : `<button type="button" class="sc-fab" title="${esc(t('新建快捷指令'))}" aria-label="${esc(t('新建快捷指令'))}" onclick="app.openShortcutEditor(null)">${PLUS_SVG}</button>`}
            ${selectBar}
          </main>
        </div>`);
      window.FluentIcons?.mount?.(root);
    },

    filterShortcuts(value) {
      const state = this._scState();
      state.search = String(value || '');
      const host = document.getElementById('scGridHost');
      if (!host) return;
      const data = state.data || { shortcuts: [], templates: [] };
      const items = Array.isArray(data.shortcuts) ? data.shortcuts : [];
      setHTML(host, this._scContentHtml(data, items));
      window.FluentIcons?.mount?.(host);
    },

    filterRoutingGroups(value) { this.filterShortcuts(value); },

    _scSetView(view) {
      const state = this._scState();
      state.view = view;
      state.sidebarOpen = false;
      state.selectMode = false;
      state.selected = new Set();
      this._renderShortcuts();
    },

    _scSetLayout(layout) {
      const state = this._scState();
      state.layout = layout === 'list' ? 'list' : 'grid';
      this._renderShortcuts();
    },

    _scToggleSidebar(open) {
      const state = this._scState();
      state.sidebarOpen = open === undefined ? !state.sidebarOpen : !!open;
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
        this._renderShortcuts();
        return;
      }
      this.openShortcutEditor(id);
    },

    _scSelectAllVisible() {
      const state = this._scState();
      const data = state.data || {};
      const items = this._scFilterShortcutsBySearch(this._scViewFilter(Array.isArray(data.shortcuts) ? data.shortcuts : [], state.view || 'all'), state.search);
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
