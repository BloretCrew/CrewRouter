// public/js/app/shortcuts-02-route-action.js — 路由动作编辑器、成员选择与顺序预览。
(function (parts) {
  'use strict';

  const RG_EFFORT_OPTIONS = [
    ['', '不限'],
    ['on', '开启思考'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max']
  ];

  const RG_USE_EFFORT_OPTIONS = [
    ['', '保持请求原样'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max']
  ];

  const RG_WEEKDAYS = [
    ['mon', '周一'], ['tue', '周二'], ['wed', '周三'], ['thu', '周四'],
    ['fri', '周五'], ['sat', '周六'], ['sun', '周日']
  ];

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value == null ? null : value));
  }

  function uid() {
    return `rg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function previewSampleBody(kind) {
    if (kind === 'compact') {
      const filler = 'role: user\nrole: assistant\n'.repeat(600);
      return {
        system: '',
        messages: [{ role: 'user', content: `Previous conversation summary:\n${filler}` }]
      };
    }
    if (kind === 'images') {
      return {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '请描述这张图片' },
            { type: 'image_url', image_url: { url: 'https://example.invalid/sample.png' } }
          ]
        }]
      };
    }
    if (kind === 'effort') {
      return {
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: '请帮我分析这个复杂问题' }]
      };
    }
    return { messages: [{ role: 'user', content: 'hello' }] };
  }

  Object.assign(parts, {
    _rgEditorState() {
      return this._rgEditor || null;
    },

    openRouteActionEditor(action, onSave) {
      const config = clone(action?.config || {});
      const draft = {
        id: action?.id || 'route',
        name: '',
        note: '',
        enabled: true,
        routing: config.routing || 'order',
        members: (config.members || []).map(m => ({ model_id: m.model_id || m, enabled: m.enabled !== false, weight: m.weight || 1 })),
        rules: clone(config.rules || []),
        classifier: config.classifier || '',
        template: config.template || ''
      };
      this._openRgEditorWithDraft(draft, true, { embedded: true, onSave: (routeConfig) => {
        if (action) {
          action.config = { ...routeConfig, id: undefined };
          delete action.config.id;
        }
        if (typeof onSave === 'function') onSave(routeConfig);
      } });
    },

    _rgCatalogById() {
      const state = this._rgState();
      const map = new Map();
      for (const m of state.data?.catalog || []) map.set(String(m.id), m);
      return map;
    },

    _rgMemberModel(memberId) {
      const hit = this._rgCatalogById().get(String(memberId));
      return hit || { id: memberId, name: memberId };
    },

    openRoutingGroupEditorFromTemplate(kind) {
      const state = this._rgState();
      const template = (state.data?.templates || []).find(x => x.kind === kind);
      if (!template || !template.group || !template.group.members.length) {
        this.showToast(template ? this._rgTemplateNeedText(template) : t('模板不可用'), 'error');
        return;
      }
      const members = template.group.members.map(m => (typeof m === 'string'
        ? { model_id: m, enabled: true, weight: 1 }
        : { model_id: m.model_id, enabled: true, weight: 1 }));
      const draft = {
        id: '',
        name: template.name,
        note: '',
        enabled: true,
        routing: template.group.routing || 'order',
        members,
        rules: clone(template.group.rules || []),
        classifier: template.group.classifier || '',
        template: template.kind
      };
      this._rgTemplateDialog?.close?.();
      this._rgTemplateDialog = null;
      if (typeof this.openShortcutEditorFromTemplate === 'function') {
        this.openShortcutEditorFromTemplate(kind);
        return;
      }
      this._openRgEditorWithDraft(draft, true);
    },

    openRoutingGroupEditor(id) {
      const state = this._rgState();
      if (!id) {
        this._openRgEditorWithDraft({
          id: '',
          name: '',
          note: '',
          enabled: true,
          routing: 'order',
          members: [],
          rules: [],
          classifier: '',
          template: ''
        }, true);
        return;
      }
      const group = (state.data?.groups || []).find(g => String(g.id) === String(id));
      if (!group) {
        this.showToast(t('快捷指令不存在'), 'error');
        return;
      }
      const draft = {
        id: group.id,
        name: group.name || '',
        note: group.note || '',
        enabled: group.enabled !== false,
        routing: group.routing || 'order',
        members: (group.members || []).map(m => ({ model_id: m.model_id, enabled: m.enabled !== false, weight: m.weight || 1 })),
        rules: clone(group.rules || []),
        classifier: group.classifier || '',
        template: group.template || ''
      };
      this._openRgEditorWithDraft(draft, false);
    },

    _openRgEditorWithDraft(draft, isNew, options = {}) {
      const dialog = Dialog.showModal({
        title: `<span>${esc(options.embedded ? t('编辑路由动作') : (isNew ? t('新建快捷指令') : t('编辑快捷指令')))}</span>`,
        width: 'min(760px, 96vw)',
        content: `<div id="rgEditorBody"></div>`
      });
      this._rgEditor = {
        id: isNew ? '' : draft.id,
        isNew: !!isNew,
        embedded: !!options.embedded,
        onSave: typeof options.onSave === 'function' ? options.onSave : null,
        draft,
        error: '',
        preview: null,
        previewError: '',
        previewSample: 'plain',
        previewTimer: null,
        saving: false
      };
      this._rgEditorDialog = dialog;
      dialog.promise.finally(() => {
        if (this._rgEditorState()?.previewTimer) clearTimeout(this._rgEditorState().previewTimer);
        if (this._rgEditorDialog === dialog) this._rgEditorDialog = null;
        if (this._rgEditor && this._rgEditor.dialog === dialog) this._rgEditor = null;
      });
      this._rgEditor.dialog = dialog;
      this._renderRgEditor();
      this._rgSchedulePreview(0);
      setTimeout(() => {
        const input = document.getElementById('rgEditorName');
        input?.focus?.();
      }, 60);
    },

    _rgSetField(field, value) {
      const editor = this._rgEditorState();
      if (!editor) return;
      editor.draft[field] = value;
      if (field === 'routing') this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgAddMemberClick() {
      const editor = this._rgEditorState();
      if (!editor) return;
      const inGroup = new Set(editor.draft.members.map(m => String(m.model_id)));
      const state = this._rgState();
      const catalog = (state.data?.catalog || []).filter(m => !inGroup.has(String(m.id)));
      if (!catalog.length) {
        this.showToast(t('没有可添加的模型，请先在模型库中启用模型'), 'info');
        return;
      }
      this._rgMemberPicker = { selected: new Set(), search: '', candidates: catalog };
      const dialog = Dialog.showModal({
        title: `<span>${esc(t('添加成员模型'))}</span>`,
        width: 'min(560px, 96vw)',
        content: `<div class="rg-member-picker">
            <input class="rg-editor__input rg-member-picker__search" id="rgMemberPickerSearch" type="search" placeholder="${esc(t('搜索模型、供应商...'))}">
            <div class="rg-member-picker__list" id="rgMemberPickerList"></div>
            <div class="rg-editor__actions">
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="this.closest('blora-dialog')?.close?.()">${esc(t('取消'))}</button>
              <button type="button" class="blora-button" data-variant="primary" data-size="sm" id="rgMemberPickerConfirm">${esc(t('添加所选'))}</button>
            </div>
          </div>`
      });
      this._rgMemberPickerDialog = dialog;
      const picker = this._rgMemberPicker;
      picker.dialog = dialog;
      dialog.promise.finally(() => {
        if (this._rgMemberPickerDialog === dialog) this._rgMemberPickerDialog = null;
        if (this._rgMemberPicker === picker) this._rgMemberPicker = null;
      });
      this._rgRenderMemberPicker();
      const searchEl = dialog.element?.querySelector('#rgMemberPickerSearch');
      searchEl?.addEventListener('input', () => {
        if (!this._rgMemberPicker) return;
        this._rgMemberPicker.search = searchEl.value;
        this._rgRenderMemberPicker();
      });
      dialog.element?.querySelector('#rgMemberPickerConfirm')?.addEventListener('click', () => {
        this._rgConfirmMemberPicker();
      });
    },

    _rgRenderMemberPicker() {
      const picker = this._rgMemberPicker;
      const listEl = this._rgMemberPickerDialog?.element?.querySelector('#rgMemberPickerList');
      if (!picker || !listEl) return;
      const q = String(picker.search || '').trim().toLowerCase();
      const items = picker.candidates.filter(m => !q || `${m.name} ${m.provider_name} ${m.upstream_model_id || ''}`.toLowerCase().includes(q));
      if (!items.length) {
        setHTML(listEl, `<div class="rg-member-picker__empty">${esc(t('没有匹配的模型'))}</div>`);
        return;
      }
      setHTML(listEl, items.map(m => {
        const id = String(m.id);
        const selected = picker.selected.has(id);
        const icon = window.ModelIcon?.modelIconHtml(m, { className: 'rg-member-row__icon', escape: escapeHtml }) || '';
        return `<button type="button" class="rg-member-picker__item${selected ? ' is-selected' : ''}" data-member-id="${esc(id)}">
            ${icon}
            <span class="rg-member-picker__item-name">${esc(m.name || id)}</span>
            <span class="rg-member-picker__item-provider">${esc(m.provider_name || '')}</span>
          </button>`;
      }).join(''));
      listEl.querySelectorAll('[data-member-id]').forEach(btn => {
        btn.addEventListener('click', () => {
          if (!this._rgMemberPicker) return;
          const id = btn.getAttribute('data-member-id');
          if (this._rgMemberPicker.selected.has(id)) this._rgMemberPicker.selected.delete(id);
          else this._rgMemberPicker.selected.add(id);
          this._rgRenderMemberPicker();
        });
      });
      window.FluentIcons?.mount?.(listEl);
    },

    _rgConfirmMemberPicker() {
      const editor = this._rgEditorState();
      const picker = this._rgMemberPicker;
      if (!editor || !picker) return;
      const ids = [...picker.selected];
      if (!ids.length) {
        this.showToast(t('请先选择要添加的模型'), 'info');
        return;
      }
      for (const id of ids) {
        if (editor.draft.members.some(m => String(m.model_id) === String(id))) continue;
        editor.draft.members.push({ model_id: id, enabled: true, weight: 1 });
      }
      picker.dialog?.close?.();
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgMoveMember(index, delta) {
      const editor = this._rgEditorState();
      if (!editor) return;
      const next = index + delta;
      if (next < 0 || next >= editor.draft.members.length) return;
      const [item] = editor.draft.members.splice(index, 1);
      editor.draft.members.splice(next, 0, item);
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgToggleMember(index, enabled) {
      const editor = this._rgEditorState();
      if (!editor?.draft.members[index]) return;
      editor.draft.members[index].enabled = !!enabled;
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgSetMemberWeight(index, value) {
      const editor = this._rgEditorState();
      if (!editor?.draft.members[index]) return;
      const n = Number(value);
      editor.draft.members[index].weight = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
      this._rgSchedulePreview();
    },

    _rgRemoveMember(index) {
      const editor = this._rgEditorState();
      if (!editor?.draft.members[index]) return;
      const removed = String(editor.draft.members[index].model_id);
      editor.draft.members.splice(index, 1);
      const remaining = new Set(editor.draft.members.map(m => String(m.model_id)));
      // 规则里指向已移除成员的目标一并清理
      editor.draft.rules = (editor.draft.rules || []).map(rule => {
        const more = (rule.more || []).filter(id => remaining.has(String(id)));
        let use = String(rule.use || '');
        if (!remaining.has(use)) use = more.shift() || '';
        if (!use) return null;
        const next = { ...rule, use };
        delete next.more;
        if (more.length) next.more = more;
        return next;
      }).filter(Boolean);
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    // ---------- 规则编辑 ----------
    _rgAddRule() {
      const editor = this._rgEditorState();
      if (!editor) return;
      const firstMember = editor.draft.members[0]?.model_id || '';
      if (!firstMember) {
        this.showToast(t('请先添加成员模型'), 'info');
        return;
      }
      editor.draft.rules = editor.draft.rules || [];
      editor.draft.rules.push({ use: firstMember, compact: true });
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgRemoveRule(index) {
      const editor = this._rgEditorState();
      if (!editor?.draft.rules?.[index]) return;
      editor.draft.rules.splice(index, 1);
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgRule(index) {
      const editor = this._rgEditorState();
      return editor?.draft.rules?.[index] || null;
    },

    _rgSetRuleField(index, field, value) {
      const rule = this._rgRule(index);
      if (!rule) return;
      if (value === '' || value === null || value === undefined) delete rule[field];
      else rule[field] = value;
      this._rgRefreshRuleHeads();
      this._rgSchedulePreview();
    },

    _rgRefreshRuleHeads() {
      const editor = this._rgEditorState();
      const host = this._rgEditorDialog?.element?.querySelector('#rgEditorBody');
      if (!editor || !host) return;
      host.querySelectorAll('.rg-rule').forEach(el => {
        const idx = Number(el.getAttribute('data-rule-index'));
        const rule = editor.draft.rules?.[idx];
        const head = el.querySelector('.rg-rule__head span');
        if (rule && head) head.textContent = `${t('规则')} #${idx + 1} · ${this._rgRuleSummary(rule)}`;
      });
    },

    _rgToggleRuleCondition(index, condition, checked) {
      const rule = this._rgRule(index);
      if (!rule) return;
      if (checked) {
        if (condition === 'compact') rule.compact = true;
        else if (condition === 'images') rule.images = true;
        else if (condition === 'effort') rule.effort = 'on';
        else if (condition === 'tokens') rule.tokens = 10000;
        else if (condition === 'agents') rule.agents = [this._rgState().data?.agents?.[0]?.id || 'claude_code'];
        else if (condition === 'time') rule.time = { from: '09:00', to: '18:00' };
        else if (condition === 'intent') {
          const intents = this._rgState().data?.intents || [];
          rule.intent = intents[0]?.value || 'hard';
        }
      } else {
        delete rule[condition];
      }
      this._renderRgEditor();
      this._rgSchedulePreview();
    },

    _rgSetRuleMulti(index, field, values) {
      const rule = this._rgRule(index);
      if (!rule) return;
      const list = Array.from(values || []).filter(Boolean).map(String);
      if (field === 'more') {
        const use = String(rule.use || '');
        const more = list.filter(id => id !== use);
        if (more.length) rule.more = more;
        else delete rule.more;
      } else if (field === 'agents') {
        if (list.length) rule.agents = list;
        else delete rule.agents;
      }
      this._rgRefreshRuleHeads();
      this._rgSchedulePreview();
    },

    _rgSetRuleDay(index, day, checked) {
      const rule = this._rgRule(index);
      if (!rule?.time) return;
      const set = new Set(rule.time.days || []);
      if (checked) set.add(day);
      else set.delete(day);
      const days = RG_WEEKDAYS.map(([d]) => d).filter(d => set.has(d));
      if (days.length) rule.time.days = days;
      else delete rule.time.days;
      this._rgRefreshRuleHeads();
      this._rgSchedulePreview();
    },

    _rgSetRuleTimeField(index, field, value) {
      const rule = this._rgRule(index);
      if (!rule?.time) return;
      const next = String(value || '').trim();
      if (next) rule.time[field] = next;
      else delete rule.time[field];
      this._rgRefreshRuleHeads();
      this._rgSchedulePreview();
    },

    _rgIntentLabel(intent) {
      const hit = (this._rgState().data?.intents || []).find(x => x.value === intent);
      if (hit) return t(hit.label);
      if (/^a hard task/i.test(String(intent || ''))) return t('难题');
      if (/^an easy task/i.test(String(intent || ''))) return t('简单');
      return String(intent || '');
    },

    _rgAgentLabel(id) {
      const hit = (this._rgState().data?.agents || []).find(a => a.id === id);
      return hit ? t(hit.label || hit.id) : String(id || '');
    },

    _rgIssueLabel(issue) {
      if (issue === 'missing') return t('快捷指令不存在');
      if (issue === 'disabled') return t('快捷指令已停用');
      if (issue === 'no_members') return t('没有可用成员');
      return String(issue || '');
    },

    _rgPreviewNoteHtml(meta) {
      if (!meta) return '';
      let ruleText = t('未命中条件规则（按策略顺序）');
      if (meta.rule) {
        const rule = this._rgEditorState()?.draft?.rules?.[meta.rule - 1];
        const summary = rule ? this._rgRuleSummary(rule) : '';
        ruleText = `${t('命中规则')} #${meta.rule}${summary ? `（${esc(summary)}）` : ''}`;
      }
      const parts = [ruleText];
      if (meta.intent) parts.push(`${t('意图')}：${esc(this._rgIntentLabel(meta.intent))}`);
      if (meta.issue) parts.push(`${t('组不可用')}：${esc(this._rgIssueLabel(meta.issue))}`);
      return parts.join(' · ');
    },

    _rgRuleSummary(rule) {
      const conds = [];
      if (rule.compact) conds.push(t('压缩请求'));
      if (rule.images) conds.push(t('带图片'));
      if (rule.effort) conds.push(`${t('推理强度')} ≥ ${rule.effort}`);
      if (rule.tokens) conds.push(`${t('Token')} ≥ ${rule.tokens}`);
      if (Array.isArray(rule.agents) && rule.agents.length) conds.push(`${t('来源')}: ${rule.agents.map(id => this._rgAgentLabel(id)).join('/')}`);
      if (rule.time) conds.push(`${t('时间')} ${rule.time.from}-${rule.time.to}`);
      if (rule.intent) conds.push(`${t('意图')}: ${this._rgIntentLabel(rule.intent)}`);
      return conds.join(' + ') || t('未设置条件');
    },

    // ---------- 编辑器渲染 ----------
    _rgOptionsHtml(options, selected) {
      const set = new Set((Array.isArray(selected) ? selected : [selected]).map(v => String(v == null ? '' : v)));
      return options.map(([value, label]) => `<option value="${esc(value)}"${set.has(String(value)) ? ' selected' : ''}>${esc(label)}</option>`).join('');
    },

    _rgMemberSelectOptions(selectedList) {
      const editor = this._rgEditorState();
      const members = editor?.draft.members || [];
      return members.map(m => {
        const info = this._rgMemberModel(m.model_id);
        return [String(m.model_id), info.name || m.model_id];
      });
    },

    _renderRgEditor() {
      const editor = this._rgEditorState();
      const host = this._rgEditorDialog?.element?.querySelector('#rgEditorBody');
      if (!editor || !host) return;
      const draft = editor.draft;
      const strategies = this._rgState().data?.strategies || [
        { value: 'order', label: '顺序' }, { value: 'fastest', label: '速度优先' },
        { value: 'rotate', label: '轮流使用' }, { value: 'weighted', label: '按权重' }
      ];
      const memberOptions = this._rgMemberSelectOptions();
      const intents = this._rgState().data?.intents || [];
      const agents = this._rgState().data?.agents || [];

      const membersHtml = draft.members.length
        ? draft.members.map((m, index) => {
          const info = this._rgMemberModel(m.model_id);
          const icon = window.ModelIcon?.modelIconHtml(info, { className: 'rg-member-row__icon', escape: escapeHtml }) || '';
          return `
            <div class="rg-member-row${m.enabled === false ? ' is-disabled' : ''}">
              <span class="rg-member-row__index">${index + 1}</span>
              ${icon}
              <div class="rg-member-row__body">
                <div class="rg-member-row__name">${esc(info.name || m.model_id)}</div>
                <div class="rg-member-row__sub">${esc([info.provider_name, info.upstream_model_id].filter(Boolean).join(' · '))}</div>
              </div>
              <div class="rg-member-row__controls">
                ${draft.routing === 'weighted' ? `<input type="number" min="1" step="1" class="rg-editor__input rg-member-row__weight" value="${Number(m.weight) || 1}" title="${esc(t('权重'))}" aria-label="${esc(t('权重'))}" onchange="app._rgSetMemberWeight(${index}, this.value)">` : ''}
                <label class="rg-rule__check" title="${esc(t('启用该成员'))}">
                  <input type="checkbox" ${m.enabled !== false ? 'checked' : ''} onchange="app._rgToggleMember(${index}, this.checked)">
                  <span>${t('启用')}</span>
                </label>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" title="${esc(t('上移'))}" aria-label="${esc(t('上移'))}" ${index === 0 ? 'disabled' : ''} onclick="app._rgMoveMember(${index}, -1)"><span data-fluent-icon="arrow-up-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" title="${esc(t('下移'))}" aria-label="${esc(t('下移'))}" ${index === draft.members.length - 1 ? 'disabled' : ''} onclick="app._rgMoveMember(${index}, 1)"><span data-fluent-icon="arrow-down-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" title="${esc(t('移除'))}" aria-label="${esc(t('移除'))}" onclick="app._rgRemoveMember(${index})"><span data-fluent-icon="dismiss-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
              </div>
            </div>`;
        }).join('')
        : `<div class="rg-editor__section-hint">${t('还没有成员，点击下方按钮添加模型。')}</div>`;

      const rulesHtml = (draft.rules || []).length
        ? draft.rules.map((rule, index) => {
          const useOptions = this._rgOptionsHtml(memberOptions.map(([v, l]) => [v, l]), rule.use);
          const moreOptions = this._rgOptionsHtml(memberOptions.map(([v, l]) => [v, l]), rule.more || []);
          const effortOptions = this._rgOptionsHtml(RG_EFFORT_OPTIONS, rule.effort || '');
          const useEffortOptions = this._rgOptionsHtml(RG_USE_EFFORT_OPTIONS, rule.useEffort || '');
          const intentValues = [...intents.map(x => [x.value, t(x.label)])];
          if (rule.intent && !intentValues.some(([v]) => v === rule.intent)) intentValues.push([rule.intent, rule.intent]);
          const intentOptions = this._rgOptionsHtml(intentValues, rule.intent || '');
          const agentOptions = agents.map(a => `<option value="${esc(a.id)}"${(rule.agents || []).includes(a.id) ? ' selected' : ''}>${esc(a.label || a.id)}</option>`).join('');
          const days = new Set(rule.time?.days || []);
          return `
            <div class="rg-rule" data-rule-index="${index}">
              <div class="rg-rule__head">
                <span>${esc(t('规则'))} #${index + 1} · ${esc(this._rgRuleSummary(rule))}</span>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" title="${esc(t('删除规则'))}" onclick="app._rgRemoveRule(${index})"><span data-fluent-icon="delete-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
              </div>
              <div class="rg-rule__grid">
                <label class="rg-editor__field">
                  <span class="rg-editor__label">${t('命中后首选成员')}</span>
                  <select class="rg-editor__select" onchange="app._rgSetRuleField(${index}, 'use', this.value)">${useOptions}</select>
                </label>
                <label class="rg-editor__field">
                  <span class="rg-editor__label">${t('其次尝试（可多选）')}</span>
                  <select class="rg-editor__select" multiple size="2" onchange="app._rgSetRuleMulti(${index}, 'more', Array.from(this.selectedOptions).map(o => o.value))">${moreOptions}</select>
                </label>
                <label class="rg-editor__field">
                  <span class="rg-editor__label">${t('命中后推理强度')}</span>
                  <select class="rg-editor__select" onchange="app._rgSetRuleField(${index}, 'useEffort', this.value)">${useEffortOptions}</select>
                </label>
                <div class="rg-editor__field">
                  <span class="rg-editor__label">${t('匹配条件（需全部满足）')}</span>
                  <div style="display:flex;flex-wrap:wrap;gap:10px 14px;">
                    <label class="rg-rule__check"><input type="checkbox" ${rule.compact ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'compact', this.checked)"><span>${t('压缩请求')}</span></label>
                    <label class="rg-rule__check"><input type="checkbox" ${rule.images ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'images', this.checked)"><span>${t('带图片')}</span></label>
                    <label class="rg-rule__check"><input type="checkbox" ${rule.effort ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'effort', this.checked)"><span>${t('推理强度')}</span></label>
                    <label class="rg-rule__check"><input type="checkbox" ${rule.tokens ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'tokens', this.checked)"><span>${t('Token 阈值')}</span></label>
                    <label class="rg-rule__check"><input type="checkbox" ${(rule.agents || []).length ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'agents', this.checked)"><span>${t('来源客户端')}</span></label>
                    <label class="rg-rule__check"><input type="checkbox" ${rule.time ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'time', this.checked)"><span>${t('时间窗口')}</span></label>
                    <label class="rg-rule__check"><input type="checkbox" ${rule.intent ? 'checked' : ''} onchange="app._rgToggleRuleCondition(${index}, 'intent', this.checked)"><span>${t('意图')}</span></label>
                  </div>
                </div>
              </div>
              ${rule.effort ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('请求推理强度至少为')}</span><select class="rg-editor__select" onchange="app._rgSetRuleField(${index}, 'effort', this.value || 'on')">${effortOptions}</select></label>` : ''}
              ${rule.tokens ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('Token 数达到')}</span><input type="number" min="1" step="1" class="rg-editor__input" value="${Number(rule.tokens) || 0}" onchange="app._rgSetRuleField(${index}, 'tokens', Math.max(0, Number(this.value) || 0))"></label>` : ''}
              ${(rule.agents || []).length ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('来源客户端')}</span><select class="rg-editor__select" multiple size="3" onchange="app._rgSetRuleMulti(${index}, 'agents', Array.from(this.selectedOptions).map(o => o.value))">${agentOptions}</select></label>` : ''}
              ${rule.intent ? `<label class="rg-editor__field"><span class="rg-editor__label">${t('意图')}</span><select class="rg-editor__select" onchange="app._rgSetRuleField(${index}, 'intent', this.value)">${intentOptions}</select></label>` : ''}
              ${rule.time ? `
                <div class="rg-editor__row">
                  <label class="rg-editor__field"><span class="rg-editor__label">${t('开始时间')}</span><input type="time" class="rg-editor__input" value="${esc(rule.time.from || '09:00')}" onchange="app._rgSetRuleTimeField(${index}, 'from', this.value)"></label>
                  <label class="rg-editor__field"><span class="rg-editor__label">${t('结束时间')}</span><input type="time" class="rg-editor__input" value="${esc(rule.time.to || '18:00')}" onchange="app._rgSetRuleTimeField(${index}, 'to', this.value)"></label>
                </div>
                <label class="rg-editor__field"><span class="rg-editor__label">${t('时区（IANA，可选）')}</span><input type="text" class="rg-editor__input" value="${esc(rule.time.zone || '')}" placeholder="Asia/Shanghai" onchange="app._rgSetRuleTimeField(${index}, 'zone', this.value)"></label>
                <div class="rg-editor__field">
                  <span class="rg-editor__label">${t('星期（不选表示每天）')}</span>
                  <div style="display:flex;flex-wrap:wrap;gap:8px 12px;">
                    ${RG_WEEKDAYS.map(([d, label]) => `<label class="rg-rule__check"><input type="checkbox" ${days.has(d) ? 'checked' : ''} onchange="app._rgSetRuleDay(${index}, '${d}', this.checked)"><span>${t(label)}</span></label>`).join('')}
                  </div>
                </div>` : ''}
            </div>`;
        }).join('')
        : `<div class="rg-editor__section-hint">${t('没有条件规则。未命中任何规则时，按路由策略排列成员依次尝试。')}</div>`;

      const classifierOptions = this._rgState().data?.classifier_options || [];
      const hasIntentRule = (draft.rules || []).some(r => r.intent);
      const classifierSelect = `<option value="">${esc(t('自动（不指定）'))}</option>` + classifierOptions.map(m => `<option value="${esc(m.id)}"${String(draft.classifier) === String(m.id) ? ' selected' : ''}>${esc(m.name)}${m.provider_name ? ` · ${esc(m.provider_name)}` : ''}</option>`).join('');
      const templateInfo = draft.template ? (this._rgState().data?.templates || []).find(x => x.kind === draft.template) : null;
      const previewHtml = editor.preview
        ? `<div class="rg-preview__list">${this._rgChainHtml(editor.preview.members || [])}</div>
           <div class="rg-preview__note">${this._rgPreviewNoteHtml(editor.preview.meta)}</div>`
        : editor.previewError
          ? `<div class="rg-preview__note" style="color:var(--destructive,#dc2626);">${esc(editor.previewError)}</div>`
          : `<div class="rg-preview__note">${t('正在计算顺序...')}</div>`;

      setHTML(host, `
        <div class="rg-editor">
          ${editor.error ? `<div class="rg-editor__error" role="alert">${esc(editor.error)}</div>` : ''}
          ${editor.id && !editor.embedded ? `<div class="rg-editor__ref-row">
            <span class="rg-editor__ref-label">${t('请求名')}</span>
            <code class="rg-editor__ref-code">virtual/${esc(editor.id)}</code>
            <button type="button" class="rg-editor__ref-copy" title="${esc(t('复制请求名'))}" aria-label="${esc(t('复制请求名'))}" onclick="app.copyShortcutRef('${esc(editor.id)}')">
              <span data-fluent-icon="copy-16-regular" data-fluent-size="14" aria-hidden="true"></span>
            </button>
          </div>` : ''}
          ${draft.template ? `<div class="rg-editor__section-hint">${t('该分组跟随模板生成；修改成员、规则或路由策略后，将转为手动分组。')}${templateInfo?.name ? ` · ${t('当前模板')}：${esc(t(templateInfo.name))}` : ''}</div>` : ''}
          ${editor.embedded ? '' : `<label class="rg-editor__field">
            <span class="rg-editor__label">${t('快捷指令名称')}</span>
            <input id="rgEditorName" class="rg-editor__input" type="text" maxlength="255" value="${esc(draft.name)}" placeholder="${esc(t('例如：日常编码'))}" onchange="app._rgSetField('name', this.value)">
          </label>
          <label class="rg-editor__field">
            <span class="rg-editor__label">${t('备注（可选）')}</span>
            <input id="rgEditorNote" class="rg-editor__input" type="text" maxlength="2000" value="${esc(draft.note || '')}" placeholder="${esc(t('这个快捷指令用来做什么'))}" onchange="app._rgSetField('note', this.value)">
          </label>`}

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('成员')}</span>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._rgAddMemberClick()">
                <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('添加成员')}</span>
              </button>
            </div>
            <div class="rg-editor__section-hint">${t('按顺序依次尝试，失败自动回退到下一个成员；可排序、停用或移除单个成员。')}</div>
            <div class="rg-editor__members">${membersHtml}</div>
          </div>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('路由策略')}</span>
            </div>
            <label class="rg-editor__field">
              <select class="rg-editor__select" onchange="app._rgSetField('routing', this.value)">
                ${strategies.map(s => `<option value="${esc(s.value)}"${draft.routing === s.value ? ' selected' : ''}>${esc(t(s.label))}</option>`).join('')}
              </select>
              <span class="rg-editor__section-hint">${esc(this._rgStrategyHint(draft.routing))}</span>
            </label>
          </div>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('条件规则')}</span>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._rgAddRule()">
                <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('添加规则')}</span>
              </button>
            </div>
            <div class="rg-editor__section-hint">${t('按顺序取第一条完整匹配的规则：命中的成员排在最前，其余成员保持策略顺序。')}</div>
            <div class="rg-rules">${rulesHtml}</div>
            ${(draft.rules || []).some(r => r.intent) ? `
              <label class="rg-editor__field">
                <span class="rg-editor__label">${t('意图分类器模型')}</span>
                <select class="rg-editor__select" onchange="app._rgSetField('classifier', this.value)">${classifierSelect}</select>
                <span class="rg-editor__section-hint">${t('分类器会用一次很短的请求判断这一轮属于哪个意图；失败时按默认顺序路由。')}</span>
              </label>` : ''}
          </div>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('当前路由预览')}</span>
              <select class="rg-editor__select" style="max-width:180px;" aria-label="${esc(t('样例请求'))}" onchange="app._rgSetPreviewSample(this.value)">
                <option value="plain"${editor.previewSample === 'plain' ? ' selected' : ''}>${t('普通消息')}</option>
                <option value="compact"${editor.previewSample === 'compact' ? ' selected' : ''}>${t('压缩请求')}</option>
                <option value="images"${editor.previewSample === 'images' ? ' selected' : ''}>${t('带图片')}</option>
                <option value="effort"${editor.previewSample === 'effort' ? ' selected' : ''}>${t('高推理强度')}</option>
              </select>
            </div>
            <div id="rgPreviewBox" class="rg-preview">${previewHtml}</div>
            <div class="rg-editor__section-hint">${t('预览不会移动轮询游标，也不会调用意图分类器。')}</div>
          </div>

          <div class="rg-editor__actions">
            <button type="button" class="blora-button" data-variant="secondary" onclick="app._rgCloseEditor()">${esc(t('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" id="rgEditorSaveBtn" onclick="app._rgSaveEditor()" ${editor.saving ? 'disabled' : ''}>
              ${editor.saving ? esc(t('保存中...')) : esc(editor.embedded ? t('应用') : t('保存'))}
            </button>
          </div>
        </div>`);
      window.FluentIcons?.mount?.(host);
    },

    _rgRenderPreviewBox() {
      const editor = this._rgEditorState();
      const box = this._rgEditorDialog?.element?.querySelector('#rgPreviewBox');
      if (!editor || !box) return;
      if (editor.preview) {
        setHTML(box, `<div class="rg-preview__list">${this._rgChainHtml(editor.preview.members || [])}</div>
          <div class="rg-preview__note">${this._rgPreviewNoteHtml(editor.preview.meta)}</div>`);
      } else if (editor.previewError) {
        setHTML(box, `<div class="rg-preview__note" style="color:var(--destructive,#dc2626);">${esc(editor.previewError)}</div>`);
      }
      window.FluentIcons?.mount?.(box);
    },

    _rgSetPreviewSample(kind) {
      const editor = this._rgEditorState();
      if (!editor) return;
      editor.previewSample = kind || 'plain';
      editor.preview = null;
      editor.previewError = '';
      this._rgRenderPreviewBox();
      this._rgSchedulePreview(0);
    },

    _rgSchedulePreview(delay = 280) {
      const editor = this._rgEditorState();
      if (!editor) return;
      if (editor.previewTimer) clearTimeout(editor.previewTimer);
      editor.previewTimer = setTimeout(() => {
        editor.previewTimer = null;
        this._rgRunPreview();
      }, delay);
    },

    _rgDraftForSave() {
      const editor = this._rgEditorState();
      if (!editor) return null;
      const draft = clone(editor.draft);
      // 规则里清理空字段
      draft.rules = (draft.rules || []).map(rule => {
        const next = { use: rule.use };
        if (Array.isArray(rule.more) && rule.more.length) next.more = rule.more;
        if (rule.useEffort) next.useEffort = rule.useEffort;
        if (rule.compact) next.compact = true;
        if (rule.images) next.images = true;
        if (rule.effort) next.effort = rule.effort;
        if (rule.tokens) next.tokens = Number(rule.tokens);
        if (Array.isArray(rule.agents) && rule.agents.length) next.agents = rule.agents;
        if (rule.intent) next.intent = rule.intent;
        if (rule.time) {
          const time = { from: rule.time.from, to: rule.time.to };
          if (rule.time.days?.length) time.days = rule.time.days;
          if (rule.time.zone) time.zone = rule.time.zone;
          next.time = time;
        }
        return next;
      });
      return draft;
    },

    async _rgRunPreview() {
      const editor = this._rgEditorState();
      if (!editor) return;
      const draft = this._rgDraftForSave();
      if (!draft.members.length) {
        editor.preview = null;
        editor.previewError = t('还没有成员');
        this._rgRenderPreviewBox();
        return;
      }
      try {
        const sample = previewSampleBody(editor.previewSample);
        const result = await this._rgApi('/api/user/shortcuts/preview', {
          method: 'POST',
          body: {
            shortcut: {
              name: draft.name || 'preview',
              config: { actions: [{ id: 'route', type: 'route', config: { routing: draft.routing, members: draft.members, rules: draft.rules, classifier: draft.classifier, template: draft.template } }] }
            },
            input: { text: (sample.messages || []).map(m => m.content).join('\n') },
            sample
          }
        });
        if (this._rgEditorState() !== editor) return;
        editor.preview = result;
        editor.previewError = '';
      } catch (error) {
        if (this._rgEditorState() !== editor) return;
        editor.preview = null;
        editor.previewError = error.message || t('预览失败');
      }
      this._rgRenderPreviewBox();
    },

    _rgCloseEditor() {
      const dialog = this._rgEditorDialog;
      this._rgEditor = null;
      this._rgEditorDialog = null;
      dialog?.close?.();
    },

    async _rgSaveEditor() {
      const editor = this._rgEditorState();
      if (!editor || editor.saving) return;
      const draft = this._rgDraftForSave();
      const nameInput = document.getElementById('rgEditorName');
      if (nameInput) draft.name = nameInput.value;
      const noteInput = document.getElementById('rgEditorNote');
      if (noteInput) draft.note = noteInput.value;
      if (!String(draft.name || '').trim()) {
        editor.error = t('分组名称不能为空');
        this._renderRgEditor();
        return;
      }
      if (!draft.members.length) {
        editor.error = t('路由动作至少需要 1 个成员');
        this._renderRgEditor();
        return;
      }
      if (editor.onSave) {
        editor.onSave({
          routing: draft.routing,
          members: draft.members,
          rules: draft.rules,
          classifier: draft.classifier,
          template: draft.template
        });
        this._rgCloseEditor();
        return;
      }
      editor.saving = true;
      editor.error = '';
      this._renderRgEditor();
      try {
        const payload = {
          name: draft.name,
          description: draft.note || '',
          enabled: true,
          config: { actions: [{ id: 'route', type: 'route', config: { routing: draft.routing, members: draft.members, rules: draft.rules, classifier: draft.classifier, template: draft.template } }] },
          triggers: [{ type: 'virtual_model', enabled: true, config: { name: draft.name } }]
        };
        if (editor.id) {
          await this._rgApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}`, { method: 'PUT', body: payload });
        } else {
          await this._rgApi('/api/user/shortcuts', { method: 'POST', body: payload });
        }
        this._rgCloseEditor();
        this.showToast(`${t('快捷指令已保存')}：${draft.name}`, 'success');
        await this.loadShortcuts();
      } catch (error) {
        const current = this._rgEditorState();
        if (current === editor) {
          editor.saving = false;
          editor.error = error.message || t('保存失败');
          this._renderRgEditor();
        }
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
