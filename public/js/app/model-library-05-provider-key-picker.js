// extracted model-library methods
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _applyUptimeCacheToDom(modelIds) {
      if (!this._uptimeCache) return;
      const requestedIds = modelIds ? new Set(modelIds.filter(Boolean).map(String)) : null;
      const cacheKeys = new Map();
      const cssEscape = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape.bind(CSS)
        : value => String(value).replace(/["\\]/g, '\\$&');
      const wrap = document.createElement('div');
      const updateNode = (el, id) => {
        const summary = this._uptimeCache[id];
        if (!summary) return;
        let cacheKey = cacheKeys.get(id);
        if (!cacheKey) {
          cacheKey = this._uptimeSummaryCacheKey
            ? this._uptimeSummaryCacheKey(summary)
            : `${this._uptimeDays}:${JSON.stringify(summary)}`;
          cacheKeys.set(id, cacheKey);
        }
        if (el.dataset && el.dataset.uptimeCacheKey === cacheKey) return;
        const name = el.getAttribute('data-uptime-name') || id;
        const html = el.closest('#modelLibraryPage')
          ? this._renderLibraryUptime(id, name, summary, { compact: !el.closest('.binding-uptime'), card: el.matches('.ml-card-uptime') })
          : this._renderModelUptimeCompact(id, name, summary);
        wrap.innerHTML = html;
        const next = wrap.firstElementChild;
        if (!next) return;
        next.dataset.uptimeCacheKey = cacheKey;
        const focused = document.activeElement === el;
        el.replaceWith(next);
        if (focused) next.focus({ preventScroll: true });
      };

      if (requestedIds && requestedIds.size <= 4) {
        for (const id of requestedIds) {
          const selector = `.model-uptime[data-uptime-model="${cssEscape(id)}"], .ml-model-uptime[data-uptime-model="${cssEscape(id)}"]`;
          document.querySelectorAll(selector).forEach(el => updateNode(el, id));
        }
        return;
      }
      document.querySelectorAll('.model-uptime[data-uptime-model], .ml-model-uptime[data-uptime-model]').forEach(el => {
        const id = String(el.getAttribute('data-uptime-model') || '');
        if (!id || (requestedIds && !requestedIds.has(id))) return;
        updateNode(el, id);
      });
    },

    async showModelUptimeDetail(modelId, modelOrName) {
      const title = document.getElementById('modelUptimeModalTitle');
      const body = document.getElementById('modelUptimeModalBody');
      if (!body) return;
      const indexed = this._getLibraryModelInfoLookup?.()?.get(String(modelId || ''))?.model || null;
      const model = modelOrName && typeof modelOrName === 'object'
        ? modelOrName
        : (indexed || this._libraryCurrentModel || null);
      const modelName = typeof modelOrName === 'string'
        ? modelOrName
        : (model?.display_name || model?.name || model?.upstream_model_id || modelId);
      const renderTitle = (resolvedModel, resolvedName) => {
        if (!title) return;
        const label = resolvedName || resolvedModel?.name || resolvedModel?.upstream_model_id || resolvedModel?.model_id || modelId;
        const icon = window.ModelIcon?.modelIconHtml?.(resolvedModel, { className: 'model-inline-icon', escape: escapeHtml }) || '';
        setHTML(title, `${icon}<span>${escapeHtml(label)}</span>${escapeHtml(t('· 调用状态（近 24 小时）'))}`);
      };
      renderTitle(model, modelName);
      setHTML(body, pageLoadingHtml(t('加载中...'), { compact: true }));
      this.showModal('modelUptimeModal');
      try {
        const providerId = model?.provider || model?.provider_id || '';
        const providerQuery = providerId ? `&provider_id=${encodeURIComponent(providerId)}` : '';
        const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/uptime?days=${this._uptimeDays}${providerQuery}`);
        if (!res.ok) throw new Error(t('加载失败'));
        const data = await res.json();
        if (!this._uptimeCache) this._uptimeCache = {};
        this._uptimeCache[modelId] = {
          uptime_pct: data.uptime_pct,
          label: data.label,
          total_success: data.total_success,
          total_fail: data.total_fail,
          spark: (data.days || []).map(d => d.status)
        };
        this._uptimeCacheFetchedAt = Date.now();
        this._applyUptimeCacheToDom([modelId]);
        const detailModel = data.model || model;
        renderTitle(detailModel, modelName);
        setHTML(body, this._renderModelUptimeDetailHtml(data, modelName || modelId, detailModel));
      } catch (e) {
        setHTML(body, `${'<div class="empty-state"><p style="color:var(--destructive);">' + t('加载失败：')}${escapeHtml(e.message || e)}</p></div>`);
      }
    },

    _renderModelUptimeDetailHtml(data, modelName, model = null) {
      const days = data.days || [];
      const granularity = data.granularity || (days.length > 31 ? '15m' : (days.length <= 24 ? 'hour' : 'day'));
      const timeMode = this._isUptimeTimeGranularity(granularity, days.length);
      const bars = days.map(d => {
        const label = this._formatUptimeSlotLabel(d.date, granularity);
        const tip = `${label}${t('· 成功')}${d.success || 0}${t('/ 失败')}${d.fail || 0}`;
        return `<span class="model-uptime-bar ${escapeHtml(d.status || 'none')}" title="${escapeHtml(tip)}"></span>`;
      }).join('');
      const pct = data.uptime_pct == null ? '—' : `${Number(data.uptime_pct).toFixed(2)}% uptime`;
      const label = data.label || 'No data';
      let checkClass = 'muted';
      if (label === 'Normal') checkClass = '';
      else if (label === 'Degraded') checkClass = 'warn';
      else if (label === 'Outage') checkClass = 'bad';
      const check = label === 'No data'
        ? ''
        : `<span class="model-uptime-check ${checkClass}">${this._libIcon('checkmark', 10)}</span>`;
      const rangeLeft = timeMode ? t('24 小时前') : t('开始');
      const rangeRight = timeMode ? t('现在') : t('今天');
      const titleModel = model || data.model || { model_id: data.model_id };
      const displayName = modelName || titleModel.name || titleModel.upstream_model_id || data.model_id || t('模型');
      const titleHtml = window.ModelIcon?.modelDisplayHtml?.(titleModel, displayName, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(displayName);
      return `
        <div class="model-uptime-detail">
          <div class="model-uptime-detail-header">
            <div class="model-uptime-detail-title">
              <span>${titleHtml}</span>
              <span class="model-uptime-detail-help" title="${t('基于近 24 小时真实代理调用成功/失败统计（每 15 分钟聚合）。鉴权失败、本端限流与参数错误不计入。数据约每 15 分钟刷新。')}">?</span>
            </div>
            ${check}
          </div>
          <div class="model-uptime-detail-spark">${bars || '<span class="model-uptime-bar none"></span>'}</div>
          <div class="model-uptime-detail-meta">
            <span>${rangeLeft}</span>
            <span class="uptime-center">${escapeHtml(pct)}</span>
            <span>${rangeRight}</span>
          </div>
          <div class="model-uptime-detail-label">${escapeHtml(label === 'No data' ? t('暂无调用数据') : label)}</div>
          <div class="model-uptime-detail-legend">
            <span><i class="ok"></i>${t('正常 (&lt;1% 失败)')}</span>
            <span><i class="degraded"></i>${t('降级 (1–5%)')}</span>
            <span><i class="outage"></i>${t('异常 (≥5%)')}</span>
            <span><i class="none"></i>${t('无流量')}</span>
          </div>
        </div>`;
    },

    // 渲染模型库「更多」菜单（blora-dropdown）；动作通过 blora-select 事件统一分发，避免自定义菜单项重渲染后丢失事件。
    // 控制台模型库的类名统一加 ml- 前缀，共享 CSS 匹配不到；用于共享模板（测试摘要、调用状态）的输出

    _mlClass(html) {
      const names = _ML_CLASS_NAMES;
      return String(html || '').replace(/class="([^"]*)"/g, (m, list) => `class="${list.split(/\s+/).map(c => names.has(c) ? `ml-${c}` : c).join(' ')}"`);
    },

    _renderLibraryMoreMenu(items = [], options = {}) {
      if (!items || !items.length) return '';
      let separator = false;
      const menuItems = items.map((item) => {
        if (item.type === 'divider') {
          separator = true;
          return '';
        }
        const dangerAttr = item.className === 'danger' ? ' data-variant="danger"' : '';
        const separatorAttr = separator ? ' separator' : '';
        const disabledAttr = item.disabled ? ' disabled' : '';
        separator = false;
        const action = encodeURIComponent(String(item.onClick || ''));
        return `<blora-dropdown-item value="library-action:${action}"${separatorAttr}${dangerAttr}${disabledAttr}>${escapeHtml(item.label)}</blora-dropdown-item>`;
      }).join('');

      const triggerLabel = options.label || t('更多操作');
      const extraClass = options.className ? ` ${options.className}` : '';
      // 选中项由 #modelLibraryPage 上的 blora-select 监听统一分发
      return `
        <blora-dropdown class="ml-library-more-menu${extraClass}" align="end" onclick="event.stopPropagation()">
          ${options.iconOnly
            ? `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="ghost" data-size="sm" data-icon-only aria-label="${escapeHtml(triggerLabel)}" title="${escapeHtml(triggerLabel)}"><span data-fluent-icon="more-horizontal-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`
            : `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="${options.variant || 'secondary'}" data-size="sm" aria-label="${escapeHtml(triggerLabel)}">
            <span>${escapeHtml(triggerLabel)}</span><span data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-more-ellipsis" data-fluent-icon="more-horizontal-16-regular" data-fluent-size="16" aria-hidden="true"></span>
          </button>`}
          ${menuItems}
        </blora-dropdown>`;
    },

    // 卡片/供应商/Team 级「更多」触发器：只渲染普通按钮，菜单在点击时才挂载单个 blora-dropdown。
    _renderLibraryMoreMenuTrigger(options = {}) {
      const kind = options.kind || 'model';
      const triggerLabel = options.label || t('更多操作');
      return `<button type="button" class="blora-button ml-library-more-trigger" data-variant="${options.variant || 'secondary'}" data-size="sm" data-ml-more-kind="${escapeHtml(kind)}" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(triggerLabel)}" title="${escapeHtml(triggerLabel)}" onclick="event.stopPropagation();app.toggleLibraryLazyMoreMenu(this, event)"><span>${escapeHtml(triggerLabel)}</span><span data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-more-ellipsis" data-fluent-icon="more-horizontal-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`;
    },

    _libraryItemsForLazyMenu(button) {
      const kind = button.getAttribute('data-ml-more-kind') || 'model';
      if (kind === 'provider') {
        const providerEl = button.closest('.model-library-provider');
        const teamId = providerEl?.getAttribute('data-team-id') || '';
        const providerId = providerEl?.getAttribute('data-provider-id') || '';
        const { provider } = this._findLibraryTeamProvider(teamId, providerId);
        const isHidden = provider ? !!provider.is_hidden : false;
        const items = [];
        if (this._canManageSystemProviders?.()) {
          items.push({ label: t('编辑供应商'), icon: 'edit', onClick: `app.openSystemProviderEditor({ providerId: '${this._jsString(providerId)}' })` });
        }
        items.push(
          { label: t('测试'), icon: 'test', onClick: `app.testProviderModels('${this._jsString(teamId)}', '${this._jsString(providerId)}')` },
          { label: isHidden ? t('取消隐藏') : t('隐藏此供应商'), icon: isHidden ? 'eye' : 'eye-off', onClick: `app.hideLibraryProvider('${this._jsString(teamId)}', '${this._jsString(providerId)}', ${isHidden ? 'false' : 'true'})` }
        );
        return items;
      }
      if (kind === 'team') {
        const teamId = button.closest('.model-library-team')?.getAttribute('data-team-id') || '';
        return [{ label: t('测试全部'), icon: 'test', onClick: `app.testTeamModels('${this._jsString(teamId)}')` }];
      }
      const card = button.closest('.model-library-item');
      const modelId = card?.getAttribute('data-model-id') || '';
      const providerId = card?.getAttribute('data-provider-id') || '';
      const teamId = card?.getAttribute('data-team-id') || '';
      const team = (this._libraryData?.teams || []).find(tm => String(tm.team_id) === String(teamId));
      const provider = team?.providers?.find(pr => String(pr.provider_id) === String(providerId));
      let model = provider?.models?.find(m => String(m.model_id || m.id) === String(modelId)) || null;
      if (!model) {
        model = this._libraryGlobalSearchResults?.models?.find(m => String(m.model_id || m.id) === String(modelId) && String(m.team_id || teamId) === String(teamId)) || null;
      }
      if (!model) {
        model = (this._libraryData?.starred_models || []).find(m => String(m.model_id || m.id) === String(modelId) && String(m.team_id || teamId) === String(teamId)) || null;
      }
      if (!model) model = this._getLibraryModelInfoLookup?.()?.get(String(modelId || ''))?.model || null;
      if (!model && modelId) {
        model = {
          model_id: modelId, id: modelId,
          name: card?.querySelector('.model-library-item-name')?.textContent?.trim() || modelId,
          provider_id: providerId || card?.getAttribute('data-provider-id') || '',
          team_id: teamId, is_starred: card?.classList.contains('model-starred') || false
        };
      }
      if (!model) return [];
      const teamMeta = team || { team_id: teamId, team_name: model.team_name, is_personal: model.is_personal };
      const currentModel = this._libraryCurrentModel;
      const isCurrent = !!(currentModel && String(currentModel.id) === String(modelId));
      const isProviderDisabled = provider ? provider.provider_enabled === false : model.provider_enabled === false;
      return this._libraryModelMoreItems(model, teamMeta, isProviderDisabled, isCurrent);
    },

    toggleLibraryLazyMoreMenu(button, event) {
      event?.stopPropagation?.();
      if (!button || !button.parentNode) return;
      if (this._mlLazyMenuState?.button === button && this._mlLazyMenuState?.dd?.isConnected) {
        this._closeLibraryLazyMoreMenu();
        return;
      }
      this._closeLibraryLazyMoreMenu();
      const items = this._libraryItemsForLazyMenu(button);
      if (!items.length) return;

      button.insertAdjacentHTML('afterend', this._renderLibraryMoreMenu(items, { label: t('更多操作') }));
      const dd = button.nextElementSibling;
      if (!dd || dd.tagName !== 'BLORA-DROPDOWN') return;
      button.style.display = 'none';
      button.setAttribute('aria-expanded', 'true');

      const onPointerDown = (e) => {
        if (!this._mlLazyMenuState || this._mlLazyMenuState.dd !== dd) return;
        if (dd.contains(e.target)) return;
        this._closeLibraryLazyMoreMenu();
      };
      const onKeydown = (e) => {
        if (e.key !== 'Escape' || !this._mlLazyMenuState || this._mlLazyMenuState.dd !== dd) return;
        e.stopPropagation();
        const restoreBtn = button;
        this._closeLibraryLazyMoreMenu();
        restoreBtn.focus?.({ preventScroll: true });
      };
      let closeCheckTimer = 0;
      const onDropdownState = (e) => {
        if (e.type !== 'blora-close' && e.detail?.open !== false) return;
        if (this._mlLazyMenuState?.dd !== dd) return;
        clearTimeout(closeCheckTimer);
        closeCheckTimer = setTimeout(() => {
          closeCheckTimer = 0;
          if (this._mlLazyMenuState?.dd !== dd) return;
          const menu = dd.querySelector('.blora-dropdown__menu');
          let popOpen = false;
          try { popOpen = !!menu?.matches(':popover-open'); } catch (_) {}
          const openNow = dd.hasAttribute('open') || dd.hasAttribute('data-open') || !!dd.querySelector('.blora-dropdown[data-open]') || popOpen || menu?.getAttribute('aria-hidden') === 'false';
          if (!openNow) this._closeLibraryLazyMoreMenu();
        }, 0);
      };
      dd.addEventListener('blora-close', onDropdownState);
      dd.addEventListener('crewrouter:dropdown-state', onDropdownState);
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeydown, true);
      this._mlLazyMenuState = { button, dd, onPointerDown, onKeydown, closeCheckTimerRef: () => closeCheckTimer };
      window.FluentIcons?.mount?.(dd);
      dd.open?.();
    },

    _closeLibraryLazyMoreMenu() {
      const state = this._mlLazyMenuState;
      if (!state) return;
      this._mlLazyMenuState = null;
      const pendingTimer = state.closeCheckTimerRef?.();
      if (pendingTimer) clearTimeout(pendingTimer);
      document.removeEventListener('pointerdown', state.onPointerDown, true);
      document.removeEventListener('keydown', state.onKeydown, true);
      try { state.dd.close?.(); } catch (_) {}
      state.dd.remove?.();
      if (state.button?.isConnected) {
        state.button.style.display = '';
        state.button.setAttribute('aria-expanded', 'false');
      }
    },

    _syncLibraryLazyMenuRestore() {
      if (this._mlLazyMenuState && !this._mlLazyMenuState.button?.isConnected) {
        this._closeLibraryLazyMoreMenu();
      }
    },

    // 顶部操作栏「更多」菜单：标签随显示已隐藏 / 排序模式 / 连通性检测状态整体重绘

    _renderLibraryHeaderMoreMenu() {
      const host = document.getElementById('libraryMoreDropdown');
      if (!host) return;
      const hiddenCount = this._libraryData ? this._countLibraryHidden().total : 0;
      const autoState = this._libraryData?.auto_system;
      const autoItems = autoState
        ? [
          { type: 'divider' },
          autoState.enabled === false
            ? { label: t('开启自动系统'), onClick: 'app.enableAutoSystem()' }
            : { label: t('关闭自动系统'), onClick: 'app.disableAutoSystem()' },
        ]
        : [];
      const items = [
        { label: t('批量设置'), onClick: 'app.openLibraryBatchBindDialog()' },
        { type: 'divider' },
        { label: t('展开全部 Team'), onClick: 'app.expandAllTeams()' },
        { label: t('折叠全部 Team'), onClick: 'app.collapseAllTeams()' },
        { label: t('展开全部 供应商'), onClick: 'app.expandAllProviders()' },
        { label: t('折叠全部 供应商'), onClick: 'app.collapseAllProviders()' },
        { label: this.librarySectionEditMode ? t('完成分区编辑') : t('分区顺序与显隐'), onClick: 'app.toggleLibrarySectionEditMode()' },
        { type: 'divider' },
        { label: t('测试全部模型'), onClick: 'app.testAllModels()' },
        { label: t('测试当前 Team'), onClick: 'app.testAllCurrentTeamModels()' },
        { label: t('测试当前供应商'), onClick: 'app.testAllCurrentProviderModels()' },
        { type: 'divider' },
        { label: this._libraryPingingAll ? t('检测中...') : t('检测连通性'), onClick: 'app.pingAllLibraryProviders()', disabled: !!this._libraryPingingAll },
        { type: 'divider' },
        { label: this.libraryShowHidden ? t('隐藏已隐藏项') : t('显示已隐藏'), onClick: 'app.toggleLibraryShowHidden()' },
        ...(this.libraryShowHidden && hiddenCount > 0 ? [{ label: t('清除隐藏'), onClick: 'app.clearLibraryHidden()' }] : []),
        { label: this.libraryReorderMode ? t('退出排序') : t('排序模式'), onClick: 'app.toggleLibraryReorderMode()' },
        ...(this.libraryReorderMode ? [{ label: t('重置排序'), onClick: 'app.resetLibraryOrder()' }] : []),
        ...autoItems,
      ];
      setHTML(host, this._renderLibraryMoreMenu(items, { label: t('更多'), iconOnly: true, className: 'library-header-more' }));
    },

    // 只改文字 span，保留按钮里的图标

    _setLibraryMoreFiltersLabel(btn, label) {
      let span = btn.querySelector('.ml-more-filters-label') || btn.querySelector('span[data-i18n]');
      if (!span) {
        span = document.createElement('span');
        btn.appendChild(span);
      }
      span.classList.add('ml-more-filters-label');
      span.removeAttribute('data-i18n');
      span.textContent = label;
      if (!btn.querySelector('[data-fluent-icon="options-16-regular"], svg')) {
        const icon = document.createElement('span');
        icon.dataset.fluentIcon = 'options-16-regular';
        icon.dataset.fluentSize = '16';
        icon.setAttribute('aria-hidden', 'true');
        btn.insertBefore(icon, span);
      }
    },

    _handleLibraryMoreMenuSelect(event) {
      const value = event.detail?.value;
      if (!value || !String(value).startsWith('library-action:')) return;
      const action = decodeURIComponent(String(value).slice('library-action:'.length));
      this._closeLibraryLazyMoreMenu?.();
      if (!/^app\.[A-Za-z_$][\w$]*\(.*\)$/.test(action)) return;
      try {
        Function(`"use strict"; ${action}`).call(window);
      } catch (error) {
        console.error(t('模型库菜单操作失败:'), error);
      }
    },

    closeLibraryMoreMenus() {
      this._closeLibraryLazyMoreMenu?.();
      document.querySelectorAll('.ml-library-more-menu').forEach(menu => {
        menu.close?.();
      });
    },

    toggleLibraryMoreMenu(event, btn) {
      event.stopPropagation();
      btn?.closest('.ml-library-more-menu')?.toggle?.();
    },

    _expandLibrarySection(element, type) {
      if (!element) return;
      const wasCollapsed = element.classList.contains('collapsed') || element.classList.contains('collapsing');
      if (element._libraryCollapseTimer) clearTimeout(element._libraryCollapseTimer);
      element._libraryCollapseTimer = null;
      element.classList.remove('collapsed', 'collapsing');
      element.querySelector(':scope > .model-library-team-header[aria-expanded]')?.setAttribute?.('aria-expanded', 'true');
      const list = type === 'team' ? element.querySelector('.model-library-team-content') : element.querySelector('.model-library-list');
      if (list) {
        if (typeof list.getAttribute !== 'function' || list.getAttribute('aria-hidden') != null) list.removeAttribute('aria-hidden');
        if (wasCollapsed) void list.offsetHeight;
      }
    },

    _collapseLibrarySection(element, type) {
      if (!element || element.classList.contains('collapsed') || element.classList.contains('collapsing')) return;
      clearTimeout(element._libraryCollapseTimer);
      element.classList.add('collapsing');
      void element.offsetHeight;
      const list = type === 'team'
        ? element.querySelector('.model-library-team-content')
        : element.querySelector('.model-library-list');
      if (list) list.setAttribute('aria-hidden', 'true');
      element.querySelector(':scope > .model-library-team-header[aria-expanded]')?.setAttribute?.('aria-expanded', 'false');
      element._libraryCollapseTimer = setTimeout(() => {
        element.classList.add('collapsed');
        element.classList.remove('collapsing');
        element._libraryCollapseTimer = null;
      }, window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 180);
    },

    toggleTeam(teamIndex) {
      const teamEl = document.querySelector(`[data-team-index="${teamIndex}"]`);
      if (!teamEl) return;
      if (teamEl.classList.contains('collapsed') || teamEl.classList.contains('collapsing')) this._expandLibrarySection(teamEl, 'team');
      else this._collapseLibrarySection(teamEl, 'team');
    },

    toggleModelLibrarySection(trigger) {
      const section = trigger?.closest?.('.ml-model-quota-section');
      if (!section) return;
      const collapsed = section.classList.toggle('collapsed');
      trigger.setAttribute('aria-expanded', String(!collapsed));
      section.querySelectorAll('.ml-model-quota-title').forEach(el => {
        if (el !== trigger) el.setAttribute('aria-expanded', String(!collapsed));
      });
    },

    toggleModelLibraryStarred(trigger) {
      const section = trigger?.closest?.('.model-library-starred');
      if (!section) return;
      if (section.classList.contains('collapsed') || section.classList.contains('collapsing')) {
        this._expandLibrarySection(section, 'starred');
      } else {
        this._collapseLibrarySection(section, 'starred');
      }
      const collapsed = section.classList.contains('collapsed') || section.classList.contains('collapsing');
      section.querySelectorAll('.ml-starred-header').forEach(el => {
        el.setAttribute('aria-expanded', String(!collapsed));
      });
    },

    _findLibraryTeamProvider(teamId, providerId) {
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      return { team, provider };
    },

    async toggleProvider(teamIndex, providerIndex) {
      const providerEl = document.querySelector(`[data-provider-index="${teamIndex}-${providerIndex}"]`);
      if (!providerEl) return;

      // 折叠状态：仅切换 class，不加载
      if (!providerEl.classList.contains('collapsed') && !providerEl.classList.contains('collapsing')) {
        this._collapseLibrarySection(providerEl, 'provider');
        return;
      }

      // 展开状态：若尚未加载模型明细，则按需加载
      const teamId = providerEl.getAttribute('data-team-id');
      const providerId = providerEl.getAttribute('data-provider-id');
      const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
      if (!team || !provider) return;

      this._expandLibrarySection(providerEl, 'provider');

      if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
        await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
      } else {
        this._renderProviderModelsInto(providerEl, provider, team);
      }
    },

    _getProviderModelsQuery(team, provider, page = 1) {
      const rawSearch = (this.librarySearch || '').trim();
      const normalizedSearch = rawSearch.toLowerCase();
      const teamMatch = normalizedSearch && (team.team_name || '').toLowerCase().includes(normalizedSearch);
      const providerMatch = normalizedSearch && (provider.provider_name || '').toLowerCase().includes(normalizedSearch);

      return {
        page: Math.max(parseInt(page, 10) || 1, 1),
        limit: this._libraryProviderPageSize,
        search: teamMatch || providerMatch ? '' : rawSearch,
        series: this.librarySeriesFilter || 'all',
        test: this.libraryTestFilter || 'all',
        sort: this.librarySort || 'default',
        includeHidden: !!this.libraryShowHidden
      };
    },

    _getProviderModelsQueryKey(team, provider) {
      const query = this._getProviderModelsQuery(team, provider, 1);
      return JSON.stringify({
        search: query.search,
        series: query.series,
        test: query.test,
        sort: query.sort,
        includeHidden: query.includeHidden
      });
    },

    _buildProviderModelsUrl(team, provider, page) {
      const query = this._getProviderModelsQuery(team, provider, page);
      const params = new URLSearchParams();
      params.set('page', query.page);
      params.set('limit', query.limit);
      if (query.search) params.set('search', query.search);
      if (query.series && query.series !== 'all') params.set('series', query.series);
      if (query.test && query.test !== 'all') params.set('test', query.test);
      if (query.sort && query.sort !== 'default') params.set('sort', query.sort);
      if (query.includeHidden) params.set('include_hidden', '1');
      return `/api/user/team/${encodeURIComponent(team.team_id)}/provider/${encodeURIComponent(provider.provider_id)}/models?${params.toString()}`;
    },

    _findProviderEl(teamId, providerId, preferredEl = null) {
      try {
        const sel = `.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`;
        const found = document.querySelector(sel);
        if (found) return found;
      } catch (_) { /* CSS.escape 异常时回退 */ }
      if (preferredEl && preferredEl.isConnected) return preferredEl;
      return null;
    },

    // 按需加载指定供应商下的模型明细

    async _loadProviderModels(team, provider, providerEl, options = {}) {
      if (!team || !provider || provider.provider_id == null || provider.provider_id === '') {
        console.warn(t('[模型库] 加载跳过：缺少 team/provider'), { team, provider });
        return;
      }
      let providerKey = options.providerKey;
      if (!providerKey) providerKey = `${team.team_id}::${provider.provider_id}`;
      const page = Math.max(parseInt(options.page || provider.models_page || 1, 10) || 1, 1);
      const queryKey = this._getProviderModelsQueryKey(team, provider);
      if (!options.force && provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) return;
      const existingLoad = this._libraryLoadingProviderPromises.get(providerKey);
      if (existingLoad) {
        await existingLoad.catch(() => {});
        if (provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) {
          const freshEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
          if (freshEl) {
            this._expandLibrarySection(freshEl, 'provider');
            try { this._renderProviderModelsInto(freshEl, provider, team); } catch (renderErr) {
              console.warn(t('[模型库] 渲染已加载模型失败:'), renderErr);
            }
          }
          await this.refreshModelTestResults?.();
          return;
        }
        if (this._libraryLoadingProviders.has(providerKey)) return;
      }
      this._libraryLoadingProviders.add(providerKey);
      let resolveLoad;
      const loadPromise = new Promise(resolve => { resolveLoad = resolve; });
      this._libraryLoadingProviderPromises.set(providerKey, loadPromise);

      // 仅在 DOM 元素存在时显示加载状态
      const loadingEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
      if (loadingEl) {
        const list = loadingEl.querySelector('.model-library-list');
        if (list) {
          setHTML(list, `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`);
          list._mlListSig = '';
          list._mlPlaceholderHtml = '';
        }
      }

      try {
        const url = this._buildProviderModelsUrl(team, provider, page);
        const res = await fetch(url);
        if (!res.ok) {
          let detail = '';
          try {
            const errBody = await res.json();
            detail = errBody?.error || errBody?.message || '';
          } catch (_) {
            try { detail = (await res.text()).slice(0, 200); } catch (__) { /* ignore */ }
          }
          throw new Error(`HTTP ${res.status}${detail ? ': ' + detail : ''}`);
        }
        let data;
        try {
          data = await res.json();
        } catch (parseErr) {
          throw new Error(t('响应不是合法 JSON: ') + (parseErr?.message || parseErr));
        }

        provider.models = Array.isArray(data.models) ? data.models : [];
        provider.models_loaded = true;
        this._invalidateLibraryModelInfoLookup?.();
        provider.models_page = data.pagination?.page || page;
        provider.models_query_key = queryKey;
        provider.pagination = data.pagination || {
          page,
          limit: this._libraryProviderPageSize,
          total: provider.models.length,
          total_pages: 1,
          has_prev: false,
          has_next: false
        };
        if (!this.librarySearch && this.librarySeriesFilter === 'all' && this.libraryTestFilter === 'all') {
          const pageTotal = data.pagination?.total ?? provider.models.length;
          if (this.libraryShowHidden) {
            provider.model_count = pageTotal;
          } else {
            // 未包含隐藏项时，接口 total 仅为可见模型数
            provider.visible_model_count = pageTotal;
            if (provider.model_count == null) {
              provider.model_count = pageTotal + (provider.hidden_model_count || 0);
            }
          }
        }

        // fetch 完成后 DOM 可能已被 renderModelLibrary 重建，重新查询当前元素
        // 注意：不要要求原始 providerEl 仍有效，否则成功加载后不渲染
        const freshEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
        if (freshEl) {
          this._expandLibrarySection(freshEl, 'provider');
          try {
            this._renderProviderModelsInto(freshEl, provider, team);
          } catch (renderErr) {
            console.warn(t('[模型库] 渲染供应商模型失败:'), {
              teamId: team.team_id,
              providerId: provider.provider_id,
              error: renderErr?.message || String(renderErr),
              stack: renderErr?.stack
            });
            const listEl = freshEl.querySelector('.model-library-list');
            if (listEl) {
              setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">${t('渲染失败，')}<a href="#" onclick="event.preventDefault();app._retryLoadProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
            }
          }
        }
        this._refreshProviderTestSummary(team, provider);
        this._rebuildSeriesFilter();
      } catch (e) {
        // 导航/刷新导致的中断不作为失败提示
        const msg = e?.message || String(e);
        const aborted = e?.name === 'AbortError' || /abort|failed to fetch|networkerror|load failed/i.test(msg);
        console.warn(t('[模型库] 加载供应商模型失败:'), {
          teamId: team?.team_id,
          providerId: provider?.provider_id,
          page,
          error: msg
        });
        const failEl = this._findProviderEl(team.team_id, provider.provider_id, providerEl);
        if (failEl && !aborted) {
          const listEl = failEl.querySelector('.model-library-list');
          if (listEl) setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">${t('加载失败，')}<a href="#" onclick="event.preventDefault();app._retryLoadProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
        }
      } finally {
        this._libraryLoadingProviders.delete(providerKey);
        if (this._libraryLoadingProviderPromises.get(providerKey) === loadPromise) {
          this._libraryLoadingProviderPromises.delete(providerKey);
        }
        resolveLoad();
        // 搜索后台加载完成后，用 rAF 合并多个加载完成事件，一次性重新筛选
        if (this.librarySearch && !this._librarySearchRafPending) {
          this._librarySearchRafPending = true;
          requestAnimationFrame(() => {
            this._librarySearchRafPending = false;
            if (this.librarySearch) this.filterAndRenderModelLibrary();
          });
        }
      }
    },

    // 重试加载某个供应商的模型（按 teamId/providerId 查找 DOM 与数据）

    async _retryLoadProviderModels(teamId, providerId) {
      const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(teamId)}"][data-provider-id="${CSS.escape(providerId)}"]`);
      if (!providerEl) return;
      const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      provider.models_loaded = false;
      await this._loadProviderModels(team, provider, providerEl);
    },

    // 将已加载的模型渲染进指定供应商的 .model-library-list

    _renderProviderModelsInto(providerEl, provider, team) {
      const listEl = providerEl.querySelector('.model-library-list');
      if (!listEl) return;
      const isProviderDisabled = provider.provider_enabled === false;
      const currentModel = this._libraryCurrentModel;
      const queryKey = this._getProviderModelsQueryKey(team, provider);

      if (!provider.models_loaded || provider.models_query_key !== queryKey) {
        this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        return;
      }

      const countEl = providerEl.querySelector('.ml-provider-model-count');
      if (countEl) {
        const displayCount = this.libraryShowHidden
          ? (provider.model_count ?? provider.pagination?.total ?? provider.models.length)
          : (provider.visible_model_count != null
            ? provider.visible_model_count
            : (provider.pagination?.total ?? provider.models.length));
        const text = `${displayCount} ${t('个模型')}`;
        if (countEl.textContent !== text) countEl.textContent = text;
      }

      if (!provider.models || provider.models.length === 0) {
        const hasActiveFilter = this.librarySearch || this.librarySeriesFilter !== 'all' || this.libraryTestFilter !== 'all';
        const autoMessage = provider.is_auto_system && provider.auto_system?.reason
          ? provider.auto_system.reason
          : (provider.provider_notes || '');
        const emptyText = provider.is_auto_system && !hasActiveFilter
          ? (autoMessage || t('最近 14 天使用较多的模型达到 2 个后自动生成'))
          : (hasActiveFilter ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型'));
        const html = `<div class="model-library-placeholder"><span class="placeholder-text">${escapeHtml(emptyText)}</span></div>`;
        if (listEl._mlPlaceholderHtml !== html || !listEl.querySelector('.model-library-placeholder')) {
          setHTML(listEl, html);
          listEl._mlPlaceholderHtml = html;
        }
        listEl._mlListSig = '';
        return;
      }

      const opts = { showProvider: false };
      let listSig = `${queryKey}|${provider.models_page || 1}|${provider.models.length}|`;
      const sigs = new Array(provider.models.length);
      for (let i = 0; i < provider.models.length; i++) {
        const sig = this._mlCardSig ? this._mlCardSig(provider.models[i], team, currentModel, isProviderDisabled, opts) : JSON.stringify(provider.models[i]);
        sigs[i] = sig;
        listSig += sig + ';';
      }
      const pagerHtml = this._renderProviderPagination(team, provider);
      listSig += '|P:' + pagerHtml;
      if (listEl._mlListSig === listSig && listEl.querySelector('.model-library-item')) {
        return;
      }

      listEl._mlPlaceholderHtml = '';
      if (typeof this._mlReconcileList === 'function') {
        const specs = provider.models.map((m, i) => ({
          key: `m:${m.model_id || m.id}`,
          sig: sigs[i],
          html: () => this._renderModelLibraryItem(m, team, currentModel, isProviderDisabled, opts)
        }));
        if (pagerHtml) specs.push({ key: '__pager__', sig: pagerHtml, html: pagerHtml });
        this._mlReconcileList(listEl, specs);
        listEl._mlListSig = listSig;
      } else {
        setHTML(listEl, provider.models.map(m => this._renderModelLibraryItem(m, team, currentModel, isProviderDisabled, opts)).join('') + pagerHtml);
      }
      this._scheduleIdleMultiplierBubbles?.();
      this._loadModelUptimeForIds(provider.models.map(m => m.model_id || m.id));
      this.refreshModelTestResults?.();
    },

    _renderProviderPagination(team, provider) {
      const pagination = provider.pagination;
      if (!pagination || pagination.total <= pagination.limit) return '';

      const current = pagination.page || 1;
      const totalPages = pagination.total_pages || 1;
      const pages = [];
      const addPage = (p) => {
        if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p);
      };

      addPage(1);
      addPage(current - 1);
      addPage(current);
      addPage(current + 1);
      addPage(totalPages);
      pages.sort((a, b) => a - b);

      let lastPage = 0;
      const pageButtons = pages.map(p => {
        const gap = p - lastPage > 1 ? '<span class="model-library-page-ellipsis">...</span>' : '';
        lastPage = p;
        return `${gap}<button class="blora-button model-library-page-btn ${p === current ? 'active' : ''}" ${p === current ? 'disabled' : ''} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${p})">${p}</button>`;
      }).join('');

      return `
        <div class="model-library-pagination">
          <button class="model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current - 1})">${t('上一页')}</button>
          ${pageButtons}
          <button class="model-library-page-btn" ${pagination.has_next ? '' : 'disabled'} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current + 1})">${t('下一页')}</button>
          <span class="model-library-page-summary">${t('共')} ${pagination.total} ${t('个')}</span>
        </div>
      `;
    },

    async loadProviderModelsPage(teamId, providerId, page) {
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      if (!team || !provider) return;
      const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`);
      if (!providerEl) return;
      this._expandLibrarySection(providerEl, 'provider');
      await this._loadProviderModels(team, provider, providerEl, { page, force: true });
    },

    // 加载所有供应商的模型明细（用于"测试全部模型"前置加载）

    async _ensureAllProviderModelsLoaded() {
      if (!this._libraryData) return;
      const tasks = [];
      for (const team of this._libraryData.teams || []) {
        for (const provider of team.providers || []) {
          if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
            const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
            if (providerEl) tasks.push({ team, provider, providerEl });
          }
        }
      }
      for (const task of tasks) await this._loadProviderModels(task.team, task.provider, task.providerEl);
    },

    // 加载指定 Team 下所有供应商的模型明细

    async _ensureTeamProviderModelsLoaded(team) {
      if (!team) return;
      const tasks = [];
      for (const provider of team.providers || []) {
        if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
          const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
          if (providerEl) tasks.push({ team, provider, providerEl });
        }
      }
      for (const task of tasks) await this._loadProviderModels(task.team, task.provider, task.providerEl);
    },

    // 对单个供应商下的模型应用搜索/系列/测试状态/排序筛选（与 filterAndRenderModelLibrary 同口径）

    _filterProviderModels(provider) {
      const search = this.librarySearch.toLowerCase();
      const series = this.librarySeriesFilter;
      const testFilter = this.libraryTestFilter;
      const performanceFilter = this.libraryPerformanceFilter || 'any';
      const sort = this.librarySort;
      const providerName = (provider.provider_name || '').toLowerCase();

      // 搜索若匹配供应商名称，则显示该供应商全部模型
      const providerMatch = search && providerName.includes(search);

      let list = (provider.models || []).filter(m => {
        if (testFilter !== 'all') {
          if (testFilter === 'pass' && m.test_ok !== true) return false;
          if (testFilter === 'fail' && m.test_ok !== false) return false;
          if (testFilter === 'untested' && (m.test_ok === true || m.test_ok === false)) return false;
        }
        if (performanceFilter !== 'all' && performanceFilter !== 'any') {
          const state = m.performance?.state || 'no_data';
          if (state !== performanceFilter) return false;
        }
        if (series !== 'all' && m.series !== series) return false;
        if (!search || providerMatch) return true;
        return m.name.toLowerCase().includes(search) ||
          (m.description || '').toLowerCase().includes(search) ||
          (m.alias || '').toLowerCase().includes(search) ||
          (m.series || '').toLowerCase().includes(search);
      });

      if (sort !== 'default') {
        list = [...list];
        if (sort === 'price_asc')
          list.sort((a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0));
        else if (sort === 'price_desc')
          list.sort((a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0));
        else if (sort === 'name_asc')
          list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        else if (sort === 'name_desc')
          list.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
        else if (sort === 'performance_ttft_asc')
          this._sortPerformanceModels(list, 'ttft_ms', 'asc');
        else if (sort === 'performance_total_asc')
          this._sortPerformanceModels(list, 'total_ms', 'asc');
        else if (sort === 'performance_tps_desc')
          this._sortPerformanceModels(list, 'output_tps', 'desc');
        else if (sort === 'test_latency_asc')
          this._sortTestModels(list, 'latency', 'asc');
        else if (sort === 'test_latency_desc')
          this._sortTestModels(list, 'latency', 'desc');
        else if (sort === 'test_tps_desc')
          this._sortTestModels(list, 'tps');
      }
      return list;
    },

    // ==================== 展开/折叠全部 ====================

    toggleExpandDropdown(event) {
      event.stopPropagation();
      const menu = document.getElementById('expandDropdownMenu');
      if (!menu) return;
      const isVisible = menu.style.display === 'block';
      menu.style.display = isVisible ? 'none' : 'block';
      if (!isVisible) {
        // 点击其他地方关闭
        const close = (e) => {
          const dropdown = document.getElementById('expandDropdown');
          if (dropdown && !dropdown.contains(e.target)) {
            menu.style.display = 'none';
            document.removeEventListener('click', close);
          }
        };
        setTimeout(() => document.addEventListener('click', close), 0);
      }
    },

    expandAllTeams() {
      document.querySelectorAll('.model-library-team').forEach(el => this._expandLibrarySection(el, 'team'));
      this.closeLibraryMoreDropdown();
    },

    collapseAllTeams() {
      document.querySelectorAll('.model-library-team').forEach(el => this._collapseLibrarySection(el, 'team'));
      this.closeLibraryMoreDropdown();
    },

    async expandAllProviders() {
      this.closeLibraryMoreDropdown();
      // 展开全部供应商，并按页面顺序串行加载，避免下方供应商抢先请求。
      const tasks = [];
      document.querySelectorAll('.model-library-provider').forEach(el => {
        this._expandLibrarySection(el, 'provider');
        if (el.classList.contains('provider-disabled')) return;
        const teamId = el.getAttribute('data-team-id');
        const providerId = el.getAttribute('data-provider-id');
        const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
        if (team && provider && (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider))) {
          tasks.push({ team, provider, el });
        } else if (team && provider) {
          this._renderProviderModelsInto(el, provider, team);
        }
      });
      for (const task of tasks) await this._loadProviderModels(task.team, task.provider, task.el);
    },

    collapseAllProviders() {
      document.querySelectorAll('.model-library-provider').forEach(el => this._collapseLibrarySection(el, 'provider'));
      this.closeLibraryMoreDropdown();
    },

    // ===== 模型库 Key 选择器 =====
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
