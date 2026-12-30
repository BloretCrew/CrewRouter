// public/js/app/shortcuts-04-expanded.js — 快捷指令扩展 UI：模板中心、可视化分支/循环、变量选择器、
// 分组操作库、运行时间线、增强触发器、组织/导入导出/版本/密钥与移动端布局。
(function (parts) {
  'use strict';

  function esc(value) {
    return typeof escapeHtml === 'function' ? escapeHtml(value == null ? '' : String(value)) : String(value == null ? '' : value);
  }
  function clone(value) {
    try { return JSON.parse(JSON.stringify(value == null ? null : value)); } catch (_) { return value; }
  }
  function uid(prefix) {
    return `${prefix || 'x'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }
  function splitList(value) {
    return String(value || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  }
  function getByPath(obj, path) {
    const keys = String(path || '').split('.').filter(Boolean);
    let cur = obj;
    for (const key of keys) {
      if (cur == null) return undefined;
      cur = cur[/^\d+$/.test(key) ? Number(key) : key];
    }
    return cur;
  }
  function setByPath(obj, path, value) {
    const keys = String(path || '').split('.').filter(Boolean);
    let cur = obj;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const key = keys[i];
      const nextKey = keys[i + 1];
      if (cur[key] == null) cur[key] = /^\d+$/.test(nextKey) ? [] : {};
      cur = cur[key];
    }
    const last = keys[keys.length - 1];
    cur[/^\d+$/.test(last) ? Number(last) : last] = value;
  }
  function parseJsonOrNull(text) {
    try { return JSON.parse(text); } catch (_) { return undefined; }
  }
  function defaultActionConfig(type) {
    const meta = (parts._scState?.().data?.action_types || []).find(a => a.value === type);
    return clone(meta?.default_config || {});
  }
  function defaultTriggerConfig(type) {
    const meta = (parts._scState?.().data?.trigger_types || []).find(a => a.value === type);
    return clone(meta?.default_config || {});
  }
  function newNestedAction(type) {
    return { id: uid(type), type, config: defaultActionConfig(type) };
  }

  const CATEGORY_LABELS = {
    'model-routing': '模型路由',
    automation: '自动化',
    integration: '集成',
    operations: '运维',
  };
  const GROUP_LABELS = {
    models: '模型',
    ai: 'AI',
    flow: '流程',
    data: '数据',
    integration: '集成',
    state: '状态',
    trigger: '触发器',
  };
  const LIBRARY_CATEGORY_GROUPS = {
    all: ['models', 'ai', 'flow', 'data', 'integration', 'state', 'trigger'],
    automation: ['flow', 'trigger'],
    script: ['data', 'state'],
    control: ['flow', 'models'],
    device: ['integration', 'state'],
    location: ['trigger'],
    media: ['ai'],
    share: ['integration', 'trigger'],
    documents: ['data', 'state'],
    web: ['integration', 'ai'],
  };

  parts._scBaseLoadShortcuts = parts.loadShortcuts;
  const base = {
    contentHtml: parts._scContentHtml,
    actionBody: parts._scActionBodyHtml,
    actionSummary: parts._scActionSummaryHtml,
    triggerBody: parts._scTriggerBodyHtml,
    stepsHtml: parts._scStepsHtml,
    infoPanel: parts._scInfoPanelHtml,
  };

  if (typeof document !== 'undefined' && !window.__scExpandedBound) {
    window.__scExpandedBound = true;
    document.addEventListener('focusin', (event) => {
      const el = event.target;
      if (el && el.closest && el.closest('#shortcutsRoot') && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
        parts._scLastVariableInput = el;
      }
    }, true);
  }

  Object.assign(parts, {
    async loadShortcuts() {
      try { await this._scLoadFolders(); } catch (_) { /* 文件夹可选 */ }
      return parts._scBaseLoadShortcuts ? parts._scBaseLoadShortcuts.call(this) : undefined;
    },

    /* ================= 模板中心 ================= */

    _scTemplateId(template) {
      return String(template?.id || template?.kind || '');
    },

    _scTemplateKind(template) {
      return String(template?.kind || template?.id || '');
    },

    _scTemplateCategoryLabel(category) {
      return t(CATEGORY_LABELS[category] || category || '自动化');
    },

    _scSetTemplateCategory(category) {
      const state = this._scState();
      state.templateCategory = category || 'all';
      const host = document.getElementById('scGridHost');
      const data = state.data || { shortcuts: [], templates: [] };
      if (host) {
        host.classList.add('sc-no-entry-anim');
        setHTML(host, this._scContentHtml(data, Array.isArray(data.shortcuts) ? data.shortcuts : []));
        window.FluentIcons?.mount?.(host);
      } else {
        this._renderShortcuts();
      }
    },

    _scTemplateTileHtml(template) {
      const ready = template.ready !== undefined ? template.ready : !!(template.group && template.group.members && template.group.members.length);
      const id = esc(this._scTemplateId(template));
      const kind = esc(this._scTemplateKind(template));
      const fakeItem = { id: kind, name: template.name, icon: template.icon || 'sparkle-20-regular' };
      const prereq = Array.isArray(template.prerequisites) ? template.prerequisites : [];
      const steps = template.preview && Array.isArray(template.preview.steps) ? template.preview.steps : [];
      const members = template.group && Array.isArray(template.group.members) ? template.group.members : [];
      return `
        <article class="sc-tile sc-tile--template${ready ? '' : ' is-missing'}" data-sc-template-id="${id}" data-sc-template-category="${esc(template.category || 'automation')}">
          <div class="sc-tile__main">
            <span class="sc-tile__top">
              <span class="sc-tile__icon">${this._scTileIconHtml(fakeItem)}</span>
              <span class="sc-tile__chip sc-template-category">${esc(this._scTemplateCategoryLabel(template.category))}</span>
              <span class="sc-tile__badge">${ready ? esc(t('就绪')) : esc(t('前置条件未满足'))}</span>
            </span>
            <span class="sc-tile__name">${esc(t(template.name))}</span>
            <span class="sc-tile__desc">${esc(t(template.desc || ''))}</span>
            <span class="sc-tile__chips">
              ${prereq.length ? prereq.slice(0, 4).map(p => `<span class="sc-tile__chip sc-prereq-chip">${esc(t('需要'))}: ${esc(t(p))}</span>`).join('') : ''}
              ${members.slice(0, 3).map(m => `<span class="sc-tile__chip">${esc(typeof m === 'string' ? m : (m.name || m.model_id || ''))}</span>`).join('')}
              ${steps.length ? `<span class="sc-tile__chip">${esc(t('预览步骤'))}: ${steps.length}</span>` : ''}
            </span>
            ${!ready ? `<span class="sc-tile__desc">${esc(this._rgTemplateNeedText(template))}</span>` : ''}
          </div>
          <div class="sc-template-actions">
            <button type="button" class="sc-template-btn sc-template-btn--ghost" onclick="app._scOpenTemplatePreview('${id}')">${esc(t('查看预览'))}</button>
            <button type="button" class="sc-template-btn" onclick="app.addShortcutFromTemplate('${kind}')" ${ready ? '' : 'disabled'}>${esc(t('添加'))}</button>
            <button type="button" class="sc-template-btn sc-template-btn--ghost" onclick="app._scCustomizeTemplate('${id}')" ${ready ? '' : 'disabled'}>${esc(t('编辑后添加'))}</button>
          </div>
        </article>`;
    },

    _scTemplateById(id) {
      const list = this._scState().data?.templates || [];
      return list.find(tp => String(tp.id) === String(id) || String(tp.kind) === String(id)) || null;
    },

    _scOpenTemplatePreview(id) {
      const tpl = this._scTemplateById(id);
      if (!tpl) return this.showToast(t('模板不可用'), 'error');
      const prereq = Array.isArray(tpl.prerequisites) ? tpl.prerequisites : [];
      const steps = tpl.preview?.steps || [];
      const triggers = tpl.preview?.triggers || [];
      const dialog = Dialog.showModal({
        title: `<span>${esc(`${t('模板预览')}：${t(tpl.name)}`)}</span>`,
        width: 'min(720px, 96vw)',
        content: `<div class="sc-template-preview">
          <div class="sc-template-preview__meta">
            <span class="sc-tile__chip">${esc(this._scTemplateCategoryLabel(tpl.category))}</span>
            <span class="sc-tile__chip">${tpl.ready ? esc(t('就绪')) : esc(t('前置条件未满足'))}</span>
          </div>
          <p class="sc-template-preview__desc">${esc(t(tpl.desc || ''))}</p>
          ${prereq.length ? `<div class="rg-editor__label">${esc(t('前置条件'))}</div><div class="sc-template-preview__chips">${prereq.map(p => `<span class="sc-tile__chip">${esc(t(p))}</span>`).join('')}</div>` : ''}
          <div class="rg-editor__label">${esc(t('预览步骤'))}</div>
          <ol class="sc-template-preview__steps">
            ${triggers.map(tr => `<li>${esc(t('触发器'))}: ${esc(this._scTriggerName(tr))}</li>`).join('')}
            ${steps.map(st => `<li>${esc(this._scActionName(st.type))}${st.label ? ` · ${esc(st.label)}` : ''}</li>`).join('')}
          </ol>
          <div class="rg-editor__actions">
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="this.closest('blora-dialog')?.close?.()">${esc(t('关闭'))}</button>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scCustomizeTemplate('${esc(this._scTemplateId(tpl))}')" ${tpl.ready ? '' : 'disabled'}>${esc(t('编辑后添加'))}</button>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.addShortcutFromTemplate('${esc(this._scTemplateKind(tpl))}')" ${tpl.ready ? '' : 'disabled'}>${esc(t('添加'))}</button>
          </div>
        </div>`,
      });
      return dialog;
    },

    _scCustomizeTemplate(id) {
      const tpl = this._scTemplateById(id);
      if (!tpl) return this.showToast(t('模板不可用'), 'error');
      if (!tpl.ready) return this.showToast(this._rgTemplateNeedText(tpl) || t('前置条件未满足'), 'error');
      const draft = {
        name: tpl.name || '',
        description: tpl.desc || '',
        icon: tpl.icon || 'sparkle-20-regular',
        enabled: true,
        config: clone(tpl.config || { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } }),
        triggers: (clone(tpl.triggers) || []).map((tr, i) => ({ ...tr, id: tr.id || `${tr.type}-${Date.now().toString(36)}-${i}` })),
      };
      this.openShortcutEditor(draft, { isNew: true });
    },

    _scContentHtml(data, items) {
      const state = this._scState();
      const view = state.view || 'all';
      if (view === 'center') {
        const query = String(state.search || '').trim().toLowerCase();
        const category = state.templateCategory || 'all';
        const categories = data.template_categories || [
          { id: 'model-routing', label: '模型路由' }, { id: 'automation', label: '自动化' },
          { id: 'integration', label: '集成' }, { id: 'operations', label: '运维' },
        ];
        const templates = (data.templates || []).filter(tp => {
          if (category !== 'all' && tp.category !== category) return false;
          if (!query) return true;
          return `${tp.name || ''} ${tp.desc || ''} ${tp.kind || ''} ${tp.id || ''} ${tp.category || ''}`.toLowerCase().includes(query);
        });
        const head = `
          <div class="sc-center-head sc-template-center">
            <div>
              <h2>${t('模板中心')}</h2>
              <p>${esc(t('从模板快速开始，或让 Blora Agent 根据你的需求生成草稿。'))}</p>
            </div>
            <button type="button" class="sc-pill-btn sc-pill-btn--accent" onclick="app.openShortcutGenerateDialog()">
              <span data-fluent-icon="sparkle-20-regular" data-fluent-size="18" aria-hidden="true"></span>
              <span>${t('由 Blora Agent 生成')}</span>
            </button>
          </div>
          <div class="sc-template-categories" role="tablist" aria-label="${esc(t('模板分类'))}">
            <button type="button" class="sc-cat${category === 'all' ? ' is-active' : ''}" onclick="app._scSetTemplateCategory('all')">${esc(t('全部模板'))}</button>
            ${categories.map(c => `<button type="button" class="sc-cat${category === c.id ? ' is-active' : ''}" onclick="app._scSetTemplateCategory('${esc(c.id)}')">${esc(t(c.label))}</button>`).join('')}
          </div>`;
        if (!templates.length) {
          return `${head}<div class="sc-empty"><div class="sc-empty__art">${(parts._SC_ICONS && parts._SC_ICONS.layers) || ''}</div><p class="sc-empty__title">${esc(t('暂无模板'))}</p></div>`;
        }
        return `${head}<div class="sc-grid sc-grid--templates">${templates.map(tp => this._scTemplateTileHtml(tp)).join('')}</div>`;
      }
      let filtered = Array.isArray(items) ? items.slice() : [];
      if (state.scFolderId) filtered = filtered.filter(item => String(item.folder_id || '') === String(state.scFolderId));
      if (state.scTag) filtered = filtered.filter(item => Array.isArray(item.tags) && item.tags.includes(state.scTag));
      if (state.scFavoriteOnly) filtered = filtered.filter(item => item.favorite === true);
      const content = base.contentHtml ? base.contentHtml.call(this, data, filtered) : '';
      return `${this._scOrgBarHtml()}<div class="sc-org-content">${content}</div>`;
    },

    _scOrgBarHtml() {
      const state = this._scState();
      const folders = state._scFolders || [];
      const selected = state.selected?.size || 0;
      return `<div class="sc-org-bar" data-liquid-panel>
        <select class="sc-org-select" aria-label="${esc(t('文件夹'))}" onchange="app._scSetFolderFilter(this.value)">
          <option value="">${esc(t('文件夹'))}</option>
          ${folders.map(f => `<option value="${esc(f.id)}"${String(state.scFolderId || '') === String(f.id) ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}
        </select>
        <button type="button" class="sc-org-btn${state.scFavoriteOnly ? ' is-active' : ''}" onclick="app._scToggleFavoriteFilter()">${esc(t('收藏'))}</button>
        <button type="button" class="sc-org-btn" onclick="app._scOpenFolderManager()">${esc(t('文件夹'))}</button>
        <button type="button" class="sc-org-btn" onclick="app._scOpenTagDialog()">${esc(t('标签'))}</button>
        <button type="button" class="sc-org-btn" onclick="app._scOpenBulkDialog()" ${selected ? '' : 'disabled'}>${esc(t('批量操作'))}${selected ? ` (${selected})` : ''}</button>
        <button type="button" class="sc-org-btn" onclick="app._scOpenImportDialog()">${esc(t('导入快捷指令'))}</button>
      </div>`;
    },

    async _scLoadFolders() {
      try {
        const data = await this._scApi('/api/user/shortcuts/folders');
        this._scState()._scFolders = Array.isArray(data.folders) ? data.folders : [];
      } catch (_) {
        this._scState()._scFolders = [];
      }
      return this._scState()._scFolders;
    },

    _scSetFolderFilter(value) {
      this._scState().scFolderId = String(value || '');
      this._scApplyFilterNow();
    },

    _scToggleFavoriteFilter() {
      const state = this._scState();
      state.scFavoriteOnly = !state.scFavoriteOnly;
      this._scApplyFilterNow();
    },

    async _scOpenFolderManager() {
      await this._scLoadFolders();
      const dialog = Dialog.showModal({
        title: `<span>${esc(t('文件夹'))}</span>`,
        width: 'min(640px, 96vw)',
        content: `<div id="scFolderManager" class="sc-org-dialog"></div>`,
      });
      this._scFolderDialog = dialog;
      this._scRenderFolderManager();
      dialog.promise.finally(() => { if (this._scFolderDialog === dialog) this._scFolderDialog = null; });
    },

    _scRenderFolderManager() {
      const host = this._scFolderDialog?.element?.querySelector('#scFolderManager');
      if (!host) return;
      const state = this._scState();
      const folders = state._scFolders || [];
      setHTML(host, `
        <div class="sc-org-dialog__create">
          <input id="scNewFolderName" class="rg-editor__input" type="text" placeholder="${esc(t('新建文件夹'))}" maxlength="200">
          <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app._scCreateFolder()">${esc(t('新建文件夹'))}</button>
        </div>
        <div class="sc-org-dialog__list">
          ${folders.length ? folders.map(f => `<div class="sc-org-dialog__row">
            <span>${esc(f.name)}</span>
            <span class="sc-inline-actions">
              <button type="button" class="sc-mini-btn" onclick="app._scMoveSelectedToFolder('${esc(f.id)}')">${esc(t('移动到文件夹'))}</button>
              <button type="button" class="sc-mini-btn is-danger" onclick="app._scDeleteFolder('${esc(f.id)}')">${esc(t('删除'))}</button>
            </span>
          </div>`).join('') : `<div class="rg-editor__section-hint">${esc(t('无文件夹'))}</div>`}
        </div>
        <div class="sc-inline-actions">
          <button type="button" class="sc-mini-btn" onclick="app._scMoveSelectedToFolder('')">${esc(t('移动到文件夹'))} · ${esc(t('无文件夹'))}</button>
        </div>`);
    },

    async _scCreateFolder() {
      const input = this._scFolderDialog?.element?.querySelector('#scNewFolderName');
      const name = String(input?.value || '').trim();
      if (!name) return;
      try {
        await this._scApi('/api/user/shortcuts/folders', { method: 'POST', body: { name } });
        if (input) input.value = '';
        await this._scLoadFolders();
        this._scRenderFolderManager();
        this._scApplyFilterNow();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scDeleteFolder(folderId) {
      try {
        await this._scApi(`/api/user/shortcuts/folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
        await this._scLoadFolders();
        this._scRenderFolderManager();
        this._scApplyFilterNow();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scMoveSelectedToFolder(folderId) {
      const ids = Array.from(this._scState().selected || []);
      if (!ids.length) return this.showToast(t('请选择快捷指令'), 'info');
      await this._scBulkAction('move', { folder_id: folderId || null });
    },

    async _scBulkAction(action, extra = {}) {
      const ids = Array.from(this._scState().selected || []);
      if (!ids.length) return this.showToast(t('请选择快捷指令'), 'info');
      try {
        const result = await this._scApi('/api/user/shortcuts/bulk', { method: 'POST', body: { action, ids, ...extra } });
        this.showToast(`${t('已保存')} ${result.updated ?? ids.length}`, 'success');
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    _scOpenBulkDialog() {
      const ids = Array.from(this._scState().selected || []);
      if (!ids.length) return this.showToast(t('请选择快捷指令'), 'info');
      Dialog.showModal({
        title: `<span>${esc(t('批量操作'))}</span>`,
        width: 'min(520px, 96vw)',
        content: `<div class="sc-org-dialog">
          <div class="rg-editor__label">${esc(t('已选择'))} ${ids.length}</div>
          <div class="sc-inline-actions">
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app._scBulkAction('enable')">${esc(t('批量启用'))}</button>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scBulkAction('disable')">${esc(t('批量停用'))}</button>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app._scBulkAction('tag', { tags: ['${esc(t('标签'))}'] })">${esc(t('批量打标签'))}</button>
            <button type="button" class="blora-button" data-variant="danger" data-size="sm" onclick="app._scBulkAction('delete')">${esc(t('删除'))}</button>
          </div>
        </div>`,
      });
    },

    _scOpenTagDialog() {
      const ids = Array.from(this._scState().selected || []);
      Dialog.showModal({
        title: `<span>${esc(t('标签'))}</span>`,
        width: 'min(520px, 96vw)',
        content: `<div class="sc-org-dialog">
          <input id="scBulkTagInput" class="rg-editor__input" type="text" placeholder="${esc(t('添加标签'))}">
          <div class="sc-inline-actions">
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app._scApplyBulkTag()" ${ids.length ? '' : 'disabled'}>${esc(t('添加标签'))}</button>
          </div>
        </div>`,
      });
    },

    async _scApplyBulkTag() {
      const dialog = document.querySelector('blora-dialog[open]');
      const input = dialog?.querySelector('#scBulkTagInput');
      const tags = splitList(input?.value || '');
      if (!tags.length) return;
      await this._scBulkAction('tag', { tags });
      dialog?.close?.();
    },

    _scOpenImportDialog() {
      const dialog = Dialog.showModal({
        title: `<span>${esc(t('导入快捷指令'))}</span>`,
        width: 'min(640px, 96vw)',
        content: `<div class="sc-org-dialog">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('导入 JSON'))}</span>
            <textarea id="scImportJson" class="rg-editor__input" rows="10" placeholder='{"schema_version":1,"shortcut":{...}}'></textarea></label>
          <div class="sc-inline-actions">
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app._scSubmitImport(this)">${esc(t('导入快捷指令'))}</button>
          </div>
        </div>`,
      });
      this._scImportDialog = dialog;
      return dialog;
    },

    async _scSubmitImport(btn) {
      const dialog = btn?.closest?.('blora-dialog') || this._scImportDialog;
      const text = String(dialog?.querySelector?.('#scImportJson')?.value || '').trim();
      const parsed = parseJsonOrNull(text);
      if (!parsed || typeof parsed !== 'object') return this.showToast(t('JSON 格式错误'), 'error');
      try {
        const result = await this._scApi('/api/user/shortcuts/import', { method: 'POST', body: parsed });
        this.showToast(`${t('已创建快捷指令')}：${result.shortcut?.name || ''}`, 'success');
        dialog?.close?.();
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('导入失败'), 'error');
      }
    },

    async exportShortcut(id) {
      try {
        const data = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}/export`);
        const text = JSON.stringify(data, null, 2);
        try {
          if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
        } catch (_) { /* ignore */ }
        const blob = new Blob([text], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${id}-shortcut.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        this.showToast(t('导出快捷指令'), 'success');
      } catch (error) {
        this.showToast(error.message || t('导出失败'), 'error');
      }
    },

    async duplicateShortcut(id) {
      try {
        const result = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: {} });
        this.showToast(`${t('已创建快捷指令')}：${result.shortcut?.name || ''}`, 'success');
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('复制失败'), 'error');
      }
    },

    async shareShortcut(id) {
      const text = `virtual/${id}`;
      try {
        if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
        this.showToast(`${t('分享')}：${text}`, 'success');
      } catch (_) {
        this.showToast(text, 'info');
      }
    },

    async toggleShortcutFavorite(id) {
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(id));
      if (!item) return;
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}/meta`, { method: 'PATCH', body: { favorite: !item.favorite } });
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scOpenVersionHistory(id) {
      if (!id) return this.showToast(t('请先保存快捷指令'), 'info');
      try {
        const data = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}/versions`);
        const versions = Array.isArray(data.versions) ? data.versions : [];
        Dialog.showModal({
          title: `<span>${esc(t('版本历史'))}</span>`,
          width: 'min(640px, 96vw)',
          content: `<div class="sc-org-dialog">
            ${versions.length ? versions.map(v => `<div class="sc-org-dialog__row">
              <span>${esc(t('版本'))} #${esc(v.version)} · ${esc(v.created_at || '')}</span>
              <button type="button" class="sc-mini-btn" onclick="app._scRestoreVersion('${esc(id)}', ${Number(v.version)})">${esc(t('恢复此版本'))}</button>
            </div>`).join('') : `<div class="rg-editor__section-hint">${esc(t('没有版本记录'))}</div>`}
          </div>`,
        });
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scRestoreVersion(id, version) {
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/restore`, { method: 'POST', body: {} });
        this.showToast(t('恢复'), 'success');
        await this.loadShortcuts();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scOpenSecretManager() {
      const editor = this._scEditorState();
      if (!editor?.id) return this.showToast(t('请先保存快捷指令'), 'info');
      try {
        const data = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}/secrets`);
        const secrets = Array.isArray(data.secrets) ? data.secrets : [];
        Dialog.showModal({
          title: `<span>${esc(t('密钥管理'))}</span>`,
          width: 'min(560px, 96vw)',
          content: `<div class="sc-org-dialog">
            <div class="sc-org-dialog__list">
              ${secrets.length ? secrets.map(s => `<div class="sc-org-dialog__row"><span>${esc(s.name)}</span><button type="button" class="sc-mini-btn is-danger" onclick="app._scDeleteSecret('${esc(s.name)}')">${esc(t('删除密钥'))}</button></div>`).join('') : `<div class="rg-editor__section-hint">${esc(t('没有密钥'))}</div>`}
            </div>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('密钥名'))}</span><input id="scSecretName" class="rg-editor__input" type="text"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('密钥值'))}</span><input id="scSecretValue" class="rg-editor__input" type="password"></label>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app._scSaveSecret()">${esc(t('添加密钥'))}</button>
          </div>`,
        });
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scSaveSecret() {
      const editor = this._scEditorState();
      const dialog = document.querySelector('blora-dialog[open]');
      const name = String(dialog?.querySelector?.('#scSecretName')?.value || '').trim();
      const value = String(dialog?.querySelector?.('#scSecretValue')?.value || '');
      if (!editor?.id || !name) return;
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}/secrets`, { method: 'POST', body: { name, value } });
        this.showToast(t('已保存密钥'), 'success');
        dialog?.close?.();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scDeleteSecret(name) {
      const editor = this._scEditorState();
      if (!editor?.id) return;
      try {
        await this._scApi(`/api/user/shortcuts/${encodeURIComponent(editor.id)}/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' });
        this.showToast(t('删除密钥'), 'success');
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    /* ================= 变量选择器 ================= */

    _scVariableCandidates() {
      const editor = this._scEditorState();
      const draft = editor?.draft || {};
      const groups = [];
      const push = (title, items) => { if (items.length) groups.push({ title, items }); };
      push(t('系统变量'), [
        { expr: 'input.text', label: 'input.text' },
        { expr: 'input', label: 'input' },
        { expr: 'last', label: 'last' },
        { expr: 'trigger.type', label: 'trigger.type' },
        { expr: 'now', label: 'now' },
        { expr: 'today', label: 'today' },
      ]);
      const inputFields = [];
      for (const tr of draft.triggers || []) {
        if (Array.isArray(tr.config?.input_schema)) {
          for (const f of tr.config.input_schema) if (f?.name) inputFields.push({ expr: `input.${f.name}`, label: `${f.label || f.name}` });
        }
        if (tr.type === 'form' && Array.isArray(tr.config?.fields)) {
          for (const f of tr.config.fields) if (f?.name) inputFields.push({ expr: `input.${f.name}`, label: `${f.label || f.name}` });
        }
      }
      push(t('输入变量'), inputFields);
      const vars = Object.keys(draft.config?.variables || {}).map(k => ({ expr: `vars.${k}`, label: k }));
      push(t('系统变量'), vars);
      const steps = (draft.config?.actions || []).filter(a => a?.id).map(a => ({ expr: `steps.${a.id}.text`, label: `${a.id} · ${this._scActionName(a.type)}` }));
      push(t('步骤输出'), steps);
      const filters = ['trim', 'upper', 'lower', 'truncate:200', 'default:"x"', 'length', 'join:","', 'split:","', 'replace:"a":"b"', 'json', 'number', 'string', 'sum', 'unique', 'sort', 'reverse', 'round:2', 'base64', 'urlencode'];
      push(t('过滤器'), filters.map(f => ({ expr: `input.text | ${f}`, label: `| ${f}` })));
      return groups;
    },

    _scVariablePickerHtml(query = '') {
      const q = String(query || '').trim().toLowerCase();
      const groups = this._scVariableCandidates().map(g => ({
        title: g.title,
        items: g.items.filter(item => !q || `${item.expr} ${item.label}`.toLowerCase().includes(q)),
      })).filter(g => g.items.length);
      if (!groups.length) return `<div class="rg-editor__section-hint">${esc(t('没有匹配的变量'))}</div>`;
      return groups.map(g => `<div class="sc-var-group"><div class="rg-editor__label">${esc(g.title)}</div>
        <div class="sc-var-list">${g.items.map(item => `<button type="button" class="sc-var-item" onclick="app._scInsertVariable('${esc(item.expr)}')"><code>${esc(item.expr)}</code><span>${esc(item.label)}</span></button>`).join('')}</div>
      </div>`).join('');
    },

    _scOpenVariablePicker() {
      const dialog = Dialog.showModal({
        title: `<span>${esc(t('变量选择器'))}</span>`,
        width: 'min(640px, 96vw)',
        content: `<div class="sc-var-picker">
          <label class="sc-search sc-search--panel"><input id="scVarSearch" type="search" placeholder="${esc(t('选择变量'))}" oninput="app._scFilterVariablePicker(this.value)"></label>
          <div id="scVarList" class="sc-var-scroll">${this._scVariablePickerHtml('')}</div>
        </div>`,
      });
      this._scVarDialog = dialog;
      dialog.promise.finally(() => { if (this._scVarDialog === dialog) this._scVarDialog = null; });
      return dialog;
    },

    _scFilterVariablePicker(value) {
      const host = this._scVarDialog?.element?.querySelector('#scVarList');
      if (host) setHTML(host, this._scVariablePickerHtml(value));
    },

    _scInsertVariable(expr) {
      const target = this._scLastVariableInput;
      const token = `{{${expr}}}`;
      if (target && target.isConnected && /^(INPUT|TEXTAREA)$/.test(target.tagName)) {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? target.value.length;
        target.value = `${target.value.slice(0, start)}${token}${target.value.slice(end)}`;
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        target.focus?.();
      } else {
        try { navigator.clipboard?.writeText(token); } catch (_) { /* ignore */ }
      }
      this.showToast(t('已插入变量'), 'success');
      this._scVarDialog?.close?.();
    },

    /* ================= 操作库（按注册表分组） ================= */

    _scLibraryItemsForCategory(category) {
      const state = this._scState();
      const actionTypes = state.data?.action_types || [];
      const triggerTypes = state.data?.trigger_types || [];
      const groups = LIBRARY_CATEGORY_GROUPS[category] || LIBRARY_CATEGORY_GROUPS.all;
      const out = [];
      for (const groupId of groups) {
        const items = [];
        if (groupId === 'trigger') {
          for (const meta of triggerTypes) {
            const visual = this._scTriggerVisual(meta.value);
            items.push({ kind: 'trigger', value: meta.value, label: meta.label || this._scTriggerName(meta.value), description: meta.description || '', color: visual.color, icon: visual.icon });
          }
        } else {
          for (const meta of actionTypes) {
            if (meta.group !== groupId) continue;
            const visual = this._scActionVisual(meta.value);
            items.push({ kind: 'action', value: meta.value, label: meta.label || this._scActionName(meta.value), description: meta.description || '', color: visual.color, icon: visual.icon });
          }
        }
        if (items.length) out.push({ title: GROUP_LABELS[groupId] || groupId, items });
      }
      if (category === 'all') {
        const recent = [];
        try { recent.push(...JSON.parse(localStorage.getItem('cr_shortcut_recent_actions') || '[]')); } catch (_) { /* ignore */ }
        const recentItems = recent.map(type => actionTypes.find(a => a.value === type)).filter(Boolean).slice(0, 6).map(meta => {
          const visual = this._scActionVisual(meta.value);
          return { kind: 'action', value: meta.value, label: meta.label || meta.value, description: meta.description || '', color: visual.color, icon: visual.icon };
        });
        if (recentItems.length) out.unshift({ title: '最近使用', items: recentItems });
      }
      return out;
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
        if (this._scLibCatCache.size > 24) this._scLibCatCache.clear();
        this._scLibCatCache.set(key, groups);
      }
      return groups;
    },

    _scAddAction(type) {
      const editor = this._scEditorState();
      if (!editor) return;
      this._scPushHistory();
      const action = newNestedAction(type);
      editor.draft.config.actions.push(action);
      const newIndex = editor.draft.config.actions.length - 1;
      editor.expandedAction = newIndex;
      editor.expandedTrigger = null;
      try {
        const recent = JSON.parse(localStorage.getItem('cr_shortcut_recent_actions') || '[]').filter(x => x !== type);
        recent.unshift(type);
        localStorage.setItem('cr_shortcut_recent_actions', JSON.stringify(recent.slice(0, 10)));
      } catch (_) { /* ignore */ }
      this._scLibCatCache = null;
      if (typeof isMobileEditor === 'function' && isMobileEditor()) editor.panelMobileOpen = false;
      this._scRefreshCanvas({ justAdded: newIndex, scrollToAdded: true });
      this._scMarkDirty();
    },

    _scAddTrigger(type) {
      const editor = this._scEditorState();
      if (!editor) return;
      if (type === 'virtual_model' && editor.draft.triggers.some(tr => tr.type === 'virtual_model')) {
        this.showToast(t('同一条快捷指令只能有一个虚拟模型触发器'), 'info');
        return;
      }
      this._scPushHistory();
      editor.draft.triggers.push({ id: uid(type), type, enabled: true, config: defaultTriggerConfig(type) });
      editor.expandedTrigger = editor.draft.triggers.length - 1;
      editor.expandedAction = null;
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    /* ================= 可视化分支 / 循环编辑 ================= */

    _scSchemaFormHtml(action, index) {
      const meta = (this._scState().data?.action_types || []).find(a => a.value === action.type);
      const schema = meta?.config_schema;
      const cfg = action.config || {};
      if (!schema || !schema.properties) {
        return `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('配置（JSON）'))}</span>
          <textarea class="rg-editor__input" rows="4" onchange="app._scSetActionJson(${index}, this.value)">${esc(JSON.stringify(cfg, null, 2))}</textarea></label>`;
      }
      const fields = Object.entries(schema.properties).map(([key, prop]) => {
        const label = t(prop.title || key);
        const value = cfg[key];
        const required = Array.isArray(schema.required) && schema.required.includes(key);
        if (prop.enum) {
          return `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}${required ? ' *' : ''}</span>
            <select class="rg-editor__select" onchange="app._scSetActionField(${index}, '${esc(key)}', this.value)">
              ${prop.enum.map(v => `<option value="${esc(v)}"${String(value ?? prop.default ?? '') === String(v) ? ' selected' : ''}>${esc(v)}</option>`).join('')}
            </select></label>`;
        }
        if (prop.type === 'boolean') {
          return `<label class="rg-editor__field sc-toggle-field"><input type="checkbox" ${value === true || (value === undefined && prop.default === true) ? 'checked' : ''} onchange="app._scSetActionField(${index}, '${esc(key)}', this.checked)"><span>${esc(label)}</span></label>`;
        }
        if (prop.type === 'number') {
          return `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}</span>
            <input class="rg-editor__input" type="number" value="${esc(value ?? prop.default ?? '')}" onchange="app._scSetActionField(${index}, '${esc(key)}', this.value === '' ? undefined : Number(this.value))"></label>`;
        }
        if (prop.type === 'object' || prop.type === 'array') {
          const text = value === undefined ? (prop.default !== undefined ? JSON.stringify(prop.default, null, 2) : (prop.type === 'array' ? '[]' : '{}')) : JSON.stringify(value, null, 2);
          return `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}</span>
            <textarea class="rg-editor__input" rows="3" onchange="app._scSetActionJsonField(${index}, '${esc(key)}', this.value)">${esc(text)}</textarea></label>`;
        }
        const multiline = ['prompt', 'system', 'template', 'body', 'text', 'message', 'expression', 'content'].includes(key) || String(value ?? '').length > 80;
        return `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}${required ? ' *' : ''}</span>
          ${multiline
            ? `<textarea class="rg-editor__input" rows="3" onchange="app._scSetActionField(${index}, '${esc(key)}', this.value)">${esc(value ?? prop.default ?? '')}</textarea>`
            : `<input class="rg-editor__input" type="text" value="${esc(value ?? prop.default ?? '')}" onchange="app._scSetActionField(${index}, '${esc(key)}', this.value)">`}</label>`;
      }).join('');
      return `<div class="sc-schema-form">${fields}</div>`;
    },

    _scSetActionJsonField(index, field, text) {
      const parsed = parseJsonOrNull(text);
      if (parsed === undefined) return this.showToast(t('JSON 格式错误'), 'error');
      this._scSetActionField(index, field, parsed);
    },

    _scNestedListHtml(actions, path, title) {
      const list = Array.isArray(actions) ? actions : [];
      const addButtons = ['format_text', 'set_variable', 'notify', 'generate', 'http', 'json_extract', 'if', 'loop', 'call_shortcut', 'respond'];
      return `<div class="sc-nested-list" data-sc-nested-path="${esc(path)}">
        <div class="sc-nested-list__head"><span class="rg-editor__label">${esc(t(title || '嵌套动作'))}</span></div>
        ${list.length ? list.map((act, i) => `
          <div class="sc-nested-card" data-sc-nested-index="${i}">
            <div class="sc-nested-card__head">
              <span class="sc-action-title">${esc(this._scActionName(act.type))}</span>
              <span class="sc-nested-card__id">${esc(act.id || '')}</span>
              <span class="sc-inline-actions">
                <button type="button" class="sc-mini-btn" onclick="app._scMoveNestedAction('${esc(path)}', ${i}, -1)" ${i === 0 ? 'disabled' : ''}>${esc(t('上移'))}</button>
                <button type="button" class="sc-mini-btn" onclick="app._scMoveNestedAction('${esc(path)}', ${i}, 1)" ${i === list.length - 1 ? 'disabled' : ''}>${esc(t('下移'))}</button>
                <button type="button" class="sc-mini-btn is-danger" onclick="app._scRemoveNestedAction('${esc(path)}', ${i})">${esc(t('删除'))}</button>
              </span>
            </div>
            <div class="sc-nested-card__body">${this._scNestedActionBodyHtml(act, `${path}.${i}`, 0)}</div>
          </div>`).join('') : `<div class="rg-editor__section-hint">${esc(t('添加动作'))}</div>`}
        <div class="sc-nested-list__add">
          ${addButtons.map(type => `<button type="button" class="sc-mini-btn" onclick="app._scAddNestedAction('${esc(path)}', '${esc(type)}')">+ ${esc(this._scActionName(type))}</button>`).join('')}
        </div>
      </div>`;
    },

    _scNestedActionBodyHtml(action, path, depth) {
      const cfg = action.config || {};
      const field = (key, label, type = 'text') => `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}</span>
        <input class="rg-editor__input" type="${type}" value="${esc(cfg[key] ?? '')}" onchange="app._scSetNestedField('${esc(path)}', '${esc(key)}', this.value)"></label>`;
      const area = (key, label) => `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}</span>
        <textarea class="rg-editor__input" rows="2" onchange="app._scSetNestedField('${esc(path)}', '${esc(key)}', this.value)">${esc(cfg[key] ?? '')}</textarea></label>`;
      switch (action.type) {
        case 'format_text':
          return area('template', t('文本模板'));
        case 'set_variable':
          return `<div class="rg-editor__row">${field('name', t('变量名'))}${field('value', t('值'))}</div>`;
        case 'notify':
          return `<div class="rg-editor__row">${field('title', t('标题'))}${field('channel', t('渠道'))}</div>${area('body', t('内容'))}`;
        case 'generate':
          return `${field('model_id', t('生成模型'))}${area('prompt', t('提示词'))}`;
        case 'http':
          return `<div class="rg-editor__row">${field('method', t('方法'))}${field('url', t('URL'))}</div>`;
        case 'json_extract':
          return `<div class="rg-editor__row">${field('source', t('数据源'))}${field('path', t('路径'))}</div>`;
        case 'respond':
          return `<div class="rg-editor__row">${field('status', t('状态码'), 'number')}${field('format', t('格式'))}</div>${area('body', t('响应内容'))}`;
        case 'if':
          return `${this._scNestedListHtml(cfg.then || [], `${path}.config.then`, 'then')}${this._scNestedListHtml(cfg.else || [], `${path}.config.else`, 'else')}`;
        case 'switch':
          return `${this._scNestedListHtml(cfg.default || [], `${path}.config.default`, t('默认分支'))}`;
        case 'loop':
          return `${field('items', t('数组来源'))}${this._scNestedListHtml(cfg.actions || [], `${path}.config.actions`, t('循环体'))}`;
        case 'parallel':
          return (cfg.branches || []).map((br, bi) => `<div class="sc-nested-branch"><div class="rg-editor__label">${esc(t('并行分支'))} ${bi + 1}</div>${this._scNestedListHtml(br.actions || [], `${path}.config.branches.${bi}.actions`, t('分支动作'))}</div>`).join('');
        case 'retry':
          return `${this._scNestedListHtml(cfg.actions || [], `${path}.config.actions`, t('重试动作'))}`;
        case 'try_catch':
          return `${this._scNestedListHtml(cfg.actions || [], `${path}.config.actions`, t('尝试动作'))}${this._scNestedListHtml(cfg.catch || [], `${path}.config.catch`, t('捕获动作'))}`;
        default: {
          if (depth > 2) return `<pre class="sc-preview__pre sc-preview__pre--sm">${esc(JSON.stringify(cfg, null, 2))}</pre>`;
          const keys = Object.keys(cfg).filter(k => typeof cfg[k] === 'string' || typeof cfg[k] === 'number');
          return keys.slice(0, 4).map(k => field(k, k)).join('') || `<div class="rg-editor__section-hint">${esc(t('配置（JSON）'))}</div>`;
        }
      }
    },

    _scNestedTarget(path) {
      const editor = this._scEditorState();
      if (!editor) return null;
      return getByPath(editor.draft, path);
    },

    _scAddNestedAction(path, type) {
      const editor = this._scEditorState();
      if (!editor) return;
      const list = this._scNestedTarget(path);
      if (!Array.isArray(list)) return;
      this._scPushHistory();
      list.push(newNestedAction(type));
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scRemoveNestedAction(path, index) {
      const editor = this._scEditorState();
      if (!editor) return;
      const list = this._scNestedTarget(path);
      if (!Array.isArray(list)) return;
      this._scPushHistory();
      list.splice(index, 1);
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scMoveNestedAction(path, index, delta) {
      const editor = this._scEditorState();
      if (!editor) return;
      const list = this._scNestedTarget(path);
      if (!Array.isArray(list)) return;
      const next = index + delta;
      if (next < 0 || next >= list.length) return;
      this._scPushHistory();
      const [item] = list.splice(index, 1);
      list.splice(next, 0, item);
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetNestedField(path, field, value) {
      const editor = this._scEditorState();
      if (!editor) return;
      const target = this._scNestedTarget(path);
      if (!target) return;
      if (!target.config || typeof target.config !== 'object') target.config = {};
      if (JSON.stringify(target.config[field]) === JSON.stringify(value)) return;
      this._scPushHistory();
      target.config[field] = value;
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetNestedJson(path, text) {
      const editor = this._scEditorState();
      if (!editor) return;
      const parsed = parseJsonOrNull(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return this.showToast(t('JSON 格式错误'), 'error');
      const target = this._scNestedTarget(path);
      if (!target) return;
      this._scPushHistory();
      target.config = parsed;
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scConditionEditorHtml(action, index) {
      const cond = action.config?.condition || { value: '', op: 'exists', compare: '' };
      const mode = Array.isArray(cond.all) ? 'all' : (Array.isArray(cond.any) ? 'any' : 'single');
      if (mode === 'single') {
        const ops = [['equals', '等于'], ['not_equals', '不等于'], ['contains', '包含'], ['not_contains', '不包含'], ['gt', '大于'], ['gte', '大于等于'], ['lt', '小于'], ['lte', '小于等于'], ['exists', '存在'], ['empty', '为空']];
        return `<div class="sc-condition-editor">
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('条件值'))}</span><input class="rg-editor__input" type="text" value="${esc(cond.value || '')}" onchange="app._scSetActionIfField(${index}, 'cond', 'value', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('运算符'))}</span><select class="rg-editor__select" onchange="app._scSetActionIfField(${index}, 'cond', 'op', this.value)">${ops.map(([v, l]) => `<option value="${v}"${cond.op === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}</select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('比较值'))}</span><input class="rg-editor__input" type="text" value="${esc(cond.compare || '')}" onchange="app._scSetActionIfField(${index}, 'cond', 'compare', this.value)"></label>
          </div>
          <div class="sc-inline-actions">
            <button type="button" class="sc-mini-btn" onclick="app._scSetConditionMode(${index}, 'all')">${esc(t('全部满足'))}</button>
            <button type="button" class="sc-mini-btn" onclick="app._scSetConditionMode(${index}, 'any')">${esc(t('任一满足'))}</button>
          </div>
        </div>`;
      }
      const clauses = mode === 'all' ? cond.all : cond.any;
      const ops = [['equals', '等于'], ['not_equals', '不等于'], ['contains', '包含'], ['not_contains', '不包含'], ['gt', '大于'], ['gte', '大于等于'], ['lt', '小于'], ['lte', '小于等于'], ['exists', '存在'], ['empty', '为空']];
      return `<div class="sc-condition-editor">
        <div class="sc-condition-group">
          <span class="rg-editor__label">${esc(t('条件组'))}: ${mode === 'all' ? esc(t('全部满足')) : esc(t('任一满足'))}</span>
          ${clauses.map((cl, i) => `<div class="rg-editor__row">
            <input class="rg-editor__input" type="text" value="${esc(cl.value || '')}" placeholder="${esc(t('值'))}" onchange="app._scSetConditionClauseField(${index}, ${i}, 'value', this.value)">
            <select class="rg-editor__select" onchange="app._scSetConditionClauseField(${index}, ${i}, 'op', this.value)">${ops.map(([v, l]) => `<option value="${v}"${cl.op === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}</select>
            <input class="rg-editor__input" type="text" value="${esc(cl.compare || '')}" placeholder="${esc(t('比较值'))}" onchange="app._scSetConditionClauseField(${index}, ${i}, 'compare', this.value)">
            <button type="button" class="sc-mini-btn is-danger" onclick="app._scRemoveConditionClause(${index}, ${i})">${esc(t('删除'))}</button>
          </div>`).join('')}
          <div class="sc-inline-actions">
            <button type="button" class="sc-mini-btn" onclick="app._scAddConditionClause(${index})">+ ${esc(t('添加条件'))}</button>
            <button type="button" class="sc-mini-btn" onclick="app._scSetConditionMode(${index}, 'single')">${esc(t('条件'))}</button>
          </div>
        </div>
      </div>`;
    },

    _scSetConditionMode(index, mode) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      const cond = action.config.condition || { value: '', op: 'exists', compare: '' };
      this._scPushHistory();
      if (mode === 'single') {
        const first = Array.isArray(cond.all) ? cond.all[0] : (Array.isArray(cond.any) ? cond.any[0] : null);
        action.config.condition = first || { value: '', op: 'exists', compare: '' };
      } else {
        const list = Array.isArray(cond.all) || Array.isArray(cond.any) ? (cond.all || cond.any) : [cond];
        action.config.condition = mode === 'all' ? { all: list } : { any: list };
      }
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scAddConditionClause(index) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      const cond = action.config.condition || {};
      const list = Array.isArray(cond.all) ? cond.all : (Array.isArray(cond.any) ? cond.any : null);
      if (!list) return;
      this._scPushHistory();
      list.push({ value: '', op: 'equals', compare: '' });
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scRemoveConditionClause(index, clauseIndex) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      const cond = action.config.condition || {};
      const list = Array.isArray(cond.all) ? cond.all : (Array.isArray(cond.any) ? cond.any : null);
      if (!list || !list[clauseIndex]) return;
      this._scPushHistory();
      list.splice(clauseIndex, 1);
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetConditionClauseField(index, clauseIndex, field, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      const cond = action.config.condition || {};
      const list = Array.isArray(cond.all) ? cond.all : (Array.isArray(cond.any) ? cond.any : null);
      if (!list || !list[clauseIndex]) return;
      if (JSON.stringify(list[clauseIndex][field]) === JSON.stringify(value)) return;
      this._scPushHistory();
      list[clauseIndex][field] = value;
      this._scMarkDirty();
    },

    _scActionBodyHtml(action, index) {
      const basePath = `config.actions.${index}`;
      switch (action.type) {
        case 'if':
          return `<div class="sc-visual-branch">
            ${this._scConditionEditorHtml(action, index)}
            ${this._scNestedListHtml(action.config.then || [], `${basePath}.config.then`, 'then')}
            ${this._scNestedListHtml(action.config.else || [], `${basePath}.config.else`, 'else')}
          </div>`;
        case 'switch': {
          const cases = Array.isArray(action.config.cases) ? action.config.cases : [];
          return `<div class="sc-visual-branch">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('匹配值'))}</span>
              <input class="rg-editor__input" type="text" value="${esc(action.config.value ?? '{{last}}')}" onchange="app._scSetActionField(${index}, 'value', this.value)"></label>
            ${cases.map((c, ci) => `<div class="sc-switch-case">
              <div class="rg-editor__row">
                <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('匹配值'))} ${ci + 1}</span>
                  <input class="rg-editor__input" type="text" value="${esc(c.match ?? '')}" onchange="app._scSetSwitchCaseMatch(${index}, ${ci}, this.value)"></label>
                <button type="button" class="sc-mini-btn is-danger" onclick="app._scRemoveSwitchCase(${index}, ${ci})">${esc(t('删除分支'))}</button>
              </div>
              ${this._scNestedListHtml(c.actions || [], `${basePath}.config.cases.${ci}.actions`, t('分支动作'))}
            </div>`).join('')}
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scAddSwitchCase(${index})">+ ${esc(t('添加分支'))}</button></div>
            ${this._scNestedListHtml(action.config.default || [], `${basePath}.config.default`, t('默认分支'))}
          </div>`;
        }
        case 'loop':
          return `<div class="sc-visual-branch">
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('数组来源'))}</span><input class="rg-editor__input" type="text" value="${esc(action.config.items ?? '{{last}}')}" onchange="app._scSetActionField(${index}, 'items', this.value)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('循环次数'))}</span><input class="rg-editor__input" type="number" min="0" value="${esc(action.config.count ?? 0)}" onchange="app._scSetActionField(${index}, 'count', Number(this.value) || 0)"></label>
            </div>
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('最大次数'))}</span><input class="rg-editor__input" type="number" min="1" max="100" value="${esc(action.config.max_iterations ?? 50)}" onchange="app._scSetActionField(${index}, 'max_iterations', Number(this.value) || 50)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('并发度'))}</span><input class="rg-editor__input" type="number" min="1" max="8" value="${esc(action.config.concurrency ?? 1)}" onchange="app._scSetActionField(${index}, 'concurrency', Number(this.value) || 1)"></label>
            </div>
            ${this._scNestedListHtml(action.config.actions || [], `${basePath}.config.actions`, t('循环体'))}
          </div>`;
        case 'parallel': {
          const branches = Array.isArray(action.config.branches) ? action.config.branches : [];
          return `<div class="sc-visual-branch">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('最大并发'))}</span>
              <input class="rg-editor__input" type="number" min="1" max="8" value="${esc(action.config.max_concurrency ?? 4)}" onchange="app._scSetActionField(${index}, 'max_concurrency', Number(this.value) || 4)"></label>
            ${branches.map((br, bi) => `<div class="sc-nested-branch">
              <div class="rg-editor__row">
                <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('并行分支'))} ${bi + 1}</span>
                  <input class="rg-editor__input" type="text" value="${esc(br.id || '')}" onchange="app._scSetParallelBranchId(${index}, ${bi}, this.value)"></label>
                <button type="button" class="sc-mini-btn is-danger" onclick="app._scRemoveParallelBranch(${index}, ${bi})">${esc(t('删除分支'))}</button>
              </div>
              ${this._scNestedListHtml(br.actions || [], `${basePath}.config.branches.${bi}.actions`, t('分支动作'))}
            </div>`).join('')}
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scAddParallelBranch(${index})">+ ${esc(t('添加分支'))}</button></div>
          </div>`;
        }
        case 'retry':
          return `<div class="sc-visual-branch">
            <div class="rg-editor__row">
              <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('最大尝试次数'))}</span><input class="rg-editor__input" type="number" min="1" max="10" value="${esc(action.config.max_attempts ?? 3)}" onchange="app._scSetActionField(${index}, 'max_attempts', Number(this.value) || 3)"></label>
              <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('退避毫秒'))}</span><input class="rg-editor__input" type="number" min="0" max="30000" value="${esc(action.config.backoff_ms ?? 500)}" onchange="app._scSetActionField(${index}, 'backoff_ms', Number(this.value) || 0)"></label>
            </div>
            ${this._scNestedListHtml(action.config.actions || [], `${basePath}.config.actions`, t('重试动作'))}
          </div>`;
        case 'try_catch':
          return `<div class="sc-visual-branch">
            ${this._scNestedListHtml(action.config.actions || [], `${basePath}.config.actions`, t('尝试动作'))}
            ${this._scNestedListHtml(action.config.catch || [], `${basePath}.config.catch`, t('捕获动作'))}
          </div>`;
        case 'route':
        case 'generate':
        case 'set_variable':
        case 'format_text':
        case 'delay':
        case 'http':
        case 'notify':
        case 'plugin_tool':
        case 'modify_request':
          return `${base.actionBody ? base.actionBody.call(this, action, index) : ''}
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scOpenVariablePicker()">${esc(t('插入变量'))}</button></div>`;
        default:
          return `<div class="sc-schema-form-wrap">
            ${this._scSchemaFormHtml(action, index)}
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scOpenVariablePicker()">${esc(t('插入变量'))}</button></div>
          </div>`;
      }
    },

    _scAddSwitchCase(index) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      if (!Array.isArray(action.config.cases)) action.config.cases = [];
      this._scPushHistory();
      action.config.cases.push({ match: '', actions: [] });
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scRemoveSwitchCase(index, ci) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action || !Array.isArray(action.config.cases)) return;
      this._scPushHistory();
      action.config.cases.splice(ci, 1);
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetSwitchCaseMatch(index, ci, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action || !action.config.cases?.[ci]) return;
      this._scPushHistory();
      action.config.cases[ci].match = value;
      this._scMarkDirty();
    },

    _scAddParallelBranch(index) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action) return;
      if (!Array.isArray(action.config.branches)) action.config.branches = [];
      this._scPushHistory();
      action.config.branches.push({ id: `branch-${action.config.branches.length + 1}`, actions: [] });
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scRemoveParallelBranch(index, bi) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action || !Array.isArray(action.config.branches)) return;
      this._scPushHistory();
      action.config.branches.splice(bi, 1);
      this._scRefreshCanvas();
      this._scMarkDirty();
    },

    _scSetParallelBranchId(index, bi, value) {
      const editor = this._scEditorState();
      const action = editor?.draft.config.actions[index];
      if (!action || !action.config.branches?.[bi]) return;
      this._scPushHistory();
      action.config.branches[bi].id = value;
      this._scMarkDirty();
    },

    _scActionSummaryHtml(action) {
      const cfg = action?.config || {};
      const known = ['route', 'generate', 'if', 'set_variable', 'format_text', 'delay', 'http', 'notify', 'plugin_tool', 'modify_request'];
      if (known.includes(action?.type) && base.actionSummary) return base.actionSummary.call(this, action);
      const name = esc(this._scActionName(action?.type));
      const bits = [];
      for (const key of ['model_id', 'path', 'operation', 'key', 'name', 'tool', 'connector_id', 'event', 'command', 'url', 'template', 'prompt', 'message']) {
        if (cfg[key] !== undefined && cfg[key] !== '') bits.push(`<span class="sc-param">${esc(String(cfg[key]).slice(0, 32))}</span>`);
        if (bits.length >= 2) break;
      }
      if (action?.type === 'if') bits.push(`<span class="sc-param">${(action.config?.then || []).length} then / ${(action.config?.else || []).length} else</span>`);
      if (action?.type === 'loop') bits.push(`<span class="sc-param">${(action.config?.actions || []).length} ${esc(t('循环体'))}</span>`);
      return `<span class="sc-action-title">${name}</span> ${bits.join(' ')}`;
    },

    /* ================= 增强触发器配置 ================= */

    _scTriggerBodyHtml(tr, index) {
      const cfg = tr.config || {};
      const setJson = (field, label) => `<label class="rg-editor__field"><span class="rg-editor__label">${esc(label)}</span>
        <textarea class="rg-editor__input" rows="3" onchange="app._scSetTriggerConfigJson(${index}, '${field}', this.value)">${esc(JSON.stringify(cfg[field] ?? {}, null, 2))}</textarea></label>`;
      if (tr.type === 'manual') {
        return `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('备注（可选）'))}</span>
          <input class="rg-editor__input" type="text" value="${esc(cfg.note || '')}" onchange="app._scSetTriggerField(${index}, 'note', this.value)"></label>
          ${setJson('input_schema', t('输入字段'))}`;
      }
      if (tr.type === 'schedule') {
        const st = cfg.type || 'daily';
        return `<div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('频率'))}</span>
            <select class="rg-editor__select" onchange="app._scSetScheduleType(${index}, this.value)">
              ${[['interval', '每隔一段时间'], ['daily', '每天'], ['weekly', '每周'], ['monthly', '每月'], ['cron', 'Cron 表达式'], ['once', '单次执行时间']].map(([v, l]) => `<option value="${v}"${st === v ? ' selected' : ''}>${esc(t(l))}</option>`).join('')}
            </select></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('时区'))}</span>
            <input class="rg-editor__input" type="text" value="${esc(cfg.timezone || 'Asia/Shanghai')}" onchange="app._scSetTriggerField(${index}, 'timezone', this.value)"></label>
        </div>
        ${st === 'cron' ? `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('Cron 表达式'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.cron || '*/5 * * * *')}" onchange="app._scSetTriggerField(${index}, 'cron', this.value)"></label>` : ''}
        ${st === 'once' ? `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('单次执行时间'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.at || '')}" placeholder="2026-01-01T09:00:00Z" onchange="app._scSetTriggerField(${index}, 'at', this.value)"></label>` : ''}
        ${st === 'interval' ? `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('间隔分钟数'))}</span><input class="rg-editor__input" type="number" min="1" value="${esc(cfg.minutes ?? 60)}" onchange="app._scSetTriggerField(${index}, 'minutes', Math.max(1, Number(this.value) || 1))"></label>` : ''}
        ${['daily', 'weekly', 'monthly'].includes(st) ? `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('执行时间'))}</span><input class="rg-editor__input" type="time" value="${esc(cfg.time || '09:00')}" onchange="app._scSetTriggerField(${index}, 'time', this.value)"></label>` : ''}
        ${st === 'weekly' ? `<div class="rg-editor__field"><span class="rg-editor__label">${esc(t('星期'))}</span><div class="sc-checks">${[['mon', '周一'], ['tue', '周二'], ['wed', '周三'], ['thu', '周四'], ['fri', '周五'], ['sat', '周六'], ['sun', '周日']].map(([d, l]) => `<label class="rg-rule__check"><input type="checkbox" ${(cfg.days || []).includes(d) ? 'checked' : ''} onchange="app._scSetTriggerListField(${index}, 'days', this.checked ? [...(app._scEditorState().draft.triggers[${index}].config.days || []), '${d}'] : (app._scEditorState().draft.triggers[${index}].config.days || []).filter(x => x !== '${d}') )"><span>${esc(t(l))}</span></label>`).join('')}</div></div>` : ''}
        ${st === 'monthly' ? `<label class="rg-editor__field"><span class="rg-editor__label">${esc(t('每月日期 (1-31)'))}</span><input class="rg-editor__input" type="number" min="1" max="31" value="${esc(cfg.day_of_month ?? 1)}" onchange="app._scSetTriggerField(${index}, 'day_of_month', Math.min(31, Math.max(1, Number(this.value) || 1)))"></label>` : ''}
        <div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('随机抖动'))}</span><input class="rg-editor__input" type="number" min="0" max="3600" value="${esc(cfg.jitter_seconds ?? 0)}" onchange="app._scSetTriggerField(${index}, 'jitter_seconds', Math.max(0, Number(this.value) || 0))"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('错过策略'))}</span>
            <select class="rg-editor__select" onchange="app._scSetTriggerField(${index}, 'misfire_policy', this.value)">
              <option value="skip"${(cfg.misfire_policy || 'skip') === 'skip' ? ' selected' : ''}>${esc(t('跳过'))}</option>
              <option value="run_once"${cfg.misfire_policy === 'run_once' ? ' selected' : ''}>${esc(t('补跑一次'))}</option>
            </select></label>
        </div>`;
      }
      if (tr.type === 'webhook') {
        return `<div class="rg-editor__field"><span class="rg-editor__label">${esc(t('Webhook 地址'))}</span>
          ${tr.webhook_url ? `<div class="sc-code-row"><code>${esc(tr.webhook_url)}</code>
            <button type="button" class="sc-mini-btn" onclick="navigator.clipboard?.writeText(location.origin + '${esc(tr.webhook_url)}')">${esc(t('复制'))}</button></div>
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scRotateWebhook('${esc(tr.id)}')">${esc(t('轮换令牌'))}</button>
            <button type="button" class="sc-mini-btn" onclick="app._scTestWebhook(${index})">${esc(t('测试触发'))}</button></div>`
          : `<div class="sc-code-row"><code>${esc(t('保存后会自动生成 Webhook URL 与令牌。'))}</code><button type="button" class="sc-mini-btn" onclick="app._scRotateWebhook('${esc(tr.id)}')">${esc(t('生成 / 轮换令牌'))}</button></div>
            <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scTestWebhook(${index})" ${tr.webhook_url ? '' : 'disabled'}>${esc(t('测试触发'))}</button></div>`}</div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('响应方式'))}</span>
              <select class="rg-editor__select" onchange="app._scSetTriggerField(${index}, 'response_mode', this.value)">
                <option value="sync"${(cfg.response_mode || 'sync') === 'sync' ? ' selected' : ''}>${esc(t('同步响应'))}</option>
                <option value="async"${cfg.response_mode === 'async' ? ' selected' : ''}>${esc(t('异步响应'))}</option>
              </select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('响应状态码'))}</span><input class="rg-editor__input" type="number" min="100" max="599" value="${esc(cfg.response_status ?? 200)}" onchange="app._scSetTriggerField(${index}, 'response_status', Number(this.value) || 200)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('每分钟限流'))}</span><input class="rg-editor__input" type="number" min="1" value="${esc(cfg.rate_limit_per_minute ?? 60)}" onchange="app._scSetTriggerField(${index}, 'rate_limit_per_minute', Number(this.value) || 60)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('响应模板'))}</span><textarea class="rg-editor__input" rows="2" onchange="app._scSetTriggerField(${index}, 'response_template', this.value)">${esc(cfg.response_template || '')}</textarea></label>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('Webhook 签名'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.signature_header || '')}" placeholder="x-signature" onchange="app._scSetTriggerField(${index}, 'signature_header', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('密钥值'))}</span><input class="rg-editor__input" type="password" value="${esc(cfg.signature_secret || '')}" onchange="app._scSetTriggerField(${index}, 'signature_secret', this.value)"></label>
          </div>`;
      }
      if (tr.type === 'virtual_model') {
        const ref = this._scEditorState()?.id ? `virtual/${this._scEditorState().id}` : t('保存后生成 virtual/<id>');
        return `<span class="rg-editor__section-hint">${esc(t('添加此触发器后，快捷指令会作为虚拟模型出现在你的个人 Team 模型库中，仅你本人可见可用。'))}</span>
          <div class="sc-ref-row"><span>${esc(t('请求名'))}</span> <code>${esc(ref)}</code></div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('模型显示名称'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.name || '')}" onchange="app._scSetTriggerField(${index}, 'name', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('图标'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.icon || '')}" onchange="app._scSetTriggerField(${index}, 'icon', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('模型描述（可选）'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.description || '')}" onchange="app._scSetTriggerField(${index}, 'description', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('别名'))}</span><input class="rg-editor__input" type="text" value="${esc((cfg.aliases || []).join(', '))}" onchange="app._scSetTriggerListField(${index}, 'aliases', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('能力标签'))}</span><input class="rg-editor__input" type="text" value="${esc((cfg.capabilities || []).join(', '))}" onchange="app._scSetTriggerListField(${index}, 'capabilities', this.value)"></label>`;
      }
      if (tr.type === 'gateway') {
        const cond = cfg.conditions || {};
        const agentList = this._scState().data?.agents || [];
        const condList = (field) => esc((Array.isArray(cond[field]) ? cond[field] : []).join(', '));
        return `<span class="rg-editor__section-hint">${esc(t('仅匹配你自己的快捷指令；同步执行路由队列、改写请求参数、直接返回或旁路异步运行。'))}</span>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('匹配模型（逗号分隔，支持 virtual/<id>）'))}</span><input class="rg-editor__input" type="text" value="${esc((cond.models || []).join(', '))}" placeholder="gpt-4o, virtual/daily" onchange="app._scSetTriggerCondList(${index}, 'models', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('关键词（逗号分隔，任一命中）'))}</span><input class="rg-editor__input" type="text" value="${esc((cond.keywords || []).join(', '))}" onchange="app._scSetTriggerCondList(${index}, 'keywords', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('来源客户端（逗号分隔，可选）'))}</span><input class="rg-editor__input" type="text" value="${esc((cond.agents || []).join(', '))}" placeholder="${esc(agentList.map(a => a.id).slice(0, 4).join(', '))}" onchange="app._scSetTriggerCondList(${index}, 'agents', this.value)"></label>
          <div class="sc-checks">
            <label class="rg-rule__check"><input type="checkbox" ${cond.compact ? 'checked' : ''} onchange="app._scSetTriggerCond(${index}, 'compact', this.checked)"><span>${esc(t('压缩请求'))}</span></label>
            <label class="rg-rule__check"><input type="checkbox" ${cond.images ? 'checked' : ''} onchange="app._scSetTriggerCond(${index}, 'images', this.checked)"><span>${esc(t('带图片'))}</span></label>
            <label class="rg-rule__check"><input type="checkbox" ${cond.stream ? 'checked' : ''} onchange="app._scSetTriggerCond(${index}, 'stream', this.checked)"><span>Stream</span></label>
            <label class="rg-rule__check"><input type="checkbox" ${cond.new_turn ? 'checked' : ''} onchange="app._scSetTriggerCond(${index}, 'new_turn', this.checked)"><span>${esc(t('新一轮'))}</span></label>
          </div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('推理强度至少为'))}</span><select class="rg-editor__select" onchange="app._scSetTriggerCond(${index}, 'effort', this.value)"><option value="">${esc(t('不限制'))}</option>${['low', 'medium', 'high', 'xhigh', 'max'].map(v => `<option value="${v}"${cond.effort === v ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('Token 数达到'))}</span><input class="rg-editor__input" type="number" min="1" value="${esc(cond.tokens ?? '')}" onchange="app._scSetTriggerCond(${index}, 'tokens', this.value)"></label>
          </div>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('协议'))}</span><input class="rg-editor__input" type="text" value="${condList('protocols')}" placeholder="openai, anthropic" onchange="app._scSetTriggerCondList(${index}, 'protocols', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('模型前缀'))}</span><input class="rg-editor__input" type="text" value="${esc(cond.model_prefix || '')}" onchange="app._scSetTriggerCond(${index}, 'model_prefix', this.value)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('模型正则'))}</span><input class="rg-editor__input" type="text" value="${esc(cond.model_regex || '')}" onchange="app._scSetTriggerCond(${index}, 'model_regex', this.value)"></label>
          </div>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('工具名（逗号分隔）'))}</span><input class="rg-editor__input" type="text" value="${esc(Array.isArray(cond.tools) ? cond.tools.join(', ') : '')}" onchange="app._scSetTriggerCondList(${index}, 'tools', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('响应格式'))}</span><input class="rg-editor__input" type="text" value="${esc(cond.response_format || '')}" placeholder="json_object" onchange="app._scSetTriggerCond(${index}, 'response_format', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('系统提示词关键词（逗号分隔）'))}</span><input class="rg-editor__input" type="text" value="${esc((cond.system_keywords || []).join(', '))}" onchange="app._scSetTriggerCondList(${index}, 'system_keywords', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('请求头（JSON 对象）'))}</span><textarea class="rg-editor__input" rows="2" onchange="app._scSetTriggerCondJson(${index}, 'headers', this.value)">${esc(JSON.stringify(cond.headers || {}, null, 2))}</textarea></label>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('意图条件（可选）'))}</span><select class="rg-editor__select" onchange="app._scSetTriggerCond(${index}, 'intent', this.value)"><option value="">${esc(t('不限制'))}</option>${(this._scState().data?.intents || []).map(x => `<option value="${esc(x.value)}"${cond.intent === x.value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('优先级（越小越先）'))}</span><input class="rg-editor__input" type="number" min="0" max="9999" value="${esc(cfg.priority ?? 100)}" onchange="app._scSetTriggerField(${index}, 'priority', Math.max(0, Number(this.value) || 0))"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('执行方式'))}</span><select class="rg-editor__select" onchange="app._scSetTriggerField(${index}, 'delivery', this.value)"><option value="auto"${(cfg.delivery || 'auto') === 'auto' ? ' selected' : ''}>${esc(t('同步响应'))}</option><option value="sidecar"${cfg.delivery === 'sidecar' ? ' selected' : ''}>${esc(t('异步响应'))}</option></select></label>
          </div>`;
      }
      if (tr.type === 'form') {
        return `<div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('表单标题'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.title || '')}" onchange="app._scSetTriggerField(${index}, 'title', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('成功提示'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.success_message || '已提交')}" onchange="app._scSetTriggerField(${index}, 'success_message', this.value)"></label>
        </div>
        <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('表单说明'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.description || '')}" onchange="app._scSetTriggerField(${index}, 'description', this.value)"></label>
        ${setJson('fields', t('表单字段'))}`;
      }
      if (tr.type === 'event') {
        const events = this._scState().data?.events || ['usage.threshold', 'balance.low', 'quota.exhausted', 'model.failure', 'model.recovered', 'model.added', 'model.removed', 'shortcut.failed'];
        return `<div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('事件类型'))}</span><select class="rg-editor__select" onchange="app._scSetTriggerField(${index}, 'event', this.value)">${events.map(e => `<option value="${esc(e)}"${cfg.event === e ? ' selected' : ''}>${esc(e)}</option>`).join('')}</select></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('阈值'))}</span><input class="rg-editor__input" type="number" value="${esc(cfg.threshold ?? '')}" onchange="app._scSetTriggerField(${index}, 'threshold', this.value === '' ? null : Number(this.value))"></label>
        </div>
        ${setJson('filters', t('事件负载'))}
        <div class="sc-inline-actions"><button type="button" class="sc-mini-btn" onclick="app._scEmitTestEvent()">${esc(t('手动触发事件'))}</button></div>`;
      }
      if (tr.type === 'rss') {
        return `<label class="rg-editor__field"><span class="rg-editor__label">Feed URL</span><input class="rg-editor__input" type="text" value="${esc(cfg.url || '')}" onchange="app._scSetTriggerField(${index}, 'url', this.value)"></label>
          <div class="rg-editor__row">
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('轮询间隔分钟'))}</span><input class="rg-editor__input" type="number" min="1" value="${esc(cfg.interval_minutes ?? 60)}" onchange="app._scSetTriggerField(${index}, 'interval_minutes', Number(this.value) || 60)"></label>
            <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('最多条目'))}</span><input class="rg-editor__input" type="number" min="1" max="100" value="${esc(cfg.limit ?? 10)}" onchange="app._scSetTriggerField(${index}, 'limit', Number(this.value) || 10)"></label>
          </div>`;
      }
      if (tr.type === 'subflow') {
        return `${setJson('input_schema', t('输入结构'))}${setJson('output_schema', t('输出结构'))}`;
      }
      if (tr.type === 'chat_command') {
        return `<div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('指令前缀'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.command || '/command')}" onchange="app._scSetTriggerField(${index}, 'command', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('指令说明'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.description || '')}" onchange="app._scSetTriggerField(${index}, 'description', this.value)"></label>
        </div>`;
      }
      if (tr.type === 'email') {
        return `<div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('发件人包含'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.from_contains || '')}" onchange="app._scSetTriggerField(${index}, 'from_contains', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('主题包含'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.subject_contains || '')}" onchange="app._scSetTriggerField(${index}, 'subject_contains', this.value)"></label>
        </div>`;
      }
      if (tr.type === 'file_watch') {
        return `<div class="rg-editor__row">
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('文件匹配'))}</span><input class="rg-editor__input" type="text" value="${esc(cfg.pattern || '*')}" onchange="app._scSetTriggerField(${index}, 'pattern', this.value)"></label>
          <label class="rg-editor__field"><span class="rg-editor__label">${esc(t('事件类型'))}</span><input class="rg-editor__input" type="text" value="${esc((cfg.events || ['create']).join(', '))}" onchange="app._scSetTriggerListField(${index}, 'events', this.value)"></label>
        </div>`;
      }
      return base.triggerBody ? base.triggerBody.call(this, tr, index) : '';
    },

    _scSetTriggerListField(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const list = Array.isArray(value) ? value : splitList(value);
      this._scSetTriggerField(index, 'config', { ...(tr.config || {}), [field]: list });
    },

    _scSetTriggerConfigJson(index, field, text) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const parsed = parseJsonOrNull(text);
      if (parsed === undefined) return this.showToast(t('JSON 格式错误'), 'error');
      this._scSetTriggerField(index, 'config', { ...(tr.config || {}), [field]: parsed });
    },

    _scSetTriggerCondList(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const cond = { ...(tr.config?.conditions || {}), [field]: splitList(value) };
      this._scSetTriggerField(index, 'config', { ...(tr.config || {}), conditions: cond });
    },

    _scSetTriggerCondJson(index, field, text) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const parsed = parseJsonOrNull(text);
      if (!parsed || typeof parsed !== 'object') return this.showToast(t('JSON 格式错误'), 'error');
      const cond = { ...(tr.config?.conditions || {}), [field]: parsed };
      this._scSetTriggerField(index, 'config', { ...(tr.config || {}), conditions: cond });
    },

    _scSetTriggerCond(index, field, value) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr) return;
      const cond = { ...(tr.config?.conditions || {}) };
      if (value === '' || value === undefined || value === null) delete cond[field];
      else cond[field] = value;
      this._scSetTriggerField(index, 'config', { ...(tr.config || {}), conditions: cond });
    },

    async _scTestWebhook(index) {
      const editor = this._scEditorState();
      const tr = editor?.draft.triggers[index];
      if (!tr?.webhook_url) return this.showToast(t('请先保存快捷指令'), 'info');
      try {
        const res = await fetch(tr.webhook_url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: { text: 'test' } }) });
        const data = await res.json().catch(() => ({}));
        this.showToast(data.ok ? t('测试触发') : (data.error || t('操作失败')), data.ok ? 'success' : 'error');
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scEmitTestEvent() {
      try {
        const result = await this._scApi('/api/user/shortcuts/events/emit', { method: 'POST', body: { event: 'usage.threshold', payload: { value: 999999 }, dedupe_key: `test-${Date.now()}` } });
        this.showToast(result.duplicate ? t('事件') : `${t('事件')}: ${result.matched || 0}`, 'success');
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    /* ================= 运行时间线与单步干跑 ================= */

    _scStepsHtml(steps) {
      const list = Array.isArray(steps) ? steps : [];
      if (!list.length) return `<div class="rg-editor__section-hint">${esc(t('没有步骤记录'))}</div>`;
      const runs = this._scRunsState?.();
      const runId = runs?.selectedRunId || runs?.detail?.run?.id || null;
      return list.map((step, idx) => {
        const status = step.status || '';
        const ok = status === 'success';
        const pretty = (value) => {
          if (value == null) return '';
          if (typeof value === 'string') return value;
          try { return JSON.stringify(value, null, 2); } catch (_) { return String(value); }
        };
        const stepIndex = step.step_index ?? step.stepIndex ?? idx;
        return `<div class="sc-step sc-timeline-step ${ok ? 'is-ok' : 'is-fail'}" data-sc-step-index="${esc(stepIndex)}">
          <div class="sc-step__head">
            <span class="sc-step__index">${esc(stepIndex)}</span>
            <span class="sc-step__title">${esc(step.action_type || step.actionType || '')}${step.action_id || step.actionId ? ` · ${esc(step.action_id || step.actionId)}` : ''}</span>
            <span class="sc-step__status">${esc(status)}${step.duration_ms != null ? ` · ${esc(t('耗时'))} ${esc(step.duration_ms)}ms` : ''}</span>
          </div>
          ${step.error ? `<div class="rg-editor__error">${esc(step.error)}</div>` : ''}
          <div class="sc-step__actions">
            <button type="button" class="sc-mini-btn" onclick="app._scDryRunStep(${Number(stepIndex)})">${esc(t('试跑此步'))}</button>
            ${runId ? `<button type="button" class="sc-mini-btn" onclick="app._scReplayRun(${Number(runId)})">${esc(t('重放运行'))}</button>` : ''}
          </div>
          <div class="rg-editor__row">
            ${step.input != null ? `<div class="rg-editor__field"><div class="rg-editor__label">${esc(t('步骤输入'))}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(step.input))}</pre></div>` : ''}
            ${step.output != null ? `<div class="rg-editor__field"><div class="rg-editor__label">${esc(t('步骤输出'))}</div><pre class="sc-preview__pre sc-preview__pre--sm">${esc(pretty(step.output))}</pre></div>` : ''}
          </div>
        </div>`;
      }).join('');
    },

    _scFindActionById(shortcut, actionId) {
      const walk = (actions) => {
        for (const action of actions || []) {
          if (String(action.id) === String(actionId)) return action;
          const cfg = action.config || {};
          for (const key of ['then', 'else', 'actions', 'catch', 'default']) {
            if (Array.isArray(cfg[key])) { const hit = walk(cfg[key]); if (hit) return hit; }
          }
          if (Array.isArray(cfg.cases)) {
            for (const c of cfg.cases) { const hit = walk(c.actions || []); if (hit) return hit; }
          }
          if (Array.isArray(cfg.branches)) {
            for (const br of cfg.branches) { const hit = walk(br.actions || []); if (hit) return hit; }
          }
        }
        return null;
      };
      return walk(shortcut?.config?.actions || []);
    },

    async _scDryRunStep(stepIndex) {
      const runs = this._scRunsState();
      if (!runs) return;
      const detail = runs.detail;
      const steps = detail?.steps || [];
      const step = steps.find(s => Number(s.step_index ?? s.stepIndex) === Number(stepIndex)) || steps[stepIndex];
      if (!step) return this.showToast(t('没有步骤记录'), 'info');
      const item = (this._scState().data?.shortcuts || []).find(s => String(s.id) === String(runs.id));
      if (!item) return this.showToast(t('快捷指令不存在'), 'error');
      const action = this._scFindActionById(item, step.action_id || step.actionId);
      if (!action) return this.showToast(t('没有匹配的操作'), 'info');
      try {
        const result = await this._scApi('/api/user/shortcuts/preview', {
          method: 'POST',
          body: {
            shortcut: { name: item.name, description: item.description, icon: item.icon, config: { ...(item.config || {}), actions: [action] }, triggers: [] },
            input: step.input || {},
          },
        });
        Dialog.showModal({
          title: `<span>${esc(`${t('单步干跑')}：${this._scActionName(action.type)}`)}</span>`,
          width: 'min(640px, 96vw)',
          content: `<div class="sc-run-result"><div class="rg-editor__label">${esc(t('输出'))}</div><pre class="sc-preview__pre">${esc(typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2))}</pre></div>`,
        });
      } catch (error) {
        this.showToast(error.message || t('预览失败'), 'error');
      }
    },

    async _scReplayRun(runId) {
      const runs = this._scRunsState();
      if (!runs) return;
      try {
        const result = await this._scApi(`/api/user/shortcuts/${encodeURIComponent(runs.id)}/replay`, { method: 'POST', body: { run_id: runId } });
        this.showToast(t('重放成功'), 'success');
        await this._scLoadRuns(runs.id);
        const run = result.run || {};
        Dialog.showModal({
          title: `<span>${esc(t('运行重放'))}</span>`,
          width: 'min(640px, 96vw)',
          content: `<div class="sc-run-result"><pre class="sc-preview__pre">${esc(typeof run.output === 'string' ? run.output : JSON.stringify(run.output, null, 2))}</pre></div>`,
        });
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async _scCancelRun(runId) {
      try {
        await this._scApi(`/api/user/shortcuts/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: {} });
        this.showToast(t('取消成功'), 'success');
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    /* ================= 信息面板补充 ================= */

    _scInfoPanelHtml() {
      const html = base.infoPanel ? base.infoPanel.call(this) : '';
      const extra = `<div class="sc-inline-actions sc-info-tools">
        <button type="button" class="sc-mini-btn" onclick="app._scOpenVariablePicker()">${esc(t('插入变量'))}</button>
        <button type="button" class="sc-mini-btn" onclick="app._scOpenSecretManager()">${esc(t('密钥管理'))}</button>
        <button type="button" class="sc-mini-btn" onclick="app._scOpenVersionHistory('${esc(this._scEditorState()?.id || '')}')">${esc(t('版本历史'))}</button>
      </div>`;
      const marker = `<div class="sc-info-section">${t('输出配置')}</div>`;
      return html.includes(marker) ? html.replace(marker, `${extra}${marker}`) : `${html}${extra}`;
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
