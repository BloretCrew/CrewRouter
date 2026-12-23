// public/js/app/shortcuts-00-core.js — 快捷指令：列表、模板、AI 生成与 API。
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

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  Object.assign(parts, {
    _scState() {
      if (!this._shortcutsState) {
        this._shortcutsState = { data: null, loading: false, error: '', search: '' };
      }
      return this._shortcutsState;
    },

    _scTriggerName(type) {
      return t(TRIGGER_NAMES[type] || type || '触发器');
    },

    _scActionName(type) {
      return t(ACTION_NAMES[type] || type || '动作');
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

    // 兼容旧调用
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

    _scShortcutCardHtml(item) {
      const id = esc(item.id);
      const enabled = item.enabled !== false;
      const triggers = Array.isArray(item.triggers) ? item.triggers : [];
      const actionCount = (item.config?.actions || []).length;
      const last = item.last_run;
      const statusText = last
        ? (last.status === 'success' ? t('成功') : (last.status === 'running' ? t('运行中') : t('失败')))
        : t('尚未运行');
      const statusClass = last ? (last.status === 'success' ? 'is-ok' : (last.status === 'running' ? 'is-running' : 'is-fail')) : '';
      const triggerBadges = triggers.map(tr => {
        const label = tr.type === 'virtual_model'
          ? `${t('虚拟模型')} · virtual/${item.id}`
          : this._scTriggerName(tr.type);
        return `<span class="rg-badge">${esc(label)}</span>`;
      }).join('');
      const vm = item.virtual_model;
      return `
        <div class="rg-group-card sc-card${enabled ? '' : ' is-disabled'}" data-sc-id="${id}">
          <div class="rg-group-card__head">
            <div class="rg-group-card__title-wrap">
              <div class="rg-group-card__name">
                <span>${esc(item.name)}</span>
                ${enabled ? '' : `<span class="rg-badge">${t('已停用')}</span>`}
                ${vm ? `<span class="rg-badge sc-badge--virtual">${t('虚拟模型')}</span>` : ''}
              </div>
              ${vm ? `<div class="rg-group-card__ref">
                <code class="rg-group-card__ref-code">${esc(vm.ref)}</code>
                <button type="button" class="rg-group-card__copy" title="${esc(t('复制请求名'))}" aria-label="${esc(t('复制请求名'))}" onclick="app.copyShortcutRef('${id}')">
                  <span data-fluent-icon="copy-16-regular" data-fluent-size="14" aria-hidden="true"></span>
                </button>
              </div>` : ''}
              ${item.description ? `<p class="rg-group-card__note">${esc(item.description)}</p>` : ''}
            </div>
          </div>
          <div class="sc-card__summary">
            <span>${triggers.length ? triggerBadges : `<span class="rg-badge">${t('仅手动')}</span>`}</span>
            <span class="sc-card__meta">${t('动作')} ${actionCount}</span>
            <span class="sc-card__status ${statusClass}">${esc(statusText)}${last?.error ? ` · ${esc(String(last.error).slice(0, 80))}` : ''}</span>
          </div>
          <div class="rg-group-card__footer">
            <div class="rg-group-card__actions">
              <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.openShortcutRun('${id}')">
                <span data-fluent-icon="play-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('运行')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openShortcutEditor('${id}')">
                <span data-fluent-icon="edit-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('编辑')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openShortcutRuns('${id}')">
                <span data-fluent-icon="history-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('运行历史')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.toggleShortcutEnabled('${id}', ${enabled ? 'false' : 'true'})">
                <span>${enabled ? t('停用') : t('启用')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="app.deleteShortcut('${id}')">
                <span data-fluent-icon="delete-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('删除')}</span>
              </button>
            </div>
          </div>
        </div>`;
    },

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

    _rgTemplateNeedText(template) {
      const state = this._scState();
      const needs = state.data?.template_needs || {};
      const text = needs[template.need] || template.why || '';
      return t(String(text).replace('{name}', template.of || ''));
    },

    _rgTemplateCardHtml(template) {
      const ready = !!(template.group && template.group.members && template.group.members.length);
      if (!ready) {
        return `
          <div class="rg-template-card is-missing">
            <h4 class="rg-template-card__title">${esc(t(template.name))}</h4>
            <p class="rg-template-card__desc">${esc(t(template.desc))}</p>
            <div class="rg-template-card__missing">${esc(this._rgTemplateNeedText(template))}</div>
          </div>`;
      }
      const kind = esc(template.kind);
      return `
        <div class="rg-template-card">
          <h4 class="rg-template-card__title">${esc(t(template.name))}</h4>
          <p class="rg-template-card__desc">${esc(t(template.desc))}</p>
          <div class="rg-chain">${this._scChainHtml(template.group.members)}</div>
          <div class="rg-template-card__actions">
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.addShortcutFromTemplate('${kind}')">
              <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <span>${t('添加')}</span>
            </button>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openShortcutEditorFromTemplate('${kind}')">
              <span>${t('编辑后添加')}</span>
            </button>
          </div>
        </div>`;
    },

    _rgTemplatesGridHtml() {
      const templates = this._scState().data?.templates || [];
      if (!templates.length) return '';
      return `<div class="rg-templates-grid">${templates.map(template => this._rgTemplateCardHtml(template)).join('')}</div>`;
    },

    _renderShortcuts() {
      const root = document.getElementById('shortcutsRoot');
      if (!root) return;
      const state = this._scState();
      if (state.loading && !state.data) {
        setHTML(root, `<div class="rg-hero"><h2 class="rg-title">${t('快捷指令')}</h2><p class="rg-subtitle">${t('加载中...')}</p></div>`);
        return;
      }
      if (state.error && !state.data) {
        setHTML(root, `<div class="rg-hero"><h2 class="rg-title">${t('快捷指令')}</h2>
          <div class="rg-error">${esc(state.error)}
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.loadShortcuts()">${t('重试')}</button>
          </div></div>`);
        return;
      }
      const data = state.data || { shortcuts: [], templates: [] };
      const items = Array.isArray(data.shortcuts) ? data.shortcuts : [];
      const query = String(state.search || '').trim().toLowerCase();
      const filtered = query
        ? items.filter(item => `${item.name} ${item.description || ''} ${item.id}`.toLowerCase().includes(query))
        : items;

      const templatesBlock = `<details class="sc-templates-details" ${items.length ? '' : 'open'}>
        <summary>${t('从模板新建')}</summary>
        ${this._rgTemplatesGridHtml()}
      </details>`;

      const listBlock = items.length
        ? (filtered.length
          ? `<div class="rg-list">${filtered.map(item => this._scShortcutCardHtml(item)).join('')}</div>`
          : `<div class="rg-empty"><p class="rg-empty__title">${t('没有匹配的快捷指令')}</p><p class="rg-empty__desc">${t('试试其他关键词，或清除搜索')}</p></div>`)
        : `<div class="rg-empty">
             <p class="rg-empty__title">${t('还没有快捷指令')}</p>
             <p class="rg-empty__desc">${t('快捷指令由触发器、动作链和输出组成，可手动运行、定时运行、通过 Webhook 或网关请求触发，还能发布为仅自己可见的虚拟模型。')}</p>
             <ol class="rg-guide">
               <li><span class="rg-guide__num">1</span><span>${t('从模板新建，或手动/由 Blora Agent 生成一条快捷指令')}</span></li>
               <li><span class="rg-guide__num">2</span><span>${t('配置触发器与动作链，例如路由 / 模型包、调用模型、HTTP 与通知')}</span></li>
               <li><span class="rg-guide__num">3</span><span>${esc(t('添加虚拟模型触发器后，可像模型一样请求 virtual/<id>，并出现在个人 Team 模型库中'))}</span></li>
             </ol>
           </div>`;

      setHTML(root, `
        <div class="rg-hero">
          <div class="sc-hero__head">
            <div>
              <h2 class="rg-title">${t('快捷指令')}</h2>
              <p class="rg-subtitle">${esc(t('用触发器和动作链把模型、路由、通知与 HTTP 自动化串起来；发布为虚拟模型后可直接作为模型请求。'))}</p>
            </div>
            <div class="sc-hero__actions">
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openShortcutGenerateDialog()">
                <span data-fluent-icon="sparkle-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('由 Blora Agent 生成')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.openShortcutEditor(null)">
                <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('新建快捷指令')}</span>
              </button>
            </div>
          </div>
          <div class="rg-toolbar">
            <div class="rg-toolbar__search">
              <blora-search id="scSearch" value="${esc(state.search)}" label="${esc(t('搜索快捷指令'))}" placeholder="${esc(t('搜索名称、说明...'))}" oninput="app.filterShortcuts(this.value)"></blora-search>
            </div>
            <span class="rg-toolbar__spacer"></span>
            <span class="sc-toolbar__hint">${t('可用模型')} ${data.catalog_size ?? (data.catalog || []).length}</span>
          </div>
          ${templatesBlock}
          ${state.error ? `<div class="rg-error">${esc(state.error)}</div>` : ''}
          ${listBlock}
        </div>`);
      window.FluentIcons?.mount?.(root);
    },

    filterShortcuts(value) {
      const state = this._scState();
      state.search = String(value || '');
      const root = document.getElementById('shortcutsRoot');
      if (!root) return;
      const items = state.data?.shortcuts || [];
      if (!items.length) return;
      const host = root.querySelector('.rg-hero');
      const current = host?.querySelector('.rg-list, .rg-empty');
      if (!host || !current) return;
      const query = state.search.trim().toLowerCase();
      const filtered = query ? items.filter(item => `${item.name} ${item.description || ''} ${item.id}`.toLowerCase().includes(query)) : items;
      const html = filtered.length
        ? `<div class="rg-list">${filtered.map(item => this._scShortcutCardHtml(item)).join('')}</div>`
        : `<div class="rg-empty"><p class="rg-empty__title">${t('没有匹配的快捷指令')}</p><p class="rg-empty__desc">${t('试试其他关键词，或清除搜索')}</p></div>`;
      const temp = document.createElement('div');
      temp.innerHTML = html;
      current.replaceWith(temp.firstElementChild);
      window.FluentIcons?.mount?.(host);
    },

    filterRoutingGroups(value) { this.filterShortcuts(value); },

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
          <p class="rg-editor__section-hint">${esc(t('描述你希望自动化的流程，Blora Agent 会使用你的可用模型生成草稿，展示在编辑器中供确认后再保存。'))}</p>
          <textarea id="scGeneratePrompt" class="rg-editor__input" rows="5" placeholder="${esc(t('例如：每天早上 9 点总结我昨天的使用情况并发 Bark 通知；或把带图片的请求路由到视觉模型，否则按速度优先使用模型'))}">${esc(sample)}</textarea>
          <label class="rg-editor__field">
            <span class="rg-editor__label">${t('生成模型（可选）')}</span>
            <select id="scGenerateModel" class="rg-editor__select">
              <option value="">${esc(t('自动选择'))}</option>
              ${(this._scState().data?.catalog || []).map(m => `<option value="${esc(m.id)}">${esc(m.name)}${m.provider_name ? ` · ${esc(m.provider_name)}` : ''}</option>`).join('')}
            </select>
          </label>
          <div id="scGenerateError" class="rg-editor__error" style="display:none;"></div>
          <div class="rg-editor__actions">
            <button type="button" class="blora-button" data-variant="secondary" onclick="this.closest('blora-dialog')?.close?.()">${esc(t('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" id="scGenerateBtn" onclick="app._submitShortcutGenerate()">${esc(t('生成草稿'))}</button>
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
