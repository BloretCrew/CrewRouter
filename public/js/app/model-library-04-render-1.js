// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadProviderQuota() {
      setBloraState('providerQuotaGrid', 'loading');
      const grid = document.getElementById('providerQuotaGrid');
      if (grid && !(this._providerQuotaLoadedOnce)) {
        setHTML(grid, '<div class="model-quota-loading library-inline-loading" role="status"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>' + t('正在加载供应商额度缓存...') + '</span></div>');
      }
      const section = document.getElementById('providerQuotaSection');
      if (section && !(this._providerQuotaLoadedOnce)) section.style.display = 'block';
      try {
        const quotaRes = await fetch('/api/user/providers/quota');
        if (!quotaRes.ok) throw new Error(`${t('额度接口异常 (')}${quotaRes.status})`);
        const quotaData = await quotaRes.json();
        this._providerQuotaLoadedOnce = true;
        this.renderProviderQuota(quotaData.providers || []);
        setBloraState('providerQuotaGrid', (quotaData.providers || []).length ? 'success' : 'empty');
      } catch (e) {
        setBloraState('providerQuotaGrid', 'error');
        console.warn(t('加载供应商额度失败:'), e);
      }
    },

    _setQuotaRefreshLoading(loading) {
      const button = document.getElementById('providerQuotaRefreshBtn');
      if (!button) return;
      button.classList.toggle('is-loading', loading);
      if (loading) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
      button.disabled = loading;
      const label = loading ? t('正在刷新供应商额度，请稍候...') : t('刷新额度');
      button.setAttribute('aria-label', label);
      button.title = label;
    },

    async refreshProviderQuota() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      this._setQuotaRefreshLoading(true);
      const section = document.getElementById('providerQuotaSection');
      if (section) section.style.display = 'block';
      try {
        const quotaRes = await fetch('/api/user/providers/quota/refresh', { method: 'POST' });
        if (!quotaRes.ok) throw new Error(`${t('额度接口异常 (')}${quotaRes.status})`);
        const quotaData = await quotaRes.json();
        this._providerQuotaLoadedOnce = true;
        this.renderProviderQuota(quotaData.providers || []);
        setBloraState('providerQuotaGrid', (quotaData.providers || []).length ? 'success' : 'empty');
      } catch (e) {
        console.warn(t('刷新供应商额度失败:'), e);
      } finally {
        this._setQuotaRefreshLoading(false);
      }
    },

    _startQuotaBackgroundRefresh() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      if (!document.getElementById('providerQuotaGrid')) return null;
      this._setQuotaRefreshLoading(true);
      this._quotaRefreshPromise = fetch('/api/user/providers/quota/refresh', { method: 'POST' })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          const data = await res.json();
          this._providerQuotaLoadedOnce = true;
          this.renderProviderQuota(data.providers || []);
        })
        .catch((e) => { console.warn(t('后台刷新供应商额度失败:'), e); })
        .finally(() => {
          this._setQuotaRefreshLoading(false);
          this._quotaRefreshPromise = null;
        });
      return this._quotaRefreshPromise;
    },

    formatQuotaResetTime(resetAt) {
      if (!resetAt) return '';
      const target = new Date(resetAt);
      if (Number.isNaN(target.getTime())) return `${t('重置于')}${resetAt}`;
      const diff = target.getTime() - Date.now();
      if (diff <= 0) return t('即将重置');
      const minutes = Math.floor(diff / 60000);
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      const restMinutes = minutes % 60;
      if (days > 0) return `${days}${t('天')}${hours}${t('小时后重置')}`;
      if (hours > 0) return `${hours}${t('小时')}${restMinutes}${t('分钟后重置')}`;
      return `${Math.max(1, restMinutes)}${t('分钟后重置')}`;
    },

    renderProviderQuota(providers) {
      const section = document.getElementById('providerQuotaSection');
      const grid = document.getElementById('providerQuotaGrid');
      window.CrewRouterQuotaStats?.setProviderSummaries?.('user', providers || []);
      if (!section || !grid) return;

      if (!providers.length) {
        section.style.display = 'none';
        return;
      }

      setHTML(grid, window.CrewRouterQuotaOverview.renderProviderCards(providers, { t, escapeHtml, formatTime: value => CRTime.formatTime(value) }));
      grid.querySelectorAll('[data-quota-provider]').forEach(button => button.addEventListener('click', () => {
        window.CrewRouterQuotaStats?.open('user', button.dataset.quotaProvider);
      }));
      window.CrewRouterQuotaStats?.refresh('user');
    },

    _mlCreateFromHtml(markup) {
      if (!this._mlTemplate) this._mlTemplate = document.createElement('template');
      this._mlTemplate.innerHTML = markup;
      return this._mlTemplate.content.firstElementChild;
    },

    // Keyed 子节点协调：签名未变的节点原样保留，避免 innerHTML 整树重建、回流与图标重复挂载
    _mlBatchCreateNodes(markups) {
      if (!this._mlTemplate) this._mlTemplate = document.createElement('template');
      this._mlTemplate.innerHTML = markups.join('');
      return Array.from(this._mlTemplate.content.children);
    },

    _mlReconcileList(parent, specs) {
      if (!parent || typeof parent.insertBefore !== 'function') return [];
      const oldChildren = Array.from(parent.children || []);
      const pools = new Map();
      for (let i = 0; i < oldChildren.length; i++) {
        const el = oldChildren[i];
        const key = el._mlKey || `__other:${i}`;
        let list = pools.get(key);
        if (!list) { list = []; pools.set(key, list); }
        list.push(el);
      }

      const resolved = new Array(specs.length);
      const kept = new Set();
      const pending = [];
      for (let i = 0; i < specs.length; i++) {
        const spec = specs[i];
        if (!spec) { resolved[i] = null; continue; }
        const pool = pools.get(spec.key);
        let node = pool && pool.length ? pool.shift() : null;
        if (node && node._mlSig !== spec.sig) node = null;
        if (!node) {
          pending.push(i);
          continue;
        }
        kept.add(node);
        resolved[i] = node;
      }

      if (pending.length) {
        const markups = pending.map(i => {
          const h = specs[i].html;
          return typeof h === 'function' ? h() : h;
        });
        const created = this._mlBatchCreateNodes(markups);
        for (let k = 0; k < pending.length; k++) {
          const i = pending[k];
          const node = created[k];
          if (!node) continue;
          node._mlKey = specs[i].key;
          node._mlSig = specs[i].sig;
          kept.add(node);
          resolved[i] = node;
        }
      }

      for (const el of oldChildren) {
        if (!kept.has(el) && el.parentNode === parent) el.remove();
      }
      let nextNode = null;
      for (let i = resolved.length - 1; i >= 0; i--) {
        const node = resolved[i];
        if (!node) continue;
        if (node.parentNode !== parent || node.nextSibling !== nextNode) {
          parent.insertBefore(node, nextNode);
        }
        nextNode = node;
      }
      if (pending.length && window.FluentIcons?.mount) window.FluentIcons.mount(parent);
      return resolved;
    },

    _renderAutoSystemPanel(provider) {
      if (!provider?.is_auto_system) return '';
      const s = provider.auto_system && typeof provider.auto_system === 'object' ? provider.auto_system : {};
      const status = s.status || 'empty';
      const statusText = {
        ready: t('运行中'),
        degraded: t('降级可用'),
        empty: t('等待数据'),
        unavailable: t('暂不可用'),
        disabled: t('已关闭'),
      }[status] || status;
      const prefs = s.preferences || {};
      const strategy = prefs.strategy || s.strategy || 'weighted';
      const rulesEnabled = prefs.rules_enabled !== false;
      const staysEnabled = prefs.stays !== false;
      const options = [
        ['weighted', t('按使用占比')],
        ['order', t('最常用优先')],
        ['rotate', t('轮流使用')],
        ['fastest', t('速度优先')],
        ['smart', t('套餐额度优先')],
        ['pace', t('消耗节奏优先')],
      ];
      const members = (Array.isArray(s.members) && s.members.length ? s.members : (s.snapshot_members || []));
      const membersHtml = members.length
        ? members.map(m => `<span class="ml-auto-member" title="${escapeHtml(m.provider_name || '')}">${escapeHtml(m.name || m.model_id)}${m.share != null ? ` · ${escapeHtml(String(m.share))}%` : (m.requests != null ? ` · ${escapeHtml(String(m.requests))} ${t('次')}` : '')}</span>`).join('')
        : '';
      const updatedAt = s.computed_at ? new Date(s.computed_at).toLocaleString() : '';
      return `
        <div class="ml-auto-system-panel" data-auto-system-status="${escapeHtml(status)}">
          <div class="ml-auto-system-head">
            <span class="blora-tag" data-variant="${status === 'ready' ? 'success' : status === 'degraded' ? 'warning' : 'neutral'}">${escapeHtml(statusText)}</span>
            ${s.reason ? `<span class="ml-auto-reason">${escapeHtml(s.reason)}</span>` : ''}
            ${updatedAt ? `<span class="ml-auto-updated">${escapeHtml(t('刷新于'))} ${escapeHtml(updatedAt)}</span>` : ''}
          </div>
          <div class="ml-auto-system-controls">
            <label class="ml-auto-control">
              <span>${t('策略')}</span>
              <select onchange="event.stopPropagation();app.setAutoSystemStrategy(this.value)">
                ${options.map(([value, label]) => `<option value="${value}" ${value === strategy ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}
              </select>
            </label>
            <label class="ml-auto-control ml-auto-check">
              <input type="checkbox" ${rulesEnabled ? 'checked' : ''} onchange="event.stopPropagation();app.setAutoSystemRules(this.checked)">
              <span>${t('自动任务规则')}</span>
            </label>
            <label class="ml-auto-control ml-auto-check">
              <input type="checkbox" ${staysEnabled ? 'checked' : ''} onchange="event.stopPropagation();app.setAutoSystemSession(this.checked)">
              <span>${t('会话保持')}</span>
            </label>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="event.stopPropagation();app.refreshAutoSystem()">${t('立即刷新')}</button>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="event.stopPropagation();app.copyAutoSystem()">${t('复制为我的路由组')}</button>
            <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="event.stopPropagation();app.disableAutoSystem()">${t('关闭自动系统')}</button>
          </div>
          ${membersHtml ? `<div class="ml-auto-members">${membersHtml}</div>` : ''}
        </div>`;
    },

    _syncAutoSystemPanel(providerEl, provider) {
      if (!providerEl || !provider?.is_auto_system) return;
      const host = providerEl.querySelector(':scope > .ml-auto-system-panel-host');
      if (!host) return;
      const state = provider.auto_system && typeof provider.auto_system === 'object' ? provider.auto_system : {};
      const sig = JSON.stringify([
        state.status, state.reason, state.computed_at, state.preferences, state.members, state.snapshot_members,
        provider.provider_notes, document.documentElement?.lang,
      ]);
      if (host._mlAutoSig === sig) return;
      setHTML(host, this._renderAutoSystemPanel(provider));
      host._mlAutoSig = sig;
    },

    _renderLibraryProviderTitleHtml(provider, isProviderDisabled, isProviderHidden, team) {
      return `
                    <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                    ${this._mlClass(renderProviderNameTag(provider.provider_name, { tag: false }))}
                    ${this._renderLibraryTestSummaryTag(provider)}
                    ${(provider.tags || []).map(tg =>
                      `<span class="blora-tag" data-variant="info">${escapeHtml(tg.name)}</span>`
                    ).join('')}
                    ${this._renderLibraryMoveControls('provider', team.team_id, provider.provider_id)}
                    ${isProviderDisabled ? '<span class="blora-tag" data-variant="danger">' + t('已禁用') + '</span>' : ''}
                    ${isProviderHidden ? '<span class="blora-tag" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
                `;
    },

    _renderLibraryProviderBlockHtml(team, provider, teamIndex, providerIndex) {
      const isProviderDisabled = provider.provider_enabled === false;
      const isProviderHidden = !!provider.is_hidden;
      const providerKey = `${team.team_id}::${provider.provider_id}`;
      const hasModels = provider.models_loaded && provider.models && provider.models.length > 0;
      const displayCount = this.libraryShowHidden
        ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
        : (provider.visible_model_count != null ? provider.visible_model_count
          : (provider.model_count != null
            ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
            : (provider.models ? provider.models.length : 0)));
      return `
              <div class="model-library-provider collapsed ${isProviderDisabled ? 'provider-disabled' : ''} ${isProviderHidden ? 'provider-hidden' : ''}" data-provider-index="${teamIndex}-${providerIndex}" data-team-id="${escapeHtml(String(team.team_id))}" data-provider-id="${escapeHtml(String(provider.provider_id))}" style="${isProviderDisabled ? 'position:relative;' : ''}">
                ${isProviderDisabled ? '<div class="provider-disabled-overlay"></div>' : ''}
                <div class="model-library-provider-header" onclick="app.toggleProvider(${teamIndex}, ${providerIndex})">
                  <div class="model-library-provider-title">
                    ${this._renderLibraryProviderTitleHtml(provider, isProviderDisabled, isProviderHidden, team)}
                  </div>
                  <div class="model-library-provider-actions">
                    <span class="lib-ping" data-provider-id="${escapeHtml(String(provider.provider_id))}"></span>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('检测连通性')}" aria-label="${t('检测连通性')}" onclick="event.stopPropagation();app.pingLibraryProvider('${this._jsString(provider.provider_id)}')"><span data-fluent-icon="plug-connected-20-regular" data-fluent-size="20" aria-hidden="true"></span></button>
                    ${this._renderLibraryMoreMenuTrigger({ kind: 'provider' })}
                    <span class="ml-provider-model-count">${displayCount} ${t('个模型')}</span>
                  </div>
                </div>
                ${provider.is_auto_system ? `<div class="ml-auto-system-panel-host">${this._renderAutoSystemPanel(provider)}</div>` : ''}
                <div class="ml-provider-quota-summary" data-provider-quota-summary data-provider-id="${escapeHtml(String(provider.provider_id))}" hidden></div>
                <div class="model-library-list" aria-hidden="true">
                    <div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                        <span class="placeholder-text">${hasModels ? `${provider.models.length} ${t('个模型')}` : (provider.models_loaded ? t('该供应商下暂无模型') : t('加载中…'))}</span>
                    </div>
                </div>
              </div>`;
    },

    _syncProviderHeaderDom(providerEl, team, provider, teamIndex, providerIndex) {
      const providerIndexText = `${teamIndex}-${providerIndex}`;
      if (providerEl.dataset.providerIndex !== providerIndexText) providerEl.dataset.providerIndex = providerIndexText;
      const header = providerEl.querySelector(':scope > .model-library-provider-header');
      const onclickText = `app.toggleProvider(${teamIndex}, ${providerIndex})`;
      if (header && header.getAttribute('onclick') !== onclickText) header.setAttribute('onclick', onclickText);

      const isProviderDisabled = provider.provider_enabled === false;
      const isProviderHidden = !!provider.is_hidden;
      const displayCount = this.libraryShowHidden
        ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
        : (provider.visible_model_count != null ? provider.visible_model_count
          : (provider.model_count != null
            ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
            : (provider.models ? provider.models.length : 0)));
      const summary = provider.test_summary || {};
      const headerSig = [
        provider.provider_name, isProviderDisabled ? 1 : 0, isProviderHidden ? 1 : 0,
        displayCount, this.libraryReorderMode ? 1 : 0, this.libraryShowHidden ? 1 : 0,
        (provider.tags || []).map(tg => `${tg.id}:${tg.name}`).join(','),
        summary.tested, summary.success, summary.failed, summary.untested, summary.total,
        summary.avg_latency_ms, summary.avg_tokens_per_second, summary.latest_tested_at
      ].join('|');
      if (providerEl._mlHeaderSig !== headerSig) {
        const title = providerEl.querySelector('.model-library-provider-title');
        if (title) {
          setHTML(title, this._renderLibraryProviderTitleHtml(provider, isProviderDisabled, isProviderHidden, team));
          if (window.FluentIcons?.mount) window.FluentIcons.mount(title);
        }
        providerEl.classList.toggle('provider-disabled', isProviderDisabled);
        providerEl.classList.toggle('provider-hidden', isProviderHidden);
        if (isProviderDisabled) {
          if (!providerEl.querySelector(':scope > .provider-disabled-overlay')) {
            providerEl.insertAdjacentHTML('afterbegin', '<div class="provider-disabled-overlay"></div>');
          }
        } else {
          providerEl.querySelector(':scope > .provider-disabled-overlay')?.remove();
        }
        providerEl._mlHeaderSig = headerSig;
      }

      const countEl = providerEl.querySelector('.ml-provider-model-count');
      if (countEl) {
        const text = `${displayCount} ${t('个模型')}`;
        if (countEl.textContent !== text) countEl.textContent = text;
      }
    },

    _mlProviderCount(provider) {
      return this.libraryShowHidden
        ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
        : (provider.visible_model_count != null ? provider.visible_model_count
          : (provider.model_count != null
            ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
            : (provider.models ? provider.models.length : 0)));
    },

    _mlRenderProviderListPlaceholder(pEl, provider, teamId, providerId) {
      const listEl = pEl.querySelector('.model-library-list');
      if (!listEl) return;
      const text = provider.models_loaded
        ? (this.librarySearch || this.librarySeriesFilter !== 'all' || this.libraryTestFilter !== 'all' ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型'))
        : t('加载中…');
      const html = `<div class="model-library-placeholder" data-placeholder="${escapeHtml(`${teamId}::${providerId}`)}"><span class="placeholder-text">${escapeHtml(text)}</span></div>`;
      if (listEl._mlPlaceholderHtml === html && listEl.querySelector('.model-library-placeholder')) return;
      setHTML(listEl, html);
      listEl._mlPlaceholderHtml = html;
      listEl._mlListSig = '';
    },

    _mlSyncProviderContent(pEl, filteredTeam, filteredProvider, teamIndex, providerIndex) {
      const teamId = filteredTeam.team_id;
      const providerId = filteredProvider.provider_id;
      this._syncProviderHeaderDom(pEl, filteredTeam, filteredProvider, teamIndex, providerIndex);
      const orig = this._findLibraryTeamProvider ? this._findLibraryTeamProvider(teamId, providerId) : null;
      const srcTeam = orig?.team || filteredTeam;
      const srcProvider = orig?.provider || filteredProvider;
      this._syncAutoSystemPanel(pEl, srcProvider);
      if (filteredProvider.models_loaded && srcProvider.models_loaded) {
        this._renderProviderModelsInto(pEl, { ...srcProvider, models: filteredProvider.models }, srcTeam);
      } else if (!srcProvider.models_loaded) {
        this._mlRenderProviderListPlaceholder(pEl, filteredProvider, teamId, providerId);
      } else {
        this._renderProviderModelsInto(pEl, filteredProvider, srcTeam);
      }
    },

    _mlStarredCardSpecs(starredModels, currentModel) {
      return (starredModels || []).map(model => {
        const team = {
          team_id: model.team_id,
          team_name: model.team_name,
          is_personal: model.is_personal
        };
        const isDisabled = model.provider_enabled === false;
        const subtitle = model.team_name ? `<span>${escapeHtml(model.team_name)}</span>` : '';
        const sig = this._mlCardSig(model, team, currentModel, isDisabled, { subtitle });
        return {
          key: `m:${model.team_id}::${model.model_id || model.id}`,
          sig,
          html: () => this._renderModelLibraryItem(model, team, currentModel, isDisabled, { subtitle })
        };
      });
    },

    _mlSyncStarredSection(sectionEl, starredModels, currentModel) {
      if (!sectionEl) return;
      sectionEl._mlKey = '__starred__';
      sectionEl._mlSig = '__starred__';
      const specs = this._mlStarredCardSpecs(starredModels, currentModel);
      const listEl = sectionEl.querySelector('.model-library-list');
      if (listEl) this._mlReconcileList(listEl, specs);
      const badge = sectionEl.querySelector('.blora-badge');
      if (badge && badge.textContent !== String(starredModels.length)) badge.textContent = String(starredModels.length);
      const countEl = sectionEl.querySelector('.ml-provider-model-count');
      const countText = `${starredModels.length} ${t('个模型')}`;
      if (countEl && countEl.textContent !== countText) countEl.textContent = countText;
    },

    renderModelLibrary(libraryData, currentModel) {
      const container = document.getElementById('modelLibraryContent');

      // 无 API Key 时优先引导创建（仍展示模型列表时在绑定栏提示）
      const noKeys = !this._libraryKeys || this._libraryKeys.length === 0;
      // Key 全部被关闭时，引导动作是去启用而不是去创建
      const keyCtaHtml = noKeys
        ? `<button type="button" onclick="app.navigateTo('apiKeys')">${this._libraryNoAiKeys ? t('去配置 AI 权限') : this._libraryAllKeysClosed ? t('去启用 API Key') : t('创建 API Key')}</button>`
        : '';

      const starredModels = libraryData.starred_models || [];

      // 检查是否有 Team
      if ((!libraryData.teams || libraryData.teams.length === 0) && !starredModels.length) {
        setHTML(container, `
          <div class="model-library-empty">
            <blora-empty title="${escapeHtml(t('暂无可用模型'))}" description="${escapeHtml(t('请联系管理员添加模型或加入 Team，也可添加自己的供应商'))}"></blora-empty>
            <div class="model-library-empty-actions">
              ${keyCtaHtml}
              <button type="button" onclick="app.showAddProviderModal()">${t('添加供应商')}</button>
              <button type="button" onclick="app.navigateTo('myUpstream')">${t('管理我的上游')}</button>
            </div>
          </div>
        `);
        this._syncLibraryLazyMenuRestore?.();
        return;
      }

      // 检查是否有模型
      const hasModels = (libraryData.teams || []).some(t => t.providers && t.providers.length > 0);
      if (!hasModels && !starredModels.length) {
        setHTML(container, `
          <div class="model-library-empty">
            <blora-empty title="${escapeHtml(t('暂无可用模型'))}" description="${escapeHtml(t('可调整筛选，或添加自己的上游供应商导入模型'))}"></blora-empty>
            <div class="model-library-empty-actions">
              ${keyCtaHtml}
              <button type="button" onclick="app.showAddProviderModal()">${t('添加供应商')}</button>
            </div>
          </div>
        `);
        this._syncLibraryLazyMenuRestore?.();
        return;
      }

      // 无真实 DOM 环境（单元测试桩）时走原有字符串整体写入
      if (!container || typeof container.insertBefore !== 'function' || typeof document?.createElement !== 'function' || typeof this._mlReconcileList !== 'function') {
        setHTML(container, (starredModels.length ? this._renderStarredModelsSection(starredModels, currentModel) : '') + (libraryData.teams || []).map((team, teamIndex) => {
          if (!team.providers || team.providers.length === 0) return '';
          return `
          <div class="model-library-team" data-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleTeam(${teamIndex})">
              <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              ${this._renderLibraryMoveControls('team', team.team_id)}
              <span class="ml-header-spacer"></span>
              ${this._renderLibraryMoreMenu([{ label: t('测试全部'), icon: 'test', onClick: `app.testTeamModels('${this._jsString(team.team_id)}')` }], { variant: 'secondary' })}
            </div>
            <div class="model-library-team-content">
              ${team.providers.map((provider, providerIndex) => this._renderLibraryProviderBlockHtml(team, provider, teamIndex, providerIndex)).join('')}
            </div>
          </div>`;
        }).join(''));
        window.FluentIcons?.mount(container);
        window.CrewRouterQuotaStats?.syncSummaries?.('user');
        this.refreshModelTestResults?.();
        return;
      }

      // 增量结构协调：按 key 复用 Team / 供应商外框，折叠态与已渲染列表自然保留
      const teams = (libraryData.teams || []).filter(team => team.providers && team.providers.length > 0);
      const sectionSpecs = [];
      if (starredModels.length) {
        sectionSpecs.push({
          key: '__starred__',
          sig: '__starred__',
          html: () => this._renderStarredModelsSection(starredModels, currentModel)
        });
      }
      teams.forEach((team, teamIndex) => {
        const teamHeaderInner = () => `
              <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              ${this._renderLibraryMoveControls('team', team.team_id)}
              <span class="ml-header-spacer"></span>
              ${this._renderLibraryMoreMenuTrigger({ kind: 'team' })}
          `;
        sectionSpecs.push({
          key: `team:${team.team_id}`,
          sig: '__team_outer__',
          team,
          teamIndex,
          teamHeaderInner,
          html: () => `
          <div class="model-library-team" data-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleTeam(${teamIndex})">${teamHeaderInner()}</div>
            <div class="model-library-team-content"></div>
          </div>`
        });
      });

      const resolvedSections = this._mlReconcileList(container, sectionSpecs);
      let starredEl = null;
      for (let i = 0; i < resolvedSections.length; i++) {
        const sectionEl = resolvedSections[i];
        const spec = sectionSpecs[i];
        if (spec.key === '__starred__') {
          starredEl = sectionEl;
          this._mlSyncStarredSection(sectionEl, starredModels, currentModel);
          continue;
        }
        const { team, teamIndex } = spec;
        if (sectionEl.dataset.teamIndex !== String(teamIndex)) sectionEl.dataset.teamIndex = String(teamIndex);
        const header = sectionEl.querySelector(':scope > .model-library-team-header');
        if (header) {
          const onclickText = `app.toggleTeam(${teamIndex})`;
          if (header.getAttribute('onclick') !== onclickText) header.setAttribute('onclick', onclickText);
          const teamHeaderSig = `${team.team_name}|${team.is_personal ? 1 : 0}|${team.is_default ? 1 : 0}|${this.libraryReorderMode ? 1 : 0}`;
          if (sectionEl._mlTeamHeaderSig !== teamHeaderSig) {
            setHTML(header, spec.teamHeaderInner());
            window.FluentIcons?.mount?.(header);
            sectionEl._mlTeamHeaderSig = teamHeaderSig;
          }
        }
        const content = sectionEl.querySelector(':scope > .model-library-team-content');
        if (content) {
          const providerSpecs = team.providers.map((provider, providerIndex) => ({
            key: `${team.team_id}::${provider.provider_id}`,
            sig: '__provider_outer__',
            provider,
            providerIndex,
            html: () => this._renderLibraryProviderBlockHtml(team, provider, teamIndex, providerIndex)
          }));
          const resolvedProviders = this._mlReconcileList(content, providerSpecs);
          for (let j = 0; j < resolvedProviders.length; j++) {
            this._mlSyncProviderContent(resolvedProviders[j], team, providerSpecs[j].provider, teamIndex, providerSpecs[j].providerIndex);
          }
        }
      }
      this._mlStarredEl = starredEl;
      this._syncLibraryLazyMenuRestore?.();
      this._scheduleIdleMultiplierBubbles?.();
      window.CrewRouterQuotaStats?.syncSummaries?.('user');
      this.refreshModelTestResults?.();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
