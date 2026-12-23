// public/js/app/routing-groups-00-core.js — 路由组：列表、模板卡片与 API。
// 命名模型组合 group/<id>，把多个模型组成一个可被 API Key 当作单一模型请求的路由组。
(function (parts) {
  'use strict';

  const RG_STRATEGY_HINTS = {
    order: '按成员列表顺序依次尝试，失败自动回退',
    fastest: '根据最近响应速度排序，优先使用较快的成员',
    rotate: '每次请求轮换首位成员，均衡分配请求',
    weighted: '按成员权重随机选择首位'
  };

  function esc(value) {
    return escapeHtml(value == null ? '' : String(value));
  }

  function rgIconHtml(member) {
    const model = member && typeof member === 'object' ? member : { name: member };
    return window.ModelIcon?.modelIconHtml(model, { className: 'rg-chain__icon', escape: escapeHtml }) || '';
  }

  Object.assign(parts, {
    _rgState() {
      if (!this._routingGroupsState) {
        this._routingGroupsState = { data: null, loading: false, error: '', search: '' };
      }
      return this._routingGroupsState;
    },

    async _rgApi(path, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const headers = { ...(options.headers || {}) };
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      const init = {
        method,
        credentials: 'same-origin',
        headers: isWrite && typeof this._csrfHeaders === 'function' ? await this._csrfHeaders(headers) : headers
      };
      if (options.body !== undefined) init.body = JSON.stringify(options.body);
      const res = await fetch(path, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error || t('请求失败'));
        error.status = res.status;
        throw error;
      }
      return data;
    },

    async loadRoutingGroups() {
      const state = this._rgState();
      state.loading = true;
      state.error = '';
      this._renderRoutingGroups();
      try {
        state.data = await this._rgApi('/api/user/routing-groups');
        state.error = '';
      } catch (error) {
        state.error = error.message || t('加载路由组失败');
      } finally {
        state.loading = false;
        this._renderRoutingGroups();
      }
    },

    _rgTemplateNeedText(template) {
      const state = this._rgState();
      const needs = state.data?.template_needs || {};
      const text = needs[template.need] || template.why || '';
      return t(String(text).replace('{name}', template.of || ''));
    },

    async copyRoutingGroupRef(id) {
      const text = `group/${id}`;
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

    _rgChainHtml(members, options = {}) {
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
        return `${arrow}<span class="rg-chain__item${disabled ? ' is-disabled' : ''}" title="${esc(title)}">${rgIconHtml(item)}<span>${esc(label)}${badge}</span></span>`;
      }).join('');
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
          <div class="rg-chain">${this._rgChainHtml(template.group.members)}</div>
          <div class="rg-template-card__actions">
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.addRoutingGroupFromTemplate('${kind}')">
              <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <span>${t('添加')}</span>
            </button>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openRoutingGroupEditorFromTemplate('${kind}')">
              <span>${t('编辑后添加')}</span>
            </button>
          </div>
        </div>`;
    },

    _rgGroupCardHtml(group) {
      const id = esc(group.id);
      const routingLabel = group.routing_label || group.routing || '';
      const enabled = group.enabled !== false;
      const flags = [];
      if (group.template) flags.push(`<span class="rg-badge rg-badge--template" title="${esc(t('随当前模型目录自动更新成员'))}">${t('模板跟随')}</span>`);
      if (Array.isArray(group.rules) && group.rules.length) {
        flags.push(`<span class="rg-badge rg-badge--rule">${t('规则')} ${group.rules.length}</span>`);
      }
      if (group.classifier) flags.push(`<span class="rg-badge">${t('分类器')}</span>`);
      return `
        <div class="rg-group-card${enabled ? '' : ' is-disabled'}" data-rg-id="${id}">
          <div class="rg-group-card__head">
            <div class="rg-group-card__title-wrap">
              <div class="rg-group-card__name">
                <span>${esc(group.name)}</span>
                <span class="rg-badge">${esc(t(routingLabel))}</span>
                ${enabled ? '' : `<span class="rg-badge">${t('已停用')}</span>`}
              </div>
              <div class="rg-group-card__ref">
                <code class="rg-group-card__ref-code" title="${esc(t('在 API Key 队列、请求名映射或直接调用时使用此请求名'))}">${esc(group.ref || ('group/' + group.id))}</code>
                <button type="button" class="rg-group-card__copy" title="${esc(t('复制请求名'))}" aria-label="${esc(t('复制请求名'))}" onclick="app.copyRoutingGroupRef('${id}')">
                  <span data-fluent-icon="copy-16-regular" data-fluent-size="14" aria-hidden="true"></span>
                </button>
              </div>
              ${group.note ? `<p class="rg-group-card__note">${esc(group.note)}</p>` : ''}
            </div>
          </div>
          <div class="rg-chain">${this._rgChainHtml(group.members)}</div>
          ${flags.length ? `<div class="rg-group-card__meta">${flags.join('')}</div>` : ''}
          <div class="rg-group-card__footer">
            <div class="rg-group-card__actions">
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openRoutingGroupEditor('${id}')">
                <span data-fluent-icon="edit-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('编辑')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.toggleRoutingGroupEnabled('${id}', ${enabled ? 'false' : 'true'})">
                <span>${enabled ? t('停用') : t('启用')}</span>
              </button>
              <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="app.deleteRoutingGroup('${id}')">
                <span data-fluent-icon="delete-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('删除')}</span>
              </button>
            </div>
          </div>
        </div>`;
    },

    _rgTemplatesGridHtml() {
      const state = this._rgState();
      const templates = state.data?.templates || [];
      if (!templates.length) return '';
      return `<div class="rg-templates-grid">${templates.map(template => this._rgTemplateCardHtml(template)).join('')}</div>`;
    },

    _renderRoutingGroups() {
      const root = document.getElementById('routingGroupsRoot');
      if (!root) return;
      const state = this._rgState();
      if (state.loading && !state.data) {
        setHTML(root, `<div class="rg-hero"><h2 class="rg-title">${t('路由组')}</h2><p class="rg-subtitle">${t('加载中...')}</p></div>`);
        return;
      }
      if (state.error && !state.data) {
        setHTML(root, `<div class="rg-hero"><h2 class="rg-title">${t('路由组')}</h2>
          <div class="rg-error">${esc(state.error)}
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.loadRoutingGroups()">${t('重试')}</button>
          </div></div>`);
        return;
      }
      const data = state.data || { groups: [], templates: [] };
      const groups = Array.isArray(data.groups) ? data.groups : [];
      const query = String(state.search || '').trim().toLowerCase();
      const filtered = query
        ? groups.filter(g => `${g.name} ${g.note || ''} ${g.id}`.toLowerCase().includes(query))
        : groups;

      const templatesBlock = groups.length
        ? ''
        : `<div class="rg-templates-head">
             <h3 class="rg-templates-title">${t('从模板新建分组')}</h3>
           </div>
           ${this._rgTemplatesGridHtml()}`;

      const toolbar = groups.length
        ? `<div class="rg-toolbar">
             <div class="rg-toolbar__search">
               <blora-search id="rgSearch" value="${esc(state.search)}" label="${esc(t('搜索分组'))}" placeholder="${esc(t('搜索分组名称、备注...'))}" oninput="app.filterRoutingGroups(this.value)"></blora-search>
             </div>
             <span class="rg-toolbar__spacer"></span>
             <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openRoutingGroupTemplateDialog()">
               <span data-fluent-icon="grid-16-regular" data-fluent-size="16" aria-hidden="true"></span>
               <span>${t('从模板新建')}</span>
             </button>
             <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.openRoutingGroupEditor(null)">
               <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
               <span>${t('新建分组')}</span>
             </button>
           </div>`
        : `<div class="rg-toolbar">
             <span class="rg-toolbar__spacer"></span>
             <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.openRoutingGroupEditor(null)">
               <span data-fluent-icon="add-16-regular" data-fluent-size="16" aria-hidden="true"></span>
               <span>${t('手动新建分组')}</span>
             </button>
           </div>`;

      const listBlock = groups.length
        ? (filtered.length
          ? `<div class="rg-list">${filtered.map(g => this._rgGroupCardHtml(g)).join('')}</div>`
          : `<div class="rg-empty"><p class="rg-empty__title">${t('没有匹配的分组')}</p><p class="rg-empty__desc">${t('试试其他关键词，或清除搜索')}</p></div>`)
        : `<div class="rg-empty">
             <p class="rg-empty__title">${t('还没有路由组')}</p>
             <p class="rg-empty__desc">${t('模板会根据当前可用模型生成成员；创建后可在 API Key 队列或请求名映射中选择该分组。')}</p>
             <ol class="rg-guide">
               <li><span class="rg-guide__num">1</span><span>${t('从模板新建分组，或手动添加成员模型')}</span></li>
               <li><span class="rg-guide__num">2</span><span>${t('在 API Key 的模型队列或请求名映射中选择该分组')}</span></li>
               <li><span class="rg-guide__num">3</span><span>${esc(t('也可以直接以 group/<id> 作为请求 model 调用'))}</span></li>
             </ol>
           </div>`;

      const errorBlock = state.error ? `<div class="rg-error">${esc(state.error)}</div>` : '';

      setHTML(root, `
        <div class="rg-hero">
          <h2 class="rg-title">${t('路由组')}</h2>
          <p class="rg-subtitle">${esc(t('将多个模型组合为一个路由组，在 API Key 队列或请求名映射中作为单个模型使用，请求名为 group/<id>。'))}</p>
          ${templatesBlock}
          ${toolbar}
          ${errorBlock}
          ${listBlock}
        </div>`);
      window.FluentIcons?.mount?.(root);
      const searchEl = document.getElementById('rgSearch');
      if (searchEl && state.search) searchEl.value = state.search;
    },

    filterRoutingGroups(value) {
      const state = this._rgState();
      state.search = String(value || '');
      // 只替换列表容器，避免重建输入框导致输入丢焦点
      const root = document.getElementById('routingGroupsRoot');
      if (!root) return;
      const data = state.data || { groups: [] };
      const groups = Array.isArray(data.groups) ? data.groups : [];
      if (!groups.length) return;
      const host = root.querySelector('.rg-hero');
      const current = host?.querySelector('.rg-list, .rg-empty');
      if (!host || !current) return;
      const query = state.search.trim().toLowerCase();
      const filtered = query ? groups.filter(g => `${g.name} ${g.note || ''} ${g.id}`.toLowerCase().includes(query)) : groups;
      const html = filtered.length
        ? `<div class="rg-list">${filtered.map(g => this._rgGroupCardHtml(g)).join('')}</div>`
        : `<div class="rg-empty"><p class="rg-empty__title">${t('没有匹配的分组')}</p><p class="rg-empty__desc">${t('试试其他关键词，或清除搜索')}</p></div>`;
      const temp = document.createElement('div');
      temp.innerHTML = html;
      current.replaceWith(temp.firstElementChild);
      window.FluentIcons?.mount?.(host);
    },

    async addRoutingGroupFromTemplate(kind) {
      try {
        const result = await this._rgApi('/api/user/routing-groups', { method: 'POST', body: { fromTemplate: kind } });
        this._rgTemplateDialog?.close?.();
        this._rgTemplateDialog = null;
        this.showToast(`${t('已添加路由组')}：${result.group?.name || ''}${result.group?.ref ? `（${result.group.ref}）` : ''}`, 'success');
        await this.loadRoutingGroups();
      } catch (error) {
        this.showToast(error.message || t('添加失败'), 'error');
      }
    },

    openRoutingGroupTemplateDialog() {
      const state = this._rgState();
      const templates = state.data?.templates || [];
      const dialog = Dialog.showModal({
        title: `<span>${esc(t('从模板新建路由组'))}</span>`,
        width: 'min(880px, 96vw)',
        content: `<div class="rg-editor"><div class="rg-templates-grid">${templates.map(x => this._rgTemplateCardHtml(x)).join('')}</div></div>`
      });
      this._rgTemplateDialog = dialog;
      dialog.promise.finally(() => { if (this._rgTemplateDialog === dialog) this._rgTemplateDialog = null; });
    },

    async toggleRoutingGroupEnabled(id, enabled) {
      const state = this._rgState();
      const group = (state.data?.groups || []).find(g => String(g.id) === String(id));
      if (!group) return;
      try {
        await this._rgApi(`/api/user/routing-groups/${encodeURIComponent(id)}`, {
          method: 'PUT',
          body: {
            enabled: !!enabled,
            group: {
              name: group.name,
              note: group.note || '',
              routing: group.routing,
              members: (group.members || []).map(m => ({ model_id: m.model_id, enabled: m.enabled !== false, weight: m.weight || 1 })),
              rules: group.rules || [],
              classifier: group.classifier || '',
              template: group.template || '',
              enabled: !!enabled
            }
          }
        });
        this.showToast(enabled ? t('已启用') : t('已停用'), 'success');
        await this.loadRoutingGroups();
      } catch (error) {
        this.showToast(error.message || t('操作失败'), 'error');
      }
    },

    async deleteRoutingGroup(id) {
      const state = this._rgState();
      const group = (state.data?.groups || []).find(g => String(g.id) === String(id));
      const ok = await Dialog.confirm(t('删除路由组'), `${t('确定删除路由组')}「${group?.name || id}」？${t('使用该组的 API Key 队列会回退到下一个模型。')}`, { danger: true, confirmText: t('删除') });
      if (!ok) return;
      try {
        await this._rgApi(`/api/user/routing-groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.showToast(t('路由组已删除'), 'success');
        await this.loadRoutingGroups();
      } catch (error) {
        this.showToast(error.message || t('删除失败'), 'error');
      }
    },

    _rgStrategyHint(routing) {
      return t(RG_STRATEGY_HINTS[routing] || RG_STRATEGY_HINTS.order);
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
