// public/js/app/model-library-00-core.js — extracted model library methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _keyHasAiCapability(key) {
      const permissions = Array.isArray(key?.permissions) ? key.permissions : [];
      return ['gateway.chat', 'gateway.messages', 'gateway.responses', 'gateway.gemini']
        .some(permission => permissions.includes(permission));
    },

    async _patchAutoSystem(patch, variant = 'main') {
      try {
        const body = { ...(patch || {}) };
        if (variant && variant !== 'main') body.variant = variant;
        const res = await fetch('/api/user/auto-system', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('自动系统更新失败'));
        await this.loadModelLibrary();
        this._syncAutoSystemSettingsDialog?.();
        return data.auto_system;
      } catch (error) {
        this.showToast?.(error.message || t('自动系统更新失败'), 'error');
        return null;
      }
    },

    async setAutoSystemStrategy(strategy, variant = 'main') {
      return this._patchAutoSystem({ strategy }, variant);
    },

    async setAutoSystemRules(enabled, variant = 'main') {
      return this._patchAutoSystem({ rules_enabled: enabled !== false }, variant);
    },

    async setAutoSystemSession(enabled, variant = 'main') {
      return this._patchAutoSystem({ stays: enabled !== false }, variant);
    },

    async disableAutoSystem() {
      const result = await this._patchAutoSystem({ enabled: false });
      this._syncAutoSystemSettingsDialog?.();
      return result;
    },

    async enableAutoSystem() {
      const result = await this._patchAutoSystem({ enabled: true });
      this._syncAutoSystemSettingsDialog?.();
      return result;
    },

    async refreshAutoSystem() {
      try {
        const res = await fetch('/api/user/auto-system/refresh', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('自动系统刷新失败'));
        await this.loadModelLibrary();
        this._syncAutoSystemSettingsDialog?.();
        this.showToast?.(t('自动组合已刷新'));
        return data.auto_system;
      } catch (error) {
        this.showToast?.(error.message || t('自动系统刷新失败'), 'error');
        return null;
      }
    },

    async copyAutoSystem(variant = 'main') {
      try {
        const res = await fetch('/api/user/auto-system/copy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ variant }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('复制失败'));
        await this.loadModelLibrary();
        this._syncAutoSystemSettingsDialog?.();
        this.showToast?.(t('已复制为我的路由组'));
        return data;
      } catch (error) {
        this.showToast?.(error.message || t('复制失败'), 'error');
        return null;
      }
    },

    _autoSystemGroups(state) {
      if (Array.isArray(state?.groups) && state.groups.length) return state.groups;
      if (state && typeof state === 'object' && state.status) return [state];
      return [];
    },

    _autoSystemStatusInfo(groups, state) {
      const enabled = state ? state.enabled !== false && state.status !== 'disabled' : true;
      if (!enabled) return { key: 'disabled', text: t('已关闭'), variant: 'neutral' };
      const statuses = (groups || []).map(group => group?.status);
      if (statuses.includes('ready')) return { key: 'ready', text: t('运行中'), variant: 'success' };
      if (statuses.includes('degraded')) return { key: 'degraded', text: t('降级可用'), variant: 'warning' };
      if (statuses.includes('unavailable')) return { key: 'unavailable', text: t('暂不可用'), variant: 'warning' };
      return { key: 'empty', text: t('等待数据'), variant: 'neutral' };
    },

    _autoSystemGroupStatusText(status) {
      return {
        ready: t('运行中'),
        degraded: t('降级可用'),
        empty: t('等待数据'),
        unavailable: t('暂不可用'),
        disabled: t('已关闭'),
      }[status] || status || t('等待数据');
    },

    _autoSystemGroupStatusVariant(status) {
      if (status === 'ready') return 'success';
      if (status === 'degraded' || status === 'unavailable') return 'warning';
      return 'neutral';
    },

    _renderAutoSystemSettingsBody() {
      const state = this._libraryData?.auto_system || null;
      const groups = this._autoSystemGroups(state);
      const enabled = state ? state.enabled !== false && state.status !== 'disabled' : true;
      const statusInfo = this._autoSystemStatusInfo(groups, state);
      const computedTimes = groups.map(group => group?.computed_at).filter(Boolean)
        .map(value => new Date(value).getTime()).filter(Number.isFinite);
      const updatedAt = computedTimes.length ? new Date(Math.max(...computedTimes)).toLocaleString() : '';
      const options = [
        ['weighted', t('按使用占比')],
        ['order', t('最常用优先')],
        ['rotate', t('轮流使用')],
        ['fastest', t('速度优先')],
        ['smart', t('套餐额度优先')],
        ['pace', t('消耗节奏优先')],
      ];
      const groupCards = groups.map(group => {
        const variant = group.variant || 'main';
        const status = group.status || 'empty';
        const prefs = group.preferences || {};
        const strategy = prefs.strategy || group.strategy || 'weighted';
        const rulesEnabled = prefs.rules_enabled !== undefined ? prefs.rules_enabled !== false : group.rules_enabled !== false;
        const staysEnabled = prefs.stays !== undefined ? prefs.stays !== false : group.stays !== false;
        const members = Array.isArray(group.members) && group.members.length
          ? group.members
          : (Array.isArray(group.snapshot_members) ? group.snapshot_members : []);
        const membersHtml = members.length
          ? `<div class="ml-auto-settings__members">${members.map(m => `<span class="ml-auto-member" title="${escapeHtml(m.provider_name || '')}">${escapeHtml(m.name || m.model_id)}${m.share != null ? ` · ${escapeHtml(String(m.share))}%` : (m.requests != null ? ` · ${escapeHtml(String(m.requests))} ${t('次')}` : '')}</span>`).join('')}</div>`
          : '';
        return `<section class="ml-auto-settings__group" data-auto-variant="${escapeHtml(variant)}" data-status="${escapeHtml(status)}">
          <header class="ml-auto-settings__group-head">
            <span class="ml-auto-settings__group-name">${escapeHtml(group.name || variant)}</span>
            <span class="blora-tag" data-variant="${this._autoSystemGroupStatusVariant(status)}">${escapeHtml(this._autoSystemGroupStatusText(status))}</span>
            ${group.reason ? `<span class="ml-auto-settings__reason">${escapeHtml(group.reason)}</span>` : ''}
          </header>
          ${membersHtml}
          <div class="ml-auto-settings__controls">
            <label class="ml-auto-control">
              <span>${t('策略')}</span>
              <select data-auto-field="strategy" data-auto-variant="${escapeHtml(variant)}" ${enabled ? '' : 'disabled'}>
                ${options.map(([value, label]) => `<option value="${value}" ${value === strategy ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}
              </select>
            </label>
            <label class="ml-auto-control ml-auto-check">
              <input type="checkbox" data-auto-field="rules" data-auto-variant="${escapeHtml(variant)}" ${rulesEnabled ? 'checked' : ''} ${enabled ? '' : 'disabled'}>
              <span>${t('自动任务规则')}</span>
            </label>
            <label class="ml-auto-control ml-auto-check">
              <input type="checkbox" data-auto-field="stays" data-auto-variant="${escapeHtml(variant)}" ${staysEnabled ? 'checked' : ''} ${enabled ? '' : 'disabled'}>
              <span>${t('会话保持')}</span>
            </label>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-auto-action="copy" data-auto-variant="${escapeHtml(variant)}" ${members.length && enabled ? '' : 'disabled'}>${t('复制为我的路由组')}</button>
          </div>
        </section>`;
      }).join('');

      return `<div class="ml-auto-settings">
        <div class="ml-auto-settings__head">
          <div class="ml-auto-settings__state">
            <span class="blora-tag" data-variant="${statusInfo.variant}">${escapeHtml(statusInfo.text)}</span>
            <span class="ml-auto-settings__meta">${escapeHtml(enabled ? t('自动系统已开启') : t('自动系统已关闭'))}${updatedAt ? ` · ${escapeHtml(t('刷新于'))} ${escapeHtml(updatedAt)}` : ''}</span>
          </div>
          <div class="ml-auto-settings__actions">
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-auto-action="refresh">${t('立即刷新')}</button>
            <button type="button" class="blora-button" data-variant="${enabled ? 'ghost' : 'primary'}" data-size="sm" data-auto-action="toggle">${escapeHtml(enabled ? t('关闭自动系统') : t('开启自动系统'))}</button>
          </div>
        </div>
        ${groupCards || `<div class="ml-auto-settings__empty">${escapeHtml(t('暂无自动组合'))}</div>`}
      </div>`;
    },

    _attachAutoSystemSettingsEvents(bodyEl) {
      if (!bodyEl || bodyEl._autoSettingsBound) return;
      bodyEl._autoSettingsBound = true;
      bodyEl.addEventListener('click', async (event) => {
        const button = event.target?.closest?.('[data-auto-action]');
        if (!button || button.disabled) return;
        event.preventDefault();
        const action = button.getAttribute('data-auto-action');
        const variant = button.getAttribute('data-auto-variant') || 'main';
        if (action === 'refresh') {
          button.disabled = true;
          await this.refreshAutoSystem();
        } else if (action === 'toggle') {
          button.disabled = true;
          const current = this._libraryData?.auto_system;
          const enabled = current ? current.enabled !== false && current.status !== 'disabled' : true;
          if (enabled) await this.disableAutoSystem();
          else await this.enableAutoSystem();
        } else if (action === 'copy') {
          button.disabled = true;
          await this.copyAutoSystem(variant);
        }
      });
      bodyEl.addEventListener('change', async (event) => {
        const field = event.target?.getAttribute?.('data-auto-field');
        if (!field) return;
        const variant = event.target.getAttribute('data-auto-variant') || 'main';
        if (field === 'strategy') await this.setAutoSystemStrategy(event.target.value, variant);
        else if (field === 'rules') await this.setAutoSystemRules(event.target.checked, variant);
        else if (field === 'stays') await this.setAutoSystemSession(event.target.checked, variant);
      });
    },

    openAutoSystemSettings() {
      if (typeof Dialog === 'undefined' || typeof Dialog.showModal !== 'function') return;
      const dialog = Dialog.showModal({
        title: escapeHtml(t('自动系统设置')),
        width: 'min(760px, 96vw)',
        content: this._renderAutoSystemSettingsBody(),
        footer: `<button type="button" class="blora-button" data-variant="secondary" onclick="this.closest('blora-dialog').close()">${escapeHtml(t('关闭'))}</button>`,
      });
      const root = dialog.element;
      root?.classList?.add('lg-scope');
      const bodyEl = root?.querySelector?.('.ml-auto-settings')?.parentElement;
      if (bodyEl) {
        this._autoSystemDialog = { dialog, bodyEl };
        this._attachAutoSystemSettingsEvents(bodyEl);
      }
      dialog.promise?.finally?.(() => {
        if (this._autoSystemDialog?.dialog === dialog) this._autoSystemDialog = null;
      });
    },

    _syncAutoSystemSettingsDialog() {
      const current = this._autoSystemDialog;
      if (!current || !current.bodyEl || !current.bodyEl.isConnected) return;
      setHTML(current.bodyEl, this._renderAutoSystemSettingsBody());
    },

    // ==================== CrewRouter 模型库 ====================

    async loadModelLibrary() {
      if (this._libraryLoadInFlight) return this._libraryLoadInFlight;
      const task = this._loadModelLibraryInner();
      this._libraryLoadInFlight = task;
      try {
        return await task;
      } finally {
        if (this._libraryLoadInFlight === task) this._libraryLoadInFlight = null;
      }
    },

    async _loadModelLibraryInner() {
      const prevData = this._libraryData;
      const hasExistingData = Boolean(prevData);
      if (!hasExistingData) {
        setBloraState('modelLibraryContent', 'loading');
      }
      try {
        const [libraryRes, currentModelRes, , tagsRes] = await Promise.all([
          fetch('/api/user/model-library'),
          fetch('/api/user/current-model').catch(() => null),
          this._loadLibraryKeys().catch(() => null),
          fetch('/api/user/provider-tags').catch(() => null)
        ]);
        if (!libraryRes.ok) throw new Error(t('模型库接口异常'));
        const libraryData = await libraryRes.json();

        // 自动路由作为独立分类展示，不再作为供应商混在 Team 的供应商树中
        const prevAutoModels = new Map((this._autoRouteProvider?.models || []).map(m => [String(m.model_id || m.id), m]));
        let autoRouteProvider = null;
        let autoRouteTeam = null;
        for (const team of libraryData.teams || []) {
          const providers = Array.isArray(team.providers) ? team.providers : [];
          const autoIdx = providers.findIndex(p => p?.is_auto_system || p?.provider_id === '__auto__');
          if (autoIdx === -1) continue;
          if (!autoRouteProvider) {
            autoRouteProvider = { ...providers[autoIdx] };
            autoRouteTeam = {
              team_id: team.team_id,
              team_name: team.team_name,
              is_personal: team.is_personal,
              is_default: team.is_default
            };
          }
          team.providers = providers.filter((_, i) => i !== autoIdx);
        }
        if (autoRouteProvider) {
          autoRouteProvider.models = (autoRouteProvider.models || []).map(m => {
            const prev = prevAutoModels.get(String(m.model_id || m.id));
            if (!prev) return m;
            const next = { ...m, is_starred: !!prev.is_starred };
            if (prev.test_ok !== null && prev.test_ok !== undefined) {
              next.test_ok = prev.test_ok;
              next.test_latency_ms = prev.test_latency_ms;
              next.test_tokens_per_second = prev.test_tokens_per_second;
              next.test_tested_at = prev.test_tested_at;
            }
            return next;
          });
        }
        const fallbackAutoTeam = (libraryData.teams || []).find(t => t.is_personal) || (libraryData.teams || [])[0] || null;
        this._autoRouteProvider = autoRouteProvider;
        this._autoRouteTeam = autoRouteTeam || (fallbackAutoTeam ? {
          team_id: fallbackAutoTeam.team_id,
          team_name: fallbackAutoTeam.team_name,
          is_personal: fallbackAutoTeam.is_personal,
          is_default: fallbackAutoTeam.is_default
        } : null);

        let currentModel = null;
        if (currentModelRes?.ok) {
          try {
            const currentModelData = await currentModelRes.json();
            currentModel = currentModelData.currentModel;
          } catch (e) {
            console.warn(t('加载当前模型失败:'), e);
          }
        }

        // 保留本地已加载的供应商模型列表，避免后台刷新丢失明细缓存并触发全量重载
        if (prevData?.teams) {
          const prevProviders = new Map();
          for (const team of prevData.teams) {
            for (const p of team.providers || []) prevProviders.set(`${team.team_id}::${p.provider_id}`, p);
          }
          for (const team of libraryData.teams || []) {
            for (const p of team.providers || []) {
              const prev = prevProviders.get(`${team.team_id}::${p.provider_id}`);
              if (!prev || !prev.models_loaded || !Array.isArray(prev.models)) continue;
              if (prev.models_query_key !== this._getProviderModelsQueryKey(team, p)) continue;
              p.models = prev.models;
              p.models_loaded = true;
              p.models_page = prev.models_page;
              p.models_query_key = prev.models_query_key;
              p.pagination = prev.pagination;
            }
          }
        }

        // 存储原始数据用于筛选
        this._libraryData = libraryData;
        this._libraryDataGeneration = (this._libraryDataGeneration || 0) + 1;
        this._libraryCurrentModel = currentModel;
        this._invalidateLibraryModelInfoLookup?.();

        // 填充供应商筛选下拉框
        this._populateProviderFilter(libraryData);

        // 供应商标签（用于筛选下拉）
        if (tagsRes?.ok) {
          try { this._providerTags = await tagsRes.json(); } catch (_) { this._providerTags = []; }
        } else {
          this._providerTags = [];
        }
        this._populateProviderTagFilter();
        this.loadTraceReports().catch(() => {});

        // 显示筛选控件
        const hasModels = (libraryData.teams && libraryData.teams.some(t => t.providers && t.providers.length > 0)) || Boolean(autoRouteProvider?.models?.length);
        const filtersEl = document.getElementById('modelLibraryFilters');
        if (filtersEl) filtersEl.style.display = hasModels ? 'flex' : 'none';

        this.filterAndRenderModelLibrary();
        setBloraState('modelLibraryContent', 'success');
        this._updateLibraryHiddenButtons();
        this._updateLibraryBindingBar();
        window.CrewRouterStatsBento?.renderUserModelLibraryPills(this);
        this._initLibraryStickyBar();
        this._syncLibraryStickyControlsFromState();
        // 额度与测试结果后台并行加载，不阻塞模型库首屏与交互
        this.loadProviderQuota()
          .catch(() => {})
          .then(() => this._startQuotaBackgroundRefresh?.())
          .catch(() => {});
        this.refreshModelTestResults?.();
      } catch (error) {
        console.error(t('加载模型库失败:'), error);
        if (!hasExistingData) {
          setBloraState('modelLibraryContent', 'error');
          setHTML(document.getElementById('modelLibraryContent'), `<blora-empty class="model-library-empty" title="${escapeHtml(t('加载失败，请刷新重试'))}"></blora-empty>`);
        }
        this._updateLibraryBindingBar();
        this._syncLibraryStickyVisibility(false);
      }
    },

    async loadTraceReports() {
      const box = document.getElementById('traceReportsBanner');
      if (!box) return;
      const res = await fetch('/api/user/trace-sessions?unviewed=1');
      if (!res.ok) return;
      const reports = await res.json();
      if (!reports.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
      box.style.display = 'block';
      box.innerHTML = `<div class="trace-reports-title">${t('未查看的跟踪报告')}</div><div class="trace-reports-list">${reports.map(r => `<button class="trace-report-chip" onclick="app.openTraceReport('${escapeHtml(r.public_id)}')"><strong>${escapeHtml(r.public_id)}</strong><span>${escapeHtml(r.api_key_name || t('已删除 Key'))}</span><span>${Number(r.summary?.requests || 0)} ${t('项请求')}</span></button>`).join('')}</div>`;
    },

    async openTraceReport(publicId) {
      const res = await fetch(`/api/user/trace-sessions/${encodeURIComponent(publicId)}`);
      if (!res.ok) return;
      const data = await res.json();
      const session = data.session || {};
      const events = data.events || [];
      const semanticsMeta = {
        primary: { label: t('主对话'), color: 'var(--muted-foreground)' },
        subagent: { label: t('子代理'), color: 'var(--primary)' },
        title: { label: t('标题'), color: 'var(--purple)' },
        compaction: { label: t('压缩'), color: 'var(--warning)' },
        retry: { label: t('重试'), color: 'var(--status-warn)' },
        plan: { label: t('计划'), color: 'var(--status-success)' },
        review: { label: t('评审'), color: 'var(--status-danger)' },
        heartbeat: { label: t('心跳'), color: 'var(--muted-foreground)' },
        other_automation: { label: t('其他自动'), color: 'var(--text-muted-soft)' },
        unknown: { label: t('未知'), color: 'var(--muted-foreground)' },
      };
      const renderSemantics = semantics => {
        const type = semantics?.type || 'unknown';
        const meta = semanticsMeta[type] || semanticsMeta.unknown;
        const reasonCodes = Array.isArray(semantics?.reason_codes) ? semantics.reason_codes : [];
        const title = reasonCodes.length ? ` title="${escapeHtml(reasonCodes.join(', '))}"` : '';
        return `<span class="badge"${title} style="color:${meta.color};border:1px solid ${meta.color};">${escapeHtml(meta.label)}</span>`;
      };
      const rows = events.map(e => {
        const eventModel = e.model && typeof e.model === 'object'
          ? e.model
          : {
              id: e.model_id || '',
              model_id: e.model_id || '',
              name: e.model_name || e.model_id || '',
              alias: e.model_alias || '',
              upstream_model_id: e.model_upstream_id || e.model_id || '',
              series: e.model_series || '',
              icon_url: e.model_icon_url || '',
              series_icon_url: e.model_series_icon_url || '',
              provider_name: e.provider_name || '',
              provider_base_url: e.provider_base_url || ''
            };
        const modelLabel = eventModel.name || eventModel.upstream_model_id || eventModel.id || e.model_id || '-';
        const modelHtml = window.ModelIcon?.modelDisplayHtml?.(eventModel, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
        return `<tr><td>${escapeHtml(CRTime.formatTime(e.created_at))}</td><td>${escapeHtml(e.request_type || '-')}</td><td>${renderSemantics(e.semantics)}</td><td>${modelHtml}</td><td>${e.ok ? t('成功') : t('失败')}</td><td title="${Number(e.tokens_used || 0).toLocaleString()}">${this._formatBigNumber(Number(e.tokens_used || 0))}</td><td>${e.latency_ms == null ? '-' : `${e.latency_ms} ms`}</td></tr>`;
      }).join('');
      const detail = document.createElement('div');
      detail.className = 'trace-report-modal lg-scope';
      detail.innerHTML = `${'<div class="trace-report-dialog"><div class="trace-report-dialog-head"><h3>' + t('跟踪报告') + ' · '}${escapeHtml(session.public_id)}${'</h3><button class="blora-button" onclick="this.closest(\'.trace-report-modal\')?.remove();window.CrewRouterLiquid?.scan?.()" data-variant="secondary" data-size="sm">' + t('关闭')}</button></div><p>${t('请求')}${Number(session.summary?.requests || events.length)}${t('项 · 成功')}${Number(session.summary?.succeeded || 0)}${t('· 失败')}${Number(session.summary?.failed || 0)} · ${this._formatBigNumber(Number(session.summary?.tokens || 0))} tokens</p><div class="trace-report-actions"><a class="blora-button" data-variant="secondary" data-size="sm" href="/api/user/trace-sessions/${encodeURIComponent(publicId)}/export?format=json">${t('下载 JSON')}</a><a class="blora-button" data-variant="secondary" data-size="sm" href="/api/user/trace-sessions/${encodeURIComponent(publicId)}/export?format=csv">${t('下载 CSV')}</a></div><div class="trace-report-table-wrap"><table><thead><tr><th>${t('时间')}</th><th>${t('类型')}</th><th>${t('语义')}</th><th>${t('模型')}</th><th>${t('状态')}</th><th>Tokens</th><th>${t('延迟')}</th></tr></thead><tbody>${rows || `<tr><td colspan="7">${t('暂无事件')}</td></tr>`}</tbody></table></div></div>`;
      document.body.appendChild(detail);
      window.CrewRouterLiquid?.scan?.(detail);
      detail.addEventListener('click', e => { if (e.target === detail) { detail.remove(); window.CrewRouterLiquid?.scan?.(); } });
      this.loadTraceReports().catch(() => {});
    },

    _populateProviderFilter(libraryData) {
      const bar = this._ensureLibraryFilterBar();
      if (!libraryData?.teams) return;

      const providers = new Set();
      const series = new Map();
      for (const option of libraryData.available_series_options || []) {
        if (!option) continue;
        const value = typeof option === 'string' ? option : String(option.value || option.name || option.label || '');
        if (!value) continue;
        series.set(value, {
          value,
          label: typeof option === 'string' ? option : String(option.label || option.name || value),
          name: typeof option === 'object' ? (option.name || value) : value,
          series: typeof option === 'object' ? (option.series || option.model_series || value) : value,
          model_series: typeof option === 'object' ? (option.model_series || option.series || value) : value,
          model_id: typeof option === 'object' ? (option.model_id || '') : '',
          upstream_model_id: typeof option === 'object' ? (option.upstream_model_id || '') : '',
          provider_name: typeof option === 'object' ? (option.provider_name || '') : '',
          provider_base_url: typeof option === 'object' ? (option.provider_base_url || '') : '',
          series_icon_url: typeof option === 'object' ? (option.series_icon_url || option.icon_url || '') : '',
          icon_url: typeof option === 'object' ? (option.icon_url || '') : ''
        });
      }
      for (const name of libraryData.available_series || []) {
        if (name && !series.has(name)) series.set(name, { value: name, label: name, series_icon_url: '' });
      }
      const teams = [];

      libraryData.teams.forEach(team => {
        teams.push({ value: String(team.team_id), label: team.team_name || 'Team' });
        (team.providers || []).forEach(p => {
          if (!this.libraryShowHidden && p.is_hidden) return;
          providers.add(p.provider_name);
          (p.models || []).forEach(m => {
            if (!this.libraryShowHidden && m.is_hidden) return;
            if (m.series && !series.has(m.series)) {
              series.set(m.series, {
                value: m.series,
                label: m.series,
                  name: m.name || m.series,
                  series: m.series,
                  model_series: m.series,
                  model_id: m.model_id || m.id || '',
                  upstream_model_id: m.upstream_model_id || '',
                  provider_name: m.provider_name || '',
                  provider_base_url: m.provider_base_url || '',
                  series_icon_url: m.series_icon_url || '',
                  icon_url: m.icon_url || ''
              });
            }
          });
        });
      });

      const keepProvider = [...providers].includes(this.libraryProviderFilter) || this.libraryProviderFilter === 'all'
        ? this.libraryProviderFilter
        : 'all';
      this.libraryProviderFilter = keepProvider;

      if (bar) {
        bar.setOptions('team', teams);
        bar.setOptions('provider', [...providers].sort().map(p => ({ value: p, label: p })));
        bar.setOptions('series', [...series.values()].sort((a, b) => a.label.localeCompare(b.label)));
        if (bar.getState().provider !== keepProvider) {
          bar.setState({ provider: keepProvider }, { silent: true, syncHash: false });
        }
        bar.refreshVisibility();
      }
    },

    // 悬浮栏用 blora-select，主栏仍是原生 select：按目标元素输出对应的选项标签
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
