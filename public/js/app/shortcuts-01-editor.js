// public/js/app/shortcuts-01-editor.js — 快捷指令编辑器：触发器、动作链、输出与预览。
(function (parts) {
  'use strict';

  const WEEKDAYS = [['mon', '周一'], ['tue', '周二'], ['wed', '周三'], ['thu', '周四'], ['fri', '周五'], ['sat', '周六'], ['sun', '周日']];
  const CONDITION_OPS = [
    ['equals', '等于'], ['not_equals', '不等于'], ['contains', '包含'], ['not_contains', '不包含'],
    ['gt', '大于'], ['gte', '大于等于'], ['lt', '小于'], ['lte', '小于等于'], ['exists', '存在'], ['empty', '为空'],
  ];

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function parseList(value) {
    return String(value || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean);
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
      let draft;
      let isNew = !!options.isNew;
      let existingId = '';
      if (typeof idOrDraft === 'string' && idOrDraft) {
        const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(idOrDraft));
        if (!item) {
          this.showToast(t('快捷指令不存在'), 'error');
          return;
        }
        existingId = item.id;
        draft = clone({
          name: item.name,
          description: item.description || '',
          icon: item.icon || 'flash-20-regular',
          enabled: item.enabled !== false,
          triggers: (item.triggers || []).map(tr => ({ id: tr.id, type: tr.type, enabled: tr.enabled !== false, config: tr.config || {}, webhook_url: tr.webhook_url })),
          config: item.config || { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } }
        });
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
      const dialog = Dialog.showModal({
        title: `<span>${esc(isNew ? t('新建快捷指令') : t('编辑快捷指令'))}</span>`,
        width: 'min(900px, 96vw)',
        content: `<div id="scEditorBody"></div>`,
      });
      this._shortcutEditor = {
        id: existingId,
        isNew,
        draft,
        error: '',
        saving: false,
        preview: null,
        previewError: '',
        previewInput: '{{input.text}}',
        previewText: '你好，请帮我总结一下今天的安排',
        previewing: false,
        dialog,
      };
      this._shortcutEditorDialog = dialog;
      dialog.promise.finally(() => {
        if (this._shortcutEditorDialog === dialog) this._shortcutEditorDialog = null;
        if (this._shortcutEditor?.dialog === dialog) this._shortcutEditor = null;
      });
      this._renderShortcutEditor();
    },

    _scSetMeta(field, value) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.draft[field] = field === 'enabled' ? !!value : value;
      if (field === 'enabled') this._renderShortcutEditor();
    },

    _scAddTrigger(type) {
      const editor = this._scEditorState();
      if (!editor) return;
      if (type === 'virtual_model' && editor.draft.triggers.some(tr => tr.type === 'virtual_model')) {
        this.showToast(t('同一条快捷指令只能有一个虚拟模型触发器'), 'info');
        return;
      }
      editor.draft.triggers.push(newTrigger(type));
      this._renderShortcutEditor();
    },

    _scRemoveTrigger(index) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.draft.triggers.splice(index, 1);
      this._renderShortcutEditor();
    },

    _scSetTriggerField(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      if (field === 'enabled') tr.enabled = !!value;
      else if (field === 'config') tr.config = value && typeof value === 'object' ? value : tr.config;
      else tr.config[field] = value;
      if (field === 'type' || field === 'enabled') this._renderShortcutEditor();
    },

    _scSetScheduleType(index, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const timezone = tr.config?.timezone || 'Asia/Shanghai';
      if (value === 'interval') tr.config = { type: 'interval', minutes: 60, timezone };
      else if (value === 'weekly') tr.config = { type: 'weekly', days: ['mon'], time: '09:00', timezone };
      else if (value === 'monthly') tr.config = { type: 'monthly', day_of_month: 1, time: '09:00', timezone };
      else tr.config = { type: 'daily', time: '09:00', timezone };
      this._renderShortcutEditor();
    },

    _scSetTriggerCond(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      if (!tr.config.conditions || typeof tr.config.conditions !== 'object') tr.config.conditions = {};
      const cond = tr.config.conditions;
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
    },

    _scToggleScheduleDay(index, day, checked) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const days = new Set(tr.config.days || []);
      if (checked) days.add(day); else days.delete(day);
      tr.config.days = WEEKDAYS.map(([d]) => d).filter(d => days.has(d));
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
        this._renderShortcutEditor();
        this.showToast(t('Webhook 令牌已轮换'), 'success');
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    _scAddAction(type) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.draft.config.actions.push(newAction(type));
      this._renderShortcutEditor();
    },

    _scRemoveAction(index) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.draft.config.actions.splice(index, 1);
      this._renderShortcutEditor();
    },

    _scMoveAction(index, delta) {
      const editor = this._scEditorState();
      if (!editor) return;
      const list = editor.draft.config.actions;
      const next = index + delta;
      if (next < 0 || next >= list.length) return;
      const [item] = list.splice(index, 1);
      list.splice(next, 0, item);
      this._renderShortcutEditor();
    },

    _scSetActionField(index, field, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      if (field === 'id') action.id = String(value || '').trim();
      else action.config[field] = value;
    },

    _scSetActionJson(index, value, field = 'json') {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      try {
        const parsed = JSON.parse(value);
        if (field === 'json') action.config = parsed;
        else action.config[field] = parsed;
        editor.error = '';
      } catch (error) {
        editor.error = `${t('JSON 格式错误')}：${error.message}`;
      }
    },

    _scSetActionIfField(index, sub, field, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      if (!action.config.condition) action.config.condition = { value: '', op: 'exists', compare: '' };
      action.config.condition[field] = value;
    },

    _scOpenRouteAction(index) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      this.openRouteActionEditor(action, () => {
        if (this._scEditorState() === editor) this._renderShortcutEditor();
      });
    },

    _scSetOutput(field, value) {
      const editor = this._scEditorState();
      if (!editor) return;
      editor.draft.config.output[field] = value;
    },

    _scTriggerEditorHtml(tr, index) {
      const cfg = tr.config || {};
      const head = `
        <div class="rg-editor__section-head">
          <span class="rg-editor__section-title">${esc(this._scTriggerName(tr.type))}</span>
          <div class="sc-row-actions">
            <label class="rg-rule__check"><input type="checkbox" ${tr.enabled !== false ? 'checked' : ''} onchange="app._scSetTriggerField(${index}, 'enabled', this.checked)"><span>${t('启用')}</span></label>
            <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="app._scRemoveTrigger(${index})">${t('移除')}</button>
          </div>
        </div>`;
      let body = '';
      if (tr.type === 'manual') {
        body = `<label class="rg-editor__field"><span class="rg-editor__label">${t('备注（可选）')}</span>
          <input class="rg-editor__input" type="text" value="${esc(cfg.note || '')}" onchange="app._scSetTriggerField(${index}, 'note', this.value)"></label>`;
      } else if (tr.type === 'schedule') {
        const st = cfg.type || 'daily';
        const timeVal = cfg.time || '09:00';
        body = `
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
      } else if (tr.type === 'webhook') {
        body = tr.webhook_url
          ? `<div class="rg-group-card__ref">
              <code class="rg-group-card__ref-code">${esc(tr.webhook_url)}</code>
              <button type="button" class="rg-group-card__copy" onclick="navigator.clipboard?.writeText(location.origin + '${esc(tr.webhook_url)}')">${t('复制')}</button>
            </div>
            <div class="rg-editor__section-hint">${esc(t('POST 到该 URL 即可触发快捷指令；支持 ?async=1 异步运行。'))}</div>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scRotateWebhook('${esc(tr.id)}')">${t('轮换令牌')}</button>`
          : `<div class="rg-editor__section-hint">${esc(t('保存后会自动生成 Webhook URL 与令牌。'))}</div>
             ${tr.id ? `<button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scRotateWebhook('${esc(tr.id)}')">${t('生成 / 轮换令牌')}</button>` : ''}`;
      } else if (tr.type === 'virtual_model') {
        const ref = this._scEditorState()?.id ? `virtual/${this._scEditorState().id}` : t('保存后生成 virtual/<id>');
        body = `
          <div class="rg-editor__section-hint">${esc(t('添加此触发器后，快捷指令会作为虚拟模型出现在你的个人 Team 模型库中，仅你本人可见可用。'))}</div>
          <div class="rg-editor__section-hint">${t('请求名')}：<code>${esc(ref)}</code></div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('模型显示名称')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.name || '')}" onchange="app._scSetTriggerField(${index}, 'name', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('图标')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.icon || '')}" placeholder="flash-20-regular" onchange="app._scSetTriggerField(${index}, 'icon', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('模型描述（可选）')}</span>
            <input class="rg-editor__input" type="text" value="${esc(cfg.description || '')}" onchange="app._scSetTriggerField(${index}, 'description', this.value)"></label>`;
      } else if (tr.type === 'gateway') {
        const cond = cfg.conditions || {};
        const agentList = (this._scState().data?.agents || []);
        body = `
          <div class="rg-editor__section-hint">${esc(t('仅匹配你自己的快捷指令；同步执行路由队列、改写请求参数、直接返回或旁路异步运行。'))}</div>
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
      return `<div class="sc-trigger-card">${head}${body}</div>`;
    },

    _scActionEditorHtml(action, index) {
      const cfg = action.config || {};
      const catalog = this._scState().data?.catalog || [];
      let body = '';
      switch (action.type) {
        case 'route': {
          const members = (cfg.members || []).map(m => {
            const info = this._scCatalogById().get(String(m.model_id)) || { model_id: m.model_id, name: m.model_id };
            return { ...info, model_id: m.model_id, enabled: m.enabled !== false, weight: m.weight || 1 };
          });
          body = `<div class="rg-chain">${this._scChainHtml(members, { weights: true }) || `<span class="rg-editor__section-hint">${t('尚未配置成员')}</span>`}</div>
            <div class="rg-editor__section-hint">${esc(t('策略'))}：${esc(this._rgStrategyHint(cfg.routing || 'order'))}${(cfg.rules || []).length ? ` · ${t('规则')} ${cfg.rules.length}` : ''}${cfg.template ? ` · ${t('模板跟随')}` : ''}</div>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scOpenRouteAction(${index})">${esc(t('编辑路由配置（成员、策略、规则、分类器）'))}</button>`;
          break;
        }
        case 'generate':
          body = `
            <label class="rg-editor__field"><span class="rg-editor__label">${t('生成模型')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'model_id', this.value)">
                <option value="">${t('请选择模型')}</option>
                ${catalog.map(m => `<option value="${esc(m.id)}"${String(cfg.model_id) === String(m.id) ? ' selected' : ''}>${esc(m.name)}${m.provider_name ? ` · ${esc(m.provider_name)}` : ''}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('系统提示词（可选）')}</span>
              <textarea class="rg-editor__input" rows="2" onchange="app._scSetActionField(${index}, 'system', this.value)">${esc(cfg.system || '')}</textarea></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('用户提示词（支持 {{input.text}} 等模板）')}</span>
              <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionField(${index}, 'prompt', this.value)">${esc(cfg.prompt || '')}</textarea></label>
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${t('最大输出 Token')}</span>
                <input class="rg-editor__input" type="number" min="1" max="8192" value="${Number(cfg.max_tokens) || 1024}" onchange="app._scSetActionField(${index}, 'max_tokens', Number(this.value) || 1024)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('温度（可选 0-2）')}</span>
                <input class="rg-editor__input" type="number" step="0.1" min="0" max="2" value="${cfg.temperature ?? ''}" onchange="app._scSetActionField(${index}, 'temperature', this.value === '' ? undefined : Number(this.value))"></label>
            </div>`;
          break;
        case 'if': {
          const cond = cfg.condition || { value: '', op: 'exists', compare: '' };
          body = `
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
          break;
        }
        case 'set_variable':
          body = `<div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('变量名')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.name || '')}" onchange="app._scSetActionField(${index}, 'name', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('值（支持模板）')}</span>
              <input class="rg-editor__input" type="text" value="${esc(typeof cfg.value === 'string' ? cfg.value : JSON.stringify(cfg.value ?? ''))}" onchange="app._scSetActionField(${index}, 'value', this.value)"></label>
          </div>`;
          break;
        case 'format_text':
          body = `<label class="rg-editor__field"><span class="rg-editor__label">${t('文本模板')}</span>
            <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionField(${index}, 'template', this.value)">${esc(cfg.template || '')}</textarea></label>`;
          break;
        case 'delay':
          body = `<label class="rg-editor__field"><span class="rg-editor__label">${t('延迟毫秒（0-30000）')}</span>
            <input class="rg-editor__input" type="number" min="0" max="30000" value="${Number(cfg.ms) || 0}" onchange="app._scSetActionField(${index}, 'ms', Math.max(0, Number(this.value) || 0))"></label>`;
          break;
        case 'http':
          body = `<div class="rg-editor__row">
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
          break;
        case 'notify':
          body = `<div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('渠道')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'channel', this.value)">
                ${[['inapp', '站内通知'], ['bark', 'Bark'], ['all', '全部']].map(([v, l]) => `<option value="${v}"${(cfg.channel || 'all') === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('标题')}</span>
              <input class="rg-editor__input" type="text" value="${esc(cfg.title || '')}" onchange="app._scSetActionField(${index}, 'title', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('内容（支持模板）')}</span>
            <textarea class="rg-editor__input" rows="2" onchange="app._scSetActionField(${index}, 'body', this.value)">${esc(cfg.body || '')}</textarea></label>`;
          break;
        case 'plugin_tool': {
          const tools = this._scState().data?.plugin_tools || [];
          body = `<label class="rg-editor__field"><span class="rg-editor__label">${t('插件工具')}</span>
              <select class="rg-editor__select" onchange="app._scSetActionField(${index}, 'name', this.value)">
                <option value="">${t('请选择工具')}</option>
                ${tools.map(pt => `<option value="${esc(pt.name)}"${cfg.name === pt.name ? ' selected' : ''}>${esc(pt.name)}${pt.description ? ` · ${esc(pt.description)}` : ''}</option>`).join('')}
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('参数（JSON 对象）')}</span>
              <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionJson(${index}, this.value, 'args')">${esc(JSON.stringify(cfg.args || {}, null, 2))}</textarea></label>`;
          break;
        }
        case 'modify_request':
          body = `<div class="rg-editor__section-hint">${esc(t('仅网关 / 虚拟模型触发时生效；模型改写必须是你可用的模型。'))}</div>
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
          break;
        default:
          body = `<label class="rg-editor__field"><span class="rg-editor__label">${t('配置（JSON）')}</span>
            <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionJson(${index}, this.value)">${esc(JSON.stringify(cfg, null, 2))}</textarea></label>`;
      }
      return `
        <div class="sc-action-card">
          <div class="rg-editor__section-head">
            <span class="rg-editor__section-title">${index + 1}. ${esc(this._scActionName(action.type))}
              <input class="rg-editor__input sc-action-id" type="text" value="${esc(action.id || '')}" title="${esc(t('步骤 id（用于引用步骤输出）'))}" onchange="app._scSetActionField(${index}, 'id', this.value)">
            </span>
            <div class="sc-row-actions">
              <button type="button" class="blora-button" data-variant="ghost" data-size="sm" ${index === 0 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, -1)">↑</button>
              <button type="button" class="blora-button" data-variant="ghost" data-size="sm" ${index === this._scEditorState().draft.config.actions.length - 1 ? 'disabled' : ''} onclick="app._scMoveAction(${index}, 1)">↓</button>
              <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="app._scRemoveAction(${index})">${t('移除')}</button>
            </div>
          </div>
          ${body}
        </div>`;
    },

    _renderShortcutEditor() {
      const editor = this._scEditorState();
      const host = editor?.dialog?.element?.querySelector('#scEditorBody');
      if (!editor || !host) return;
      const draft = editor.draft;
      const data = this._scState().data || {};
      const actionTypes = data.action_types || [];
      const triggerTypes = data.trigger_types || [];
      const triggersHtml = draft.triggers.length
        ? draft.triggers.map((tr, i) => this._scTriggerEditorHtml(tr, i)).join('')
        : `<div class="rg-editor__section-hint">${t('还没有触发器。可以手动运行，或添加定时、Webhook、网关条件、虚拟模型触发器。')}</div>`;
      const actionsHtml = draft.config.actions.length
        ? draft.config.actions.map((a, i) => this._scActionEditorHtml(a, i)).join('')
        : `<div class="rg-editor__section-hint">${t('还没有动作。添加「路由 / 模型包」、「调用模型生成内容」等动作。')}</div>`;
      const previewHtml = editor.previewing
        ? `<div class="rg-preview__note">${t('预览中...')}</div>`
        : editor.previewError
          ? `<div class="rg-preview__note" style="color:var(--destructive,#dc2626);">${esc(editor.previewError)}</div>`
          : editor.preview
            ? `<pre class="sc-preview__pre">${esc(typeof editor.preview.output === 'string' ? editor.preview.output : JSON.stringify(editor.preview.output, null, 2))}</pre>
               ${(editor.preview.queue || []).length ? `<div class="rg-preview__list">${this._scChainHtml(editor.preview.members || editor.preview.queue)}</div>` : ''}
               <div class="rg-preview__note">${esc(this._scPreviewSummary(editor.preview))}</div>`
            : `<div class="rg-preview__note">${t('点击「预览」干跑动作链，不写运行记录、不执行副作用。')}</div>`;

      setHTML(host, `
        <div class="rg-editor sc-editor">
          ${editor.error ? `<div class="rg-editor__error" role="alert">${esc(editor.error)}</div>` : ''}
          ${editor.id ? `<div class="rg-editor__section-hint">${t('请求名')}：<code>virtual/${esc(editor.id)}</code></div>` : ''}
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${t('名称')}</span>
              <input id="scEditorName" class="rg-editor__input" type="text" maxlength="255" value="${esc(draft.name)}" onchange="app._scSetMeta('name', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('图标')}</span>
              <input class="rg-editor__input" type="text" maxlength="64" value="${esc(draft.icon || '')}" onchange="app._scSetMeta('icon', this.value)"></label>
            <label class="rg-editor__field rg-rule__check"><input type="checkbox" ${draft.enabled !== false ? 'checked' : ''} onchange="app._scSetMeta('enabled', this.checked)"><span>${t('启用')}</span></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${t('说明（可选）')}</span>
            <input class="rg-editor__input" type="text" maxlength="2000" value="${esc(draft.description || '')}" onchange="app._scSetMeta('description', this.value)"></label>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('触发器')}</span>
              <div class="sc-add-row">
                ${(triggerTypes.length ? triggerTypes : ['manual', 'schedule', 'webhook', 'gateway', 'virtual_model'].map(v => ({ value: v }))).map(tt => `<button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scAddTrigger('${esc(tt.value)}')">+ ${esc(this._scTriggerName(tt.value))}</button>`).join('')}
              </div>
            </div>
            <div class="sc-triggers">${triggersHtml}</div>
          </div>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('动作链')}</span>
              <select class="rg-editor__select sc-add-action" aria-label="${esc(t('添加动作'))}" onchange="if (this.value) { app._scAddAction(this.value); this.value=''; }">
                <option value="">+ ${t('添加动作')}</option>
                ${(actionTypes.length ? actionTypes : []).map(at => `<option value="${esc(at.value)}">${esc(at.label || this._scActionName(at.value))}${at.description ? ` — ${esc(at.description)}` : ''}</option>`).join('')}
              </select>
            </div>
            <div class="sc-actions">${actionsHtml}</div>
          </div>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head"><span class="rg-editor__section-title">${t('输出配置')}</span></div>
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${t('输出来源（留空取最后一步，可用步骤 id 或 vars.x）')}</span>
                <input class="rg-editor__input" type="text" value="${esc(draft.config.output.source || '')}" placeholder="last / steps.a1.text / vars.result" onchange="app._scSetOutput('source', this.value)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${t('输出格式')}</span>
                <select class="rg-editor__select" onchange="app._scSetOutput('format', this.value)">
                  ${[['auto', '自动'], ['text', '文本'], ['json', 'JSON']].map(([v, l]) => `<option value="${v}"${(draft.config.output.format || 'auto') === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
                </select></label>
            </div>
            <div class="rg-editor__section-hint">${esc(t('模板变量：{{input.text}}、{{vars.名称}}、{{步骤id}}、{{steps.步骤id.text}}、{{last}}、{{trigger.type}}。'))}</div>
          </div>

          <div class="rg-editor__section">
            <div class="rg-editor__section-head">
              <span class="rg-editor__section-title">${t('预览（干跑）')}</span>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scRunPreview()" ${editor.previewing ? 'disabled' : ''}>${t('预览')}</button>
            </div>
            <label class="rg-editor__field"><span class="rg-editor__label">${t('样例输入文本')}</span>
              <input class="rg-editor__input" type="text" value="${esc(editor.previewText || '')}" onchange="app._scEditorState().previewText = this.value"></label>
            <div class="rg-preview">${previewHtml}</div>
          </div>

          <div class="rg-editor__actions">
            <button type="button" class="blora-button" data-variant="secondary" onclick="app._scCloseEditor()">${esc(t('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" onclick="app._scSaveEditor()" ${editor.saving ? 'disabled' : ''}>${editor.saving ? esc(t('保存中...')) : esc(t('保存'))}</button>
          </div>
        </div>`);
      window.FluentIcons?.mount?.(host);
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

    async _scRunPreview() {
      const editor = this._scEditorState();
      if (!editor || editor.previewing) return;
      const payload = this._scEditorPayload();
      if (!payload.name) payload.name = 'preview';
      editor.previewing = true;
      editor.previewError = '';
      this._renderShortcutEditor();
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
        if (this._scEditorState() === editor) this._renderShortcutEditor();
      }
    },

    _scCloseEditor() {
      const dialog = this._shortcutEditorDialog;
      this._shortcutEditor = null;
      this._shortcutEditorDialog = null;
      dialog?.close?.();
    },

    async _scSaveEditor() {
      const editor = this._scEditorState();
      if (!editor || editor.saving) return;
      const payload = this._scEditorPayload();
      if (!payload.name) {
        editor.error = t('快捷指令名称不能为空');
        this._renderShortcutEditor();
        return;
      }
      editor.saving = true;
      editor.error = '';
      this._renderShortcutEditor();
      try {
        if (editor.id) {
          await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}`, { method: 'PUT', body: payload });
        } else {
          const result = await this._scApi('/api/user/shortcuts', { method: 'POST', body: payload });
          if (result.shortcut?.id) editor.id = result.shortcut.id;
        }
        this._scCloseEditor();
        this.showToast(`${t('快捷指令已保存')}：${payload.name}`, 'success');
        await this.loadShortcuts();
      } catch (error) {
        const current = this._scEditorState();
        if (current === editor) {
          editor.saving = false;
          editor.error = error.message || t('保存失败');
          this._renderShortcutEditor();
        }
      }
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
