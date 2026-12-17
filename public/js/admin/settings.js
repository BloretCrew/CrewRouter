// public/js/admin/settings.js — 26 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  const adminSettingsShellStates = new WeakMap();
  const adminSettingsAliases = { popups: 'notifications', events: 'notifications', retention: 'data' };

  function isValidAppleRedirectUri(value) {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      return url.protocol === 'https:' && Boolean(host)
        && host !== 'localhost'
        && !host.endsWith('.localhost')
        && !host.startsWith('[')
        && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
    } catch { return false; }
  }

  function adminSettingsShellState(shell) {
    let state = adminSettingsShellStates.get(shell);
    if (state && state.navItems.every(item => item.isConnected) && state.panels.every(panel => panel.isConnected)) {
      return state;
    }
    const navItems = [...shell.querySelectorAll('[data-admin-settings-category]')];
    const panels = [...shell.querySelectorAll('.settings-panel[data-admin-settings-panel]')];
    state = {
      navItems,
      panels,
      navByCategory: new Map(navItems.map(item => [item.dataset.adminSettingsCategory, item])),
      panelByCategory: new Map(panels.map(panel => [panel.dataset.adminSettingsPanel, panel])),
      titleById: new Map(),
    };
    adminSettingsShellStates.set(shell, state);
    return state;
  }

  function adminSettingsTitle(state, id) {
    if (!state.titleById.has(id)) state.titleById.set(id, document.getElementById(id));
    return state.titleById.get(id);
  }

  function setAdminSettingsActive(state, activeCategory) {
    const current = state.navByCategory.get(activeCategory);
    for (const item of state.navItems) {
      const active = item === current;
      if (item.classList.contains('is-active') !== active) item.classList.toggle('is-active', active);
      if (active) {
        if (item.getAttribute('aria-current') !== 'page') item.setAttribute('aria-current', 'page');
      } else if (item.hasAttribute('aria-current')) {
        item.removeAttribute('aria-current');
      }
    }
    const selectedPanel = activeCategory ? state.panelByCategory.get(activeCategory) : null;
    for (const panel of state.panels) {
      const hidden = panel !== selectedPanel;
      if (panel.hidden !== hidden) panel.hidden = hidden;
    }
  }

  Object.assign(parts, {
    async saveAdminSettings(e) {
      e.preventDefault();
      const rawTarget = e.target || null;
      const form = rawTarget?.closest?.('form[data-settings-scope]') || rawTarget || null;
      const syncSection = rawTarget?.matches?.('.admin-settings-section') && rawTarget.querySelector?.('#modelSyncEnabled')
        ? rawTarget
        : null;
      const scope = form?.dataset?.settingsScope || (syncSection ? 'models' : null);
      if (scope) {
        return this._saveAdminSettingsScope(scope, form || syncSection);
      }
      const billingMode = document.querySelector('input[name="billingMode"]:checked')?.value || 'token';
      let refreshSec = parseInt(document.getElementById('statsRefreshInterval')?.value, 10);
      if (!Number.isFinite(refreshSec)) refreshSec = 10;
      refreshSec = Math.min(300, Math.max(3, refreshSec));
      // 收集模型列表
      const modelTags = document.querySelectorAll('#modelListTags .model-tag');
      const modelList = [];
      modelTags.forEach(tag => {
        modelList.push(tag.dataset.model);
      });
      const settings = {
        'app.name': document.getElementById('systemName').value,
        'defaultBalance': parseFloat(document.getElementById('defaultBalance').value),
        'defaultKeyExpiry': parseInt(document.getElementById('apiKeyExpiry').value),
        'billing_mode': billingMode,
        'rate_price_per_request': parseFloat(document.getElementById('ratePricePerRequest').value) || 0,
        'stats_refresh_interval_sec': refreshSec,
        'model_list': modelList
      };
      // 兼容旧界面与无 scope 的测试桩：没有表单上下文时保持全量收集。
      const loginReportEl = document.getElementById('loginReportEnabled');
      if (loginReportEl) settings['login_report_enabled'] = loginReportEl.checked;
      const statsReportEl = document.getElementById('statsReportEnabled');
      if (statsReportEl) settings['stats_report_enabled'] = statsReportEl.checked;
      const statsGranularityEl = document.getElementById('statsReportGranularity');
      if (statsGranularityEl) settings['stats_report_granularity'] = statsGranularityEl.value;
      const modelSyncEnabledEl = document.getElementById('modelSyncEnabled');
      if (modelSyncEnabledEl) settings['model_sync_enabled'] = modelSyncEnabledEl.checked;
      const modelSyncIntervalEl = document.getElementById('modelSyncInterval');
      if (modelSyncIntervalEl) settings['model_sync_interval_sec'] = parseInt(modelSyncIntervalEl.value, 10) || 21600;
      try {
        const response = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings)
        });

        if (response.ok) {
          this._statsRefreshIntervalSec = refreshSec;
          // 若当前在统计信息页，按新间隔重启轮询
          this._startStatsRefreshTimer();
          const input = document.getElementById('statsRefreshInterval');
          if (input) input.value = String(refreshSec);
          alert(t('设置已保存'));
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存设置失败:'), error);
        alert(t('保存失败'));
      }
    },

    async loadAutomaticBillingRatesSettings() {
      this._automaticBillingRatesPage = Math.max(1, Number(this._automaticBillingRatesPage) || 1);
      const status = document.getElementById('automaticBillingRatesStatus');
      const setStatus = text => {
        if (status) status.textContent = text;
      };
      try {
        const response = await fetch(`/api/admin/billing-rates?view=summary&page=${this._automaticBillingRatesPage}&page_size=20`, { credentials: 'same-origin', cache: 'no-store' });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          setStatus(data?.error || '自动倍率状态读取失败，其他设置不受影响');
          return;
        }
        if (!data || typeof data !== 'object' || !data.settings || typeof data.settings !== 'object') {
          setStatus('自动倍率状态数据格式异常，其他设置不受影响');
          return;
        }
        const sources = Array.isArray(data.sources) ? data.sources : [];
        setStatus(sources.map(source => {
        const detail = source.error ? '，' + source.error : '';
        const sourceName = source.provider_id ? (source.provider_name || source.source) : ({ openrouter: 'OpenRouter', models_dev: 'models.dev' }[source.source] || source.source);
        const sourceStatus = {
          ok: '正常',
          no_matches: '未匹配启用模型',
          not_configured: '未配置',
          error: '抓取失败',
        }[source.status] || source.status;
        return sourceName + ': ' + sourceStatus + '（' + source.quote_count + ' 个报价）' + detail;
        }).join(' · '));
        const disable = document.getElementById('disableAutomaticBillingRates');
        if (disable) disable.hidden = data.settings.enabled !== true;
      } catch (error) {
        console.error(t('加载自动倍率状态失败:'), error);
        setStatus('自动倍率状态加载失败，其他设置不受影响');
      }
    },

    toggleModelSyncSettings() {
      const enabled = !!document.getElementById('modelSyncEnabled')?.checked;
      const group = document.getElementById('modelSyncIntervalGroup');
      if (group) group.style.display = enabled ? 'block' : 'none';
    },

    bindRetentionThresholdControls() {
      const controls = [
        ['CompressDays', 'compress_days'], ['CompressSizeGb', 'compress_size_gb'],
        ['PurgeDays', 'purge_days'], ['PurgeSizeGb', 'purge_size_gb'],
      ];
      for (const [suffix] of controls) {
        const input = document.getElementById(`retention${suffix}`);
        const range = document.getElementById(`retention${suffix}Range`);
        const enabled = document.getElementById(`retention${suffix}Enabled`);
        if (!input || !range || !enabled || input.dataset.retentionBound) continue;
        input.dataset.retentionBound = '1';
        const sync = (source) => {
          const min = Number(input.min) || 1;
          const max = Number(input.max);
          const value = Math.min(max, Math.max(min, Number(source.value) || min));
          input.value = String(value);
          range.value = String(value);
        };
        range.addEventListener('input', () => sync(range));
        input.addEventListener('input', () => sync(input));
        enabled.addEventListener('change', () => {
          input.disabled = range.disabled = !enabled.checked;
        });
      }
    },

    setRetentionThreshold(field, value) {
      const input = document.getElementById(`retention${field}`);
      const range = document.getElementById(`retention${field}Range`);
      const enabled = document.getElementById(`retention${field}Enabled`);
      if (!input || !range || !enabled) return;
      const active = Number(value) > 0;
      enabled.checked = active;
      input.value = String(active ? value : input.min);
      range.value = String(active ? value : range.min);
      input.disabled = range.disabled = !active;
    },

    async saveRetentionConfig(e) {
      e.preventDefault();
      const fields = ['CompressDays', 'CompressSizeGb', 'PurgeDays', 'PurgeSizeGb', 'ProviderQuotaDays'];
      const values = {};
      for (const field of fields) {
        const control = document.getElementById(`retention${field}`);
        const value = ['CompressDays', 'CompressSizeGb', 'PurgeDays', 'PurgeSizeGb'].includes(field)
          && !document.getElementById(`retention${field}Enabled`)?.checked ? 0 : Number(control?.value);
        if (!Number.isInteger(value) || value < 0) {
          alert(t('数据保留配置必须是非负整数'));
          return;
        }
        values[field] = value;
      }
      if (values.CompressDays && values.PurgeDays && values.CompressDays >= values.PurgeDays) {
        alert(t('压缩天数必须小于删除天数'));
        return;
      }
      if (values.CompressSizeGb && values.PurgeSizeGb && values.CompressSizeGb >= values.PurgeSizeGb) {
        alert(t('压缩大小必须小于删除大小'));
        return;
      }
      const btn = document.getElementById('retentionSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const response = await fetch('/api/admin/retention-config', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            compress_days: values.CompressDays, compress_size_gb: values.CompressSizeGb,
            purge_days: values.PurgeDays, purge_size_gb: values.PurgeSizeGb,
            provider_quota_days: values.ProviderQuotaDays,
            agg_enabled: document.getElementById('retentionAggEnabled')?.checked === true,
          }),
        });
        const data = await response.json().catch(() => ({}));
        const message = document.getElementById('retentionConfigMessage');
        if (!response.ok) throw new Error(t(data.code || '') || data.error || t('保存失败'));
        if (message) { message.textContent = t('数据保留配置已保存'); message.style.color = 'var(--status-success)'; }
      } catch (error) {
        const message = document.getElementById('retentionConfigMessage');
        if (message) { message.textContent = error.message; message.style.color = 'var(--status-danger)'; }
      } finally { if (btn) btn.disabled = false; }
    },

    async runRetentionTask(kind, dryRun = false) {
      const suffix = kind === 'compress' ? 'Compress' : 'Purge';
      const button = document.getElementById(`retentionRun${dryRun ? suffix + 'Preview' : suffix}Btn`);
      if (!dryRun && !confirm(t('确认立即执行数据保留任务？'))) return;
      if (button) button.disabled = true;
      try {
        const response = await fetch(`/api/admin/retention/run-${kind}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dry_run: dryRun }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(t(data.code || '') || data.error || t('执行失败'));
        if (data.taskId) await this.pollRetentionTask(data.taskId);
      } catch (error) { alert(error.message); }
      finally { if (button) button.disabled = false; }
    },

    async pollRetentionTask(taskId) {
      for (let i = 0; i < 600; i++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const response = await fetch(`/api/admin/retention/tasks/${encodeURIComponent(taskId)}`);
        const task = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(task.error || t('任务状态获取失败'));
        if (task.status === 'completed') { alert(`${t('任务完成')}\n${JSON.stringify(task.result || {}, null, 2)}`); return; }
        if (task.status === 'failed') throw new Error(t(task.error?.code || '') || task.error?.message || t('执行失败'));
      }
      throw new Error(t('任务执行超时'));
    },

    showAdminSettingsOverview(options = {}) {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell) return;
      const state = adminSettingsShellState(shell);
      if (!this._isCompactAdminSettingsViewport()) {
        const current = state.navItems.find(item => item.classList.contains('is-active') && !item.hidden)
          || state.navItems.find(item => !item.hidden);
        if (current) {
          if (shell.dataset.settingsView !== 'detail') {
            this.showAdminSettingsCategory(current.dataset.adminSettingsCategory, { skipHistory: options.preserveCategory === true });
          }
          return;
        }
      }
      shell.dataset.settingsView = 'list';
      setAdminSettingsActive(state, null);
      this._activeAdminSettingsCategory = null;
      const title = adminSettingsTitle(state, 'adminSettingsDetailTitle');
      if (title) title.textContent = '';
      if (!options.preserveCategory) this._writeAdminSettingsQuery(null);
      window.CrewRouterLiquid?.requestScan?.(shell, { skipLenses: true, skipDroplets: true });
    },

    closeAdminSettingsDetail(options = {}) {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell) return;
      const state = adminSettingsShellState(shell);
      if (!this._isCompactAdminSettingsViewport()) {
        const current = state.navItems.find(item => item.classList.contains('is-active') && !item.hidden)
          || state.navItems.find(item => !item.hidden);
        if (current) {
          this.showAdminSettingsCategory(current.dataset.adminSettingsCategory, { skipHistory: options.keepCategory === true });
          return;
        }
      }
      shell.dataset.settingsView = 'list';
      setAdminSettingsActive(state, null);
      this._activeAdminSettingsCategory = null;
      const title = adminSettingsTitle(state, 'adminSettingsDetailTitle');
      if (title) title.textContent = '';
      if (!options.keepCategory) this._writeAdminSettingsQuery(null);
      window.CrewRouterLiquid?.requestScan?.(shell, { skipLenses: true, skipDroplets: true });
    },

    isAdminSettingsDetailOpen() {
      return document.querySelector('#adminSettingsPage .settings-shell')?.dataset.settingsView === 'detail';
    },

    _isCompactAdminSettingsViewport() {
      if (typeof window.matchMedia === 'function') return window.matchMedia('(max-width: 640px)').matches;
      return Number(window.innerWidth) <= 640;
    },

    _adminSettingsQueryUrl(category) {
      const params = new URLSearchParams(location.search);
      if ((category || null) === params.get('adminSettings')) return `${location.pathname}${location.search}${location.hash}`;
      if (category) params.set('adminSettings', category);
      else params.delete('adminSettings');
      const query = params.toString();
      return `${location.pathname}${query ? `?${query}` : ''}${location.hash}`;
    },

    _writeAdminSettingsQuery(category) {
      const next = this._adminSettingsQueryUrl(category);
      const current = `${location.pathname}${location.search}${location.hash}`;
      if (next === current) return;
      history.replaceState(null, '', next);
    },

    showAdminSettingsCategory(category, options = {}) {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell || !category) return false;
      category = adminSettingsAliases[category] || category;
      const state = adminSettingsShellState(shell);
      const navItem = state.navByCategory.get(category);
      const panel = state.panelByCategory.get(category);
      if (!panel || !navItem) return false;
      const previousCategory = this._activeAdminSettingsCategory;
      setAdminSettingsActive(state, category);
      if (previousCategory === category && shell.dataset.settingsView === 'detail'
          && !panel.hidden && navItem.classList.contains('is-active')) {
        if (!options.skipHistory) this._writeAdminSettingsQuery(category);
        if (this._adminSettingsCategoryLoaded?.[category]) this._loadAdminSettingsCategory(category, options);
        window.dispatchEvent(new CustomEvent('crewrouter:admin-settings-category', { detail: { category } }));
        return true;
      }
      this._activeAdminSettingsCategory = category;
      shell.dataset.settingsView = 'detail';
      const title = adminSettingsTitle(state, 'adminSettingsDetailTitle');
      if (title) {
        const nextTitle = navItem.querySelector('strong')?.textContent?.trim() || navItem.textContent.trim();
        if (title.textContent !== nextTitle) title.textContent = nextTitle;
      }
      if (!options.skipHistory) this._writeAdminSettingsQuery(category);
      this._loadAdminSettingsCategory(category, options);
      window.CrewRouterLiquid?.requestScan?.([shell.querySelector('.settings-sidebar'), shell.querySelector('.settings-content')].filter(Boolean), { skipLenses: true, skipDroplets: true });
      window.dispatchEvent(new CustomEvent('crewrouter:admin-settings-category', { detail: { category } }));
      return true;
    },

    async _loadAdminSettingsCache(force = false) {
      if (this._adminSettingsCache && !force) return this._adminSettingsCache;
      if (this._adminSettingsPromise) return this._adminSettingsPromise;
      this._adminSettingsPromise = (async () => {
        const response = await fetch('/api/admin/settings');
        if (!response.ok) throw new Error('settings');
        const cached = await response.json();
        if (cached && typeof cached === 'object') this._adminSettingsCache = cached;
        return cached || {};
      })().finally(() => { this._adminSettingsPromise = null; });
      return this._adminSettingsPromise;
    },

    _applyAdminSettingsGeneral(settings) {
      if (settings['app.name']) document.getElementById('systemName').value = settings['app.name'];
      if (settings['defaultBalance'] !== undefined) document.getElementById('defaultBalance').value = settings['defaultBalance'];
      if (settings['defaultKeyExpiry'] !== undefined) document.getElementById('apiKeyExpiry').value = settings['defaultKeyExpiry'];
      let refreshSec = parseInt(settings['stats_refresh_interval_sec'], 10);
      if (!Number.isFinite(refreshSec)) refreshSec = 10;
      refreshSec = Math.min(300, Math.max(3, refreshSec));
      this._statsRefreshIntervalSec = refreshSec;
      const refreshInput = document.getElementById('statsRefreshInterval');
      if (refreshInput) refreshInput.value = String(refreshSec);
      this._startStatsRefreshTimer();
    },

    _applyAdminSettingsBilling(settings) {
      const billingMode = settings['billing_mode'] || 'token';
      const radio = document.querySelector(`input[name="billingMode"][value="${billingMode}"]`);
      if (radio) radio.checked = true;
      const price = document.getElementById('ratePricePerRequest');
      if (price) price.value = settings['rate_price_per_request'] || 0.01;
      const group = document.getElementById('ratePriceGroup');
      if (group) group.style.display = billingMode === 'rate' ? '' : 'none';
    },

    _applyAdminSettingsModels(settings) {
      const syncEl = document.getElementById('modelSyncEnabled');
      if (syncEl) syncEl.checked = settings['model_sync_enabled'] === true;
      const intervalEl = document.getElementById('modelSyncInterval');
      if (intervalEl) intervalEl.value = String(settings['model_sync_interval_sec'] || 21600);
      this.toggleModelSyncSettings();
      this._modelList = settings['model_list'] || ['claude-fable-5', 'crew-router'];
      this.renderModelList();
    },

    _applyAdminSettingsNetwork(settings) {
      const sysEnabledEl = document.getElementById('systemProxyEnabled');
      if (sysEnabledEl) sysEnabledEl.checked = !!settings['system_proxy_enabled'];
      const sysUrlEl = document.getElementById('systemProxyUrl');
      if (sysUrlEl) sysUrlEl.value = settings['system_proxy_url'] || '';
      const subEl = document.getElementById('globalProxySubUrl');
      if (subEl) subEl.value = settings['proxy_pool_subscription_url'] || '';
      this._globalProxyPool = settings['proxy_pool_manual_proxies'] || [];
      this.renderGlobalProxyPoolList?.();
      this.checkGlobalProxyPoolStatus?.();
    },

    _applyAdminSettingsPrivacy(settings) {
      const loginEl = document.getElementById('loginReportEnabled');
      if (loginEl) loginEl.checked = settings['login_report_enabled'] !== false;
      const statsEl = document.getElementById('statsReportEnabled');
      if (statsEl) statsEl.checked = settings['stats_report_enabled'] !== false;
      const granularityEl = document.getElementById('statsReportGranularity');
      if (granularityEl) granularityEl.value = settings['stats_report_granularity'] || 'detailed';
    },

    async _loadAdminSettingsCategory(category, options = {}) {
      this._adminSettingsCategoryLoaded = this._adminSettingsCategoryLoaded || {};
      this._adminSettingsCategoryRequests = this._adminSettingsCategoryRequests || {};
      if (this._adminSettingsCategoryLoaded[category] && !options.force) return;
      if (this._adminSettingsCategoryRequests[category] && !options.force) return this._adminSettingsCategoryRequests[category];
      const pending = (async () => {
      const requestId = (this._adminSettingsCategoryRequestId = (this._adminSettingsCategoryRequestId || 0) + 1);
      const isCurrent = () => this._activeAdminSettingsCategory === category
        && this._adminSettingsCategoryRequestId === requestId;
      try {
        if (category === 'general' || category === 'billing' || category === 'models' || category === 'network' || category === 'privacy') {
          const settings = await this._loadAdminSettingsCache(options.force);
          if (!isCurrent()) return;
          if (category === 'general') this._applyAdminSettingsGeneral(settings);
          if (category === 'billing') { this._applyAdminSettingsBilling(settings); await this.loadAutomaticBillingRatesSettings(); }
          if (category === 'models') {
            this._applyAdminSettingsModels(settings);
            await window.CrewRouterBenchmarkRankingConfig?.load?.();
          }
          if (category === 'network') this._applyAdminSettingsNetwork(settings);
          if (category === 'privacy') this._applyAdminSettingsPrivacy(settings);
        } else if (category === 'appearance') {
          window.CrewRouterLiquid?.requestScan?.(document.querySelector('#adminSettingsPage [data-admin-settings-panel="appearance"]'), { skipLenses: true, skipDroplets: true });
          window.CrewThemes?.refreshPickers?.();
        } else if (category === 'notifications') {
          await this.loadPopupNotices();
        } else if (category === 'updates') {
          const currentVersion = document.getElementById('updateCurrentVersion')?.textContent;
          const version = document.getElementById('adminSettingsVersionLabel');
          if (version) version.textContent = currentVersion && currentVersion !== '-' ? currentVersion : '-';
          await this.loadUpdatePanel?.();
        } else if (category === 'auth') {
          await Promise.allSettled([
            this.loadInvites?.(),
            this.loadFeishuLoginSettings?.(),
            this.loadClaudeLoginSettings?.(),
            this.loadGoogleLoginSettings?.(),
            this.loadAppleLoginSettings?.(),
            this.loadXLoginSettings?.(),
            this.loadOpenAILoginSettings?.(),
            this.loadOAuthClients?.(),
          ]);
        } else if (category === 'agent') {
          await window.CrewRouterAgentWebConfig?.load?.();
        } else if (category === 'data') {
          const retentionResponse = await fetch('/api/admin/retention-config');
          if (!isCurrent()) return;
          if (retentionResponse.ok) {
            const retention = await retentionResponse.json();
            this.setRetentionThreshold('CompressDays', retention.compress_days);
            this.setRetentionThreshold('CompressSizeGb', retention.compress_size_gb);
            this.setRetentionThreshold('PurgeDays', retention.purge_days);
            this.setRetentionThreshold('PurgeSizeGb', retention.purge_size_gb);
            const quotaDays = document.getElementById('retentionProviderQuotaDays');
            if (quotaDays) quotaDays.value = retention.provider_quota_days ?? 90;
            const agg = document.getElementById('retentionAggEnabled');
            if (agg) agg.checked = retention.agg_enabled !== false;
          }
          await window.CrewRouterRequestQuotaConfig?.load?.();
        }
        if (isCurrent()) this._adminSettingsCategoryLoaded[category] = true;
      } catch (error) {
        console.error(t('加载设置分类失败:'), error);
      }
      })().finally(() => { delete this._adminSettingsCategoryRequests[category]; });
      this._adminSettingsCategoryRequests[category] = pending;
      return pending;
    },

    async _saveAdminSettingsScope(scope, form) {
      const settings = {};
      const textValue = id => document.getElementById(id)?.value ?? '';
      if (scope === 'general') {
        const refreshSecRaw = parseInt(textValue('statsRefreshInterval'), 10);
        const refreshSec = Math.min(300, Math.max(3, Number.isFinite(refreshSecRaw) ? refreshSecRaw : 10));
        settings['app.name'] = textValue('systemName');
        settings['defaultBalance'] = parseFloat(textValue('defaultBalance'));
        settings['defaultKeyExpiry'] = parseInt(textValue('apiKeyExpiry'), 10);
        settings['stats_refresh_interval_sec'] = refreshSec;
        this._statsRefreshIntervalSec = refreshSec;
        const input = document.getElementById('statsRefreshInterval');
        if (input) input.value = String(refreshSec);
        this._startStatsRefreshTimer();
      } else if (scope === 'billing') {
        settings['billing_mode'] = document.querySelector('input[name="billingMode"]:checked')?.value || 'token';
        settings['rate_price_per_request'] = parseFloat(textValue('ratePricePerRequest')) || 0;
      } else if (scope === 'models') {
        const modelList = [...document.querySelectorAll('#modelListTags .model-tag')].map(tag => tag.dataset.model);
        settings['model_list'] = modelList;
        settings['model_sync_enabled'] = document.getElementById('modelSyncEnabled')?.checked === true;
        settings['model_sync_interval_sec'] = parseInt(textValue('modelSyncInterval'), 10) || 21600;
      } else if (scope === 'privacy') {
        settings['login_report_enabled'] = document.getElementById('loginReportEnabled')?.checked !== false;
        settings['stats_report_enabled'] = document.getElementById('statsReportEnabled')?.checked !== false;
        settings['stats_report_granularity'] = document.getElementById('statsReportGranularity')?.value || 'detailed';
      }
      return this._persistAdminSettings(settings, form);
    },

    async _persistAdminSettings(settings, form) {
      try {
        const response = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings)
        });
        if (!response.ok) { alert(t('保存失败')); return false; }
        if (this._adminSettingsCache) Object.assign(this._adminSettingsCache, settings);
        alert(t('设置已保存'));
        return true;
      } catch (error) {
        console.error(t('保存设置失败:'), error);
        alert(t('保存失败'));
        return false;
      }
    },

    async loadDatabaseStats() {
      const element = name => document.getElementById('databaseStats' + name);
      const refresh = element('RefreshBtn');
      if (!refresh || refresh.disabled) return;
      const dashboard = element('Dashboard');
      const status = element('Updated');
      refresh.disabled = true;
      status.textContent = t('加载中...');
      try {
        const response = await fetch('/api/admin/database-stats', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) throw new Error('Database statistics request failed');
        this.renderDatabaseStats(await response.json());
        dashboard.hidden = false;
      } catch (_) {
        const failure = t('数据库信息获取失败');
        status.textContent = status.dataset.lastUpdate ? failure + ' · ' + status.dataset.lastUpdate : failure;
      } finally {
        refresh.disabled = false;
      }
    },

    renderDatabaseStats(data) {
      const element = name => document.getElementById('databaseStats' + name);
      const locale = document.documentElement.lang || 'zh-CN';
      const number = new Intl.NumberFormat(locale);
      const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
      const time = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
      const formatNumber = value => value == null ? '—' : number.format(value);
      const formatTime = value => value ? time.format(new Date(value)) : '—';
      const formatBytes = bytes => {
        if (bytes == null) return '—';
        let value = Number(bytes);
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
        return number.format(Number(value.toFixed(unit ? 2 : 0))) + ' ' + units[unit];
      };
      const set = (name, value) => { element(name).textContent = value; };
      const renderMetrics = (name, entries) => {
        element(name).replaceChildren(...entries.map(([label, value]) => {
          const item = document.createElement('div');
          const term = document.createElement('dt');
          const count = document.createElement('dd');
          term.textContent = t(label);
          count.textContent = formatNumber(value);
          item.append(term, count);
          return item;
        }));
      };
      const renderMeter = (name, value, max) => {
        const meter = element(name);
        meter.hidden = value == null || !(max > 0);
        if (!meter.hidden) { meter.max = max; meter.value = value; }
      };
      const connections = data.connections || {};
      const activity = data.activity || {};
      set('Name', data.name || '—');
      set('Version', data.version ? 'PostgreSQL ' + data.version : 'PostgreSQL');
      set('Size', formatBytes(data.size_bytes));
      set('Started', t('实例启动时间') + ' · ' + formatTime(data.started_at));
      set('Connections', formatNumber(connections.instance_total) + ' / ' + formatNumber(connections.max));
      renderMeter('ConnectionMeter', connections.instance_total, connections.max);
      set('Cache', activity.cache_hit_ratio == null ? '—' : percent.format(activity.cache_hit_ratio));
      renderMeter('CacheMeter', activity.cache_hit_ratio, 1);
      renderMetrics('Sessions', [
        [t('客户端连接总数'), connections.database_total], [t('执行中'), connections.running],
        [t('空闲'), connections.idle], [t('事务内空闲'), connections.idle_in_transaction],
        [t('等待锁'), connections.waiting_on_lock], [t('状态未知'), connections.unknown],
      ]);
      renderMetrics('Activity', [
        [t('事务提交'), activity.commits], [t('事务回滚'), activity.rollbacks], [t('死锁次数'), activity.deadlocks],
      ]);
      set('Reset', t('统计重置时间') + ' · ' + (activity.stats_reset ? formatTime(activity.stats_reset) : t('无记录')));

      const rows = Array.isArray(data.tables) ? data.tables : [];
      const maxBytes = Math.max(0, ...rows.map(row => row.size_bytes));
      element('Legend').hidden = !maxBytes || !rows.some(row => row.index_bytes != null);
      const table = document.createElement('table');
      table.className = 'data-table';
      const heading = table.createTHead().insertRow();
      for (const label of [t('数据表'), t('总占用'), t('索引占用'), t('估算有效行'), t('估算死元组'), t('上次清理')]) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = t(label);
        heading.append(th);
      }
      const body = table.createTBody();
      for (const row of rows) {
        const tr = body.insertRow();
        const values = [row.schema + '.' + row.name, formatBytes(row.size_bytes), formatBytes(row.index_bytes),
          formatNumber(row.estimated_rows), formatNumber(row.estimated_dead_rows),
          row.last_vacuum_at ? formatTime(row.last_vacuum_at) : t('无记录')];
        for (const value of values) tr.insertCell().textContent = value;
        if (maxBytes && row.index_bytes != null) {
          const bar = document.createElement('div');
          bar.className = 'database-stats-bar';
          bar.setAttribute('aria-hidden', 'true');
          const indexBytes = Math.min(row.size_bytes, row.index_bytes);
          for (const [kind, bytes] of [['data', row.size_bytes - indexBytes], ['index', indexBytes]]) {
            const segment = document.createElement('span');
            segment.className = 'database-stats-' + kind;
            segment.style.width = (100 * bytes / maxBytes) + '%';
            bar.append(segment);
          }
          tr.cells[0].append(bar);
        }
      }
      element('Tables').replaceChildren(rows.length ? table : t('暂无数据表信息'));
      const status = element('Updated');
      status.dataset.lastUpdate = t('更新时间') + ' · ' + formatTime(data.updated_at);
      status.textContent = status.dataset.lastUpdate;
    },

    async _popupNoticeRequest(url, options = {}) {
      const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
      const headers = { ...(options.headers || {}) };
      if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
      const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `${t('请求失败（')}${response.status}）`);
      return data;
    },

    async loadPopupNotices() {
      const listEl = document.getElementById('adminPopupNoticesList');
      if (listEl && !this._popupNoticesData) {
        setHTML(listEl, pageLoadingHtml(t('加载中...'), { compact: true }));
      }
      try {
        const data = await this._popupNoticeRequest('/api/admin/popup-notices');
        this._popupNoticesData = Array.isArray(data.items) ? data.items : [];
        this.renderPopupNotices();
      } catch (error) {
        this._popupNoticesData = [];
        if (listEl) setHTML(listEl, `<div class="cr-admin-pn-empty">${escapeHtml(error.message || t('弹窗通知加载失败'))}</div>`);
      }
    },

    renderPopupNotices() {
      const listEl = document.getElementById('adminPopupNoticesList');
      if (!listEl) return;
      const items = this._popupNoticesData || [];
      if (!items.length) {
        setHTML(listEl, `<div class="cr-admin-pn-empty">${escapeHtml(t('暂无弹窗通知'))}</div>`);
        return;
      }
      listEl.textContent = '';
      items.forEach(item => {
        const row = document.createElement('div');
        row.className = 'cr-admin-pn-row';
        row.dataset.id = String(item.id);

        const main = document.createElement('div');
        main.className = 'cr-admin-pn-main';

        const head = document.createElement('div');
        head.className = 'cr-admin-pn-head';
        const title = document.createElement('strong');
        title.textContent = item.title;
        head.appendChild(title);
        const badge = document.createElement('span');
        badge.className = 'blora-badge';
        badge.dataset.variant = item.enabled ? 'success' : 'neutral';
        badge.textContent = item.enabled ? t('已启用') : t('已停用');
        head.appendChild(badge);
        main.appendChild(head);

        if (item.body) {
          const excerpt = document.createElement('p');
          excerpt.className = 'cr-admin-pn-excerpt';
          excerpt.textContent = item.body;
          main.appendChild(excerpt);
        }

        const meta = document.createElement('p');
        meta.className = 'cr-admin-pn-meta';
        meta.textContent = `${t('已读 {n} 人', { n: Number(item.seenCount || 0) })} · ${t('关闭按钮：')}${item.closeText || t('知道了')}`;
        main.appendChild(meta);
        row.appendChild(main);

        const actions = document.createElement('div');
        actions.className = 'cr-admin-pn-actions';
        const addButton = (label, variant, handler, disabled) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'blora-button';
          btn.dataset.variant = variant;
          btn.dataset.size = 'sm';
          btn.textContent = label;
          if (disabled) btn.disabled = true;
          btn.addEventListener('click', handler);
          actions.appendChild(btn);
          return btn;
        };
        addButton(t('预览'), 'secondary', () => this.previewPopupNotice(item));
        addButton(t('编辑'), 'outline', () => this.openPopupNoticeEditor(item.id));
        addButton(item.enabled ? t('停用') : t('启用'), 'outline', (event) => this.setPopupNoticeEnabled(item.id, !item.enabled, event.currentTarget));
        addButton(t('重置已读'), 'outline', (event) => this.resetPopupNoticeSeen(item.id, event.currentTarget));
        addButton(t('删除'), 'danger', (event) => this.deletePopupNotice(item.id, event.currentTarget));
        row.appendChild(actions);

        listEl.appendChild(row);
      });
    },

    openPopupNoticeEditor(id) {
      const item = id != null
        ? (this._popupNoticesData || []).find(entry => Number(entry.id) === Number(id))
        : null;
      this._popupNoticeEditingId = item ? item.id : null;
      document.getElementById('popupNoticeId').value = item ? String(item.id) : '';
      document.getElementById('popupNoticeTitle').value = item ? item.title : '';
      document.getElementById('popupNoticeBody').value = item ? item.body : '';
      document.getElementById('popupNoticeCloseText').value = item ? item.closeText : '';
      document.getElementById('popupNoticeEnabled').checked = item ? item.enabled !== false : true;
      const heading = document.getElementById('popupNoticeEditorTitle');
      if (heading) heading.textContent = item ? t('编辑弹窗通知') : t('新建弹窗通知');
      this.showModal('popupNoticeEditorModal');
    },

    closePopupNoticeEditor() {
      const modal = document.getElementById('popupNoticeEditorModal');
      if (modal && typeof modal.close === 'function') modal.close('api');
      else modal?.removeAttribute('open');
      this._popupNoticeEditingId = null;
    },

    _readPopupNoticeDraft() {
      return {
        title: (document.getElementById('popupNoticeTitle')?.value || '').trim(),
        body: (document.getElementById('popupNoticeBody')?.value || '').trim(),
        closeText: (document.getElementById('popupNoticeCloseText')?.value || '').trim(),
        enabled: document.getElementById('popupNoticeEnabled')?.checked !== false,
      };
    },

    async savePopupNotice() {
      const draft = this._readPopupNoticeDraft();
      if (!draft.title) {
        Dialog.alert(t('标题不能为空'));
        document.getElementById('popupNoticeTitle')?.focus();
        return;
      }
      const btn = document.getElementById('popupNoticeSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const id = this._popupNoticeEditingId;
        if (id != null) {
          await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft),
          });
        } else {
          await this._popupNoticeRequest('/api/admin/popup-notices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft),
          });
        }
        this.closePopupNoticeEditor();
        this.showToast(t('保存成功'), 'success');
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('保存失败'));
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async setPopupNoticeEnabled(id, enabled, button) {
      if (button) button.disabled = true;
      try {
        await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}/enabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !!enabled }),
        });
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('保存失败'));
        if (button) button.disabled = false;
      }
    },

    async resetPopupNoticeSeen(id, button) {
      if (button) button.disabled = true;
      try {
        await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}/reset`, { method: 'POST' });
        this.showToast(t('已重置该通知的已读记录'), 'success');
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('操作失败'));
        if (button) button.disabled = false;
      }
    },

    async deletePopupNotice(id, button) {
      const item = (this._popupNoticesData || []).find(entry => Number(entry.id) === Number(id));
      const ok = await Dialog.confirm(
        t('删除弹窗通知'),
        `${t('确定删除')}「${escapeHtml(item?.title || '')}」？${t('已读记录会一并清除。')}`,
        { confirmText: t('确认删除'), danger: true }
      );
      if (!ok) return;
      if (button) button.disabled = true;
      try {
        await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.showToast(t('删除成功'), 'success');
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('删除失败'));
        if (button) button.disabled = false;
      }
    },

    previewPopupNotice(item) {
      if (!window.CrewRouterPopupNotices) return;
      window.CrewRouterPopupNotices.preview([{
        id: item.id,
        title: item.title,
        body: item.body,
        closeText: item.closeText || t('知道了'),
      }]);
    },

    previewPopupNoticeDraft() {
      if (!window.CrewRouterPopupNotices) return;
      const draft = this._readPopupNoticeDraft();
      if (!draft.title) {
        Dialog.alert(t('标题不能为空'));
        document.getElementById('popupNoticeTitle')?.focus();
        return;
      }
      window.CrewRouterPopupNotices.preview([{
        id: 'draft',
        title: draft.title,
        body: draft.body,
        closeText: draft.closeText || t('知道了'),
      }]);
    },

    async loadSettings() {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell) return;
      if (this._adminSettingsLoading) return;
      this._adminSettingsLoading = true;
      try {
        const params = new URLSearchParams(location.search);
        const requestedCategory = params.get('adminSettings');
        if (requestedCategory && this.showAdminSettingsCategory(requestedCategory, { skipHistory: true })) {
          return;
        }
        if (this._activeAdminSettingsCategory) {
          this.showAdminSettingsCategory(this._activeAdminSettingsCategory, { skipHistory: true });
        } else {
          this.showAdminSettingsOverview();
        }
      } finally {
        this._adminSettingsLoading = false;
      }
    },

    async loadLegacySettingsData() {
      const version = document.getElementById('adminSettingsVersionLabel');
      const currentVersion = document.getElementById('updateCurrentVersion')?.textContent;
      if (version) version.textContent = currentVersion && currentVersion !== '-' ? currentVersion : '-';
      try {
        const response = await fetch('/api/admin/settings');
        if (!response.ok) return;
        const settings = await response.json();

        if (settings['app.name']) {
          document.getElementById('systemName').value = settings['app.name'];
        }
        if (settings['defaultBalance'] !== undefined) {
          document.getElementById('defaultBalance').value = settings['defaultBalance'];
        }
        if (settings['defaultKeyExpiry'] !== undefined) {
          document.getElementById('apiKeyExpiry').value = settings['defaultKeyExpiry'];
        }
        // 计费模式
        const billingMode = settings['billing_mode'] || 'token';
        const radio = document.querySelector(`input[name="billingMode"][value="${billingMode}"]`);
        if (radio) radio.checked = true;
        document.getElementById('ratePricePerRequest').value = settings['rate_price_per_request'] || 0.01;
        document.getElementById('ratePriceGroup').style.display = billingMode === 'rate' ? '' : 'none';

        // 统计信息刷新间隔
        let refreshSec = parseInt(settings['stats_refresh_interval_sec'], 10);
        if (!Number.isFinite(refreshSec)) refreshSec = 10;
        refreshSec = Math.min(300, Math.max(3, refreshSec));
        this._statsRefreshIntervalSec = refreshSec;
        const refreshInput = document.getElementById('statsRefreshInterval');
        if (refreshInput) refreshInput.value = String(refreshSec);
        // 若已在统计页，应用最新间隔
        this._startStatsRefreshTimer();

        // 模型列表自动同步
        const modelSyncEl = document.getElementById('modelSyncEnabled');
        if (modelSyncEl) modelSyncEl.checked = settings['model_sync_enabled'] === true;
        const modelSyncIntervalEl = document.getElementById('modelSyncInterval');
        if (modelSyncIntervalEl) modelSyncIntervalEl.value = String(settings['model_sync_interval_sec'] || 21600);
        this.toggleModelSyncSettings();
        await this.loadAutomaticBillingRatesSettings();

        // 数据保留配置
        const retentionResponse = await fetch('/api/admin/retention-config');
        if (retentionResponse.ok) {
          const retention = await retentionResponse.json();
          this.setRetentionThreshold('CompressDays', retention.compress_days);
          this.setRetentionThreshold('CompressSizeGb', retention.compress_size_gb);
          this.setRetentionThreshold('PurgeDays', retention.purge_days);
          this.setRetentionThreshold('PurgeSizeGb', retention.purge_size_gb);
          document.getElementById('retentionProviderQuotaDays').value = retention.provider_quota_days ?? 90;
          document.getElementById('retentionAggEnabled').checked = retention.agg_enabled !== false;
        }

        // 系统单代理
        const sysEnabledEl = document.getElementById('systemProxyEnabled');
        if (sysEnabledEl) sysEnabledEl.checked = !!settings['system_proxy_enabled'];
        const sysUrlEl = document.getElementById('systemProxyUrl');
        if (sysUrlEl) sysUrlEl.value = settings['system_proxy_url'] || '';

        // 登录状态上报开关（默认开启）
        const loginReportEl = document.getElementById('loginReportEnabled');
        if (loginReportEl) loginReportEl.checked = settings['login_report_enabled'] !== false;

        // 统计信息上报开关（默认开启）+ 上报粒度（默认 detailed）
        const statsReportEl = document.getElementById('statsReportEnabled');
        if (statsReportEl) statsReportEl.checked = settings['stats_report_enabled'] !== false;
        const statsGranularityEl = document.getElementById('statsReportGranularity');
        if (statsGranularityEl) statsGranularityEl.value = settings['stats_report_granularity'] || 'detailed';

        // 全局代理池设置
        const subEl = document.getElementById('globalProxySubUrl');
        if (subEl) subEl.value = settings['proxy_pool_subscription_url'] || '';
        this._globalProxyPool = settings['proxy_pool_manual_proxies'] || [];
        this.renderGlobalProxyPoolList();

        // 可用模型列表
        this._modelList = settings['model_list'] || ['claude-fable-5', 'crew-router'];
        this.renderModelList();

        // 飞书登录配置
        await this.loadFeishuLoginSettings();
        // Claude 登录配置
        await this.loadClaudeLoginSettings?.();
        // 外部榜单同步配置
        await window.CrewRouterBenchmarkRankingConfig?.load?.();
        // 自有 OAuth 应用
        await this.loadOAuthClients();
      } catch (error) {
        console.error(t('加载设置失败:'), error);
      }
    },

    async loadFeishuLoginSettings() {
      try {
        console.log(t('[飞书配置] 正在加载…'));
        const response = await fetch('/api/admin/feishu-login');
        if (!response.ok) {
          console.warn(t('[飞书配置] 加载失败, status='), response.status);
          return;
        }
        const data = await response.json();
        console.log(t('[飞书配置] 加载成功:'), {
          enabled: data.enabled,
          hasAppId: !!data.appId,
          hasAppSecret: data.hasAppSecret,
          source: data.source,
          redirectUri: data.redirectUri,
        });

        const enabledEl = document.getElementById('feishuEnabled');
        const appIdEl = document.getElementById('feishuAppId');
        const secretEl = document.getElementById('feishuAppSecret');
        const tenantEl = document.getElementById('feishuTenantKey');
        const redirectEl = document.getElementById('feishuRedirectUri');
        const secretHint = document.getElementById('feishuSecretHint');
        const sourceEl = document.getElementById('feishuConfigSource');

        if (enabledEl) enabledEl.checked = !!data.enabled;
        if (appIdEl) appIdEl.value = data.appId || '';
        if (secretEl) secretEl.value = '';
        if (tenantEl) tenantEl.value = data.tenantKey || '';
        if (redirectEl) redirectEl.value = data.redirectUri || '';
        if (secretHint) secretHint.style.display = data.hasAppSecret ? 'block' : 'none';
        if (sourceEl) {
          const sourceLabel = data.source === 'config' ? t('配置文件/环境变量（尚未在后台保存）') : t('数据库设置');
          sourceEl.textContent = `${t('当前配置来源：')}${sourceLabel}`;
        }
        this._feishuHasSecret = !!data.hasAppSecret;
      } catch (error) {
        console.error(t('[飞书配置] 加载异常:'), error);
      }
    },

    async loadClaudeLoginSettings() {
      try {
        const response = await fetch('/api/admin/claude-login');
        if (!response.ok) return;
        const data = await response.json();
        const enabledEl = document.getElementById('claudeEnabled');
        const clientIdEl = document.getElementById('claudeClientId');
        const secretEl = document.getElementById('claudeClientSecret');
        const redirectEl = document.getElementById('claudeRedirectUri');
        const secretHint = document.getElementById('claudeSecretHint');
        const sourceEl = document.getElementById('claudeConfigSource');
        if (enabledEl) enabledEl.checked = data.enabled === true;
        if (clientIdEl) clientIdEl.value = data.clientId || '';
        if (secretEl) secretEl.value = '';
        if (redirectEl) redirectEl.value = data.redirectUri || '';
        if (secretHint) secretHint.style.display = data.hasClientSecret ? 'block' : 'none';
        if (sourceEl) {
          const sourceLabel = data.source === 'config' ? t('配置文件/环境变量（尚未在后台保存）') : t('数据库设置');
          sourceEl.textContent = `${t('当前配置来源：')}${sourceLabel}`;
        }
        this._claudeHasSecret = !!data.hasClientSecret;
      } catch (error) {
        console.error(t('[Claude 配置] 加载异常:'), error);
      }
    },

    async saveClaudeLoginSettings() {
      const enabled = document.getElementById('claudeEnabled')?.checked === true;
      const clientId = (document.getElementById('claudeClientId')?.value || '').trim();
      const clientSecret = (document.getElementById('claudeClientSecret')?.value || '').trim();
      const redirectUri = (document.getElementById('claudeRedirectUri')?.value || '').trim();
      const btn = document.getElementById('claudeSaveBtn');
      if (enabled && !clientId) {
        alert(t('启用 Claude 登录时必须填写 Client ID'));
        return;
      }
      if (enabled && !clientSecret && !this._claudeHasSecret) {
        alert(t('启用 Claude 登录时必须填写 Client Secret'));
        return;
      }
      if (enabled && !redirectUri) {
        alert(t('启用 Claude 登录时必须填写 OAuth 回调地址'));
        return;
      }
      const payload = { enabled, clientId, clientSecret: clientSecret || undefined, redirectUri };
      if (btn) { btn.disabled = true; setButtonLoading(btn, t('保存中…')); }
      try {
        const response = await fetch('/api/admin/claude-login', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          alert(data.error || t('保存失败'));
          return;
        }
        alert(t('Claude 登录配置已保存'));
        await this.loadClaudeLoginSettings();
      } catch (error) {
        console.error(t('[Claude 配置] 保存异常:'), error);
        alert(t('保存失败'));
      } finally {
        if (btn) { btn.disabled = false; clearButtonLoading(btn, t('保存 Claude 配置')); }
      }
    },

    async copyClaudeRedirectUri() {
      const el = document.getElementById('claudeRedirectUri');
      const value = el?.value || '';
      if (!value) {
        alert(t('回调地址为空'));
        return;
      }
      try {
        await navigator.clipboard.writeText(value);
        alert(t('回调地址已复制'));
      } catch (err) {
        el.select();
        document.execCommand('copy');
        alert(t('回调地址已复制'));
      }
    },

    async _loadFederatedLoginSettings(provider, prefix) {
      const data = await fetch(`/api/admin/${provider}-login`).then(r => r.ok ? r.json() : null).catch(() => null);
      if (!data) return;
      const set = (id, value) => { const el = document.getElementById(id); if (el) el.value = value || ''; };
      const enabled = document.getElementById(`${prefix}Enabled`);
      if (enabled) enabled.checked = data.enabled === true;
      set(`${prefix}RedirectUri`, data.redirectUri);
      set(`${prefix}ClientSecret`, '');
      set(`${prefix}PrivateKey`, '');
      if (provider === 'apple') {
        set('appleServicesId', data.servicesId); set('appleTeamId', data.teamId); set('appleKeyId', data.keyId);
        const hint = document.getElementById('appleSecretHint'); if (hint) hint.style.display = data.privateKeyConfigured ? 'block' : 'none';
      } else if (provider === 'google') {
        set('googleClientId', data.clientId);
        const hint = document.getElementById('googleSecretHint'); if (hint) hint.style.display = data.clientSecretConfigured ? 'block' : 'none';
      } else {
        set(`${prefix}ClientId`, data.clientId);
        const hint = document.getElementById(`${prefix}SecretHint`); if (hint) hint.style.display = data.clientSecretConfigured ? 'block' : 'none';
      }
      this[`_${prefix}HasSecret`] = provider === 'apple' ? !!data.privateKeyConfigured : !!data.clientSecretConfigured;
    },

    loadGoogleLoginSettings() { return this._loadFederatedLoginSettings('google', 'google'); },
    loadAppleLoginSettings() { return this._loadFederatedLoginSettings('apple', 'apple'); },
    loadXLoginSettings() { return this._loadFederatedLoginSettings('x', 'x'); },
    loadOpenAILoginSettings() { return this._loadFederatedLoginSettings('openai', 'openai'); },

    async _saveFederatedLoginSettings(provider, prefix, fields) {
      const payload = {};
      for (const field of fields) {
        const el = document.getElementById(field.id);
        if (el) payload[field.key] = (el.value || '').trim();
      }
      payload.enabled = document.getElementById(`${prefix}Enabled`)?.checked === true;
      payload.redirectUri = (document.getElementById(`${prefix}RedirectUri`)?.value || '').trim();
      const required = provider === 'apple' ? ['servicesId', 'teamId', 'keyId'] : ['clientId'];
      if (payload.enabled && required.some(key => !payload[key])) {
        alert(t('启用登录前请填写必填配置'));
        return;
      }
      if (payload.enabled && !payload.redirectUri) {
        alert(t('启用登录前必须填写 OAuth 回调地址'));
        return;
      }
      if (payload.enabled && provider === 'apple' && !isValidAppleRedirectUri(payload.redirectUri)) {
        alert(t('Apple 登录回调地址必须使用 HTTPS 域名地址'));
        return;
      }
      if (payload.enabled && provider === 'apple' && !payload.privateKey && !this._appleHasSecret) {
        alert(t('启用 Apple 登录时必须填写 .p8 私钥'));
        return;
      }
      if (payload.enabled && provider === 'google' && !payload.clientSecret && !this._googleHasSecret) {
        alert(t('启用 Google 登录时必须填写 Client Secret'));
        return;
      }
      const button = document.getElementById(`${prefix}SaveBtn`);
      if (button) { button.disabled = true; setButtonLoading(button, t('保存中…')); }
      try {
        const response = await fetch(`/api/admin/${provider}-login`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { alert(data.error || t('保存失败')); return; }
        alert(t('登录配置已保存'));
        await this._loadFederatedLoginSettings(provider, prefix);
      } catch (error) {
        console.error(error); alert(t('保存失败'));
      } finally { if (button) { button.disabled = false; clearButtonLoading(button); } }
    },

    saveGoogleLoginSettings() {
      return this._saveFederatedLoginSettings('google', 'google', [{ id: 'googleClientId', key: 'clientId' }, { id: 'googleClientSecret', key: 'clientSecret' }]);
    },
    saveAppleLoginSettings() {
      return this._saveFederatedLoginSettings('apple', 'apple', [{ id: 'appleServicesId', key: 'servicesId' }, { id: 'appleTeamId', key: 'teamId' }, { id: 'appleKeyId', key: 'keyId' }, { id: 'applePrivateKey', key: 'privateKey' }]);
    },
    saveXLoginSettings() {
      return this._saveFederatedLoginSettings('x', 'x', [{ id: 'xClientId', key: 'clientId' }, { id: 'xClientSecret', key: 'clientSecret' }]);
    },
    saveOpenAILoginSettings() {
      return this._saveFederatedLoginSettings('openai', 'openai', [{ id: 'openaiClientId', key: 'clientId' }, { id: 'openaiClientSecret', key: 'clientSecret' }]);
    },

    // 渲染可用模型列表标签
    renderModelList() {
      const container = document.getElementById('modelListTags');
      if (!container) return;
      const modelList = this._modelList || [];
      container.innerHTML = modelList.map(m => `
        <span class="model-tag" data-model="${escapeHtml(m)}" style="display:inline-flex;align-items:center;gap:4px;background:var(--primary);color:#fff;padding:2px 10px;border-radius:12px;font-size:12px;">
          ${escapeHtml(m)}
          ${m !== 'fusion' ? `<span class="model-tag-remove" style="cursor:pointer;margin-left:2px;opacity:0.7;" title="${t('删除')}">&times;</span>` : ''}
        </span>
      `).join('');

      // 绑定删除事件
      container.querySelectorAll('.model-tag-remove').forEach(btn => {
        btn.addEventListener('click', () => {
          const tag = btn.closest('.model-tag');
          const model = tag.dataset.model;
          this._modelList = this._modelList.filter(m => m !== model);
          this.renderModelList();
        });
      });
    },

    async saveFeishuLoginSettings() {
      const enabled = document.getElementById('feishuEnabled')?.checked === true;
      const appId = (document.getElementById('feishuAppId')?.value || '').trim();
      const appSecret = (document.getElementById('feishuAppSecret')?.value || '').trim();
      const tenantKey = (document.getElementById('feishuTenantKey')?.value || '').trim();
      const btn = document.getElementById('feishuSaveBtn');

      if (enabled && !appId) {
        alert(t('启用飞书登录时必须填写 App ID'));
        return;
      }
      if (enabled && !appSecret && !this._feishuHasSecret) {
        alert(t('启用飞书登录时必须填写 App Secret'));
        return;
      }

      const payload = {
        enabled,
        appId,
        appSecret: appSecret || undefined,
        tenantKey,
      };
      console.log(t('[飞书配置] 正在保存…'), {
        enabled,
        appId: appId ? appId.slice(0, 8) + '…' : '',
        secretProvided: !!appSecret,
        tenantKey: tenantKey ? t('已设置') : t('未设置'),
      });

      if (btn) {
        btn.disabled = true;
        setButtonLoading(btn, t('保存中…'));
      }

      try {
        const response = await fetch('/api/admin/feishu-login', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          console.error(t('[飞书配置] 保存失败:'), data);
          alert(data.error || t('保存失败'));
          return;
        }
        console.log(t('[飞书配置] 保存成功:'), data);
        alert(t('飞书登录配置已保存'));
        await this.loadFeishuLoginSettings();
      } catch (error) {
        console.error(t('[飞书配置] 保存异常:'), error);
        alert(t('保存失败'));
      } finally {
        if (btn) {
          btn.disabled = false;
          clearButtonLoading(btn, t('保存飞书配置'));
        }
      }
    },

    async copyFeishuRedirectUri() {
      const el = document.getElementById('feishuRedirectUri');
      const value = el?.value || '';
      if (!value) {
        alert(t('回调地址为空'));
        return;
      }
      try {
        await navigator.clipboard.writeText(value);
        console.log(t('[飞书配置] 已复制回调地址:'), value);
        alert(t('回调地址已复制'));
      } catch (err) {
        console.warn(t('[飞书配置] 剪贴板复制失败，尝试选中输入框'), err);
        el.select();
        document.execCommand('copy');
        alert(t('回调地址已复制'));
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
