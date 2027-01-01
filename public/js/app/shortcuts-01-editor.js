// public/js/app/shortcuts-01-editor.js — 快捷指令编辑器：Apple 快捷指令工作台、触发器、动作链、输出与预览。
(function (parts) {
  'use strict';

  const AUTO_SAVE_DELAY_MS = 700;
  const WEEKDAYS = [['mon', '周一'], ['tue', '周二'], ['wed', '周三'], ['thu', '周四'], ['fri', '周五'], ['sat', '周六'], ['sun', '周日']];
  const CONDITION_OPS = [
    ['equals', '等于'], ['not_equals', '不等于'], ['contains', '包含'], ['not_contains', '不包含'],
    ['gt', '大于'], ['gte', '大于等于'], ['lt', '小于'], ['lte', '小于等于'], ['exists', '存在'], ['empty', '为空'],
  ];

  const LIBRARY_CATEGORIES = [
    ['all', '所有操作', 'board-20-regular', 'var(--accent-ink)'],
    ['automation', '自动化', 'arrow-clockwise-20-regular', 'var(--accent-ink)'],
    ['script', '脚本', 'code-20-regular', 'var(--accent-ink)'],
    ['control', '控制', 'options-20-regular', 'var(--accent-ink)'],
    ['device', '设备', 'desktop-20-regular', 'var(--accent-ink)'],
    ['location', '位置', 'navigation-20-regular', 'var(--accent-ink)'],
    ['media', '媒体', 'image-20-regular', 'var(--accent-ink)'],
    ['share', '共享', 'share-20-regular', 'var(--accent-ink)'],
    ['documents', '文稿', 'document-20-regular', 'var(--accent-ink)'],
    ['web', '网页', 'globe-20-regular', 'var(--accent-ink)'],
  ];

  const CATEGORY_ACTIONS = {
    automation: ['if', 'delay', 'notify'],
    script: ['if', 'set_variable', 'format_text', 'delay'],
    control: ['if', 'delay', 'modify_request'],
    device: ['http', 'notify'],
    location: [],
    media: ['generate'],
    share: ['notify'],
    documents: ['format_text', 'set_variable'],
    web: ['http', 'plugin_tool'],
  };

  const CATEGORY_TRIGGERS = {
    automation: ['schedule', 'webhook', 'gateway', 'virtual_model'],
    location: ['gateway'],
    share: ['webhook'],
  };

  const PINNED_ACTIONS = ['generate', 'notify', 'http'];
  const SCRIPT_ACTIONS = ['if', 'set_variable', 'format_text', 'delay'];
  const MODEL_ACTIONS = ['route', 'plugin_tool', 'modify_request'];

  const ACTION_DESCRIPTIONS = {
    route: '把多个模型组合成有序回退队列，支持策略、条件规则、意图分类与模板。',
    generate: '用指定模型生成文本，结果可交给后续动作或直接输出。',
    modify_request: '改写模型、系统提示词、推理强度等请求参数。',
    if: '根据变量或上一步输出选择执行 then / else 分支。',
    set_variable: '把文本、数值或 JSON 保存为变量供后续步骤使用。',
    format_text: '用模板拼接变量、输入与上一步输出。',
    delay: '等待一段时间后继续，最长 30 秒。',
    http: '向外部地址发送受控请求，结果可作为变量或输出。',
    notify: '发送站内通知，可选同时使用 Bark 等通知渠道。',
    plugin_tool: '调用当前用户可用的插件工具。',
  };

  const PARAM_CHIP = (text) => `<span class="sc-param">${esc(text)}</span>`;
  const PLUS_INLINE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  const PLAY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.6c0-1.1 1.2-1.8 2.2-1.2l9.5 5.9c1 .6 1 2 0 2.6l-9.5 5.9c-1 .6-2.2-.1-2.2-1.2V5.6Z" fill="currentColor"/></svg>';
  const BACK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.8 4.8 7.6 12l7.2 7.2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M9.5 6.5V4.8c0-.7.5-1.3 1.3-1.3h2.4c.8 0 1.3.6 1.3 1.3v1.7M6.5 6.5l.8 12.2c.1 1 .9 1.8 2 1.8h5.4c1.1 0 1.9-.8 2-1.8l.8-12.2M10 10.5v6M14 10.5v6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const GRIP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8.5" cy="6" r="1.5" fill="currentColor"/><circle cx="15.5" cy="6" r="1.5" fill="currentColor"/><circle cx="8.5" cy="12" r="1.5" fill="currentColor"/><circle cx="15.5" cy="12" r="1.5" fill="currentColor"/><circle cx="8.5" cy="18" r="1.5" fill="currentColor"/><circle cx="15.5" cy="18" r="1.5" fill="currentColor"/></svg>';
  const SEARCH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16 16 4.2 4.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  const WAND_SVG = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="m29 8 11 11-3 3-11-11 3-3Z" fill="currentColor"/><path d="M27.6 14.4 33.6 20.4 19.4 34.6a2 2 0 0 1-2.8 0l-3.2-3.2a2 2 0 0 1 0-2.8L27.6 14.4Z" fill="currentColor" opacity=".5"/><path d="M11.8 7.2 13 10l2.8 1.2L13 12.4l-1.2 2.8-1.2-2.8L7.8 11.2 10.6 10l1.2-2.8ZM36.2 29.2 37.4 32l2.8 1.2-2.8 1.2-1.2 2.8-1.2-2.8-2.8-1.2 2.8-1.2 1.2-2.8Z" fill="currentColor"/></svg>';

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function parseList(value) {
    return String(value || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value == null ? null : value));
  }

  function newTrigger(type) {
    const id = `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    if (type === 'schedule') return { id, type, enabled: true, config: { type: 'daily', time: '09:00', timezone: 'Asia/Shanghai' } };
    if (type === 'gateway') return { id, type, enabled: true, config: { conditions: {}, priority: 100, delivery: 'auto' } };
    if (type === 'virtual_model') return { id, type, enabled: true, config: { name: '', description: '', icon: 'flash-20-regular' } };
    if (type === 'webhook') return { id, type, enabled: true, config: {} };
    return { id, type: 'manual', enabled: true, config: {} };
  }

  function newAction(type) {
    const id = `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const base = { id, type, config: {} };
    switch (type) {
      case 'route': base.config = { routing: 'order', members: [], rules: [], classifier: '', template: '' }; break;
      case 'generate': base.config = { model_id: '', prompt: '{{input.text}}', system: '', max_tokens: 1024 }; break;
      case 'if': base.config = { condition: { value: '{{input.text}}', op: 'exists', compare: '' }, then: [], else: [] }; break;
      case 'set_variable': base.config = { name: 'result', value: '{{last}}' }; break;
      case 'format_text': base.config = { template: '{{last}}' }; break;
      case 'delay': base.config = { ms: 1000 }; break;
      case 'http': base.config = { method: 'GET', url: '', headers: {}, timeout_ms: 15000 }; break;
      case 'notify': base.config = { title: '快捷指令通知', body: '{{last}}', channel: 'inapp' }; break;
      case 'plugin_tool': base.config = { name: '', args: {} }; break;
      case 'modify_request': base.config = { system_append: '' }; break;
      default: break;
    }
    return base;
  }

  function truncate(text, max = 42) {
    const str = String(text == null ? '' : text);
    return str.length > max ? `${str.slice(0, max - 1)}…` : str;
  }

  function isMobileEditor() {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches;
  }

  Object.assign(parts, {
    _scEditorState() { return this._shortcutEditor || null; },

    _scCatalogById() {
      const map = new Map();
      for (const m of (this._scState().data?.catalog || [])) map.set(String(m.id), m);
      return map;
    },

    openShortcutEditorFromTemplate(kind) {
      const state = this._scState();
      const template = (state.data?.templates || []).find(x => x.kind === kind);
      if (!template || !template.group || !template.group.members.length) {
        this.showToast(template ? this._rgTemplateNeedText(template) : t('模板不可用'), 'error');
        return;
      }
      const members = template.group.members.map(m => ({ model_id: typeof m === 'string' ? m : m.model_id, enabled: true, weight: 1 }));
      const draft = {
        name: template.name,
        description: template.desc || '',
        icon: 'flash-20-regular',
        enabled: true,
        triggers: [newTrigger('virtual_model')],
        config: {
          version: 1,
          variables: {},
          actions: [{ id: 'route', type: 'route', config: { routing: template.group.routing || 'order', members, rules: clone(template.group.rules || []), classifier: template.group.classifier || '', template: template.kind } }],
          output: { source: '', format: 'auto' }
        }
      };
      draft.triggers[0].config.name = template.name;
      this.openShortcutEditor(draft, { isNew: true });
    },

    openRoutingGroupEditorFromTemplate(kind) { this.openShortcutEditorFromTemplate(kind); },

    openShortcutEditor(idOrDraft, options = {}) {
      const previous = this._scEditorState();
      if (previous?.saveTimer) clearTimeout(previous.saveTimer);
      let draft;
      let isNew = !!options.isNew;
      let existingId = '';
      let initialDraftStored = false;
      let initialPendingDraft = false;
      if (typeof idOrDraft === 'string' && idOrDraft) {
        const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(idOrDraft));
        if (!item) {
          this.showToast(t('快捷指令不存在'), 'error');
          return;
        }
        existingId = item.id;
        const pending = item.draft_payload && typeof item.draft_payload === 'object' ? clone(item.draft_payload) : null;
        const src = pending || item;
        draft = clone({
          name: src.name || '',
          description: src.description || '',
          icon: src.icon || 'flash-20-regular',
          enabled: src.enabled !== false,
          triggers: (src.triggers || []).map(tr => ({ id: tr.id, type: tr.type, enabled: tr.enabled !== false, config: tr.config || {}, webhook_url: tr.webhook_url })),
          config: src.config || { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } }
        });
        if (pending) {
          const liveTriggers = new Map((item.triggers || []).map(tr => [String(tr.id), tr]));
          draft.triggers.forEach(tr => {
            const live = liveTriggers.get(String(tr.id));
            if (live?.webhook_url) tr.webhook_url = live.webhook_url;
          });
        }
        initialDraftStored = item.draft === true;
        initialPendingDraft = !!(item.pending_draft === true || pending);
      } else if (idOrDraft && typeof idOrDraft === 'object') {
        const src = clone(idOrDraft);
        draft = {
          name: src.name || '',
          description: src.description || src.note || '',
          icon: src.icon || 'flash-20-regular',
          enabled: src.enabled !== false,
          triggers: Array.isArray(src.triggers) && src.triggers.length ? src.triggers.map(tr => ({ id: tr.id, type: tr.type, enabled: tr.enabled !== false, config: tr.config || {}, webhook_url: tr.webhook_url })) : [newTrigger('manual')],
          config: src.config && typeof src.config === 'object'
            ? {
              version: 1,
              variables: src.config.variables || {},
              actions: Array.isArray(src.config.actions) ? src.config.actions : [],
              output: src.config.output || { source: '', format: 'auto' },
            }
            : { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } },
        };
        isNew = options.isNew !== false;
      } else {
        draft = {
          name: '',
          description: '',
          icon: 'flash-20-regular',
          enabled: true,
          triggers: [newTrigger('manual')],
          config: { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } },
        };
        isNew = true;
      }
      if (!Array.isArray(draft.config.actions)) draft.config.actions = [];
      if (!draft.config.output) draft.config.output = { source: '', format: 'auto' };
      if (!Array.isArray(draft.triggers)) draft.triggers = [];
      this._shortcutEditor = {
        id: existingId,
        isNew,
        draft,
        error: '',
        saving: false,
        savingPromise: null,
        saveTimer: null,
        saveState: existingId ? (initialDraftStored || initialPendingDraft ? 'draft' : 'saved') : 'idle',
        saveError: '',
        draftStored: initialDraftStored,
        lastSaveWasDraft: initialDraftStored || initialPendingDraft,
        lastSavedSignature: '',
        lastSavedAt: 0,
        revision: 0,
        _closing: false,
        _deleted: false,
        preview: null,
        previewError: '',
        previewInput: '{{input.text}}',
        previewText: '你好，请帮我总结一下今天的安排',
        previewing: false,
        dialog: null,
        tab: 'library',
        libraryCategory: 'all',
        librarySearch: '',
        expandedAction: null,
        expandedTrigger: null,
        panelMobileOpen: false,
        history: [],
        future: [],
      };
      this._shortcutEditor._pushIn = true;
      this._shortcutEditor.lastSavedSignature = JSON.stringify(this._scEditorPayload());
      this._scState().sidebarOpen = false;
      this._scBindUnloadAutoSave();
      this._scPrimeCsrfToken();
      this._renderShortcutEditor();
      const titleInput = document.getElementById('scEditorTitleInput');
      if (titleInput && !existingId && !draft.name) setTimeout(() => titleInput.focus?.(), 320);
    },

    /* ---------- 撤销 / 重做 ---------- */

    _scSnapshot() {
      const editor = this._scEditorState();
      if (!editor) return '';
      return JSON.stringify({ actions: editor.draft.config.actions, triggers: editor.draft.triggers });
    },

    _scPushHistory(snapshot) {
      const editor = this._scEditorState();
      if (!editor) return;
      const snap = snapshot !== undefined ? snapshot : this._scSnapshot();
      editor.history = editor.history || [];
      editor.future = [];
      if (editor.history[editor.history.length - 1] === snap) return;
      editor.history.push(snap);
      if (editor.history.length > 60) editor.history.shift();
      this._scSyncEditorChrome();
    },

    _scRestoreSnapshot(snapshot) {
      const editor = this._scEditorState();
      if (!editor || !snapshot) return;
      try {
        const data = JSON.parse(snapshot);
        editor.draft.config.actions = data.actions || [];
        editor.draft.triggers = data.triggers || [];
        editor.expandedAction = null;
        editor.expandedTrigger = null;
        if (document.querySelector('#shortcutsRoot .sc-workbench--editor')) {
          this._scRefreshCanvas();
        } else {
          this._renderShortcutEditor();
        }
        this._scMarkDirty();
      } catch (_) { /* ignore */ }
    },

    _scUndo() {
      const editor = this._scEditorState();
      if (!editor || !(editor.history || []).length) return;
      editor.future = editor.future || [];
      editor.future.push(this._scSnapshot());
      const snapshot = editor.history.pop();
      this._scRestoreSnapshot(snapshot);
    },

    _scRedo() {
      const editor = this._scEditorState();
      if (!editor || !(editor.future || []).length) return;
      editor.history = editor.history || [];
      editor.history.push(this._scSnapshot());
      const snapshot = editor.future.pop();
      this._scRestoreSnapshot(snapshot);
    },

    /* ---------- 元数据 / 触发器 / 动作编辑 ---------- */

    _scSetMeta(field, value) {
      const editor = this._scEditorState();
      if (!editor) return;
      const prev = field === 'enabled' ? editor.draft.enabled !== false : editor.draft[field];
      const next = field === 'enabled' ? !!value : value;
      if (field === 'name' || field === 'description') {
        if (String(prev ?? '') === String(next ?? '')) return;
      } else if (JSON.stringify(prev) === JSON.stringify(next)) {
        return;
      }
      editor.draft[field] = next;
      if (field === 'name' || field === 'description') this._scSyncMetaInputs(field, next);
      if (field === 'icon') {
        const iconEl = document.querySelector('#shortcutsRoot .sc-editor-top .sc-editor-icon');
        if (iconEl) iconEl.innerHTML = this._scTileIconHtml(editor.draft);
        this._refreshEditorPanelOnly();
      }
      this._scMarkDirty();
    },

    _scSyncMetaInputs(field, value) {
      const text = String(value == null ? '' : value);
      if (field === 'name') {
        this._scSyncTitleInput(value);
        const infoName = document.getElementById('scInfoNameInput');
        if (infoName && infoName.value !== text) infoName.value = text;
      } else if (field === 'description') {
        const comment = document.querySelector('#shortcutsRoot .sc-comment-card__input');
        if (comment && comment.value !== text) comment.value = text;
        const infoDesc = document.getElementById('scInfoDescriptionInput');
        if (infoDesc && infoDesc.value !== text) infoDesc.value = text;
      }
    },

    _scSyncTitleInput(value) {
      const input = document.getElementById('scEditorTitleInput');
      if (input && input.value !== String(value || '')) input.value = String(value || '');
      if (!input) return;
      if (this._scTitleResizePending) return;
      this._scTitleResizePending = true;
      const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
      raf(() => {
        this._scTitleResizePending = false;
        const el = document.getElementById('scEditorTitleInput');
        if (el) this._scResizeEditorTitle(el);
      });
    },

    _scResizeEditorTitle(input) {
      if (!input) return;
      if (!this._scTitleFontCache) this._scTitleFontCache = new WeakMap();
      let font = this._scTitleFontCache.get(input);
      if (!font) {
        const cs = getComputedStyle(input);
        font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        this._scTitleFontCache.set(input, font);
      }
      if (!this._scTitleMeasureCtx) this._scTitleMeasureCtx = document.createElement('canvas').getContext('2d');
      const ctx = this._scTitleMeasureCtx;
      ctx.font = font;
      const text = input.value || input.placeholder || '标题';
      const w = ctx.measureText(text).width + 18;
      const nextWidth = `${Math.round(Math.min(520, Math.max(70, w)))}px`;
      if (input.style.width !== nextWidth) input.style.width = nextWidth;
    },

    _scSetIcon(icon) {
      const editor = this._scEditorState();
      if (!editor || editor.draft.icon === icon) return;
      editor.draft.icon = icon;
      const iconEl = document.querySelector('#shortcutsRoot .sc-editor-top .sc-editor-icon');
      if (iconEl) iconEl.innerHTML = this._scTileIconHtml(editor.draft);
      this._refreshEditorPanelOnly();
      this._scMarkDirty();
    },

    _scSetPreviewText(value) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.previewText = value;
    },

    _scToggleActionExpand(index) {
      const editor = this._scEditorState();
      if (!editor) return;
      const prev = editor.expandedAction;
      const prevTrigger = editor.expandedTrigger;
      const next = (prev !== null && prev !== undefined && Number(prev) === Number(index)) ? null : Number(index);
      editor.expandedAction = next;
      editor.expandedTrigger = null;
      if (this._scPatchCardExpand('action', prev, false) && this._scPatchCardExpand('trigger', prevTrigger, false)) {
        if (next === null || this._scPatchCardExpand('action', next, true)) return;
      }
      this._renderShortcutEditor();
    },

    _scToggleTriggerExpand(index) {
      const editor = this._scEditorState();
      if (!editor) return;
      const prev = editor.expandedTrigger;
      const prevAction = editor.expandedAction;
      const next = (prev !== null && prev !== undefined && Number(prev) === Number(index)) ? null : Number(index);
      editor.expandedTrigger = next;
      editor.expandedAction = null;
      if (this._scPatchCardExpand('trigger', prev, false) && this._scPatchCardExpand('action', prevAction, false)) {
        if (next === null || this._scPatchCardExpand('trigger', next, true)) return;
      }
      this._renderShortcutEditor();
    },

    _scCardBodyInnerHtml(kind, index) {
      const editor = this._scEditorState();
      if (kind === 'trigger') {
        const tr = editor.draft.triggers[index];
        return `<label class="rg-editor__field sc-toggle-field"><input type="checkbox" ${tr.enabled !== false ? 'checked' : ''} onchange="app._scSetTriggerField(${index}, 'enabled', this.checked)"><span>${t('启用此触发器')}</span></label>${this._scTriggerBodyHtml(tr, index)}`;
      }
      const action = editor.draft.config.actions[index];
      const count = editor.draft.config.actions.length || 0;
      return `${this._scActionBodyHtml(action, index)}
        <div class="sc-action-meta">
          <label class="sc-action-meta__id"><span>${t('步骤 ID')}</span><input class="rg-editor__input" type="text" value="${esc(action.id || '')}" title="${esc(t('步骤 id（用于引用步骤输出）'))}" onchange="app._scSetActionField(${index}, 'id', this.value)"></label>
          <div class="sc-action-meta__moves">
            <button type="button" class="sc-mini-btn" ${index === 0 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, -1)" title="${esc(t('上移'))}"><span data-fluent-icon="arrow-up-16-regular" data-fluent-size="14" aria-hidden="true"></span>${t('上移')}</button>
            <button type="button" class="sc-mini-btn" ${index === count - 1 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, 1)" title="${esc(t('下移'))}"><span data-fluent-icon="arrow-down-16-regular" data-fluent-size="14" aria-hidden="true"></span>${t('下移')}</button>
          </div>
        </div>`;
    },

    _scPatchCardExpand(kind, index, expand) {
      if (index === null || index === undefined) return true;
      const editor = this._scEditorState();
      if (!editor) return false;
      const selector = kind === 'trigger'
        ? `.sc-trigger-item[data-sc-trigger-index="${index}"]`
        : `.sc-action-item[data-sc-action-index="${index}"]`;
      const wrapper = document.querySelector(selector);
      if (!wrapper) return false;
      const card = wrapper.querySelector('.sc-action-card');
      if (!card) return false;
      card.classList.toggle('is-expanded', !!expand);
      const chevron = card.querySelector('.sc-circle-btn--chevron');
      if (chevron) chevron.classList.toggle('is-open', !!expand);
      const existingBody = card.querySelector('.sc-action-card__body');
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (!expand) {
        if (existingBody) {
          if (reduceMotion || !existingBody.animate) existingBody.remove();
          else {
            const h = existingBody.offsetHeight;
            existingBody.style.overflow = 'hidden';
            const anim = existingBody.animate(
              [{ height: `${h}px`, opacity: 1, paddingTop: '', paddingBottom: '' }, { height: '0px', opacity: 0 }],
              { duration: 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
            );
            anim.onfinish = () => { if (existingBody.isConnected) existingBody.remove(); };
          }
        }
        wrapper._scHtml = null;
        return true;
      }
      if (!existingBody) {
        const body = document.createElement('div');
        body.className = 'sc-action-card__body rg-editor sc-editor-form';
        if (kind === 'trigger') {
          const tr = editor.draft.triggers[index];
          if (!tr) return false;
          setHTML(body, `<label class="rg-editor__field sc-toggle-field"><input type="checkbox" ${tr.enabled !== false ? 'checked' : ''} onchange="app._scSetTriggerField(${index}, 'enabled', this.checked)"><span>${t('启用此触发器')}</span></label>${this._scTriggerBodyHtml(tr, index)}`);
        } else {
          const action = editor.draft.config.actions[index];
          if (!action) return false;
          const count = editor.draft.config.actions.length || 0;
          setHTML(body, `${this._scActionBodyHtml(action, index)}
            <div class="sc-action-meta">
              <label class="sc-action-meta__id"><span>${t('步骤 ID')}</span><input class="rg-editor__input" type="text" value="${esc(action.id || '')}" title="${esc(t('步骤 id（用于引用步骤输出）'))}" onchange="app._scSetActionField(${index}, 'id', this.value)"></label>
              <div class="sc-action-meta__moves">
                <button type="button" class="sc-mini-btn" ${index === 0 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, -1)" title="${esc(t('上移'))}"><span data-fluent-icon="arrow-up-16-regular" data-fluent-size="14" aria-hidden="true"></span>${t('上移')}</button>
                <button type="button" class="sc-mini-btn" ${index === count - 1 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, 1)" title="${esc(t('下移'))}"><span data-fluent-icon="arrow-down-16-regular" data-fluent-size="14" aria-hidden="true"></span>${t('下移')}</button>
              </div>
            </div>`);
        }
        card.appendChild(body);
        window.FluentIcons?.mount?.(body);
        if (!reduceMotion && body.animate) {
          body.style.overflow = 'hidden';
          const targetH = body.offsetHeight;
          const anim = body.animate(
            [{ height: '0px', opacity: 0, transform: 'translateY(-4px)' }, { height: `${targetH}px`, opacity: 1, transform: 'translateY(0)' }],
            { duration: 300, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
          );
          anim.onfinish = () => { body.style.overflow = ''; };
        }
      }
      wrapper._scHtml = null;
      return true;
    },

    _scCanvasEmptyHtml() {
      return `<div class="sc-canvas-empty" data-sc-key="__empty__">
            <div class="sc-canvas-empty__art"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 4.5 5 5L8 21l-5-5L14.5 4.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M5 3v3M3.5 4.5h3M19 14v4M17 16h4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></div>
            <p class="sc-canvas-empty__title">${t('添加第一个操作')}</p>
            <p class="sc-canvas-empty__desc">${t('从操作库选择动作，或点击下方按钮开始搭建动作链。')}</p>
          </div>`;
    },

    _scCanvasItemList() {
      const editor = this._scEditorState();
      if (!editor) return [];
      const draft = editor.draft || {};
      const triggers = Array.isArray(draft.triggers) ? draft.triggers : [];
      const actions = Array.isArray(draft.config?.actions) ? draft.config.actions : [];
      const list = [];
      triggers.forEach((tr, i) => {
        list.push({ key: `tr-${tr.id || i}`, kind: 'trigger', html: this._scTriggerEditorHtml(tr, i) });
      });
      if (actions.length) {
        actions.forEach((a, i) => {
          list.push({ key: `ac-${a.id || i}`, kind: 'action', html: this._scActionEditorHtml(a, i) });
        });
      } else {
        list.push({ key: '__empty__', kind: 'empty', html: this._scCanvasEmptyHtml() });
      }
      return list;
    },

    _scCanvasCardsHtml() {
      return this._scCanvasItemList().map(item => item.html).join('');
    },

    _scSyncEditorChrome() {
      const editor = this._scEditorState();
      const root = document.getElementById('shortcutsRoot');
      if (!editor || !root) return;
      const undoBtn = root.querySelector('[data-sc-act="undo"]');
      const redoBtn = root.querySelector('[data-sc-act="redo"]');
      if (undoBtn) undoBtn.disabled = !(editor.history || []).length;
      if (redoBtn) redoBtn.disabled = !(editor.future || []).length;
      const commentInput = root.querySelector('.sc-comment-card__input');
      if (commentInput && commentInput.value !== (editor.draft.description || '')) commentInput.value = editor.draft.description || '';
      const panel = root.querySelector('.sc-editor-panel');
      if (panel) {
        panel.classList.toggle('is-mobile-open', !!editor.panelMobileOpen);
        panel.querySelectorAll('.sc-panel-seg button').forEach((b, i) => b.classList.toggle('is-active', i === 0 ? editor.tab !== 'info' : editor.tab === 'info'));
      }
      root.querySelector('.sc-editor-backdrop')?.classList.toggle('is-visible', !!editor.panelMobileOpen);
    },

    _scRefreshCanvas(options = {}) {
      const editor = this._scEditorState();
      const root = document.getElementById('shortcutsRoot');
      if (!editor || !root) return;
      const host = root.querySelector('.sc-canvas-cards');
      const canvas = root.querySelector('.sc-editor-canvas');
      if (!host) { this._renderShortcutEditor(); return; }
      const prevScroll = canvas ? canvas.scrollTop : 0;
      // 记录旧卡片位置/节点：key 与 HTML 都未变化的卡片直接复用，避免重建 DOM 与图标
      const oldRects = new Map();
      const oldNodes = new Map();
      host.querySelectorAll('[data-sc-key]').forEach(el => {
        oldRects.set(el.dataset.scKey, el.getBoundingClientRect());
        oldNodes.set(el.dataset.scKey, el);
      });
      const activeBefore = document.activeElement;
      const selStart = activeBefore && 'selectionStart' in activeBefore ? activeBefore.selectionStart : null;
      const selEnd = activeBefore && 'selectionEnd' in activeBefore ? activeBefore.selectionEnd : null;
      editor._justAddedAction = options.justAdded ?? null;
      const items = this._scCanvasItemList();
      editor._justAddedAction = null;
      const tpl = document.createElement('template');
      const nextNodes = [];
      const newNodes = [];
      for (const item of items) {
        const oldEl = oldNodes.get(item.key);
        if (oldEl) oldNodes.delete(item.key);
        let el = oldEl;
        if (!el || el._scHtml !== item.html) {
          tpl.innerHTML = item.html;
          el = tpl.content.firstElementChild;
          if (!el) continue;
          el._scHtml = item.html;
          newNodes.push(el);
        }
        nextNodes.push(el);
      }
      for (const el of newNodes) window.FluentIcons?.mount?.(el);
      // 最小化 DOM 变更：只移除多余节点、按需插入/移动节点，尽量复用现有节点并保持焦点
      const nextSet = new Set(nextNodes);
      for (const child of Array.from(host.children)) {
        if (!nextSet.has(child)) child.remove();
      }
      let cursor = host.firstChild;
      for (const el of nextNodes) {
        if (el === cursor) { cursor = cursor.nextSibling; continue; }
        host.insertBefore(el, cursor);
      }
      if (canvas) canvas.scrollTop = prevScroll;
      if (activeBefore?.isConnected && document.activeElement !== activeBefore) {
        try { activeBefore.focus({ preventScroll: true }); } catch (_) {}
        if (selStart != null && 'setSelectionRange' in activeBefore) {
          try { activeBefore.setSelectionRange(selStart, selEnd); } catch (_) {}
        }
      }
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (!reduceMotion && oldRects.size) {
        const newTops = nextNodes.map(el => el.getBoundingClientRect().top);
        nextNodes.forEach((el, i) => {
          if (!el.matches?.('.sc-action-item, .sc-trigger-item')) return;
          const old = oldRects.get(el.dataset.scKey);
          if (!old || !el.animate) return;
          const dy = old.top - newTops[i];
          if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        });
      }
      if (options.justAdded != null && !reduceMotion) {
        const newEl = host.querySelector(`.sc-action-item[data-sc-action-index="${options.justAdded}"]`);
        if (newEl?.animate) {
          newEl.animate([
            { opacity: 0, transform: 'translateY(18px) scale(0.95)' },
            { opacity: 1, transform: 'translateY(0) scale(1)' },
          ], { duration: 380, easing: 'cubic-bezier(0.22, 1.2, 0.36, 1)' });
        }
      }
      this._scSyncEditorChrome();
      if (options.scrollToAdded && options.justAdded != null) {
        requestAnimationFrame(() => {
          host.querySelector(`.sc-action-item[data-sc-action-index="${options.justAdded}"]`)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        });
      }
    },

    _scAddTrigger(type) {
      const editor = this._scEditorState();
      if (!editor) return;
      if (type === 'virtual_model' && editor.draft.triggers.some(tr => tr.type === 'virtual_model')) {
        this.showToast(t('同一条快捷指令只能有一个虚拟模型触发器'), 'info');
        return;
      }
      this._scPushHistory();
      editor.draft.triggers.push(newTrigger(type));
      editor.expandedTrigger = editor.draft.triggers.length - 1;
      editor.expandedAction = null;
      if (isMobileEditor()) editor.panelMobileOpen = false;
      this._scRefreshCanvas();
      this._scMarkDirty();
      const trEl = document.querySelector(`.sc-trigger-item[data-sc-trigger-index="${editor.expandedTrigger}"]`);
      if (trEl?.animate && !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
        trEl.animate([{ opacity: 0, transform: 'translateY(14px) scale(0.96)' }, { opacity: 1, transform: 'none' }], { duration: 340, easing: 'cubic-bezier(0.22, 1.2, 0.36, 1)' });
      }
    },

    _scRemoveTrigger(index) {
      const editor = this._scEditorState();
      if (!editor || !editor.draft.triggers[index]) return;
      this._scPushHistory();
      editor.draft.triggers.splice(index, 1);
      editor.expandedTrigger = null;
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetTriggerField(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      if (field === 'enabled') {
        const next = !!value;
        if ((tr.enabled !== false) === next) return;
        this._scPushHistory();
        tr.enabled = next;
        const card = document.querySelector(`.sc-trigger-item[data-sc-trigger-index="${index}"] .sc-action-card`);
        card?.classList.toggle('is-disabled', !tr.enabled);
        this._scRenderTriggerSummaryOnly(index);
      } else if (field === 'config') {
        if (!value || typeof value !== 'object' || JSON.stringify(tr.config) === JSON.stringify(value)) return;
        this._scPushHistory();
        tr.config = value;
        this._scRenderTriggerSummaryOnly(index);
      } else {
        const prev = tr.config[field];
        if (JSON.stringify(prev) === JSON.stringify(value)) return;
        this._scPushHistory();
        tr.config[field] = value;
        if (field === 'type') this._scRefreshCanvas();
        else this._scRenderTriggerSummaryOnly(index);
      }
      this._scMarkDirty();
    },

    _scRenderTriggerSummaryOnly(index) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      const card = document.querySelector(`.sc-trigger-item[data-sc-trigger-index="${index}"] .sc-action-card__summary`);
      if (card && tr) setHTML(card, this._scTriggerSummaryHtml(tr));
    },

    _scRenderActionSummaryOnly(index) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      const card = document.querySelector(`.sc-action-item[data-sc-action-index="${index}"] .sc-action-card__summary`);
      if (card && action) setHTML(card, this._scActionSummaryHtml(action));
    },

    _scSetScheduleType(index, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const timezone = tr.config?.timezone || 'Asia/Shanghai';
      if ((tr.config?.type || 'daily') === value) return;
      this._scPushHistory();
      if (value === 'interval') tr.config = { type: 'interval', minutes: 60, timezone };
      else if (value === 'weekly') tr.config = { type: 'weekly', days: ['mon'], time: '09:00', timezone };
      else if (value === 'monthly') tr.config = { type: 'monthly', day_of_month: 1, time: '09:00', timezone };
      else tr.config = { type: 'daily', time: '09:00', timezone };
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetTriggerCond(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      if (!tr.config.conditions || typeof tr.config.conditions !== 'object') tr.config.conditions = {};
      const cond = tr.config.conditions;
      const before = JSON.stringify(cond);
      const snapshot = this._scSnapshot();
      if (field === 'models') cond.models = parseList(value);
      else if (field === 'keywords') cond.keywords = parseList(value);
      else if (field === 'agents') cond.agents = parseList(value);
      else if (field === 'compact' || field === 'images') {
        if (value) cond[field] = true; else delete cond[field];
      } else if (field === 'tokens') {
        if (Number(value) > 0) cond.tokens = Math.floor(Number(value)); else delete cond.tokens;
      } else if (field === 'effort') {
        if (value) cond.effort = value; else delete cond.effort;
      } else if (field === 'intent') {
        if (value) cond.intent = value; else delete cond.intent;
      } else {
        if (value === '' || value == null) delete cond[field]; else cond[field] = value;
      }
      if (JSON.stringify(cond) === before) return;
      this._scPushHistory(snapshot);
      if (field === 'intent') this._scRefreshCanvas();
      else this._scRenderTriggerSummaryOnly(index);
      this._scMarkDirty();
    },

    _scToggleScheduleDay(index, day, checked) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const days = new Set(tr.config.days || []);
      if (checked) days.add(day); else days.delete(day);
      const next = WEEKDAYS.map(([d]) => d).filter(d => days.has(d));
      if (JSON.stringify(next) === JSON.stringify(tr.config.days || [])) return;
      this._scPushHistory();
      tr.config.days = next;
      this._scRenderTriggerSummaryOnly(index);
      this._scMarkDirty();
    },

    async _scRotateWebhook(triggerId) {
      const editor = this._scEditorState();
      if (!editor?.id) {
        this.showToast(t('请先保存快捷指令'), 'info');
        return;
      }
      try {
        const result = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}/triggers/${encodeURIComponent(triggerId)}/rotate-webhook`, { method: 'POST', body: {} });
        const tr = editor.draft.triggers.find(x => x.id === triggerId);
        if (tr) tr.webhook_url = result.webhook_url || tr.webhook_url;
        this._scRefreshCanvas();
        this.showToast(t('Webhook 令牌已轮换'), 'success');
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    _scAddAction(type) {
      const editor = this._scEditorState();
      if (!editor) return;
      this._scPushHistory();
      editor.draft.config.actions.push(newAction(type));
      const newIndex = editor.draft.config.actions.length - 1;
      editor.expandedAction = newIndex;
      editor.expandedTrigger = null;
      if (isMobileEditor()) editor.panelMobileOpen = false;
      this._scRefreshCanvas({ justAdded: newIndex, scrollToAdded: true });
      this._scMarkDirty();
    },

    _scRemoveAction(index) {
      const editor = this._scEditorState();
      if (!editor || !editor.draft.config.actions[index]) return;
      const el = document.querySelector(`.sc-action-item[data-sc-action-index="${index}"]`);
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      this._scPushHistory();
      editor.draft.config.actions.splice(index, 1);
      if (editor.expandedAction !== null && Number(editor.expandedAction) >= editor.draft.config.actions.length) editor.expandedAction = null;
      this._scMarkDirty();
      if (el && !reduceMotion && el.animate) {
        const h = el.offsetHeight;
        const anim = el.animate([
          { opacity: 1, transform: 'scale(1)', height: `${h}px`, marginBottom: '12px' },
          { opacity: 0, transform: 'scale(0.94)', height: '0px', marginBottom: '0px' },
        ], { duration: 220, easing: 'cubic-bezier(0.32, 0, 0.67, 0)', fill: 'forwards' });
        el.style.overflow = 'hidden';
        anim.onfinish = () => {
          if (this._scEditorState() === editor) this._scRefreshCanvas();
        };
      } else {
        this._scRefreshCanvas();
      }
    },

    _scMoveAction(index, delta) {
      const editor = this._scEditorState();
      if (!editor) return;
      const list = editor.draft.config.actions;
      const next = index + delta;
      if (next < 0 || next >= list.length) return;
      this._scPushHistory();
      const [item] = list.splice(index, 1);
      list.splice(next, 0, item);
      editor.expandedAction = next;
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetActionField(index, field, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      const prev = field === 'id' ? action.id : action.config[field];
      const next = field === 'id' ? String(value || '').trim() : value;
      if (JSON.stringify(prev) === JSON.stringify(next)) return;
      this._scPushHistory();
      if (field === 'id') action.id = next;
      else action.config[field] = next;
      this._scRenderActionSummaryOnly(index);
      this._scMarkDirty();
    },

    _scSetActionJson(index, value, field = 'json') {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch (error) {
        editor.error = `${t('JSON 格式错误')}：${error.message}`;
        this._scSyncEditorError();
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        editor.error = `${t('JSON 格式错误')}：${t('配置必须是 JSON 对象')}`;
        this._scSyncEditorError();
        return;
      }
      const nextConfig = field === 'json' ? parsed : { ...action.config, [field]: parsed };
      if (JSON.stringify(nextConfig) === JSON.stringify(action.config)) {
        if (editor.error) { editor.error = ''; this._scSyncEditorError(); }
        return;
      }
      this._scPushHistory();
      action.config = nextConfig;
      if (editor.error) { editor.error = ''; this._scSyncEditorError(); }
      this._scRenderActionSummaryOnly(index);
      this._scMarkDirty();
    },

    _scSetActionIfField(index, sub, field, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      if (!action.config.condition) action.config.condition = { value: '', op: 'exists', compare: '' };
      if (JSON.stringify(action.config.condition[field]) === JSON.stringify(value)) return;
      this._scPushHistory();
      action.config.condition[field] = value;
      this._scRenderActionSummaryOnly(index);
      this._scMarkDirty();
    },

    _scOpenRouteAction(index) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      const snapshot = this._scSnapshot();
      const before = JSON.stringify(action.config || {});
      this.openRouteActionEditor(action, () => {
        if (this._scEditorState() !== editor) return;
        if (JSON.stringify(action.config || {}) !== before) {
          this._scPushHistory(snapshot);
          this._scRefreshCanvas();
          this._scMarkDirty();
        } else {
          this._scRefreshCanvas();
        }
      });
    },

    _scSetOutput(field, value) {
      const editor = this._scEditorState();
      if (!editor) return;
      if (JSON.stringify(editor.draft.config.output[field]) === JSON.stringify(value)) return;
      editor.draft.config.output[field] = value;
      this._scMarkDirty();
    },

    /* ---------- 摘要（Apple 动作卡片上的蓝色参数胶囊） ---------- */

    _scActionSummaryHtml(action) {
      const cfg = action?.config || {};
      const name = esc(this._scActionName(action?.type));
      const catalog = this._scCatalogById();
      switch (action?.type) {
        case 'route': {
          const count = (cfg.members || []).length;
          const strat = { order: '顺序', fastest: '最快', rotate: '轮换', weighted: '权重' }[cfg.routing || 'order'] || cfg.routing;
          return `<span class="sc-action-title">路由</span> ${PARAM_CHIP(`${count} 个模型`)} <span class="sc-action-dim">通过</span> ${PARAM_CHIP(strat)}${(cfg.rules || []).length ? ` ${PARAM_CHIP(`${cfg.rules.length} 条规则`)}` : ''}`;
        }
        case 'generate': {
          const model = catalog.get(String(cfg.model_id))?.name || cfg.model_id || '选择一个模型';
          return `<span class="sc-action-title">生成</span> ${PARAM_CHIP(model)} <span class="sc-action-dim">，提示词</span> ${PARAM_CHIP(truncate(cfg.prompt || '{{input.text}}', 30))}`;
        }
        case 'if': {
          const cond = cfg.condition || {};
          const opLabel = (CONDITION_OPS.find(([v]) => v === cond.op) || ['', cond.op || '存在'])[1];
          return `<span class="sc-action-title">如果</span> ${PARAM_CHIP(truncate(cond.value || '空', 26))} <span class="sc-action-dim">${esc(t(opLabel))}</span>${cond.compare ? ` ${PARAM_CHIP(truncate(cond.compare, 20))}` : ''}`;
        }
        case 'set_variable':
          return `<span class="sc-action-title">设置变量</span> ${PARAM_CHIP(cfg.name || 'result')} <span class="sc-action-dim">为</span> ${PARAM_CHIP(truncate(typeof cfg.value === 'string' ? cfg.value : JSON.stringify(cfg.value ?? ''), 30))}`;
        case 'format_text':
          return `<span class="sc-action-title">格式化文本</span> ${PARAM_CHIP(truncate(cfg.template || '', 42) || '输入模板')}`;
        case 'delay':
          return `<span class="sc-action-title">等待</span> ${PARAM_CHIP(`${Number(cfg.ms) || 0} 毫秒`)}`;
        case 'http':
          return `<span class="sc-action-title">请求</span> ${PARAM_CHIP(cfg.method || 'GET')} ${PARAM_CHIP(truncate(cfg.url || 'URL', 40))}`;
        case 'notify': {
          const channel = { inapp: '站内通知', bark: 'Bark', all: '全部渠道' }[cfg.channel || 'all'] || cfg.channel;
          return `<span class="sc-action-title">发送通知</span> ${PARAM_CHIP(channel)} <span class="sc-action-dim">标题</span> ${PARAM_CHIP(truncate(cfg.title || '', 26) || '无')}`;
        }
        case 'plugin_tool':
          return `<span class="sc-action-title">调用插件工具</span> ${PARAM_CHIP(cfg.name || '选择工具')}`;
        case 'modify_request': {
          const bits = [];
          if (cfg.model) bits.push(PARAM_CHIP(cfg.model));
          if (cfg.reasoning_effort) bits.push(PARAM_CHIP(cfg.reasoning_effort));
          if (cfg.temperature !== undefined && cfg.temperature !== null && cfg.temperature !== '') bits.push(PARAM_CHIP(`温度 ${cfg.temperature}`));
          if (cfg.system_append) bits.push(PARAM_CHIP(truncate(cfg.system_append, 26)));
          return `<span class="sc-action-title">改写当前请求</span> ${bits.join(' ') || PARAM_CHIP('未设置')}`;
        }
        default:
          return `<span class="sc-action-title">${name}</span>`;
      }
    },

    _scTriggerSummaryHtml(tr) {
      const cfg = tr?.config || {};
      if (tr?.type === 'schedule') {
        const st = cfg.type || 'daily';
        if (st === 'interval') return `<span class="sc-action-title">定时触发</span> ${PARAM_CHIP(`每 ${Number(cfg.minutes) || 60} 分钟`)}`;
        if (st === 'weekly') {
          const days = (cfg.days || []).map(d => WEEKDAYS.find(([k]) => k === d)?.[1] || d).join('、');
          return `<span class="sc-action-title">定时触发</span> ${PARAM_CHIP(`每周${days || '一'}`)} ${PARAM_CHIP(cfg.time || '09:00')}`;
        }
        if (st === 'monthly') return `<span class="sc-action-title">定时触发</span> ${PARAM_CHIP(`每月 ${Number(cfg.day_of_month) || 1} 日`)} ${PARAM_CHIP(cfg.time || '09:00')}`;
        return `<span class="sc-action-title">定时触发</span> ${PARAM_CHIP('每天')} ${PARAM_CHIP(cfg.time || '09:00')}`;
      }
      if (tr?.type === 'webhook') return `<span class="sc-action-title">Webhook</span> ${PARAM_CHIP('POST')} ${PARAM_CHIP(tr.webhook_url ? '已生成 URL' : '保存后生成 URL')}`;
      if (tr?.type === 'virtual_model') return `<span class="sc-action-title">虚拟模型请求</span> ${PARAM_CHIP(cfg.name || 'virtual')} ${PARAM_CHIP('仅自己可见')}`;
      if (tr?.type === 'gateway') {
        const cond = cfg.conditions || {};
        const bits = [];
        if ((cond.models || []).length) bits.push(PARAM_CHIP(`${cond.models.length} 个模型`));
        if ((cond.keywords || []).length) bits.push(PARAM_CHIP(`${cond.keywords.length} 个关键词`));
        if ((cond.agents || []).length) bits.push(PARAM_CHIP(`${cond.agents.length} 个客户端`));
        if (cond.images) bits.push(PARAM_CHIP('带图片'));
        if (cond.compact) bits.push(PARAM_CHIP('压缩请求'));
        if (cond.effort) bits.push(PARAM_CHIP(`≥ ${cond.effort}`));
        if (cond.tokens) bits.push(PARAM_CHIP(`≥ ${cond.tokens} tokens`));
        if (cfg.delivery === 'sidecar') bits.push(PARAM_CHIP('旁路异步'));
        return `<span class="sc-action-title">网关条件</span> ${bits.join(' ') || PARAM_CHIP('匹配任意请求')}`;
      }
      return `<span class="sc-action-title">手动运行</span>${cfg.note ? ` ${PARAM_CHIP(truncate(cfg.note, 30))}` : ''}`;
    },

    _scTriggerIconHtml(type) {
      const visual = this._scTriggerVisual(type);
      if (type === 'manual') {
        return `<span class="sc-glyph sc-glyph--svg" aria-hidden="true">${PLAY_SVG}</span>`;
      }
      return `<span class="sc-glyph" aria-hidden="true"><span data-fluent-icon="${esc(visual.icon)}" data-fluent-size="20"></span></span>`;
    },

    /* ---------- 触发器 / 动作卡片与配置表单 ---------- */

    _scTriggerBodyHtml(tr, index) {
      const cfg = tr.config || {};
      if (tr.type === 'manual') {
        return `<label class="rg-editor__field"><span class="rg-editor__label">${t('备注（可选）')}</span>
          <input class="rg-editor__input" type="text" value="${esc(cfg.note || '')}" placeholder="${esc(t('手动运行为什么场景准备'))}" onchange="app._scSetTriggerField(${index}, 'note', this.value)"></label>`;
      }
      if (tr.type === 'schedule') {
        const st = cfg.type || 'daily';
        const timeVal = cfg.time || '09:00';
        return `
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('频率')}</span>
              <select class="rg-editor__select" onchange="app._scSetScheduleType(${index}, this.value)">
                ${[['interval', '每隔一段时间'], ['daily', '每天'], ['weekly', '每周'], ['monthly', '每月']].map(([v, l]) => `<option value="${v}"${st === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
              </select>
            </label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('时区')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.timezone || 'Asia/Shanghai')}" placeholder="Asia/Shanghai" onchange="app._scSetTriggerField(${index}, 'timezone', this.value)">
            </label>
          </div>
          ${st === 'interval' ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('间隔分钟数')}</span>
            <input class="rg-editor__input" type="number" min="1" value="${Number(cfg.minutes) || 60}" onchange="app._scSetTriggerField(${index}, 'minutes', Math.max(1, Number(this.value) || 1))"></label>` : ''}
          ${st === 'daily' || st === 'weekly' || st === 'monthly' ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('执行时间')}</span>
            <input class="rg-editor__input" type="time" value="${esc(timeVal)}" onchange="app._scSetTriggerField(${index}, 'time', this.value)"></label>` : ''}
          ${st === 'weekly' ? `<div class="rg-editor__field"><span class="rg-editor__label">${t('星期')}</span><div class="sc-checks">
            ${WEEKDAYS.map(([d, label]) => `<label class="rg-rule__check"><input type="checkbox" ${(cfg.days || []).includes(d) ? 'checked' : ''} onchange="app._scToggleScheduleDay(${index}, '${d}', this.checked)"><span>${esc(t(label))}</span></label>`).join('')}
          </div></div>` : ''}
          ${st === 'monthly' ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('每月日期 (1-31)')}</span>
            <input class="rg-editor__input" type="number" min="1" max="31" value="${Number(cfg.day_of_month) || 1}" onchange="app._scSetTriggerField(${index}, 'day_of_month', Math.min(31, Math.max(1, Number(this.value) || 1)))"></label>` : ''}`;
      }
      if (tr.type === 'webhook') {
        if (!tr.webhook_url) {
          return `<div class="rg-editor__field"><span class="rg-editor__label">${t('Webhook 地址')}</span>
            <div class="sc-code-row"><code>${esc(t('保存后会自动生成 Webhook URL 与令牌。'))}</code>
            <button type="button" class="sc-mini-btn" onclick="app._scRotateWebhook('${esc(tr.id)}')">${t('生成 / 轮换令牌')}</button></div></div>`;
        }
        return `<div class="rg-editor__field"><span class="rg-editor__label">${t('Webhook 地址')}</span>
            <div class="sc-code-row"><code>${esc(tr.webhook_url)}</code>
            <button type="button" class="sc-mini-btn" onclick="navigator.clipboard?.writeText(location.origin + '${esc(tr.webhook_url)}')">${t('复制')}</button></div>
            <span class="rg-editor__section-hint">${esc(t('POST 到该 URL 即可触发快捷指令；支持 ?async=1 异步运行。'))}</span>
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scRotateWebhook('${esc(tr.id)}')">${t('轮换令牌')}</button></div></div>`;
      }
      if (tr.type === 'virtual_model') {
        const ref = this._scEditorState()?.id ? `virtual/${this._scEditorState().id}` : t('保存后生成 virtual/<id>');
        return `
          <span class="rg-editor__section-hint">${esc(t('添加此触发器后，快捷指令会作为虚拟模型出现在你的个人 Team 模型库中，仅你本人可见可用。'))}</span>
          <div class="sc-ref-row"><span>${t('请求名')}</span> <code>${esc(ref)}</code></div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('模型显示名称')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.name || '')}" onchange="app._scSetTriggerField(${index}, 'name', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('图标')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.icon || '')}" placeholder="flash-20-regular" onchange="app._scSetTriggerField(${index}, 'icon', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('模型描述（可选）')}</span>
            <input class="rg-editor__input" type="text" value="${esc(cfg.description || '')}" onchange="app._scSetTriggerField(${index}, 'description', this.value)"></label>`;
      }
      if (tr.type === 'gateway') {
        const cond = cfg.conditions || {};
        const agentList = (this._scState().data?.agents || []);
        return `
          <span class="rg-editor__section-hint">${esc(t('仅匹配你自己的快捷指令；同步执行路由队列、改写请求参数、直接返回或旁路异步运行。'))}</span>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('匹配模型（逗号分隔，支持 virtual/<id>）')}</span>
            <input class="rg-editor__input" type="text" value="${esc((cond.models || []).join(', '))}" placeholder="gpt-4o, virtual/daily" onchange="app._scSetTriggerCond(${index}, 'models', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('关键词（逗号分隔，任一命中）')}</span>
            <input class="rg-editor__input" type="text" value="${esc((cond.keywords || []).join(', '))}" onchange="app._scSetTriggerCond(${index}, 'keywords', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('来源客户端（逗号分隔，可选）')}</span>
            <input class="rg-editor__input" type="text" value="${esc((cond.agents || []).join(', '))}" placeholder="${esc(agentList.map(a => a.id).slice(0, 4).join(', '))}" onchange="app._scSetTriggerCond(${index}, 'agents', this.value)"></label>
          <div class="sc-checks">
            <label class="rg-rule__check"><input type="checkbox" ${cond.compact ? 'checked' : ''} onchange="app._scSetTriggerCond(${index}, 'compact', this.checked)"><span>${t('压缩请求')}</span></label>
            <label class="rg-rule__check"><input type="checkbox" ${cond.images ? 'checked' : ''} onchange="app._scSetTriggerCond(${index}, 'images', this.checked)"><span>${t('带图片')}</span></label>
          </div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('推理强度至少为')}</span>
              <select class="rg-editor__select" onchange="app._scSetTriggerCond(${index}, 'effort', this.value)">
                <option value="">${t('不限制')}</option>
                ${['low', 'medium', 'high', 'xhigh', 'max'].map(v => `<option value="${v}"${cond.effort === v ? ' selected' : ''}>${v}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('Token 数达到')}</span>
              <input class="rg-editor__input" type="number" min="1" value="${Number(cond.tokens) || ''}" onchange="app._scSetTriggerCond(${index}, 'tokens', this.value)"></label>
          </div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('意图条件（可选）')}</span>
              <select class="rg-editor__select" onchange="app._scSetTriggerCond(${index}, 'intent', this.value)">
                <option value="">${t('不限制')}</option>
                ${(this._scState().data?.intents || []).map(x => `<option value="${esc(x.value)}"${cond.intent === x.value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('优先级（越小越先）')}</span>
              <input class="rg-editor__input" type="number" min="0" max="9999" value="${Number(cfg.priority) || 100}" onchange="app._scSetTriggerField(${index}, 'priority', Math.max(0, Number(this.value) || 0))"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('执行方式')}</span>
              <select class="rg-editor__select" onchange="app._scSetTriggerField(${index}, 'delivery', this.value)">
                <option value="auto"${(cfg.delivery || 'auto') === 'auto' ? ' selected' : ''}>${t('同步（按动作结果处理）')}</option>
                <option value="sidecar"${cfg.delivery === 'sidecar' ? ' selected' : ''}>${t('旁路异步（不阻塞请求）')}</option>
              </select></label>
          </div>
          ${cond.intent ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('意图分类器模型（使用意图条件时必填）')}</span>
            <select class="rg-editor__select" onchange="app._scSetTriggerField(${index}, 'classifier', this.value)">
              <option value="">${t('请选择分类器')}</option>
              ${(this._scState().data?.classifier_options || []).map(m => `<option value="${esc(m.id)}"${cfg.classifier === m.id ? ' selected' : ''}>${esc(m.name)}${m.provider_name ? ` · ${esc(m.provider_name)}` : ''}</option>`).join('')}
            </select></label>` : ''}`;
      }
      return '';
    },

    _scTriggerEditorHtml(tr, index) {
      const editor = this._scEditorState();
      const expanded = editor?.expandedTrigger !== null && editor?.expandedTrigger !== undefined && Number(editor.expandedTrigger) === Number(index);
      const visual = this._scTriggerVisual(tr.type);
      return `<div class="sc-trigger-item sc-dnd-item" data-sc-key="tr-${esc(tr.id || index)}" data-sc-kind="trigger" data-sc-index="${index}" data-sc-trigger-index="${index}">
        <div class="sc-action-card sc-action-card--trigger${expanded ? ' is-expanded' : ''}${tr.enabled === false ? ' is-disabled' : ''}">
          <div class="sc-action-card__row">
            <button type="button" class="sc-drag-handle" title="${esc(t('按住拖动调整顺序'))}" aria-label="${esc(t('拖动调整顺序'))}" tabindex="-1">${GRIP_SVG}</button>
            <button type="button" class="sc-action-icon" style="background:${visual.color}" title="${esc(this._scTriggerName(tr.type))}" aria-label="${esc(this._scTriggerName(tr.type))}" onclick="app._scToggleTriggerExpand(${index})">${this._scTriggerIconHtml(tr.type)}</button>
            <button type="button" class="sc-action-card__summary sc-action-card__summary--btn" onclick="app._scToggleTriggerExpand(${index})">${this._scTriggerSummaryHtml(tr)}</button>
            <div class="sc-action-card__controls">
              <button type="button" class="sc-circle-btn sc-circle-btn--chevron${expanded ? ' is-open' : ''}" title="${esc(t('展开配置'))}" aria-label="${esc(t('展开配置'))}" onclick="event.stopPropagation();app._scToggleTriggerExpand(${index})"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
              <button type="button" class="sc-circle-btn sc-circle-btn--remove" title="${esc(t('移除触发器'))}" aria-label="${esc(t('移除触发器'))}" onclick="event.stopPropagation();app._scRemoveTrigger(${index})"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>
            </div>
          </div>
          ${expanded ? `<div class="sc-action-card__body rg-editor sc-editor-form"><label class="rg-editor__field sc-toggle-field"><input type="checkbox" ${tr.enabled !== false ? 'checked' : ''} onchange="app._scSetTriggerField(${index}, 'enabled', this.checked)"><span>${t('启用此触发器')}</span></label>${this._scTriggerBodyHtml(tr, index)}</div>` : ''}
        </div>
      </div>`;
    },

    _scActionBodyHtml(action, index) {
      const cfg = action.config || {};
      const catalog = this._scState().data?.catalog || [];
      const editor = this._scEditorState();
      switch (action.type) {
        case 'route': {
          const members = (cfg.members || []).map(m => {
            const info = this._scCatalogById().get(String(m.model_id)) || { model_id: m.model_id, name: m.model_id };
            return { ...info, model_id: m.model_id, enabled: m.enabled !== false, weight: m.weight || 1 };
          });
          return `<div class="rg-chain">${this._scChainHtml(members, { weights: true }) || `<span class="rg-editor__section-hint">${t('尚未配置成员')}</span>`}</div>
            <div class="rg-editor__section-hint">${esc(t('策略'))}：${esc(this._rgStrategyHint(cfg.routing || 'order'))}${(cfg.rules || []).length ? ` · ${t('规则')} ${cfg.rules.length}` : ''}${cfg.template ? ` · ${t('模板跟随')}` : ''}</div>
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn sc-mini-btn--accent" onclick="app._scOpenRouteAction(${index})">${esc(t('编辑路由配置（成员、策略、规则、分类器）'))}</button></div>`;
        }
        case 'generate':
          return `
            <label class="rg-editor__field"><span class="rg-editor__label">${t('用哪个模型')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'model_id', this.value)">
                <option value="">${t('请选择模型')}</option>
                ${catalog.map(m => `<option value="${esc(m.id)}"${String(cfg.model_id) === String(m.id) ? ' selected' : ''}>${esc(m.name)}${m.provider_name ? ` · ${esc(m.provider_name)}` : ''}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('让它做什么（提示词）')}</span>
              <textarea class="rg-editor__input" rows="3" data-sc-var-field="prompt" placeholder="${esc(t('例如：请把下面这段话总结成三点：'))}" onchange="app._scSetActionField(${index}, 'prompt', this.value)">${esc(cfg.prompt || '')}</textarea></label>
            ${this._scFieldVarChipsHtml(index, 'prompt')}
            <details class="sc-adv-fields"${cfg.system ? ' open' : ''}>
              <summary>${t('高级设置（角色设定、长度、温度）')}</summary>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('系统提示词 / 角色设定（可选）')}</span>
                <textarea class="rg-editor__input" rows="2" data-sc-var-field="system" onchange="app._scSetActionField(${index}, 'system', this.value)">${esc(cfg.system || '')}</textarea></label>
              <div class="rg-editor__row">
                <label class="rg-editor__field"><span class="rg-editor__label">${t('最大输出 Token')}</span>
                  <input class="rg-editor__input" type="number" min="1" max="8192" value="${Number(cfg.max_tokens) || 1024}" onchange="app._scSetActionField(${index}, 'max_tokens', Number(this.value) || 1024)"></label>
                <label class="rg-editor__field"><span class="rg-editor__label">${t('温度（可选 0-2）')}</span>
                  <input class="rg-editor__input" type="number" step="0.1" min="0" max="2" value="${cfg.temperature ?? ''}" onchange="app._scSetActionField(${index}, 'temperature', this.value === '' ? undefined : Number(this.value))"></label>
              </div>
            </details>`;
        case 'if': {
          const cond = cfg.condition || { value: '', op: 'exists', compare: '' };
          return `
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${t('条件值')}</span>
                <input class="rg-editor__input" type="text" value="${esc(cond.value || '')}" placeholder="{{input.text}}" onchange="app._scSetActionIfField(${index}, 'cond', 'value', this.value)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('运算符')}</span>
                <select class="rg-editor__select" onchange="app._scSetActionIfField(${index}, 'cond', 'op', this.value)">
                  ${CONDITION_OPS.map(([v, l]) => `<option value="${v}"${cond.op === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
                </select></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('比较值')}</span>
                <input class="rg-editor__input" type="text" value="${esc(cond.compare || '')}" onchange="app._scSetActionIfField(${index}, 'cond', 'compare', this.value)"></label>
            </div>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('then / else 动作（JSON 数组）')}</span>
              <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionJson(${index}, this.value)">${esc(JSON.stringify({ condition: cfg.condition, then: cfg.then || [], else: cfg.else || [] }, null, 2))}</textarea></label>`;
        }
        case 'set_variable':
          return `<div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('变量名')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.name || '')}" onchange="app._scSetActionField(${index}, 'name', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('保存的内容')}</span>
              <input class="rg-editor__input" type="text" data-sc-var-field="value" value="${esc(typeof cfg.value === 'string' ? cfg.value : JSON.stringify(cfg.value ?? ''))}" onchange="app._scSetActionField(${index}, 'value', this.value)"></label>
          </div>
          ${this._scFieldVarChipsHtml(index, 'value')}`;
        case 'format_text':
          return `<label class="rg-editor__field"><span class="rg-editor__label">${t('要拼成的文本')}</span>
            <textarea class="rg-editor__input" rows="3" data-sc-var-field="template" onchange="app._scSetActionField(${index}, 'template', this.value)">${esc(cfg.template || '')}</textarea></label>
            ${this._scFieldVarChipsHtml(index, 'template')}`;
        case 'delay':
          return `<label class="rg-editor__field"><span class="rg-editor__label">${t('延迟毫秒（0-30000）')}</span>
            <input class="rg-editor__input" type="number" min="0" max="30000" value="${Number(cfg.ms) || 0}" onchange="app._scSetActionField(${index}, 'ms', Math.max(0, Number(this.value) || 0))"></label>`;
        case 'http':
          return `<div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('方法')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'method', this.value)">
                ${['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(m => `<option value="${m}"${(cfg.method || 'GET') === m ? ' selected' : ''}>${m}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('URL（仅公网地址）')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.url || '')}" placeholder="https://example.com/hook" onchange="app._scSetActionField(${index}, 'url', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('请求体（文本或 JSON，支持模板）')}</span>
            <textarea class="rg-editor__input" rows="2" onchange="app._scSetActionField(${index}, 'body', this.value)">${esc(typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body || '', null, 2))}</textarea></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('超时毫秒（1000-20000）')}</span>
            <input class="rg-editor__input" type="number" min="1000" max="20000" value="${Number(cfg.timeout_ms) || 15000}" onchange="app._scSetActionField(${index}, 'timeout_ms', Math.min(20000, Math.max(1000, Number(this.value) || 15000)))"></label>`;
        case 'notify':
          return `<div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('渠道')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'channel', this.value)">
                ${[['inapp', '站内通知'], ['bark', 'Bark'], ['all', '全部']].map(([v, l]) => `<option value="${v}"${(cfg.channel || 'all') === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('标题')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.title || '')}" onchange="app._scSetActionField(${index}, 'title', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('通知内容')}</span>
            <textarea class="rg-editor__input" rows="2" data-sc-var-field="body" onchange="app._scSetActionField(${index}, 'body', this.value)">${esc(cfg.body || '')}</textarea></label>
          ${this._scFieldVarChipsHtml(index, 'body')}`;
        case 'plugin_tool': {
          const tools = this._scState().data?.plugin_tools || [];
          return `<label class="rg-editor__field"><span class="rg-editor__label">${t('插件工具')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'name', this.value)">
                <option value="">${t('请选择工具')}</option>
                ${tools.map(pt => `<option value="${esc(pt.name)}"${cfg.name === pt.name ? ' selected' : ''}>${esc(pt.name)}${pt.description ? ` · ${esc(pt.description)}` : ''}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('参数（JSON 对象）')}</span>
              <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionJson(${index}, this.value, 'args')">${esc(JSON.stringify(cfg.args || {}, null, 2))}</textarea></label>`;
        }
        case 'modify_request':
          return `<div class="rg-editor__section-hint">${esc(t('仅网关 / 虚拟模型触发时生效；模型改写必须是你可用的模型。'))}</div>
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${t('改写模型（可选）')}</span>
                <input class="rg-editor__input" type="text" value="${esc(cfg.model || '')}" onchange="app._scSetActionField(${index}, 'model', this.value)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('推理强度')}</span>
                <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'reasoning_effort', this.value)">
                  <option value="">${t('不修改')}</option>
                  ${['low', 'medium', 'high', 'xhigh', 'max'].map(v => `<option value="${v}"${cfg.reasoning_effort === v ? ' selected' : ''}>${v}</option>`).join('')}
                </select></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('温度')}</span>
                <input class="rg-editor__input" type="number" step="0.1" min="0" max="2" value="${cfg.temperature ?? ''}" onchange="app._scSetActionField(${index}, 'temperature', this.value === '' ? undefined : Number(this.value))"></label>
            </div>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('追加系统提示词')}</span>
              <textarea class="rg-editor__input" rows="2" onchange="app._scSetActionField(${index}, 'system_append', this.value)">${esc(cfg.system_append || '')}</textarea></label>`;
        default:
          return `<label class="rg-editor__field"><span class="rg-editor__label">${t('配置（JSON）')}</span>
            <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionJson(${index}, this.value)">${esc(JSON.stringify(cfg, null, 2))}</textarea></label>`;
      }
    },

    _scActionEditorHtml(action, index) {
      const editor = this._scEditorState();
      const expanded = editor?.expandedAction !== null && editor?.expandedAction !== undefined && Number(editor.expandedAction) === Number(index);
      const justAdded = editor?._justAddedAction != null && Number(editor._justAddedAction) === Number(index);
      const visual = this._scActionVisual(action.type);
      const count = editor?.draft.config.actions.length || 0;
      return `<div class="sc-action-item sc-dnd-item${justAdded ? ' is-just-added' : ''}" data-sc-key="ac-${esc(action.id || index)}" data-sc-kind="action" data-sc-index="${index}" data-sc-action-index="${index}">
        <div class="sc-action-card${expanded ? ' is-expanded' : ''}">
          <div class="sc-action-card__row">
            <button type="button" class="sc-drag-handle" title="${esc(t('按住拖动调整顺序'))}" aria-label="${esc(t('拖动调整顺序'))}" tabindex="-1">${GRIP_SVG}</button>
            <button type="button" class="sc-action-icon" style="background:${visual.color}" title="${esc(this._scActionName(action.type))}" aria-label="${esc(this._scActionName(action.type))}" onclick="app._scToggleActionExpand(${index})">
              <span class="sc-glyph" aria-hidden="true"><span data-fluent-icon="${esc(visual.icon)}" data-fluent-size="19"></span></span>
            </button>
            <button type="button" class="sc-action-card__summary sc-action-card__summary--btn" onclick="app._scToggleActionExpand(${index})">${this._scActionSummaryHtml(action)}</button>
            <div class="sc-action-card__controls">
              <button type="button" class="sc-circle-btn sc-circle-btn--chevron${expanded ? ' is-open' : ''}" title="${esc(t('展开配置'))}" aria-label="${esc(t('展开配置'))}" onclick="event.stopPropagation();app._scToggleActionExpand(${index})"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
              <button type="button" class="sc-circle-btn sc-circle-btn--remove" title="${esc(t('移除'))}" aria-label="${esc(t('移除'))}" onclick="event.stopPropagation();app._scRemoveAction(${index})"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>
            </div>
          </div>
          ${expanded ? `<div class="sc-action-card__body rg-editor sc-editor-form">
            ${this._scActionBodyHtml(action, index)}
            <div class="sc-action-meta">
              <label class="sc-action-meta__id"><span>${t('步骤 ID')}</span><input class="rg-editor__input" type="text" value="${esc(action.id || '')}" title="${esc(t('步骤 id（用于引用步骤输出）'))}" onchange="app._scSetActionField(${index}, 'id', this.value)"></label>
              <div class="sc-action-meta__moves">
                <button type="button" class="sc-mini-btn" ${index === 0 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, -1)" title="${esc(t('上移'))}"><span data-fluent-icon="arrow-up-16-regular" data-fluent-size="14" aria-hidden="true"></span>${t('上移')}</button>
                <button type="button" class="sc-mini-btn" ${index === count - 1 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, 1)" title="${esc(t('下移'))}"><span data-fluent-icon="arrow-down-16-regular" data-fluent-size="14" aria-hidden="true"></span>${t('下移')}</button>
              </div>
            </div>
          </div>` : ''}
        </div>
      </div>`;
    },

    /* ---------- 右侧动作库面板 ---------- */

    _scLibraryActionMeta(type) {
      const fromServer = (this._scState().data?.action_types || []).find(x => x.value === type);
      return {
        type,
        label: fromServer?.label ? t(fromServer.label) : this._scActionName(type),
        description: fromServer?.description ? t(fromServer.description) : t(ACTION_DESCRIPTIONS[type] || ''),
      };
    },

    _scLibraryItemsForCategory(category) {
      const items = [];
      const pushAction = (type) => {
        const meta = this._scLibraryActionMeta(type);
        const visual = this._scActionVisual(type);
        items.push({ kind: 'action', value: type, label: meta.label, description: meta.description, color: visual.color, icon: visual.icon });
      };
      const pushTrigger = (type) => {
        const visual = this._scTriggerVisual(type);
        items.push({
          kind: 'trigger',
          value: type,
          label: this._scTriggerName(type),
          description: t({
            manual: '在页面点击播放或通过 API 手动运行。',
            schedule: '按每天、每周、每月或固定间隔自动触发。',
            webhook: '生成 URL，外部系统 POST 即可触发。',
            gateway: '匹配网关请求条件时自动执行。',
            virtual_model: '发布为仅自己可见的虚拟模型 virtual/<id>。',
          }[type] || ''),
          color: visual.color,
          icon: visual.icon,
        });
      };
      if (category === 'all') {
        for (const type of PINNED_ACTIONS) pushAction(type);
        for (const type of SCRIPT_ACTIONS) pushAction(type);
        for (const type of MODEL_ACTIONS) pushAction(type);
        for (const type of ['manual', 'schedule', 'webhook', 'gateway', 'virtual_model']) pushTrigger(type);
        return [{ title: '已置顶', items: items.slice(0, PINNED_ACTIONS.length) },
          { title: '脚本', items: items.slice(PINNED_ACTIONS.length, PINNED_ACTIONS.length + SCRIPT_ACTIONS.length) },
          { title: '模型与集成', items: items.slice(PINNED_ACTIONS.length + SCRIPT_ACTIONS.length, PINNED_ACTIONS.length + SCRIPT_ACTIONS.length + MODEL_ACTIONS.length) },
          { title: '触发器', items: items.slice(PINNED_ACTIONS.length + SCRIPT_ACTIONS.length + MODEL_ACTIONS.length) }];
      }
      for (const type of (CATEGORY_ACTIONS[category] || [])) pushAction(type);
      for (const type of (CATEGORY_TRIGGERS[category] || [])) pushTrigger(type);
      return items.length ? [{ title: '', items }] : [];
    },

    _scLibraryItemHtml(item) {
      const action = item.kind === 'action' ? `app._scAddAction('${esc(item.value)}')` : `app._scAddTrigger('${esc(item.value)}')`;
      const glyph = item.icon === 'play'
        ? `<span class="sc-glyph sc-glyph--svg" aria-hidden="true">${PLAY_SVG}</span>`
        : `<span class="sc-glyph" aria-hidden="true"><span data-fluent-icon="${esc(item.icon)}" data-fluent-size="18"></span></span>`;
      return `<button type="button" class="sc-lib-item" data-sc-lib-kind="${item.kind}" data-sc-lib-type="${esc(item.value)}" title="${esc(item.description || item.label)}（可点击添加或拖入画布）" onclick="${action}">
          <span class="sc-lib-item__icon" style="background:${item.color}">${glyph}</span>
          <span class="sc-lib-item__text"><span class="sc-lib-item__name">${esc(item.label)}</span></span>
          <span class="sc-lib-item__add" aria-hidden="true"><span data-fluent-icon="add-16-regular" data-fluent-size="15"></span></span>
        </button>`;
    },

    _scLibraryCachedGroups(category) {
      const state = this._scState();
      const version = state._scDataVersion || 0;
      const key = `${category}|${version}`;
      if (!this._scLibCatCache) this._scLibCatCache = new Map();
      let groups = this._scLibCatCache.get(key);
      if (!groups) {
        groups = this._scLibraryItemsForCategory(category);
        for (const group of groups) {
          for (const item of group.items) {
            item._search = `${item.label} ${item.description} ${item.value}`.toLowerCase();
            item._html = this._scLibraryItemHtml(item);
          }
        }
        if (this._scLibCatCache.size > 16) this._scLibCatCache.clear();
        this._scLibCatCache.set(key, groups);
      }
      return groups;
    },

    _scLibraryListHtml() {
      const editor = this._scEditorState();
      if (!editor) return '';
      const query = String(editor.librarySearch || '').trim().toLowerCase();
      const groups = this._scLibraryCachedGroups(editor.libraryCategory || 'all')
        .map(group => ({
          title: group.title,
          items: query ? group.items.filter(item => item._search.includes(query)) : group.items,
        }))
        .filter(group => group.items.length);
      if (!groups.length) {
        return `<div class="sc-lib-empty"><span data-fluent-icon="search-20-regular" data-fluent-size="28" aria-hidden="true"></span><p>${t('没有匹配的操作')}</p></div>`;
      }
      return groups.map(group => `${group.title ? `<div class="sc-lib-section">${esc(t(group.title))}</div>` : ''}<div class="sc-lib-list">${group.items.map(item => item._html).join('')}</div>`).join('');
    },

    _scFilterLibrary(value) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.librarySearch = String(value || '');
      if (this._scLibFilterRaf) return;
      const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
      this._scLibFilterRaf = raf(() => {
        this._scLibFilterRaf = 0;
        const ed = this._scEditorState();
        const host = document.getElementById('scLibList');
        if (!ed || !host) return;
        setHTML(host, this._scLibraryListHtml());
        window.FluentIcons?.mount?.(host);
      });
    },

    _scSetLibraryCategory(category) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.libraryCategory = category;
      editor.tab = 'library';
      editor.panelMobileOpen = true;
      const root = document.getElementById('shortcutsRoot');
      const panel = root?.querySelector('.sc-editor-panel');
      if (panel) {
        panel.querySelectorAll('.sc-cat').forEach(btn => {
          btn.classList.toggle('is-active', btn.getAttribute('onclick')?.includes(`'${category}'`) || false);
        });
        const list = document.getElementById('scLibList');
        if (list) {
          setHTML(list, this._scLibraryListHtml());
          window.FluentIcons?.mount?.(list);
          if (!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches && list.animate) {
            list.animate([{ opacity: 0.3, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 220, easing: 'ease-out' });
          }
        }
        this._scSyncEditorChrome();
      } else {
        this._renderShortcutEditor();
      }
    },

    _scSetEditorTab(tab) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.tab = tab === 'info' ? 'info' : 'library';
      editor.panelMobileOpen = true;
      if (document.querySelector('#shortcutsRoot .sc-editor-panel')) {
        this._refreshEditorPanelOnly();
      } else {
        this._renderShortcutEditor();
      }
    },

    _scOpenLibrary() {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.tab = 'library';
      editor.panelMobileOpen = true;
      if (document.querySelector('#shortcutsRoot .sc-editor-panel')) {
        this._refreshEditorPanelOnly();
      } else {
        this._renderShortcutEditor();
      }
      setTimeout(() => { if (editor.panelMobileOpen) document.getElementById('scLibSearch')?.focus?.({ preventScroll: true }); }, 320);
    },

    _scCloseEditorPanel() {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.panelMobileOpen = false;
      this._scSyncEditorChrome();
    },

    _scEnsurePanelOpen() {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.panelMobileOpen = true;
      if (document.querySelector('#shortcutsRoot .sc-editor-panel')) {
        this._refreshEditorPanelOnly();
      } else {
        this._renderShortcutEditor();
      }
    },

    _scLibraryPanelHtml() {
      const editor = this._scEditorState();
      if (!editor) return '';
      const category = editor.libraryCategory || 'all';
      const isInfo = editor.tab === 'info';
      return `<aside class="sc-editor-panel${editor.panelMobileOpen ? ' is-mobile-open' : ''}" data-liquid-surface="panel">
        <div class="sc-panel-head">
          <div class="sc-panel-seg" role="group" aria-label="${esc(t('面板'))}" data-liquid-droplet="horizontal">
            <button type="button" class="${!isInfo ? 'is-active' : ''}" aria-pressed="${!isInfo ? 'true' : 'false'}" title="${esc(t('操作库'))}" aria-label="${esc(t('操作库'))}" onclick="app._scSetEditorTab('library')"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M7.5 8h9M7.5 12h9M7.5 16h5.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></button>
            <button type="button" class="${isInfo ? 'is-active' : ''}" aria-pressed="${isInfo ? 'true' : 'false'}" title="${esc(t('快捷指令信息'))}" aria-label="${esc(t('快捷指令信息'))}" onclick="app._scSetEditorTab('info')">${(window.__CR_CONSOLE_PARTS && window.__CR_CONSOLE_PARTS._SC_ICONS?.info) || ''}</button>
          </div>
          <button type="button" class="sc-panel-close" title="${esc(t('关闭'))}" aria-label="${esc(t('关闭'))}" onclick="app._scCloseEditorPanel()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>
        </div>
        ${isInfo ? this._scInfoPanelHtml() : `
          <div class="sc-panel-search">
            <label class="sc-search sc-search--panel">
              <span class="sc-search__icon" aria-hidden="true">${SEARCH_SVG}</span>
              <input id="scLibSearch" type="search" value="${esc(editor.librarySearch)}" placeholder="${esc(t('搜索'))}" aria-label="${esc(t('搜索'))}" autocomplete="off" oninput="app._scFilterLibrary(this.value)">
            </label>
          </div>
          <div class="sc-cat-grid" id="scCatGrid">
            ${LIBRARY_CATEGORIES.map(([value, label, icon]) => `<button type="button" class="sc-cat${category === value ? ' is-active' : ''}" onclick="app._scSetLibraryCategory('${value}')">
              <span class="sc-cat__icon" aria-hidden="true"><span data-fluent-icon="${icon}" data-fluent-size="20"></span></span>
              <span>${esc(t(label))}</span>
            </button>`).join('')}
          </div>
          <div class="sc-lib-scroll" id="scLibList">${this._scLibraryListHtml()}</div>`}
      </aside>`;
    },

    /* ---------- 信息面板（元数据、输出、预览与运行历史） ---------- */

    _scPreviewHtml(editor) {
      if (editor.previewing) return `<div class="rg-preview__note">${t('预览中...')}</div>`;
      if (editor.previewError) return `<div class="rg-preview__note sc-preview__error">${esc(editor.previewError)}</div>`;
      if (editor.preview) {
        return `<pre class="sc-preview__pre">${esc(typeof editor.preview.output === 'string' ? editor.preview.output : JSON.stringify(editor.preview.output, null, 2))}</pre>
               ${(editor.preview.queue || []).length ? `<div class="rg-preview__list">${this._scChainHtml(editor.preview.members || editor.preview.queue)}</div>` : ''}
               <div class="rg-preview__note">${esc(this._scPreviewSummary(editor.preview))}</div>`;
      }
      return `<div class="rg-preview__note">${t('输入测试内容后点「预览」，模拟跑一遍流程：不会真实调用模型、发送通知或保存运行记录。')}</div>`;
    },

    /* ---------- 小白友好的输出选择与变量快捷标签 ---------- */

    _scVariableNames() {
      const editor = this._scEditorState();
      const draft = editor?.draft || {};
      const names = new Set(Object.keys(draft.config?.variables || {}));
      for (const a of draft.config?.actions || []) {
        if (a?.type === 'set_variable' && a.config?.name) names.add(String(a.config.name).trim());
      }
      names.delete('');
      return [...names];
    },

    _scOutputSourceChoices() {
      const editor = this._scEditorState();
      const actions = Array.isArray(editor?.draft.config?.actions) ? editor.draft.config.actions : [];
      const stepChoices = [];
      actions.forEach((a, i) => {
        const id = String(a?.id || '').trim();
        if (id) stepChoices.push({ value: `steps.${id}.text`, label: `第 ${i + 1} 步 · ${this._scActionName(a.type)}` });
      });
      const varChoices = this._scVariableNames().map(name => ({ value: `vars.${name}`, label: name }));
      return { stepChoices, varChoices };
    },

    _scOnOutputSourceSelect(choice) {
      const wrap = document.getElementById('scOutputCustomSourceWrap');
      if (choice === '__custom') {
        if (wrap) wrap.style.display = '';
        wrap?.querySelector('input')?.focus?.();
        return;
      }
      if (wrap) wrap.style.display = 'none';
      this._scSetOutput('source', choice);
    },

    _scFieldVarChipsHtml(index, field) {
      const editor = this._scEditorState();
      if (!editor) return '';
      const actions = Array.isArray(editor.draft?.config?.actions) ? editor.draft.config.actions : [];
      const items = [
        { token: '{{input.text}}', label: t('用户输入') },
        { token: '{{last}}', label: t('上一步结果') },
      ];
      actions.forEach((a, i) => {
        if (i >= index || !a?.id) return;
        items.push({ token: `{{steps.${a.id}.text}}`, label: `第 ${i + 1} 步` });
      });
      for (const name of this._scVariableNames().slice(0, 4)) {
        items.push({ token: `{{vars.${name}}}`, label: name });
      }
      const chips = items.slice(0, 9).map(item => `<button type="button" class="sc-var-chip" title="${esc(item.token)}" onclick="app._scInsertFieldToken(this, '${esc(field)}', '${esc(item.token)}')">${esc(item.label)}</button>`).join('');
      return `<div class="sc-var-chips"><span class="sc-var-chips__hint">${t('点标签插入：')}</span>${chips}<button type="button" class="sc-var-chip sc-var-chip--more" onclick="app._scPickVarForField(this, '${esc(field)}')">${t('更多变量…')}</button></div>`;
    },

    _scFindVarFieldInput(btn, field) {
      const scope = btn?.closest?.('.sc-action-card__body') || document;
      return scope.querySelector(`[data-sc-var-field="${field}"]`) || document.querySelector(`[data-sc-var-field="${field}"]`);
    },

    _scInsertFieldToken(btn, field, token) {
      const target = this._scFindVarFieldInput(btn, field);
      if (!target) return;
      target.focus?.();
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? target.value.length;
      target.value = `${target.value.slice(0, start)}${token}${target.value.slice(end)}`;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      const pos = start + token.length;
      try { target.setSelectionRange(pos, pos); } catch (_) { /* ignore */ }
    },

    _scPickVarForField(btn, field) {
      const target = this._scFindVarFieldInput(btn, field);
      if (target) {
        target.focus?.();
        try { target.setSelectionRange(target.value.length, target.value.length); } catch (_) { /* ignore */ }
      }
      this._scOpenVariablePicker?.();
    },

    _scInfoPanelHtml() {
      const editor = this._scEditorState();
      if (!editor) return '';
      const draft = editor.draft;
      const cfg = draft.config || {};
      const outputCfg = cfg.output || {};
      const previewHtml = this._scPreviewHtml(editor);
      const icons = ['flash-20-regular', 'sparkle-20-regular', 'wand', 'rocket', 'image-20-regular', 'globe-20-regular'];
      const emojis = ['⚡', '🚀', '✨', '🤖', '📝', '🎮'];
      const { stepChoices, varChoices } = this._scOutputSourceChoices();
      const currentSource = String(outputCfg.source || '');
      const presetValues = new Set(['', 'input.text', ...stepChoices.map(c => c.value), ...varChoices.map(c => c.value)]);
      const isCustomSource = !!currentSource && currentSource !== 'last' && !presetValues.has(currentSource);
      const sourceSelectValue = isCustomSource ? '__custom' : (currentSource === 'last' ? '' : currentSource);
      return `<div class="sc-info-panel rg-editor sc-editor-form">
        ${editor.id ? `<div class="sc-ref-row sc-info-ref"><span>${t('调用名')}</span> <code>virtual/${esc(editor.id)}</code>
          <button type="button" class="sc-mini-btn" onclick="app.copyShortcutRef('${esc(editor.id)}')">${t('复制')}</button></div>` : ''}
        <label class="rg-editor__field"><span class="rg-editor__label">${t('名称')}</span>
          <input id="scInfoNameInput" class="rg-editor__input" type="text" maxlength="255" value="${esc(draft.name)}" oninput="app._scSetMeta('name', this.value)"></label>
        <label class="rg-editor__field"><span class="rg-editor__label">${t('说明（可选）')}</span>
          <textarea id="scInfoDescriptionInput" class="rg-editor__input" rows="2" maxlength="2000" oninput="app._scSetMeta('description', this.value)">${esc(draft.description || '')}</textarea></label>
        <div class="rg-editor__field"><span class="rg-editor__label">${t('图标（点一下即可换）')}</span>
          <div class="sc-icon-picker">
            ${icons.map(icon => `<button type="button" class="sc-icon-option${String(draft.icon || '') === icon ? ' is-active' : ''}" title="${esc(icon)}" aria-label="${esc(icon)}" onclick="app._scSetIcon('${esc(icon)}')">${this._scIconGlyphHtml(icon)}</button>`).join('')}
            ${emojis.map(icon => `<button type="button" class="sc-icon-option sc-icon-option--emoji${String(draft.icon || '') === icon ? ' is-active' : ''}" aria-label="${esc(icon)}" onclick="app._scSetIcon('${esc(icon)}')">${this._scIconGlyphHtml(icon)}</button>`).join('')}
          </div>
        </div>
        <label class="rg-editor__field sc-toggle-field"><input type="checkbox" ${draft.enabled !== false ? 'checked' : ''} onchange="app._scSetMeta('enabled', this.checked)"><span>${t('启用快捷指令')}</span></label>

        <div class="sc-info-section">${t('结果输出')}</div>
        <label class="rg-editor__field"><span class="rg-editor__label">${t('要输出哪一份内容？')}</span>
          <select class="rg-editor__select" onchange="app._scOnOutputSourceSelect(this.value)">
            <option value=""${sourceSelectValue === '' ? ' selected' : ''}>${t('自动取最后一步的结果（推荐）')}</option>
            <option value="input.text"${sourceSelectValue === 'input.text' ? ' selected' : ''}>${t('用户输入的原文')}</option>
            ${stepChoices.length ? `<optgroup label="${esc(t('某一步的输出'))}">${stepChoices.map(c => `<option value="${esc(c.value)}"${sourceSelectValue === c.value ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</optgroup>` : ''}
            ${varChoices.length ? `<optgroup label="${esc(t('变量'))}">${varChoices.map(c => `<option value="${esc(c.value)}"${sourceSelectValue === c.value ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</optgroup>` : ''}
            <option value="__custom"${sourceSelectValue === '__custom' ? ' selected' : ''}>${t('自定义来源（高级）')}</option>
          </select></label>
        <div id="scOutputCustomSourceWrap" class="rg-editor__field" style="${isCustomSource ? '' : 'display:none'}">
          <span class="rg-editor__label">${t('自定义来源表达式')}</span>
          <input class="rg-editor__input" type="text" value="${esc(isCustomSource ? currentSource : '')}" placeholder="last" onchange="app._scSetOutput('source', this.value)">
        </div>
        <label class="rg-editor__field"><span class="rg-editor__label">${t('输出格式')}</span>
          <select class="rg-editor__select" onchange="app._scSetOutput('format', this.value)">
            ${[['auto', '自动（推荐）'], ['text', '纯文本'], ['json', 'JSON（程序调用）']].map(([v, l]) => `<option value="${v}"${(outputCfg.format || 'auto') === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
          </select></label>
        <div class="rg-editor__section-hint">${t('不懂的话保持默认就行，一般会直接输出最后一步的答案。')}</div>

        <div class="sc-info-section">${t('试一试')}</div>
        <label class="rg-editor__field"><span class="rg-editor__label">${t('模拟用户输入的话')}</span>
          <input class="rg-editor__input" type="text" value="${esc(editor.previewText || '')}" oninput="app._scSetPreviewText(this.value)"></label>
        <div class="sc-inline-actions"><button id="scPreviewBtn" type="button" class="sc-mini-btn sc-mini-btn--accent" onclick="app._scRunPreview()" ${editor.previewing ? 'disabled' : ''}>${editor.previewing ? t('预览中...') : t('预览')}</button></div>
        <div id="scPreviewBox" class="rg-preview sc-preview-box">${previewHtml}</div>

        <div class="sc-info-section">${t('管理与高级')}</div>
        <div class="sc-inline-actions">
          <button type="button" class="sc-mini-btn" onclick="app._scRunFromEditor()">${t('运行快捷指令')}</button>
          <button type="button" class="sc-mini-btn" onclick="app._scOpenRunsFromEditor()">${t('运行历史')}</button>
          <button type="button" class="sc-mini-btn is-danger" onclick="app._scDeleteFromEditor()">${t('删除')}</button>
        </div>
        <details class="sc-info-adv">
          <summary>${t('高级工具（密钥、版本、图标代码）')}</summary>
          <div class="sc-info-adv__body">
            ${editor.id ? `<div class="sc-inline-actions">
              <button type="button" class="sc-mini-btn" onclick="app._scOpenSecretManager()">${t('密钥管理')}</button>
              <button type="button" class="sc-mini-btn" onclick="app._scOpenVersionHistory('${esc(editor.id)}')">${t('版本历史')}</button>
            </div>` : `<div class="rg-editor__section-hint">${t('保存后可以使用密钥管理和版本历史。')}</div>`}
            <label class="rg-editor__field"><span class="rg-editor__label">${t('自定义图标代码或 Emoji')}</span>
              <input class="rg-editor__input" type="text" maxlength="64" value="${esc(draft.icon || '')}" placeholder="flash-20-regular" onchange="app._scSetMeta('icon', this.value)">
            </label>
          </div>
        </details>
        <button type="button" class="sc-save-big" onclick="app._scSaveEditor({ stay: true })" ${editor.saving ? 'disabled' : ''}>${editor.saving ? t('保存中...') : t('立即保存')}</button>
      </div>`;
    },

    _renderShortcutEditor() {
      const editor = this._scEditorState();
      const root = document.getElementById('shortcutsRoot');
      if (!editor || !root) return;
      this._scApplyTheme?.();
      this._scBindThemeSync?.();
      const draft = editor.draft;
      const actionCount = draft.config.actions.length;
      const triggersHtml = draft.triggers.length
        ? draft.triggers.map((tr, i) => this._scTriggerEditorHtml(tr, i)).join('')
        : '';
      const actionsHtml = actionCount
        ? draft.config.actions.map((a, i) => this._scActionEditorHtml(a, i)).join('')
        : `<div class="sc-canvas-empty">
            <div class="sc-canvas-empty__art">${WAND_SVG}</div>
            <p class="sc-canvas-empty__title">${t('添加第一个操作')}</p>
            <p class="sc-canvas-empty__desc">${t('从右侧操作库选择动作，或点击下方按钮开始搭建动作链。')}</p>
          </div>`;
      const title = draft.name || '';
      const icoSvg = (key, fallback) => (window.__CR_CONSOLE_PARTS && window.__CR_CONSOLE_PARTS._SC_ICONS && window.__CR_CONSOLE_PARTS._SC_ICONS[key]) || fallback || '';
      setHTML(root, `
        <div class="sc-workbench sc-workbench--editor${editor._pushIn ? ' sc-editor-push-in' : ''}">
          <header class="sc-editor-top" data-liquid-panel>
            <div class="sc-editor-top__left">
              <button type="button" class="sc-editor-back" title="${esc(t('返回资料库'))}" aria-label="${esc(t('返回资料库'))}" onclick="app._scCloseEditor()">${BACK_SVG}</button>
              <span class="sc-editor-layers" aria-hidden="true">${icoSvg('layers')}</span>
              <span class="sc-editor-icon" onclick="app._scToggleEditorInfo()" role="button" tabindex="0" aria-label="${esc(t('快捷指令信息'))}">${this._scTileIconHtml(draft)}</span>
              <input id="scEditorTitleInput" class="sc-editor-title" type="text" maxlength="255" value="${esc(title)}" placeholder="${esc(t('标题'))}" aria-label="${esc(t('快捷指令名称'))}" oninput="app._scSetMeta('name', this.value)">
              <button type="button" class="sc-editor-title-caret" title="${esc(t('快捷指令信息'))}" aria-label="${esc(t('快捷指令信息'))}" onclick="app._scToggleEditorInfo()"><span data-fluent-icon="chevron-down-16-regular" data-fluent-size="14"></span></button>
            </div>
            <div class="sc-editor-top__right">
              <span id="scEditorSaveStatus" class="sc-editor-save-status" role="status" aria-live="polite" data-save-state="${esc(editor.saveState || 'idle')}"></span>
              <button type="button" class="sc-editor-save" onclick="app._scSaveEditor()" ${editor._closing ? 'disabled' : ''}>${t('完成')}</button>
              <button type="button" class="sc-editor-round" title="${esc(t('复制请求名'))}" aria-label="${esc(t('复制请求名'))}" onclick="app._scShareFromEditor()">${icoSvg('share')}</button>
              <button type="button" class="sc-editor-round sc-editor-round--play" title="${esc(t('运行'))}" aria-label="${esc(t('运行'))}" onclick="app._scRunFromEditor()">${PLAY_SVG}</button>
            </div>
          </header>
          <div class="sc-editor-error" id="scEditorError" role="alert"${editor.error ? '' : ' hidden'}>${esc(editor.error || '')}</div>
          <div class="sc-editor-body">
            <main class="sc-editor-canvas" data-liquid-surface="panel">
              <div class="sc-canvas-inner">
                <div class="sc-comment-card">
                  <div class="sc-comment-card__head">
                    <span class="sc-comment-card__glyph" aria-hidden="true">${icoSvg('comment')}</span>
                    <span class="sc-comment-card__title">${t('注释')}</span>
                    <button type="button" class="sc-comment-card__close" title="${esc(t('清空注释'))}" aria-label="${esc(t('清空注释'))}" onclick="app._scClearComment()">${icoSvg('close')}</button>
                  </div>
                  <textarea class="sc-comment-card__input" rows="1" placeholder="${esc(t('输入注释...'))}" oninput="app._scSetMeta('description', this.value)">${esc(draft.description || '')}</textarea>
                </div>
                <div class="sc-canvas-cards">
                  ${this._scCanvasCardsHtml()}
                </div>
              </div>
            </main>
            ${this._scLibraryPanelHtml()}
            <button type="button" class="sc-editor-backdrop${editor.panelMobileOpen ? ' is-visible' : ''}" aria-label="${esc(t('关闭面板'))}" onclick="app._scCloseEditorPanel()"></button>
          </div>
          <div class="sc-editor-mobilebar">
            <div class="sc-mobilebar__grabber" aria-hidden="true"><span></span></div>
            <label class="sc-mobilebar__search">
              <span class="sc-search__icon" aria-hidden="true">${SEARCH_SVG}</span>
              <input type="search" readonly placeholder="${esc(t('搜索'))}" aria-label="${esc(t('搜索操作'))}" onclick="app._scOpenLibrary()">
              <span class="sc-search__mic" aria-hidden="true">${icoSvg('mic')}</span>
            </label>
            <div class="sc-mobilebar__row">
              <button type="button" data-sc-act="undo" title="${esc(t('撤销'))}" aria-label="${esc(t('撤销'))}" onclick="app._scUndo()" ${(editor.history || []).length ? '' : 'disabled'}>${icoSvg('undo')}</button>
              <button type="button" data-sc-act="redo" title="${esc(t('重做'))}" aria-label="${esc(t('重做'))}" onclick="app._scRedo()" ${(editor.future || []).length ? '' : 'disabled'}>${icoSvg('redo')}</button>
              <button type="button" title="${esc(t('快捷指令信息'))}" aria-label="${esc(t('快捷指令信息'))}" onclick="app._scSetEditorTab('info')">${icoSvg('info')}</button>
              <button type="button" title="${esc(t('复制请求名'))}" aria-label="${esc(t('复制请求名'))}" onclick="app._scShareFromEditor()">${icoSvg('share')}</button>
              <button type="button" class="sc-mobilebar__play" title="${esc(t('运行'))}" aria-label="${esc(t('运行'))}" onclick="app._scRunFromEditor()">${PLAY_SVG}</button>
            </div>
          </div>
        </div>`);
      window.FluentIcons?.mount?.(root);
      window.CrewRouterLiquid?.scan?.(root);
      const titleInput = document.getElementById('scEditorTitleInput');
      if (titleInput) {
        this._scResizeEditorTitle(titleInput);
      }
      this._scSyncEditorError();
      this._scUpdateSaveStatus();
      this._scBindEditorGestures();
      editor._pushIn = false;
    },

    _scToggleEditorInfo() {
      const editor = this._scEditorState();
      if (!editor) return;
      if (editor.tab === 'info' && isMobileEditor() && editor.panelMobileOpen) {
        this._scCloseEditorPanel();
        return;
      }
      editor.tab = 'info';
      editor.panelMobileOpen = true;
      if (document.querySelector('#shortcutsRoot .sc-editor-panel')) {
        this._refreshEditorPanelOnly();
      } else {
        this._renderShortcutEditor();
      }
    },

    _scClearComment() {
      const editor = this._scEditorState();
      if (!editor || !editor.draft.description) return;
      editor.draft.description = '';
      this._scSyncMetaInputs('description', '');
      this._scSyncEditorChrome();
      this._scMarkDirty();
    },

    _refreshEditorPanelOnly() {
      const editor = this._scEditorState();
      const root = document.getElementById('shortcutsRoot');
      const panel = root?.querySelector('.sc-editor-panel');
      if (!editor || !panel) { this._renderShortcutEditor(); return; }
      const html = this._scLibraryPanelHtml();
      const tmp = document.createElement('div');
      setHTML(tmp, html);
      const nextPanel = tmp.firstElementChild;
      panel.replaceWith(nextPanel);
      if (nextPanel) {
        window.FluentIcons?.mount?.(nextPanel);
        window.CrewRouterLiquid?.scan?.(nextPanel);
      }
      this._scSyncEditorChrome();
      if (isMobileEditor() && editor.tab !== 'info' && editor.libraryCategory === 'all' && !editor.librarySearch) {
        setTimeout(() => { if (editor.panelMobileOpen) document.getElementById('scLibSearch')?.focus?.(); }, 260);
      }
    },

    _scBindEditorGestures() {
      const bar = document.querySelector('#shortcutsRoot .sc-editor-mobilebar');
      if (!bar || bar.dataset.gestureBound === '1') return;
      bar.dataset.gestureBound = '1';
      let startY = null;
      bar.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        startY = e.touches[0].clientY;
      }, { passive: true });
      bar.addEventListener('touchmove', (e) => {
        if (startY === null || !isMobileEditor()) return;
        const dy = startY - e.touches[0].clientY;
        if (dy > 28) {
          startY = null;
          this._scOpenLibrary();
        }
      }, { passive: true });
      bar.addEventListener('touchend', () => { startY = null; }, { passive: true });
      if (!this._scEscBound) {
        this._scEscBound = true;
        document.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          const ed = this._scEditorState?.();
          if (!ed || this.currentPage !== 'shortcuts') return;
          // 若有弹窗（删除确认/运行框等）由弹窗自身处理 Esc
          if (document.querySelector('blora-dialog[open]')) return;
          e.preventDefault();
          if (ed.panelMobileOpen && isMobileEditor()) this._scCloseEditorPanel();
          else this._scCloseEditor();
        });
      }
      this._scBindEditorDnd();
    },

    /* ---------- 拖拽添加 / 移除 / 排序 ---------- */

    _scBindEditorDnd() {
      const root = document.getElementById('shortcutsRoot');
      if (!root || !this._scEditorState() || root.dataset.dndBound === '1') return;
      root.dataset.dndBound = '1';

      root.addEventListener('contextmenu', (e) => {
        if (this._scDragState) e.preventDefault();
      });

      root.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch') return;
        if (e.button !== undefined && e.button !== 0) return;
        if (this._scDragState) return;
        const target = e.target instanceof Element ? e.target : null;
        if (!target || target.closest('input, textarea, select')) return;

        const libEl = target.closest('.sc-lib-item');
        if (libEl && root.contains(libEl)) {
          this._scBeginPendingDrag({
            mode: 'library',
            kind: libEl.dataset.scLibKind === 'trigger' ? 'trigger' : 'action',
            type: libEl.dataset.scLibType,
            fromIndex: -1,
            sourceEl: libEl,
            startX: e.clientX,
            startY: e.clientY,
            pointerId: e.pointerId,
            pointerType: e.pointerType || 'mouse',
          }, e);
          return;
        }

        const cardEl = target.closest('.sc-dnd-item');
        if (!cardEl || !root.contains(cardEl)) return;
        const onHandle = !!target.closest('.sc-drag-handle');
        if (!onHandle) {
          if (target.closest('.sc-action-card__body, .sc-comment-card')) return;
          if (target.closest('button, a') && !target.closest('.sc-action-card__summary, .sc-action-icon')) return;
        }
        const kind = cardEl.dataset.scKind === 'trigger' ? 'trigger' : 'action';
        const index = Number(kind === 'trigger' ? cardEl.dataset.scTriggerIndex : cardEl.dataset.scActionIndex);
        if (Number.isNaN(index)) return;
        this._scBeginPendingDrag({
          mode: 'reorder',
          kind,
          fromIndex: index,
          sourceEl: cardEl,
          startX: e.clientX,
          startY: e.clientY,
          pointerId: e.pointerId,
          pointerType: e.pointerType || 'mouse',
          fromHandle: onHandle,
        }, e);
      });

      root.addEventListener('touchstart', (e) => {
        if (this._scDragState || e.touches.length !== 1) return;
        const target = e.target instanceof Element ? e.target : null;
        if (!target || target.closest('input, textarea, select')) return;
        const t = e.touches[0];

        const libEl = target.closest('.sc-lib-item');
        if (libEl && root.contains(libEl)) {
          this._scBeginTouchDrag({
            mode: 'library',
            kind: libEl.dataset.scLibKind === 'trigger' ? 'trigger' : 'action',
            type: libEl.dataset.scLibType,
            fromIndex: -1,
            sourceEl: libEl,
            startX: t.clientX,
            startY: t.clientY,
            lastX: t.clientX,
            lastY: t.clientY,
            identifier: t.identifier,
          }, 170);
          return;
        }

        const cardEl = target.closest('.sc-dnd-item');
        if (!cardEl || !root.contains(cardEl)) return;
        const onHandle = !!target.closest('.sc-drag-handle');
        if (!onHandle) {
          if (target.closest('.sc-action-card__body, .sc-comment-card')) return;
          if (target.closest('button, a') && !target.closest('.sc-action-card__summary, .sc-action-icon')) return;
        }
        const kind = cardEl.dataset.scKind === 'trigger' ? 'trigger' : 'action';
        const index = Number(kind === 'trigger' ? cardEl.dataset.scTriggerIndex : cardEl.dataset.scActionIndex);
        if (Number.isNaN(index)) return;
        this._scBeginTouchDrag({
          mode: 'reorder',
          kind,
          fromIndex: index,
          sourceEl: cardEl,
          startX: t.clientX,
          startY: t.clientY,
          lastX: t.clientX,
          lastY: t.clientY,
          identifier: t.identifier,
        }, onHandle ? 90 : 210);
      }, { passive: true });

      if (!this._scDndEscBound) {
        this._scDndEscBound = true;
        document.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape' && this._scDragState?.active) {
            ev.preventDefault();
            ev.stopPropagation();
            this._scCancelDrag(true);
          }
        }, true);
      }
    },

    _scBeginTouchDrag(info, holdMs) {
      const rect = info.sourceEl?.getBoundingClientRect?.() || { left: info.startX, top: info.startY, width: 320, height: 72 };
      const st = {
        ...info,
        pointerId: 'touch',
        active: false,
        ghost: null,
        placeholder: null,
        insertIndex: -1,
        dropZone: 'outside',
        sourceRect: rect,
        grabOffsetX: Math.min(Math.max(rect.width / 2, 24), rect.width - 16),
        grabOffsetY: Math.min(Math.max(info.startY - rect.top, 14), Math.max(30, rect.height - 14)),
        sheetPeeked: false,
        cleanup: null,
        scrollTimer: null,
      };
      this._scDragState = st;

      let activatedByHold = false;
      const holdTimer = setTimeout(() => {
        if (st.cleanup === null || st.active) return;
        activatedByHold = true;
        try { navigator.vibrate?.(8); } catch (_) {}
        this._scActivateDrag(st);
      }, holdMs);

      const onTouchMove = (ev) => {
        const t = Array.from(ev.changedTouches || []).find(x => x.identifier === st.identifier);
        if (!t) return;
        st.lastX = t.clientX;
        st.lastY = t.clientY;
        if (!st.active) {
          const dist = Math.hypot(st.lastX - st.startX, st.lastY - st.startY);
          // 未激活时手指已明显滑动 -> 视为滚动列表，取消长按计时
          if (dist > 10) {
            clearTimeout(holdTimer);
            window.removeEventListener('touchmove', onTouchMove);
            window.removeEventListener('touchend', onTouchEnd);
            window.removeEventListener('touchcancel', onTouchCancel);
            st.cleanup = null;
            if (this._scDragState === st) this._scDragState = null;
          }
          return;
        }
        // 已激活拖拽：阻止浏览器滚动/下拉刷新
        if (ev.cancelable) ev.preventDefault();
        this._scQueueDragUpdate(st, st.lastX, st.lastY);
      };

      const detach = () => {
        clearTimeout(holdTimer);
        if (st.raf) {
          if (window.cancelAnimationFrame) window.cancelAnimationFrame(st.raf);
          clearTimeout?.(st.raf);
          st.raf = 0;
        }
        window.removeEventListener('touchmove', onTouchMove);
        window.removeEventListener('touchend', onTouchEnd);
        window.removeEventListener('touchcancel', onTouchCancel);
        if (st.scrollTimer) { clearInterval(st.scrollTimer); st.scrollTimer = null; }
        st.cleanup = null;
      };

      const onTouchEnd = (ev) => {
        const t = Array.from(ev.changedTouches || []).find(x => x.identifier === st.identifier);
        if (!t) return;
        detach();
        if (st.active) {
          st.lastX = t.clientX;
          st.lastY = t.clientY;
          // 用最后触点同步一次放置判定
          this._scFlushDragUpdate(st);
          this._scFinishDrag(st);
        } else if (this._scDragState === st) {
          this._scDragState = null;
        }
      };

      const onTouchCancel = (ev) => {
        const t = Array.from(ev.changedTouches || []).find(x => x.identifier === st.identifier);
        if (t && !st.active) return; // 未激活时被系统手势中断则放弃
        if (!t && ev.cancelable !== false) { detach(); return; }
        detach();
        if (st.active) this._scCancelDrag(true);
        else if (this._scDragState === st) this._scDragState = null;
      };

      st.cleanup = detach;
      window.addEventListener('touchmove', onTouchMove, { passive: false });
      window.addEventListener('touchend', onTouchEnd);
      window.addEventListener('touchcancel', onTouchCancel);
    },

    _scBeginPendingDrag(info, downEvent) {
      const rect = info.sourceEl?.getBoundingClientRect?.() || { left: downEvent.clientX, top: downEvent.clientY, width: 320, height: 72 };
      const st = {
        ...info,
        active: false,
        ghost: null,
        placeholder: null,
        insertIndex: -1,
        dropZone: info.mode === 'reorder' ? 'canvas' : 'outside',
        startX: downEvent.clientX,
        startY: downEvent.clientY,
        lastX: downEvent.clientX,
        lastY: downEvent.clientY,
        sourceRect: rect,
        grabOffsetX: Math.min(Math.max(downEvent.clientX - rect.left, 16), Math.max(48, rect.width - 16)),
        grabOffsetY: Math.min(Math.max(downEvent.clientY - rect.top, 14), Math.max(30, rect.height - 14)),
        sheetPeeked: false,
        cleanup: null,
        scrollTimer: null,
      };
      this._scDragState = st;

      const threshold = st.pointerType === 'touch' ? (st.fromHandle || st.mode === 'library' ? 8 : 12) : 5;
      const holdMs = st.pointerType === 'touch' ? (st.mode === 'library' ? 160 : 210) : 0;
      let holdTimer = null;

      const armTimer = () => {
        if (!holdMs || st.active || st.cleanup === null) return;
        holdTimer = setTimeout(() => {
          if (st.active) return;
          if (Math.hypot(st.lastX - st.startX, st.lastY - st.startY) < 10) {
            this._scActivateDrag(st);
          }
        }, holdMs);
      };
      if (holdMs) armTimer();
      else st.holdArmed = true;

      const onMove = (ev) => {
        if (ev.pointerId !== st.pointerId) return;
        st.lastX = ev.clientX;
        st.lastY = ev.clientY;
        const dist = Math.hypot(ev.clientX - st.startX, ev.clientY - st.startY);
        if (!st.active) {
          if (!holdMs || dist >= threshold) {
            if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
            if (dist >= threshold) this._scActivateDrag(st);
          } else if (dist > 12) {
            // 触屏手指已明显滚动，放弃长按拖拽
            cleanupListeners();
            this._scDragState = null;
          }
          return;
        }
        if (ev.cancelable) ev.preventDefault();
        this._scQueueDragUpdate(st, ev.clientX, ev.clientY);
      };

      const onUp = (ev) => {
        if (ev.pointerId !== st.pointerId) return;
        cleanupListeners();
        if (st.active) {
          st.lastX = ev.clientX;
          st.lastY = ev.clientY;
          this._scFlushDragUpdate(st);
          this._scFinishDrag(st);
        } else this._scDragState = null;
      };

      const onCancel = (ev) => {
        if (ev && ev.pointerId !== st.pointerId) return;
        cleanupListeners();
        if (st.active) this._scCancelDrag(true);
        else this._scDragState = null;
      };

      const cleanupListeners = () => {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        if (st.raf) {
          if (window.cancelAnimationFrame) window.cancelAnimationFrame(st.raf);
          clearTimeout?.(st.raf);
          st.raf = 0;
        }
        if (st.scrollTimer) { clearInterval(st.scrollTimer); st.scrollTimer = null; }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        st.cleanup = null;
      };
      st.cleanup = cleanupListeners;

      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },

    _scActivateDrag(st) {
      if (st.active) return;
      const editor = this._scEditorState();
      const root = document.getElementById('shortcutsRoot');
      if (!editor || !root || !st.sourceEl?.isConnected) return;
      st.active = true;

      const cardNode = st.mode === 'library' ? st.sourceEl : (st.sourceEl.querySelector('.sc-action-card') || st.sourceEl);
      const origRect = cardNode.getBoundingClientRect();
      st.grabOffsetY = Math.min(Math.max(st.lastY - origRect.top, 14), Math.max(30, origRect.height - 12));
      st.grabOffsetX = Math.min(Math.max(st.lastX - origRect.left, 16), Math.max(60, origRect.width - 16));

      const panelNode = root.querySelector('.sc-editor-panel');
      st.sheetTopY = (panelNode && panelNode.classList.contains('is-mobile-open')) ? panelNode.getBoundingClientRect().top : null;
      const inner = root.querySelector('.sc-canvas-inner');
      st.cardWidth = inner ? inner.clientWidth : origRect.width;
      st._root = root;
      st._panel = panelNode;
      st._geom = null;
      st._siblings = null;
      st._host = null;
      st._sibRects = null;
      st._layoutIndex = undefined;
      st._appliedZone = undefined;
      st._ghostLeft = origRect.left;
      st._ghostTop = origRect.top;
      st._isMobile = isMobileEditor();
      st._reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

      // 悬浮幽灵卡片
      const clone = cardNode.cloneNode(true);
      clone.querySelector('.sc-action-card__body')?.remove();
      clone.classList.remove('is-expanded');
      clone.classList.add('sc-drag-ghost');
      document.body.appendChild(clone);
      st.ghost = clone;
      st.ghost.style.left = `${origRect.left}px`;
      st.ghost.style.top = `${origRect.top}px`;
      st.ghost.style.width = `${origRect.width}px`;
      st.ghost.style.height = `${cardNode.offsetHeight}px`;

      // 占位条
      const placeholder = document.createElement('div');
      placeholder.className = 'sc-dnd-placeholder';
      placeholder.style.height = `${Math.min(origRect.height, 80)}px`;
      st.placeholder = placeholder;

      root.classList.add('sc-is-dragging');
      document.body.style.userSelect = 'none';

      const suppressNextClick = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        window.removeEventListener('click', suppressNextClick, true);
      };
      window.addEventListener('click', suppressNextClick, true);
      setTimeout(() => window.removeEventListener('click', suppressNextClick, true), 450);

      // 每次拖拽按需创建垃圾桶并挂到 body，避免父级 transform 影响定位或残留
      document.querySelectorAll('.sc-drag-trash').forEach(el => el.remove());
      const trash = document.createElement('div');
      trash.className = 'sc-drag-trash';
      trash.setAttribute('aria-hidden', 'true');
      trash.innerHTML = `<div class="sc-drag-trash__bubble">${TRASH_SVG}<span>${esc(t('拖到此处移除'))}</span></div>`;
      document.body.appendChild(trash);
      void trash.offsetHeight; // 触发入场过渡
      requestAnimationFrame(() => trash.classList.add('is-visible'));
      st._trashEl = trash;
      // 缓存垃圾桶命中区域（固定底部居中，避免每帧 getBoundingClientRect）
      const bubbleEl = trash.querySelector('.sc-drag-trash__bubble');
      const bw = bubbleEl?.offsetWidth || 0;
      const bh = bubbleEl?.offsetHeight || 0;
      const bottomCss = parseFloat(getComputedStyle(trash).bottom) || 0;
      const viewW = document.documentElement.clientWidth || window.innerWidth || 0;
      const viewH = window.innerHeight || document.documentElement.clientHeight || 0;
      const trashCx = viewW / 2;
      const trashCy = viewH - bottomCss - bh / 2;
      st._trashRect = { left: trashCx - bw / 2, right: trashCx + bw / 2, top: trashCy - bh / 2, bottom: trashCy + bh / 2 };
      st._onResize = () => { st._geom = null; st._sibRects = null; st._layoutIndex = undefined; };
      window.addEventListener('resize', st._onResize);

      if (st.mode === 'reorder') {
        st.sourceEl.parentNode.insertBefore(placeholder, st.sourceEl);
        st.sourceEl.style.display = 'none';
        st.insertIndex = st.fromIndex;
      } else {
        // 从库中拖出：初始占位插入到末尾同类型之后
        const ctx = this._scDropContext(st);
        if (ctx) {
          const anchor = this._scAnchorForIndex(ctx.siblings, st.kind, ctx.list.length);
          if (anchor) ctx.host.insertBefore(placeholder, anchor);
          else ctx.host.appendChild(placeholder);
          st.insertIndex = ctx.list.length;
          st._siblings = ctx.siblings;
          st._host = ctx.host;
        }
        // 若右侧有半透明拖出的视觉反馈
        st.sourceEl.classList.add('is-drag-source');
      }
      if (!st._siblings) {
        const ctx = this._scDropContext(st);
        if (ctx) {
          st._siblings = ctx.siblings;
          st._host = ctx.host;
        }
      }

      st._canvas = root.querySelector('.sc-editor-canvas');
      this._scUpdateDrag(st, st.lastX, st.lastY);

      // 画布边缘自动滚动
      const canvas = st._canvas;
      if (canvas) {
        st.scrollTimer = setInterval(() => {
          const cur = this._scDragState;
          if (!cur || !cur.active || cur.dropZone !== 'canvas') return;
          const cRect = cur._geom?.cRect || canvas.getBoundingClientRect();
          const margin = 76;
          let speed = 0;
          if (cur.lastY < cRect.top + margin) speed = -Math.ceil((cRect.top + margin - cur.lastY) / 3);
          else if (cur.lastY > cRect.bottom - margin) speed = Math.ceil((cur.lastY - (cRect.bottom - margin)) / 3);
          if (speed !== 0) {
            const before = canvas.scrollTop;
            canvas.scrollTop = before + speed;
            const delta = canvas.scrollTop - before;
            if (delta && cur._sibRects) {
              for (const r of cur._sibRects) r.top -= delta;
              this._scSyncDropLayout(cur);
            }
          }
        }, 16);
      }
    },

    _scAnchorForIndex(siblings, kind, index) {
      if (index < siblings.length) return siblings[index];
      // 末尾：触发器需插到第一个动作之前，动作插到所有卡片之后
      if (kind === 'trigger') {
        const host = siblings[0]?.parentNode;
        if (host) {
          for (const child of host.children) {
            if (child.matches('.sc-action-item') && child !== this._scDragState?.sourceEl) return child;
          }
        }
      }
      return null;
    },

    _scDropContext(st) {
      const editor = this._scEditorState();
      const root = document.getElementById('shortcutsRoot');
      const host = root?.querySelector('.sc-canvas-cards');
      if (!editor || !host) return null;
      const list = st.kind === 'trigger' ? editor.draft.triggers : editor.draft.config.actions;
      const siblings = Array.from(host.children).filter(el => el.matches('.sc-dnd-item') && el.dataset.scKind === st.kind && el !== st.sourceEl);
      return { editor, host, list, siblings };
    },

    _scQueueDragUpdate(st, x, y) {
      st.pendingX = x;
      st.pendingY = y;
      if (st.raf) return;
      const raf = window.requestAnimationFrame || (cb => setTimeout(cb, 16));
      st.raf = raf(() => {
        st.raf = 0;
        if (!st.active || !st.ghost) return;
        this._scUpdateDrag(st, st.pendingX ?? st.lastX, st.pendingY ?? st.lastY);
      });
    },

    _scFlushDragUpdate(st) {
      if (st.raf) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(st.raf);
        clearTimeout?.(st.raf);
        st.raf = 0;
      }
      if (st.active && st.ghost) {
        this._scUpdateDrag(st, st.pendingX ?? st.lastX, st.pendingY ?? st.lastY);
      }
    },

    _scDragGeometry(st) {
      if (st._geom) return st._geom;
      const root = st._root || document.getElementById('shortcutsRoot');
      const canvas = st._canvas || root?.querySelector('.sc-editor-canvas');
      const panel = st._panel || root?.querySelector('.sc-editor-panel');
      const cr = canvas ? canvas.getBoundingClientRect() : null;
      const pr = panel ? panel.getBoundingClientRect() : null;
      st._geom = {
        cRect: cr ? { left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom } : null,
        pRect: pr ? { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width } : null,
      };
      return st._geom;
    },

    _scMeasureSibs(st) {
      const siblings = st._siblings || [];
      const rects = new Array(siblings.length);
      for (let i = 0; i < siblings.length; i += 1) {
        const r = siblings[i].getBoundingClientRect();
        rects[i] = { top: r.top, height: r.height };
      }
      st._sibRects = rects;
      return rects;
    },

    _scComputeDropIndex(st) {
      const rects = st._sibRects || this._scMeasureSibs(st);
      let idx = rects.length;
      for (let i = 0; i < rects.length; i += 1) {
        if (st.lastY < rects[i].top + rects[i].height * 0.48) { idx = i; break; }
      }
      return Math.max(0, Math.min(rects.length, idx));
    },

    _scSyncDropLayout(st) {
      if (!st._host || !st.placeholder) {
        const ctx = this._scDropContext(st);
        if (!ctx) return;
        st._host = ctx.host;
        st._siblings = ctx.siblings;
      }
      if (!st._sibRects) this._scMeasureSibs(st);
      const target = this._scComputeDropIndex(st);
      if (target === st._layoutIndex) {
        st.insertIndex = target;
        return;
      }
      this._scApplyDropLayout(st, target);
    },

    _scApplyDropLayout(st, target) {
      const siblings = st._siblings || [];
      const host = st._host;
      if (!host || !st.placeholder) return;
      const reduceMotion = st._reduceMotion ?? window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      // 取消上一次未结束的 FLIP，读取真实布局位置
      for (let i = 0; i < siblings.length; i += 1) {
        const el = siblings[i];
        const anims = el.getAnimations?.();
        if (anims && anims.length) {
          for (const a of anims) {
            if (!a.effect || a.effect.target === el) a.cancel();
          }
        }
      }
      const oldTops = new Array(siblings.length);
      for (let i = 0; i < siblings.length; i += 1) oldTops[i] = siblings[i].getBoundingClientRect().top;

      const anchor = this._scAnchorForIndex(siblings, st.kind, target);
      if (anchor) host.insertBefore(st.placeholder, anchor);
      else host.appendChild(st.placeholder);

      const rects = new Array(siblings.length);
      for (let i = 0; i < siblings.length; i += 1) {
        const r = siblings[i].getBoundingClientRect();
        rects[i] = { top: r.top, height: r.height };
      }
      st._sibRects = rects;
      st._layoutIndex = target;
      st.insertIndex = target;
      if (reduceMotion || !Element.prototype.animate) return;
      for (let i = 0; i < siblings.length; i += 1) {
        const el = siblings[i];
        const dy = oldTops[i] - rects[i].top;
        if (Math.abs(dy) > 1 && el.animate) {
          el.animate(
            [{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }],
            { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
          );
        }
      }
    },

    _scUpdateDrag(st, x, y) {
      if (!st.active || !st.ghost) return;
      st.lastX = x;
      st.lastY = y;

      const root = st._root || document.getElementById('shortcutsRoot');
      if (!root) return;
      const geom = this._scDragGeometry(st);
      const cRect = geom.cRect;
      const pRect = geom.pRect;
      const panel = st._panel;
      const ghost = st.ghost;
      const gx = x - st.grabOffsetX;
      const gy = y - st.grabOffsetY;
      const ghostLeft = st._ghostLeft ?? 0;
      const ghostTop = st._ghostTop ?? 0;

      // 移动端：从底部抽屉向上拖出面板范围时，让抽屉退下露出画布
      let sheetCovering = false;
      let peekJustSet = false;
      if (st._isMobile && st.mode === 'library' && pRect && pRect.width > 0 && panel) {
        const edgeY = st.sheetPeeked ? (st.sheetTopY ?? 160) : Math.max(pRect.top, st.sheetTopY ?? pRect.top);
        const thresholdY = (st.sheetTopY ?? edgeY) + 36;
        if (!st.sheetPeeked && y < thresholdY) {
          st.sheetPeeked = true;
          peekJustSet = true;
          st._sibRects = null;
          st._layoutIndex = undefined;
        }
        if (!st.sheetPeeked && pRect.top > 40 && y > pRect.top + 36) sheetCovering = true;
      }

      const inCanvas = !sheetCovering && (cRect ? (x >= cRect.left - 20 && x <= cRect.right + 20 && y >= cRect.top - 20 && y <= cRect.bottom + 10) : true);
      let inTrash = false;
      if (st._trashRect) {
        const r = st._trashRect;
        inTrash = x >= r.left - 28 && x <= r.right + 28 && y >= r.top - 28 && y <= r.bottom + 28;
      }
      const inLibrary = st.mode === 'reorder' && !inTrash && !st.sheetPeeked && pRect && pRect.width > 30
        && x >= pRect.left && x <= pRect.right && y >= pRect.top && y <= pRect.bottom;

      let zone = (inTrash || inLibrary) ? 'remove' : (inCanvas ? 'canvas' : 'outside');
      if (sheetCovering) zone = 'outside';
      st.dropZone = zone;

      if (peekJustSet && panel) {
        panel.classList.add('is-drag-peek');
        root.classList.add('sc-sheet-peeked');
        root.querySelector('.sc-editor-backdrop')?.classList.remove('is-visible');
      }
      if (st._appliedZone !== zone) {
        st._appliedZone = zone;
        st._trashEl?.classList.toggle('is-hot', zone === 'remove');
        root.classList.toggle('sc-drag-over-canvas', zone === 'canvas');
        root.classList.toggle('sc-drag-will-remove', zone === 'remove');
        ghost.classList.toggle('is-over-remove', zone === 'remove');
        ghost.classList.toggle('is-over-canvas', zone === 'canvas');
        if (st.placeholder) {
          const hide = zone !== 'canvas';
          const wasHidden = st.placeholder.classList.contains('is-placeholder-hidden');
          if (hide !== wasHidden) {
            st.placeholder.classList.toggle('is-placeholder-hidden', hide);
            st._sibRects = null;
            st._layoutIndex = undefined;
          }
        }
      }

      ghost.style.transform = `translate3d(${gx - ghostLeft}px, ${gy - ghostTop}px, 0) rotate(-1.4deg) scale(1.02)`;
      if (zone === 'canvas') this._scSyncDropLayout(st);
    },

    _scCleanupDragVisuals(st) {
      if (st.raf) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(st.raf);
        clearTimeout?.(st.raf);
        st.raf = 0;
      }
      if (st.scrollTimer) { clearInterval(st.scrollTimer); st.scrollTimer = null; }
      if (st._onResize) { window.removeEventListener('resize', st._onResize); st._onResize = null; }
      const root = st._root || document.getElementById('shortcutsRoot');
      root?.classList.remove('sc-is-dragging', 'sc-drag-over-canvas', 'sc-drag-will-remove', 'sc-sheet-peeked');
      document.body.style.userSelect = '';
      const panel = st._panel || root?.querySelector('.sc-editor-panel');
      panel?.classList.remove('is-drag-peek');
      if (st.sheetPeeked) { const ed = this._scEditorState(); if (ed) ed.panelMobileOpen = true; }
      this._scSyncEditorChrome?.();

      if (st.sourceEl) {
        st.sourceEl.style.display = '';
        st.sourceEl.style.opacity = '';
        st.sourceEl.classList.remove('is-drag-source');
      }
      st.placeholder?.remove();
      st.placeholder = null;
      st.ghost?.remove();
      st.ghost = null;
      (st._siblings || root?.querySelectorAll('.sc-dnd-item') || []).forEach(el => {
        el.style.transform = '';
        el.style.transition = '';
      });
      document.querySelectorAll('.sc-drag-trash').forEach(el => el.remove());
      st._geom = null;
      st._sibRects = null;
      st._siblings = null;
      st._host = null;
      st._trashEl = null;
      if (this._scDragState === st) this._scDragState = null;
    },

    _scCancelDrag(animateBack = true) {
      const st = this._scDragState;
      if (!st) return;
      if (st.raf) {
        if (window.cancelAnimationFrame) window.cancelAnimationFrame(st.raf);
        clearTimeout?.(st.raf);
        st.raf = 0;
      }
      if (st.cleanup) st.cleanup();
      if (!st.active) { this._scDragState = null; return; }

      // 计算回弹目标位置（在清理占位前）
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      let destRect = null;
      if (st.mode === 'reorder' && st.placeholder) destRect = st.placeholder.getBoundingClientRect();
      else destRect = st.sourceEl?.getBoundingClientRect?.() || st.sourceRect;

      const ghost = st.ghost;
      const left = parseFloat(ghost?.style.left) || 0;
      const top = parseFloat(ghost?.style.top) || 0;
      const curTransform = ghost?.style.transform || '';

      if (animateBack && ghost && !reduceMotion && destRect) {
        this._scCleanupDragVisuals(st);
        if (st.sourceEl) st.sourceEl.style.opacity = '0';
        ghost.style.position = 'fixed';
        ghost.style.left = `${left}px`;
        ghost.style.top = `${top}px`;
        ghost.style.width = `${destRect.width}px`;
        ghost.style.transform = curTransform;
        document.body.appendChild(ghost);
        ghost.getAnimations?.().forEach(a => a.cancel());
        const anim = ghost.animate([
          { transform: curTransform, opacity: 1 },
          { transform: `translate3d(${destRect.left - left}px, ${destRect.top - top}px, 0) rotate(0deg) scale(1)`, opacity: 0.9 },
        ], { duration: 270, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        anim.onfinish = () => {
          ghost.remove();
          if (st.sourceEl?.isConnected) st.sourceEl.style.opacity = '';
        };
      } else {
        this._scCleanupDragVisuals(st);
      }
    },

    _scFinishDrag(st) {
      const editor = this._scEditorState();
      if (!editor || !st.active) { this._scCleanupDragVisuals(st); return; }
      if (st.cleanup) st.cleanup();
      const zone = st.dropZone || 'outside';
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

      // 1. 移除分支
      if (zone === 'remove') {
        if (st.mode !== 'reorder') {
          this._scCancelDrag(true);
          return;
        }
        const kind = st.kind;
        const fromIndex = st.fromIndex;
        this._scCleanupDragVisuals(st);
        this._scPushHistory();
        const target = kind === 'trigger'
          ? document.querySelector(`.sc-trigger-item[data-sc-trigger-index="${fromIndex}"]`)
          : document.querySelector(`.sc-action-item[data-sc-action-index="${fromIndex}"]`);
        const commitRemove = () => {
          if (kind === 'trigger') {
            editor.draft.triggers.splice(fromIndex, 1);
            editor.expandedTrigger = null;
          } else {
            editor.draft.config.actions.splice(fromIndex, 1);
            editor.expandedAction = null;
          }
          this._scRefreshCanvas();
          this._scMarkDirty();
        };
        if (target && !reduceMotion && target.animate) {
          target.style.overflow = 'hidden';
          const h = target.offsetHeight;
          target.animate([
            { opacity: 1, transform: 'scale(1)', height: `${h}px`, marginBottom: '24px' },
            { opacity: 0, transform: 'scale(0.88)', height: '0px', marginBottom: '0px' },
          ], { duration: 240, easing: 'cubic-bezier(0.32, 0, 0.67, 0)', fill: 'forwards' });
          setTimeout(commitRemove, 230);
        } else {
          commitRemove();
        }
        this.showToast(t('已移除，可撤销'), 'info');
        return;
      }

      // 2. 未放在画布内则取消
      if (zone !== 'canvas') {
        this._scCancelDrag(true);
        return;
      }

      const list = st.kind === 'trigger' ? editor.draft.triggers : editor.draft.config.actions;
      const insertIndex = Math.max(0, Math.min(list.length, st.insertIndex));

      // 3. 从操作库拖入新增
      if (st.mode === 'library') {
        if (st.kind === 'trigger' && st.type === 'virtual_model' && editor.draft.triggers.some(tr => tr.type === 'virtual_model')) {
          this._scCancelDrag(true);
          this.showToast(t('同一条快捷指令只能有一个虚拟模型触发器'), 'info');
          return;
        }
        this._scCleanupDragVisuals(st);
        this._scPushHistory();
        const item = st.kind === 'trigger' ? newTrigger(st.type) : newAction(st.type);
        list.splice(insertIndex, 0, item);
        if (st.kind === 'trigger') {
          editor.expandedTrigger = insertIndex;
          editor.expandedAction = null;
        } else {
          editor.expandedAction = insertIndex;
          editor.expandedTrigger = null;
        }
        if (isMobileEditor()) editor.panelMobileOpen = false;
        this._scRefreshCanvas({ scrollToAdded: false });
        this._scMarkDirty();
        const selector = st.kind === 'trigger'
          ? `.sc-trigger-item[data-sc-trigger-index="${insertIndex}"]`
          : `.sc-action-item[data-sc-action-index="${insertIndex}"]`;
        const newEl = document.querySelector(`#shortcutsRoot ${selector}`);
        if (newEl) {
          if (newEl.scrollIntoView) newEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          if (!reduceMotion && newEl.animate) {
            newEl.animate([
              { opacity: 0.2, transform: 'translateY(-10px) scale(0.96)' },
              { opacity: 1, transform: 'translateY(0) scale(1.015)', offset: 0.7 },
              { transform: 'translateY(0) scale(1)' },
            ], { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          }
        }
        this.showToast(st.kind === 'trigger' ? t('已添加触发器') : t('已添加操作'), 'success');
        return;
      }

      // 4. 画布内重排
      const from = st.fromIndex;
      const to = Math.max(0, Math.min(list.length - 1, insertIndex));
      if (to === from) {
        this._scCancelDrag(true);
        return;
      }
      this._scCleanupDragVisuals(st);
      this._scPushHistory();
      const [moved] = list.splice(from, 1);
      list.splice(to, 0, moved);
      editor.expandedAction = null;
      editor.expandedTrigger = null;
      this._scRefreshCanvas({ scrollToAdded: false });
      this._scMarkDirty();
      const newEl = document.querySelector(st.kind === 'trigger'
        ? `.sc-trigger-item[data-sc-trigger-index="${to}"]`
        : `.sc-action-item[data-sc-action-index="${to}"]`);
      if (newEl?.animate && !reduceMotion) {
        newEl.animate([
          { filter: 'brightness(1.22)' },
          { filter: 'brightness(1)' },
        ], { duration: 420, easing: 'ease-out' });
      }
    },

    async _scShareFromEditor() {
      const editor = this._scEditorState();
      if (!editor) return;
      if (!editor.id) {
        const result = await this._scPersistEditor({ manual: true });
        if (this._scEditorState() !== editor) return;
        if (!result.ok || !result.id) {
          this.showToast(result.error || t('请先保存快捷指令'), 'info');
          return;
        }
      }
      if (editor.id) this.copyShortcutRef(editor.id);
    },

    async _scOpenRunsFromEditor() {
      const editor = this._scEditorState();
      if (!editor) return;
      if (!editor.id) {
        const result = await this._scPersistEditor({ manual: true });
        if (this._scEditorState() !== editor) return;
        if (!result.ok || !result.id) {
          this.showToast(result.error || t('请先保存快捷指令'), 'info');
          return;
        }
      }
      this.openShortcutRuns(editor.id);
    },

    async _scDeleteFromEditor() {
      const editor = this._scEditorState();
      if (!editor) return;
      if (!editor.id) {
        this._scFinishCloseEditor(editor);
        return;
      }
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(editor.id));
      const ok = await Dialog.confirm(t('删除快捷指令'), `${t('确定删除快捷指令')}「${item?.name || editor.draft.name || editor.id}」？${t('使用该虚拟模型的 API Key 队列会回退到下一个模型。')}`, { danger: true, confirmText: t('删除') });
      if (!ok || this._scEditorState() !== editor) return;
      editor._deleted = true;
      editor._closing = true;
      if (editor.saveTimer) { clearTimeout(editor.saveTimer); editor.saveTimer = null; }
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}`, { method: 'DELETE' });
        this.showToast(t('快捷指令已删除'), 'success');
        this._shortcutEditor = null;
        await this.loadShortcuts();
      } catch (error) {
        editor._deleted = false;
        editor._closing = false;
        this.showToast(error.message || t('删除失败'), 'error');
      }
    },

    async _scRunFromEditor() {
      const editor = this._scEditorState();
      if (!editor) return;
      if (!editor.id && !this._scHasUnsavedChanges(editor)) {
        this.showToast(t('快捷指令名称不能为空'), 'info');
        return;
      }
      const result = await this._scPersistEditor({ manual: true });
      if (this._scEditorState() !== editor) return;
      if (!result.ok) {
        this.showToast(result.error || t('保存失败'), 'error');
        return;
      }
      if (!result.id) {
        this.showToast(t('请先填写名称'), 'info');
        return;
      }
      if (result.draft) {
        if (editor.draftStored) {
          this.showToast(t('草稿尚未完成配置，无法运行'), 'info');
          return;
        }
        this.showToast(t('当前配置已保存为草稿，将运行上次生效版本'), 'info');
      }
      this.openShortcutRun(result.id);
    },

    _scPreviewSummary(preview) {
      const parts = [];
      if (preview.meta && Object.keys(preview.meta).length) parts.push(`${t('路由信息')}: ${JSON.stringify(preview.meta)}`);
      if (preview.variables && Object.keys(preview.variables).length) parts.push(`${t('变量')}: ${JSON.stringify(preview.variables)}`);
      if (preview.requestPatch && Object.keys(preview.requestPatch).length) parts.push(`${t('请求改写')}: ${JSON.stringify(preview.requestPatch)}`);
      return parts.join(' · ') || t('预览完成');
    },

    _scEditorPayload() {
      const editor = this._scEditorState();
      if (!editor) return null;
      const draft = editor.draft;
      return {
        name: String(draft.name || '').trim(),
        description: String(draft.description || '').trim(),
        icon: String(draft.icon || 'flash-20-regular').trim() || 'flash-20-regular',
        enabled: draft.enabled !== false,
        config: {
          version: 1,
          variables: draft.config.variables || {},
          actions: draft.config.actions || [],
          output: draft.config.output || { source: '', format: 'auto' },
        },
        triggers: (draft.triggers || []).map(tr => ({ id: tr.id, type: tr.type, enabled: tr.enabled !== false, config: tr.config || {} })),
      };
    },

    _scEditorSignature() {
      const payload = this._scEditorPayload();
      return payload ? JSON.stringify(payload) : '';
    },

    _scHasUnsavedChanges(editor) {
      if (!editor) return false;
      const sig = this._scEditorSignature();
      return !!sig && sig !== editor.lastSavedSignature;
    },

    _scMarkDirty() {
      const editor = this._scEditorState();
      if (!editor || editor._closing) return;
      editor.revision = (editor.revision || 0) + 1;
      if (!editor.savingPromise && editor.saveState !== 'saving') editor.saveState = 'dirty';
      this._scUpdateSaveStatus();
      this._scScheduleAutoSave();
    },

    _scScheduleAutoSave(delay = AUTO_SAVE_DELAY_MS) {
      const editor = this._scEditorState();
      if (!editor || editor._closing) return;
      if (editor.saveTimer) clearTimeout(editor.saveTimer);
      editor.saveTimer = setTimeout(() => {
        editor.saveTimer = null;
        if (this._scEditorState() !== editor || editor._closing) return;
        void this._scPersistEditor({ auto: true });
      }, delay);
    },

    _scSyncEditorError() {
      const editor = this._scEditorState();
      const el = document.getElementById('scEditorError');
      if (!el) return;
      const msg = editor?.error || '';
      if (el.textContent !== msg) el.textContent = msg;
      el.hidden = !msg;
    },

    _scUpdateSaveStatus() {
      const editor = this._scEditorState();
      const el = document.getElementById('scEditorSaveStatus');
      if (!editor || !el) return;
      const state = editor.saveState || (editor.id ? 'saved' : 'idle');
      el.classList.remove('is-idle', 'is-dirty', 'is-saving', 'is-saved', 'is-draft', 'is-error');
      let text = t('未保存');
      let title = '';
      let cls = 'is-idle';
      if (state === 'saving') { text = t('保存中...'); cls = 'is-saving'; }
      else if (state === 'error') { text = t('保存失败'); cls = 'is-error'; title = editor.saveError || ''; }
      else if (state === 'draft') { text = t('草稿已保存'); cls = 'is-draft'; title = editor.saveError || ''; }
      else if (state === 'saved') { text = t('已保存'); cls = 'is-saved'; }
      else if (state === 'dirty') { text = t('未保存'); cls = 'is-dirty'; }
      el.classList.add(cls);
      el.dataset.saveState = state;
      if (el.textContent !== text) el.textContent = text;
      el.title = title;
      const saveBig = document.querySelector('#shortcutsRoot .sc-save-big');
      if (saveBig) {
        saveBig.disabled = state === 'saving';
        const label = state === 'saving' ? t('保存中...') : t('立即保存');
        if (saveBig.textContent !== label) saveBig.textContent = label;
      }
    },

    _scUpsertShortcutState(view) {
      if (!view || !view.id) return;
      const state = this._scState();
      if (!state.data) state.data = { shortcuts: [], templates: [] };
      const list = Array.isArray(state.data.shortcuts) ? state.data.shortcuts : (state.data.shortcuts = []);
      const idx = list.findIndex(item => String(item.id) === String(view.id));
      const prev = idx >= 0 ? list[idx] : null;
      const next = { ...(prev || {}), ...view };
      if (prev && prev.last_run && !view.last_run) next.last_run = prev.last_run;
      if (idx >= 0) list[idx] = next;
      else list.unshift(next);
      state._scDataVersion = (state._scDataVersion || 0) + 1;
      state._scViewCache = null;
      state._scNodeCache = null;
    },

    _scSyncSavedTriggers(view, editor) {
      const savedTriggers = Array.isArray(view?.triggers) ? view.triggers : [];
      if (!savedTriggers.length) return;
      const byId = new Map(savedTriggers.map(tr => [String(tr.id), tr]));
      (editor.draft.triggers || []).forEach(tr => {
        const saved = byId.get(String(tr.id));
        if (saved?.webhook_url) tr.webhook_url = saved.webhook_url;
      });
    },

    _scRefreshInfoRef(editor) {
      if (!editor) return;
      const infoPanel = document.querySelector('#shortcutsRoot .sc-info-panel');
      if (!infoPanel) return;
      const code = infoPanel.querySelector('.sc-ref-row code');
      if (code) {
        code.textContent = `virtual/${editor.id}`;
        return;
      }
      if (editor.tab === 'info') this._refreshEditorPanelOnly();
    },

    _scUpdatePreviewChrome(editor) {
      if (!editor) return;
      const box = document.getElementById('scPreviewBox');
      if (box) {
        setHTML(box, this._scPreviewHtml(editor));
        window.FluentIcons?.mount?.(box);
      }
      const btn = document.getElementById('scPreviewBtn');
      if (btn) {
        btn.disabled = !!editor.previewing;
        btn.textContent = editor.previewing ? t('预览中...') : t('预览');
      }
    },

    async _scPersistEditor(options = {}) {
      const editor = this._scEditorState();
      if (!editor) return { ok: false, id: '' };
      while (editor.savingPromise) {
        try { await editor.savingPromise; } catch (_) { /* ignore */ }
        if (this._scEditorState() !== editor) return { ok: false, id: '' };
      }
      const payload = this._scEditorPayload();
      if (!payload) return { ok: false, id: '' };
      const sig = JSON.stringify(payload);
      if (sig === editor.lastSavedSignature) {
        if (editor.saveState === 'dirty' || editor.saveState === 'idle' || editor.saveState === 'error') {
          editor.saveState = editor.id ? (editor.lastSaveWasDraft ? 'draft' : 'saved') : 'idle';
          editor.saveError = '';
          this._scUpdateSaveStatus();
        }
        return { ok: true, id: editor.id || '', skipped: true, draft: editor.saveState === 'draft' };
      }
      if (editor.saveTimer) { clearTimeout(editor.saveTimer); editor.saveTimer = null; }
      const revision = editor.revision || 0;
      editor.saving = true;
      editor.saveState = 'saving';
      this._scUpdateSaveStatus();
      const requestPromise = (async () => {
        try {
          const body = { ...payload, auto: true };
          const result = editor.id
            ? await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}`, { method: 'PUT', body })
            : await this._scApi('/api/user/shortcuts', { method: 'POST', body });
          if (this._scEditorState() !== editor) return { ok: false, id: '' };
          const savedView = result.shortcut || null;
          const newId = String(savedView?.id || result.id || editor.id || '');
          const hadId = !!editor.id;
          if (newId) editor.id = newId;
          editor.isNew = false;
          const savedAsDraft = result.draft === true;
          editor.draftStored = savedView ? savedView.draft === true : editor.draftStored;
          editor.lastSaveWasDraft = savedAsDraft;
          editor.lastSavedSignature = sig;
          editor.lastSavedAt = Date.now();
          editor.saveState = savedAsDraft ? 'draft' : 'saved';
          editor.saveError = savedAsDraft ? String(result.error || '') : '';
          editor.error = '';
          if (!editor._deleted && savedView) this._scUpsertShortcutState(savedView);
          if (savedView) this._scSyncSavedTriggers(savedView, editor);
          if (!hadId && newId) this._scRefreshInfoRef(editor);
          if ((editor.revision || 0) !== revision) {
            editor.saveState = 'dirty';
            this._scScheduleAutoSave(250);
          }
          this._scSyncEditorError();
          this._scUpdateSaveStatus();
          return { ok: true, id: editor.id || newId, draft: savedAsDraft };
        } catch (error) {
          if (this._scEditorState() === editor) {
            editor.saveState = 'error';
            editor.saveError = error.message || t('保存失败');
            if (options.manual) {
              editor.error = editor.saveError;
              this._scSyncEditorError();
            }
            this._scUpdateSaveStatus();
          }
          return { ok: false, id: '', error: error.message || t('保存失败') };
        } finally {
          editor.saving = false;
          editor.savingPromise = null;
          if (this._scEditorState() === editor) {
            this._scUpdateSaveStatus();
            if (!editor._closing && (editor.revision || 0) !== revision) this._scScheduleAutoSave(250);
          }
        }
      })();
      editor.savingPromise = requestPromise;
      return requestPromise;
    },

    async _scRunPreview() {
      const editor = this._scEditorState();
      if (!editor || editor.previewing) return;
      const payload = this._scEditorPayload();
      if (!payload.name) payload.name = 'preview';
      editor.previewing = true;
      editor.previewError = '';
      this._scUpdatePreviewChrome(editor);
      try {
        const result = await this._scApi('/api/user/shortcuts/preview', {
          method: 'POST',
          body: { shortcut: payload, input: { text: editor.previewText || '' } },
        });
        if (this._scEditorState() !== editor) return;
        editor.preview = result;
        editor.previewError = '';
      } catch (error) {
        if (this._scEditorState() !== editor) return;
        editor.preview = null;
        editor.previewError = error.message || t('预览失败');
      } finally {
        editor.previewing = false;
        if (this._scEditorState() === editor) this._scUpdatePreviewChrome(editor);
      }
    },

    _scFinishCloseEditor(editor) {
      if (!editor || this._scEditorState() !== editor) return;
      if (editor.saveTimer) { clearTimeout(editor.saveTimer); editor.saveTimer = null; }
      editor._closing = true;
      const root = document.getElementById('shortcutsRoot');
      this._shortcutEditor = null;
      this._shortcutEditorDialog = null;
      this._renderShortcuts();
      const lib = root?.querySelector('.sc-workbench--library');
      if (lib) lib.classList.add('sc-library-pop-in');
    },

    async _scCloseEditor(options = {}) {
      const editor = this._scEditorState();
      if (!editor || editor._closing) return;
      if (options.force) {
        this._scFinishCloseEditor(editor);
        return;
      }
      editor._closing = true;
      if (editor.saveTimer) { clearTimeout(editor.saveTimer); editor.saveTimer = null; }
      try {
        if (editor.savingPromise || this._scHasUnsavedChanges(editor)) {
          const result = await this._scPersistEditor({ manual: true });
          if (this._scEditorState() !== editor) return;
          if (!result.ok) {
            const discard = await Dialog.confirm(t('放弃未保存的修改？'), t('当前快捷指令尚未保存，关闭后修改会丢失。'), { confirmText: t('放弃修改'), cancelText: t('继续编辑'), danger: true });
            if (!discard || this._scEditorState() !== editor) return;
          }
        }
        if (this._scEditorState() !== editor) return;
        this._scFinishCloseEditor(editor);
      } finally {
        if (this._scEditorState() === editor) editor._closing = false;
      }
    },

    async _scSaveEditor(options = {}) {
      const editor = this._scEditorState();
      if (!editor || editor._manualSaving) return null;
      editor._manualSaving = true;
      try {
        const result = await this._scPersistEditor({ manual: true });
        if (this._scEditorState() !== editor) return null;
        if (!result.ok) {
          this.showToast(result.error || t('保存失败'), 'error');
          return null;
        }
        if (options.stay) return result.id || editor.id || '';
        this._scFinishCloseEditor(editor);
        return result.id || editor.id || null;
      } finally {
        editor._manualSaving = false;
      }
    },

    _scPrimeCsrfToken() {
      if (this._scCsrfToken || this._scCsrfPriming || typeof this._csrfHeaders !== 'function') return;
      this._scCsrfPriming = true;
      Promise.resolve(this._csrfHeaders())
        .then((headers) => { if (headers?.['X-CSRF-Token']) this._scCsrfToken = headers['X-CSRF-Token']; })
        .catch(() => {})
        .finally(() => { this._scCsrfPriming = false; });
    },

    _scBindUnloadAutoSave() {
      if (this._scUnloadAutoSaveBound) return;
      this._scUnloadAutoSaveBound = true;
      window.addEventListener('pagehide', (event) => { if (!event.persisted) this._scFlushOnUnload(); });
      window.addEventListener('beforeunload', () => this._scFlushOnUnload());
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) return;
        const editor = this._scEditorState();
        if (!editor || editor._closing || editor.savingPromise) return;
        if (this._scHasUnsavedChanges(editor)) void this._scPersistEditor({ auto: true });
      });
    },

    _scFlushOnUnload() {
      const editor = this._scEditorState();
      if (!editor || editor._closing || editor.savingPromise) return;
      if (editor.saveTimer) { clearTimeout(editor.saveTimer); editor.saveTimer = null; }
      if (!this._scHasUnsavedChanges(editor)) return;
      const payload = this._scEditorPayload();
      if (!payload) return;
      const headers = { 'Content-Type': 'application/json' };
      if (this._scCsrfToken) headers['X-CSRF-Token'] = this._scCsrfToken;
      try {
        const url = editor.id ? `/api/user/shortcuts/${encodeURIComponent(editor.id)}` : '/api/user/shortcuts';
        fetch(url, {
          method: editor.id ? 'PUT' : 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ ...payload, auto: true }),
          keepalive: true,
        }).catch(() => {});
      } catch (_) { /* ignore */ }
    },

  });

})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
