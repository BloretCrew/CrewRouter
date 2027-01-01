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
      const state = provider.auto_system && typeof provider.auto_system === 'object' ? provider.auto_system : {};
      const groups = this._autoSystemGroups ? this._autoSystemGroups(state) : (state.groups || []);
      const statusInfo = this._autoSystemStatusInfo
        ? this._autoSystemStatusInfo(groups, state)
        : { key: state.status || 'empty', text: state.status || 'empty', variant: 'neutral' };
      const comboCount = groups.filter(group => ['ready', 'degraded', 'unavailable'].includes(group?.status)).length;
      const computedTimes = groups.map(group => group?.computed_at).filter(Boolean)
        .map(value => new Date(value).getTime()).filter(Number.isFinite);
      const updatedAt = computedTimes.length ? new Date(Math.max(...computedTimes)).toLocaleString() : '';
      return `
        <div class="ml-auto-system-summary" data-auto-system-status="${escapeHtml(statusInfo.key)}">
          <div class="ml-auto-system-summary__main">
            <span class="blora-tag" data-variant="${escapeHtml(statusInfo.variant)}">${escapeHtml(statusInfo.text)}</span>
            <span class="ml-auto-system-summary__count">${escapeHtml(String(comboCount))} ${t('个组合')}</span>
            ${updatedAt ? `<span class="ml-auto-updated">${escapeHtml(t('刷新于'))} ${escapeHtml(updatedAt)}</span>` : ''}
          </div>
          <button type="button" class="blora-button ml-auto-system-summary__settings" data-variant="secondary" data-size="sm" onclick="event.stopPropagation();app.openAutoSystemSettings()">
            <span data-fluent-icon="settings-20-regular" data-fluent-size="16" aria-hidden="true"></span>
            <span>${t('设置')}</span>
          </button>
        </div>`;
    },

    _syncAutoSystemPanel(providerEl, provider) {
      if (!providerEl || !provider?.is_auto_system) return;
      const host = providerEl.querySelector(':scope > .ml-auto-system-panel-host');
      if (!host) return;
      const state = provider.auto_system && typeof provider.auto_system === 'object' ? provider.auto_system : {};
      const groups = Array.isArray(state.groups) ? state.groups : [];
      const sig = JSON.stringify([
        state.enabled, state.status, state.reason, state.computed_at,
        groups.map(group => [
          group.variant, group.status, group.reason, group.computed_at,
          group.members, group.snapshot_members, group.preferences,
        ]),
        provider.provider_notes, document.documentElement?.lang,
      ]);
      if (host._mlAutoSig === sig) return;
      setHTML(host, this._renderAutoSystemPanel(provider));
      if (window.FluentIcons?.mount) window.FluentIcons.mount(host);
      host._mlAutoSig = sig;
    },

    async refreshAutoRoute(button) {
      const btn = button || document.getElementById('autoRouteRefreshBtn');
      if (btn) {
        btn.classList.add('is-loading');
        btn.setAttribute('aria-busy', 'true');
        btn.disabled = true;
      }
      try {
        await this.refreshAutoSystem();
      } finally {
        if (btn) {
          btn.classList.remove('is-loading');
          btn.removeAttribute('aria-busy');
          btn.disabled = false;
        }
      }
    },

    _autoRouteSectionMarkup() {
      return `<section id="autoRouteSection" class="ml-model-quota-section ml-auto-route-section" data-liquid-surface="panel" aria-labelledby="autoRouteSectionTitle" style="display:none;">
          <div class="ml-model-quota-section-header ml-auto-route-header">
            <div class="ml-model-quota-title" role="button" tabindex="0" aria-expanded="true" onclick="app.toggleModelLibrarySection(this)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();app.toggleModelLibrarySection(this);}">
              <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3 id="autoRouteSectionTitle"><span data-i18n="自动路由">${escapeHtml(t('自动路由'))}</span></h3>
            </div>
            <div class="ml-auto-route-actions" style="display:flex;flex:none;align-items:center;gap:8px;">
              <button type="button" id="autoRouteRefreshBtn" class="ml-model-quota-refresh" onclick="app.refreshAutoRoute(this)" title="${escapeHtml(t('刷新'))}" aria-label="${escapeHtml(t('刷新'))}"><span data-fluent-icon="arrow-sync-16-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-loading-spinner sm" aria-hidden="true"></span></button>
              <button type="button" class="blora-button ml-auto-system-summary__settings ml-auto-route-settings" data-variant="secondary" data-size="sm" onclick="app.openAutoSystemSettings()">
                <span data-fluent-icon="settings-20-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${escapeHtml(t('设置'))}</span>
              </button>
            </div>
          </div>
          <div class="ml-auto-route-content">
            <div id="autoRouteGrid" class="ml-auto-route-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(var(--ml-card-min,264px),1fr));gap:12px;padding-inline:4px;"></div>
            <div id="autoRouteFooter" class="ml-auto-route-footer" style="display:none;justify-content:center;padding-top:12px;"></div>
            <div id="autoRouteEmpty" class="ml-auto-route-empty" style="display:none;padding:24px 16px;border:1px dashed var(--lg-glass-border);border-radius:16px;color:var(--lg-fg-secondary);text-align:center;"></div>
          </div>
        </section>`;
    },

    _ensureAutoRouteSection() {
      const existing = document.getElementById('autoRouteSection');
      if (existing) return existing;
      const quotaSection = document.getElementById('providerQuotaSection');
      if (!quotaSection?.parentNode || typeof document.createElement !== 'function') return null;
      const tpl = document.createElement('template');
      tpl.innerHTML = this._autoRouteSectionMarkup();
      const section = tpl.content?.firstElementChild || tpl.firstElementChild;
      if (!section) return null;
      quotaSection.insertAdjacentElement('afterend', section);
      window.FluentIcons?.mount?.(section);
      return section;
    },

    toggleAutoRouteExpanded() {
      this._autoRouteExpanded = !this._autoRouteExpanded;
      this._renderAutoRouteSection();
    },

    // 卡片顺序沿用后端分组排序（常用/最近使用组合在前），单行容量由网格宽度决定
    _autoRouteRowCapacity(grid) {
      if (!grid) return 4;
      const rect = typeof grid.getBoundingClientRect === 'function' ? grid.getBoundingClientRect() : null;
      const width = grid.clientWidth || rect?.width || grid.parentElement?.clientWidth || 0;
      if (!width) return 4;
      const win = grid.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
      const styles = win?.getComputedStyle ? win.getComputedStyle(grid) : null;
      const cardMin = parseFloat(styles?.getPropertyValue?.('--ml-card-min')) || 264;
      const gap = parseFloat(styles?.columnGap || styles?.gap) || 12;
      const padX = (parseFloat(styles?.paddingLeft) || 0) + (parseFloat(styles?.paddingRight) || 0);
      const innerWidth = Math.max(cardMin, width - padX);
      return Math.max(1, Math.floor((innerWidth + gap) / (cardMin + gap)));
    },

    _bindAutoRouteGridResize(grid) {
      if (typeof ResizeObserver !== 'function' || !grid) return;
      if (this._autoRouteGridResizeObserver && this._autoRouteResizeTarget === grid) return;
      this._autoRouteGridResizeObserver?.disconnect?.();
      const observer = new ResizeObserver(() => {
        if (grid.style?.display === 'none') return;
        if (this._autoRouteRowCapacity(grid) !== this._autoRouteLastCapacity) {
          this._renderAutoRouteSection();
        }
      });
      observer.observe(grid);
      this._autoRouteGridResizeObserver = observer;
      this._autoRouteResizeTarget = grid;
    },

    _ensureAutoRouteFooter(grid) {
      if (!grid?.parentNode) return null;
      let footer = document.getElementById('autoRouteFooter');
      if (footer && footer.parentNode === grid.parentNode) return footer;
      if (!footer && typeof document.createElement === 'function') {
        footer = document.createElement('div');
        footer.id = 'autoRouteFooter';
        footer.className = 'ml-auto-route-footer';
        footer.style.cssText = 'display:none;justify-content:center;padding-top:12px;';
      }
      if (!footer) return null;
      if (typeof grid.insertAdjacentElement === 'function') grid.insertAdjacentElement('afterend', footer);
      else if (typeof grid.parentNode.appendChild === 'function') grid.parentNode.appendChild(footer);
      else if (typeof grid.parentNode.insertBefore === 'function') grid.parentNode.insertBefore(footer, null);
      return footer;
    },

    _renderAutoRouteFooter(grid, totalCount, collapsedLimit) {
      const footer = this._ensureAutoRouteFooter(grid);
      if (!footer) return;
      const hiddenCount = Math.max(0, totalCount - collapsedLimit);
      if (!hiddenCount) {
        footer.style.display = 'none';
        footer.innerHTML = '';
        footer._mlAutoRouteFooterHtml = '';
        return;
      }
      const expanded = !!this._autoRouteExpanded;
      const label = expanded
        ? t('收起')
        : t('展开剩下 {count} 个自动路由', { count: hiddenCount });
      const html = `<button type="button" class="blora-button ml-auto-route-expand-btn" data-variant="ghost" data-size="sm" aria-expanded="${expanded}" onclick="app.toggleAutoRouteExpanded()">${escapeHtml(label)}</button>`;
      footer.style.display = 'flex';
      if (footer._mlAutoRouteFooterHtml !== html) {
        footer.innerHTML = html;
        footer._mlAutoRouteFooterHtml = html;
        window.FluentIcons?.mount?.(footer);
      }
    },

    _renderAutoRouteSection() {
      const state = this._libraryData?.auto_system || this._autoRouteProvider?.auto_system || null;
      const existing = document.getElementById('autoRouteSection');
      if (!state && !this._autoRouteProvider) {
        if (existing) existing.style.display = 'none';
        return;
      }
      const section = this._ensureAutoRouteSection();
      if (!section) return;

      // 搜索或定向筛选时聚焦下方筛选结果，避免独立分类与搜索结果重复或干扰筛选
      const directoryFilterActive =
        (this.libraryTeamFilter && this.libraryTeamFilter !== 'all') ||
        (this.libraryProviderFilter && this.libraryProviderFilter !== 'all') ||
        (this.libraryProviderTagFilter && this.libraryProviderTagFilter !== 'all') ||
        (this.libraryFormatFilter && this.libraryFormatFilter !== 'all');
      if (directoryFilterActive || this._shouldUseLibraryGlobalSearch?.()) {
        section.style.display = 'none';
        return;
      }

      section.style.display = 'block';
      // 清理旧壳模板中可能残留的状态摘要节点（运行状态 / 组合数 / 刷新时间不再展示）
      section.querySelector?.('#autoRouteSummary')?.remove?.();
      const provider = this._autoRouteProvider || { is_auto_system: true, provider_id: '__auto__', auto_system: state || {}, models: [] };

      const models = (Array.isArray(provider.models) ? provider.models : []).filter(m => this.libraryShowHidden || !m.is_hidden);
      const grid = document.getElementById('autoRouteGrid');
      const emptyEl = document.getElementById('autoRouteEmpty');
      const team = this._autoRouteTeam || { team_id: '', is_personal: true };
      const currentModel = this._libraryCurrentModel;

      if (grid) grid.style.display = models.length ? 'grid' : 'none';
      const visibleLimit = models.length ? Math.min(models.length, this._autoRouteRowCapacity(grid)) : 0;
      this._autoRouteLastCapacity = visibleLimit;
      const expanded = !!this._autoRouteExpanded;
      const visibleModels = expanded ? models : models.slice(0, visibleLimit);
      if (grid) this._bindAutoRouteGridResize(grid);
      this._renderAutoRouteFooter(grid, models.length, visibleLimit);
      if (emptyEl) {
        emptyEl.style.display = models.length ? 'none' : 'block';
        if (!models.length) {
          const enabled = state ? state.enabled !== false && state.status !== 'disabled' : true;
          const message = enabled
            ? (state?.reason || t('最近 14 天使用较多的模型达到 2 个后自动生成'))
            : (state?.reason || t('自动系统已关闭'));
          const emptyHtml = `<div class="ml-auto-route-empty-inner"><p>${escapeHtml(message)}</p>${
            enabled ? '' : `<button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.enableAutoSystem()">${t('开启自动系统')}</button>`
          }</div>`;
          if (emptyEl._mlAutoRouteEmptyHtml !== emptyHtml) {
            setHTML(emptyEl, emptyHtml);
            emptyEl._mlAutoRouteEmptyHtml = emptyHtml;
            window.FluentIcons?.mount?.(emptyEl);
          }
        }
      }

      if (grid && visibleModels.length) {
        const opts = { showProvider: false };
        const cardSig = this._mlCardSig
          ? (m) => this._mlCardSig(m, team, currentModel, false, opts)
          : (m) => JSON.stringify(m);
        if (typeof this._mlReconcileList === 'function' && typeof grid.insertBefore === 'function') {
          const specs = visibleModels.map(m => ({
            key: `m:${m.model_id || m.id}`,
            sig: cardSig(m),
            html: () => this._renderModelLibraryItem(m, team, currentModel, false, opts)
          }));
          this._mlReconcileList(grid, specs);
        } else if (typeof setHTML === 'function') {
          setHTML(grid, visibleModels.map(m => this._renderModelLibraryItem(m, team, currentModel, false, opts)).join(''));
        }
        grid.querySelectorAll?.('.library-drag-handle').forEach(el => el.remove());
        this._scheduleIdleMultiplierBubbles?.();
        this._loadModelUptimeForIds?.(visibleModels.map(m => m.model_id || m.id));
        this.refreshModelTestResults?.();
      }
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

    _renderLibraryProviderActionsHtml(team, provider, displayCount, isProviderHidden) {
      if (!this.librarySectionEditMode) {
        return `
                    <span class="lib-ping" data-provider-id="${escapeHtml(String(provider.provider_id))}"></span>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('检测连通性')}" aria-label="${t('检测连通性')}" onclick="event.stopPropagation();app.pingLibraryProvider('${this._jsString(provider.provider_id)}')"><span data-fluent-icon="plug-connected-20-regular" data-fluent-size="20" aria-hidden="true"></span></button>
                    ${this._renderLibraryMoreMenuTrigger({ kind: 'provider' })}
                    <span class="ml-provider-model-count">${displayCount} ${t('个模型')}</span>`;
      }
      const teamIdJs = this._jsString(String(team.team_id));
      const providerIdJs = this._jsString(String(provider.provider_id));
      const eyeIcon = isProviderHidden ? 'eye-off-16-regular' : 'eye-16-regular';
      const eyeLabel = isProviderHidden ? t('取消隐藏') : t('隐藏此供应商');
      return `
                    <span class="ml-provider-model-count">${displayCount} ${t('个模型')}</span>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${eyeLabel}" aria-label="${eyeLabel}" onclick="event.stopPropagation();app.hideLibraryProvider('${teamIdJs}', '${providerIdJs}', ${isProviderHidden ? 'false' : 'true'})"><span data-fluent-icon="${eyeIcon}" data-fluent-size="16" aria-hidden="true"></span></button>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('上移')}" aria-label="${t('上移')}" onclick="event.stopPropagation();app.moveLibraryProvider('${teamIdJs}', '${providerIdJs}', -1)"><span data-fluent-icon="arrow-up-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('下移')}" aria-label="${t('下移')}" onclick="event.stopPropagation();app.moveLibraryProvider('${teamIdJs}', '${providerIdJs}', 1)"><span data-fluent-icon="arrow-down-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`;
    },

    _renderLibraryTeamHeaderEditControls(team) {
      if (!this.librarySectionEditMode) return '';
      const srcTeam = (this._libraryData?.teams || []).find(tm => String(tm.team_id) === String(team.team_id)) || team;
      const providers = (srcTeam.providers || []).filter(p => !p.is_auto_system);
      const allHidden = providers.length > 0 && providers.every(p => !!p.is_hidden);
      const someHidden = !allHidden && providers.some(p => !!p.is_hidden);
      const teamIdJs = this._jsString(String(team.team_id));
      const eyeIcon = allHidden ? 'eye-off-16-regular' : 'eye-16-regular';
      const baseEyeLabel = allHidden ? t('显示全部供应商') : t('隐藏全部供应商');
      const eyeLabel = someHidden ? `${t('部分隐藏')} · ${baseEyeLabel}` : baseEyeLabel;
      return `
              <span style="display:inline-flex;align-items:center;gap:2px;">
                <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${eyeLabel}" aria-label="${eyeLabel}" onclick="event.stopPropagation();app.toggleLibrarySectionTeamHidden('${teamIdJs}')"><span data-fluent-icon="${eyeIcon}" data-fluent-size="16" aria-hidden="true"></span></button>
                <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('上移')}" aria-label="${t('上移')}" onclick="event.stopPropagation();app.moveLibraryTeam('${teamIdJs}', -1)"><span data-fluent-icon="arrow-up-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
                <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('下移')}" aria-label="${t('下移')}" onclick="event.stopPropagation();app.moveLibraryTeam('${teamIdJs}', 1)"><span data-fluent-icon="arrow-down-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
              </span>`;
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
                  <div class="model-library-provider-actions">${this._renderLibraryProviderActionsHtml(team, provider, displayCount, isProviderHidden)}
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
        this.librarySectionEditMode ? 1 : 0,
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
        const actionsEl = providerEl.querySelector(':scope > .model-library-provider-header .model-library-provider-actions');
        if (actionsEl && (this.librarySectionEditMode || providerEl._mlActionsEditMode)) {
          setHTML(actionsEl, this._renderLibraryProviderActionsHtml(team, provider, displayCount, isProviderHidden));
          window.FluentIcons?.mount?.(actionsEl);
        }
        providerEl._mlActionsEditMode = !!this.librarySectionEditMode;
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
              ${this.librarySectionEditMode ? this._renderLibraryTeamHeaderEditControls(team) : this._renderLibraryMoreMenu([{ label: t('测试全部'), icon: 'test', onClick: `app.testTeamModels('${this._jsString(team.team_id)}')` }], { variant: 'secondary' })}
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
              ${this.librarySectionEditMode ? this._renderLibraryTeamHeaderEditControls(team) : this._renderLibraryMoreMenuTrigger({ kind: 'team' })}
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
          const teamHiddenSig = (team.providers || []).map(p => p.is_hidden ? '1' : '0').join('');
          const teamHeaderSig = `${team.team_name}|${team.is_personal ? 1 : 0}|${team.is_default ? 1 : 0}|${this.libraryReorderMode ? 1 : 0}|${this.librarySectionEditMode ? 1 : 0}|${teamHiddenSig}`;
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
