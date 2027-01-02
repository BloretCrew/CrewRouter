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

  const authLoginMethods = {
    feishu: {
      get label() { return t('飞书登录'); },
      get description() { return t('使用飞书企业应用登录'); },
      icon: 'chat-20-regular',
    },
    claude: {
      get label() { return t('Claude 登录'); },
      get description() { return t('使用 Claude 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#D97757" d="M11.376 24L10.776 23.544L10.44 22.8L10.776 21.312L11.16 19.392L11.472 17.856L11.76 15.96L11.928 15.336L11.904 15.288L11.784 15.312L10.344 17.28L8.16 20.232L6.432 22.056L6.024 22.224L5.304 21.864L5.376 21.192L5.784 20.616L8.16 17.568L9.6 15.672L10.536 14.592L10.512 14.448H10.464L4.128 18.576L3 18.72L2.496 18.264L2.568 17.52L2.808 17.28L4.704 15.96L9.432 13.32L9.504 13.08L9.432 12.96H9.192L8.4 12.912L5.712 12.84L3.384 12.744L1.104 12.624L0.528 12.504L0 11.784L0.048 11.424L0.528 11.112L1.224 11.16L2.736 11.28L5.016 11.424L6.672 11.52L9.12 11.784H9.504L9.552 11.616L9.432 11.52L9.336 11.424L6.96 9.84L4.416 8.16L3.072 7.176L2.352 6.672L1.992 6.216L1.848 5.208L2.496 4.488L3.384 4.56L3.6 4.608L4.488 5.304L6.384 6.768L8.88 8.616L9.24 8.904L9.408 8.808V8.736L9.24 8.472L7.896 6.024L6.456 3.528L5.808 2.496L5.64 1.872C5.576 1.656 5.544 1.416 5.544 1.152L6.288 0.144001L6.696 0L7.704 0.144001L8.112 0.504001L8.736 1.92L9.72 4.152L11.28 7.176L11.736 8.088L11.976 8.904L12.072 9.168H12.24V9.024L12.36 7.296L12.6 5.208L12.84 2.52L12.912 1.752L13.296 0.840001L14.04 0.360001L14.616 0.624001L15.096 1.32L15.024 1.752L14.76 3.6L14.184 6.504L13.824 8.472H14.04L14.28 8.208L15.264 6.912L16.92 4.848L17.64 4.032L18.504 3.12L19.056 2.688H20.088L20.832 3.816L20.496 4.992L19.44 6.336L18.552 7.464L17.28 9.168L16.512 10.536L16.584 10.632H16.752L19.608 10.008L21.168 9.744L22.992 9.432L23.832 9.816L23.928 10.2L23.592 11.016L21.624 11.496L19.32 11.952L15.888 12.768L15.84 12.792L15.888 12.864L17.424 13.008L18.096 13.056H19.728L22.752 13.272L23.544 13.8L24 14.424L23.928 14.928L22.704 15.528L21.072 15.144L17.232 14.232L15.936 13.92H15.744V14.016L16.848 15.096L18.84 16.896L21.36 19.224L21.48 19.8L21.168 20.28L20.832 20.232L18.624 18.552L17.76 17.808L15.84 16.2H15.72V16.368L16.152 17.016L18.504 20.544L18.624 21.624L18.456 21.96L17.832 22.176L17.184 22.056L15.792 20.136L14.376 17.952L13.224 16.008L13.104 16.104L12.408 23.352L12.096 23.712L11.376 24Z"/></svg>',
    },
    google: {
      get label() { return t('Google 登录'); },
      get description() { return t('使用 Google 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.35 12.23c0-.67-.06-1.31-.17-1.93H12v3.65h5.25a4.49 4.49 0 0 1-1.95 2.94v2.44h3.16c1.85-1.7 2.89-4.21 2.89-7.1Z"/><path fill="#34A853" d="M12 21.7c2.64 0 4.86-.87 6.48-2.36l-3.16-2.44c-.88.59-2 .94-3.32.94-2.55 0-4.7-1.72-5.48-4.03H3.25v2.52A9.74 9.74 0 0 0 12 21.7Z"/><path fill="#FBBC05" d="M6.52 13.81A5.86 5.86 0 0 1 6.21 12c0-.63.11-1.23.31-1.81V7.67H3.25A9.75 9.75 0 0 0 2.25 12c0 1.56.37 3.04 1 4.33l3.27-2.52Z"/><path fill="#EA4335" d="M12 6.16c1.44 0 2.72.5 3.73 1.46l2.8-2.8A9.4 9.4 0 0 0 12 2.3a9.74 9.74 0 0 0-8.75 5.37l3.27 2.52C7.3 7.88 9.45 6.16 12 6.16Z"/></svg>',
    },
    apple: {
      get label() { return t('Apple 登录'); },
      get description() { return t('使用 Apple ID 登录'); },
      iconMarkup: '<span class="auth-method-brand-glyph" aria-hidden="true"></span>',
    },
    x: {
      get label() { return t('X 登录'); },
      get description() { return t('使用 X 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.9 2H22l-6.77 7.74L23.2 22h-6.24l-4.88-6.38L6.5 22H3.37l7.24-8.28L1.2 2h6.4l4.4 5.82L18.9 2Zm-1.1 17.8h1.72L7.4 4.1H5.55L17.8 19.8Z"/></svg>',
    },
    openai: {
      get label() { return t('ChatGPT 登录'); },
      get description() { return t('使用 ChatGPT 账号登录'); },
      icon: 'sparkle-20-regular',
    },
    linuxdo: {
      get label() { return t('LinuxDo 登录'); },
      get description() { return t('使用 LinuxDo 账号登录'); },
      icon: 'globe-20-regular',
    },
    github: {
      get label() { return t('GitHub 登录'); },
      get description() { return t('使用 GitHub 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2.17c-3.2.7-3.87-1.36-3.87-1.36-.53-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.02 1.75 2.68 1.25 3.33.96.1-.74.4-1.25.72-1.54-2.56-.29-5.25-1.28-5.25-5.7 0-1.26.45-2.29 1.18-3.1-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.24 2.76.12 3.05.74.81 1.18 1.84 1.18 3.1 0 4.43-2.7 5.41-5.27 5.69.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>',
    },
    discord: {
      get label() { return t('Discord 登录'); },
      get description() { return t('使用 Discord 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M20.32 4.37a19.8 19.8 0 0 0-4.89-1.52.07.07 0 0 0-.07.04c-.21.37-.44.86-.61 1.25a18.27 18.27 0 0 0-5.5 0 12.55 12.55 0 0 0-.62-1.25.07.07 0 0 0-.07-.04 19.74 19.74 0 0 0-4.88 1.52.07.07 0 0 0-.04.03C.53 9.05-.32 13.58.1 18.06a.08.08 0 0 0 .03.06 19.9 19.9 0 0 0 5.99 3.03.07.07 0 0 0 .08-.03c.46-.63.88-1.3 1.23-2a.07.07 0 0 0-.04-.1 13.1 13.1 0 0 1-1.87-.89.07.07 0 0 1 0-.12c.13-.1.25-.19.37-.3a.07.07 0 0 1 .07-.01c3.93 1.8 8.18 1.8 12.06 0a.07.07 0 0 1 .07 0c.12.1.25.21.38.31a.07.07 0 0 1-.01.12 12.3 12.3 0 0 1-1.87.89.07.07 0 0 0-.04.1c.36.7.78 1.36 1.23 1.99a.07.07 0 0 0 .08.03 19.86 19.86 0 0 0 6-3.03.08.08 0 0 0 .03-.06c.5-5.18-.84-9.67-3.55-13.66a.06.06 0 0 0-.03-.03ZM8.02 15.33c-1.18 0-2.16-1.09-2.16-2.42s.96-2.42 2.16-2.42c1.21 0 2.18 1.1 2.16 2.42 0 1.33-.96 2.42-2.16 2.42Zm7.97 0c-1.18 0-2.16-1.09-2.16-2.42s.96-2.42 2.16-2.42c1.21 0 2.18 1.1 2.16 2.42 0 1.33-.95 2.42-2.16 2.42Z"/></svg>',
    },
    microsoft: {
      get label() { return t('Microsoft 登录'); },
      get description() { return t('使用 Microsoft 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#F25022" d="M2 2h10v10H2z"/><path fill="#7FBA00" d="M14 2h8v10h-8z"/><path fill="#00A4EF" d="M2 14h10v8H2z"/><path fill="#FFB900" d="M14 14h8v8h-8z"/></svg>',
    },
    qq: {
      get label() { return t('QQ 登录'); },
      get description() { return t('使用 QQ 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#12B7F5"/><ellipse cx="12" cy="14.5" rx="4.2" ry="5.2" fill="#fff"/><circle cx="12" cy="8.6" r="3.3" fill="#fff"/><circle cx="10.9" cy="8.4" r="0.55" fill="#1c1c1c"/><circle cx="13.1" cy="8.4" r="0.55" fill="#1c1c1c"/><ellipse cx="12" cy="9.6" rx="1.1" ry="0.65" fill="#F5A623"/></svg>',
    },
    wechat: {
      get label() { return t('微信 登录'); },
      get description() { return t('使用 微信 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="9" cy="9.5" r="6.5" fill="#07C160"/><circle cx="15.5" cy="14.5" r="5.5" fill="#06AD56"/><circle cx="6.8" cy="8.6" r="0.9" fill="#fff"/><circle cx="11.2" cy="8.6" r="0.9" fill="#fff"/><circle cx="13.8" cy="13.7" r="0.8" fill="#fff"/><circle cx="17.2" cy="13.7" r="0.8" fill="#fff"/></svg>',
    },
    dingtalk: {
      get label() { return t('钉钉 登录'); },
      get description() { return t('使用 钉钉 账号登录'); },
      iconMarkup: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="5" fill="#1677FF"/><path d="M17.5 7.2c-.4-.3-4.6 1-6.9 2.1l-2.8-1.2c-.4-.2-.8.1-.7.5l.5 2.3 1.5.6-1.4 2.2c-.2.3.1.7.4.5l3-1.3.7.5-1.5 2.8c-.2.4.2.8.5.5l7.2-6.2c.4-.4.1-1.1-.5-1z" fill="#fff"/></svg>',
    },
  };

  function authLoginMethodIcon(provider) {
    const item = authLoginMethods[provider];
    if (!item) return '';
    if (item.iconMarkup) return item.iconMarkup;
    if (!item.icon) return '';
    return `<span data-fluent-icon="${item.icon}" data-fluent-size="20" aria-hidden="true"></span>`;
  }

  const authLoginMethodLoaders = {
    feishu: 'loadFeishuLoginSettings',
    claude: 'loadClaudeLoginSettings',
    google: 'loadGoogleLoginSettings',
    apple: 'loadAppleLoginSettings',
    x: 'loadXLoginSettings',
    openai: 'loadOpenAILoginSettings',
    linuxdo: 'loadLinuxDoLoginSettings',
    github: 'loadGithubLoginSettings',
    discord: 'loadDiscordLoginSettings',
    microsoft: 'loadMicrosoftLoginSettings',
    qq: 'loadQQLoginSettings',
    wechat: 'loadWeChatLoginSettings',
    dingtalk: 'loadDingTalkLoginSettings',
  };

  document.addEventListener('i18n:ready', () => {
    const app = window.adminApp || (typeof adminApp !== 'undefined' ? adminApp : null);
    app?.renderLoginMethods?.();
  });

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
      if (form?.id === 'providerPrivateOriginsForm' || scope === 'provider-private-origins') {
        const saved = await this._saveAdminSettingsScope('provider-private-origins', form);
        if (saved) this._adminSettingsCache = null;
        return saved;
      }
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
      } catch (_) {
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
        const enabled = data.settings.enabled === true;
        const pending = data.pending_preview || null;
        const pendingCount = Number(pending?.model_count) || 0;
        const schedule = data.schedule || {};
        const coverage = data.coverage || {};
        const validTime = value => {
          if (!value) return null;
          const leadingTimestamp = /^(\d{13})(?:-|$)/.exec(String(value));
          const date = new Date(leadingTimestamp ? Number(leadingTimestamp[1]) : value);
          return Number.isFinite(date.getTime()) ? date.toLocaleString() : null;
        };
        const formatTime = value => validTime(value) || '—';
        const text = (id, value) => {
          const el = document.getElementById(id);
          if (el) el.textContent = value;
        };
        const badge = document.getElementById('automaticBillingRatesBadge');
        if (badge) {
          badge.className = 'status-pill ' + (enabled ? 'status-pill-on' : 'status-pill-off');
          badge.textContent = enabled ? '已启用' : '未启用';
        }
        const coverageValue = Number.isFinite(Number(coverage.enabled_models)) && Number(coverage.enabled_models) > 0
          ? (Number(coverage.auto_models) || 0) + ' / ' + Number(coverage.enabled_models) + ' 个启用模型'
          : '—';
        text('automaticBillingRatesCoverage', coverageValue);
        text('automaticBillingRatesLastRun', schedule.last_run_at ? formatTime(schedule.last_run_at) : '尚未调整');
        text('automaticBillingRatesNextRun', enabled ? (schedule.next_run_at ? formatTime(schedule.next_run_at) : '按 7 天周期执行') : '未启用');
        text('automaticBillingRatesLastSync', schedule.last_price_sync_at ? formatTime(schedule.last_price_sync_at) : '尚未同步');
        const createBtn = document.getElementById('createAutomaticBillingRatesPreview');
        const enable = document.getElementById('enableAutomaticBillingRates');
        const disable = document.getElementById('disableAutomaticBillingRates');
        const summary = document.getElementById('automaticBillingRatesPreviewSummary');
        if (enabled) {
          if (enable) enable.hidden = true;
          if (disable) disable.hidden = false;
          if (createBtn) createBtn.hidden = true;
        } else if (pendingCount > 0) {
          if (enable) enable.hidden = false;
          if (disable) disable.hidden = true;
          if (createBtn) {
            createBtn.hidden = false;
            createBtn.textContent = '重新生成预览';
            createBtn.dataset.variant = 'outline';
          }
        } else {
          if (enable) enable.hidden = true;
          if (disable) disable.hidden = true;
          if (createBtn) {
            createBtn.hidden = false;
            createBtn.textContent = '开启自动倍率';
            createBtn.dataset.variant = 'primary';
          }
        }
        if (summary) {
          if (enabled && pending?.scheduled && pendingCount > 0) {
            const skipped = Number(pending.skipped_model_count) || Number(pending.skipped_count) || 0;
            summary.hidden = false;
            summary.innerHTML = '';
            const title = document.createElement('strong');
            title.textContent = '上次自动调整保留了 ' + pendingCount + ' 个模型未更新';
            const hint = document.createElement('span');
            hint.className = 'automatic-rates-preview-hint';
            hint.textContent = '缺少报价、汇率或可用用量的模型保持原倍率' + (skipped ? '（其中无法计算 ' + skipped + ' 个）' : '') + '，可在“查看报价与预览明细”中核对。';
            summary.append(title, hint);
          } else if (!enabled && pendingCount > 0) {
            const ready = Number(pending.ready_count) || 0;
            const changed = Number(pending.changed_count) || 0;
            const skipped = Number(pending.skipped_count) || Math.max(pendingCount - ready, 0);
            const zeroPreserved = Number(pending.zero_preserved_count) || 0;
            const missingPrice = Number(pending.missing_price_count) || 0;
            const missingUsage = Number(pending.missing_usage_count) || 0;
            const parts = [];
            if (changed > 0) parts.push(changed + ' 个倍率会变化');
            if (ready > changed) parts.push((ready - changed) + ' 个倍率不变');
            if (zeroPreserved > 0) parts.push(zeroPreserved + ' 个现有零倍率模型保持不扣积分');
            if (skipped > 0) parts.push(skipped + ' 个无法计算（缺少报价 ' + missingPrice + ' / 缺少可用用量 ' + missingUsage + '），保持原倍率');
            summary.hidden = false;
            summary.innerHTML = '';
            const title = document.createElement('strong');
            const generatedAt = validTime(pending.generated_at);
            title.textContent = '待确认预览：可更新 ' + ready + ' / ' + pendingCount + ' 个模型' + (generatedAt ? '（生成于 ' + generatedAt + '）' : '');
            const hint = document.createElement('span');
            hint.className = 'automatic-rates-preview-hint';
            hint.textContent = parts.join('；') + (parts.length ? '。' : '') + '点击“确认并启用自动倍率”应用。';
            summary.append(title, hint);
          } else {
            summary.hidden = true;
            summary.textContent = '';
          }
        }
        const stateText = enabled
          ? '自动倍率已启用，调度器会按计划自动调整；关闭后价格同步继续运行。'
          : (pendingCount > 0
            ? '已生成待确认预览，确认后才会启用自动倍率。'
            : '尚未启用，点击“开启自动倍率”生成预览。');
        const sourceText = sources.map(source => {
        const detail = source.error ? '，' + source.error : '';
        const sourceName = source.provider_id ? (source.provider_name || source.source) : ({ alias: '价格映射', openrouter: 'OpenRouter', models_dev: 'models.dev', litellm: 'LiteLLM', vercel: 'Vercel AI Gateway' }[source.source] || source.source);
        const sourceStatus = {
          ok: '正常',
          no_matches: '未匹配启用模型',
          not_configured: '未配置',
          error: '抓取失败',
        }[source.status] || source.status;
        return sourceName + ': ' + sourceStatus + '（' + source.quote_count + ' 个报价）' + detail;
        }).join(' · ');
        setStatus(stateText + (sourceText ? ' · ' + sourceText : ''));
        if (typeof this.loadAutomaticBillingRateAliases === 'function') {
          void this.loadAutomaticBillingRateAliases();
        }
      } catch (_) {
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
      return window.SettingsShellController?.showOverview('team', this, options);
    },

    closeAdminSettingsDetail(options = {}) {
      return window.SettingsShellController?.closeDetail('team', this, options);
    },

    isAdminSettingsDetailOpen() {
      return !!window.SettingsShellController?.isDetailOpen('team');
    },

    _isCompactAdminSettingsViewport() {
      return window.SettingsShellController ? window.SettingsShellController.isCompact() : Number(window.innerWidth) <= 640;
    },

    _adminSettingsQueryUrl(category) {
      return window.SettingsShellController?.queryUrl(category, 'team');
    },

    _writeAdminSettingsQuery(category) {
      return window.SettingsShellController?.writeQuery(category, 'team');
    },

    showAdminSettingsCategory(category, options = {}) {
      return window.SettingsShellController?.showCategory('team', this, category, options);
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
            this._providerPrivateOrigins = String(settings['provider_private_origins'] || '').split(',').map(value => value.trim()).filter(Boolean);
            this.renderProviderPrivateOrigins();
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
            this.loadLinuxDoLoginSettings?.(),
            this.loadGithubLoginSettings?.(),
            this.loadDiscordLoginSettings?.(),
            this.loadMicrosoftLoginSettings?.(),
            this.loadQQLoginSettings?.(),
            this.loadWeChatLoginSettings?.(),
            this.loadDingTalkLoginSettings?.(),
            this.loadGithubActionsOidcSettings?.(),
            this.loadOAuthClients?.(),
            this.loadGithubActionsBindingsPolicySettings?.(),
          ]);
        } else if (category === 'agent') {
          await window.CrewRouterAgentWebConfig?.load?.();
        } else if (category === 'masking') {
          await window.CrewRouterMaskingConfig?.load?.();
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
      } catch (_) {
        // Keep the settings page usable when an optional category request fails.
      }
      })().finally(() => { delete this._adminSettingsCategoryRequests[category]; });
      this._adminSettingsCategoryRequests[category] = pending;
      return pending;
    },

    renderProviderPrivateOrigins() {
      const container = document.getElementById('providerPrivateOriginsList');
      if (!container) return;
      const origins = Array.isArray(this._providerPrivateOrigins) ? this._providerPrivateOrigins : [];
      container.innerHTML = origins.length ? origins.map((origin, index) => `
        <div class="provider-private-origin-item" style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 12px;border:1px solid var(--border);border-radius:8px;margin-top:8px;">
          <code>${escapeHtml(origin)}</code>
          <button type="button" class="blora-button" data-variant="ghost" aria-label="${t('删除')} ${escapeHtml(origin)}" onclick="adminApp.removeProviderPrivateOrigin(${index})">${t('删除')}</button>
        </div>`).join('') : `<p style="color:var(--muted-foreground);margin:8px 0;">${t('尚未添加私有上游地址')}</p>`;
    },

    addProviderPrivateOrigin() {
      const input = document.getElementById('providerPrivateOriginsInput');
      const origin = String(input?.value || '').trim();
      let parsed;
      try { parsed = new URL(origin); } catch { parsed = null; }
      if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
          || parsed.pathname !== '/' || parsed.search || parsed.hash || /[*@]/.test(origin)) {
        alert(t('格式无效：请输入完整 HTTP(S) origin，不要填写路径、通配符或凭据'));
        return false;
      }
      const normalized = parsed.origin.toLowerCase();
      const origins = Array.isArray(this._providerPrivateOrigins) ? this._providerPrivateOrigins : [];
      if (!origins.some(item => item.toLowerCase() === normalized)) origins.push(normalized);
      this._providerPrivateOrigins = origins;
      if (input) input.value = '';
      this.renderProviderPrivateOrigins();
      return true;
    },

    removeProviderPrivateOrigin(index) {
      const origins = Array.isArray(this._providerPrivateOrigins) ? this._providerPrivateOrigins : [];
      if (!Number.isInteger(index) || index < 0 || index >= origins.length) return false;
      this._providerPrivateOrigins = origins.filter((_, current) => current !== index);
      this.renderProviderPrivateOrigins();
      return true;
    },

    async saveProviderPrivateOrigins() {
      const button = document.getElementById('saveProviderPrivateOriginsButton');
      const status = document.getElementById('providerPrivateOriginsStatus');
      if (button) button.disabled = true;
      if (status) status.textContent = t('正在保存…');
      try {
        const saved = await this._saveAdminSettingsScope('provider-private-origins', document.getElementById('providerPrivateOriginsForm'));
        if (saved) this._adminSettingsCache = null;
        return saved;
      } catch (error) {
        if (status) status.textContent = t('保存失败，请检查网络后重试');
        alert(t('保存失败，请检查网络后重试'));
        return false;
      } finally {
        if (button) button.disabled = false;
      }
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
      } else if (scope === 'provider-private-origins') {
          const entries = Array.isArray(this._providerPrivateOrigins) ? this._providerPrivateOrigins : [];
        const origins = [...new Set(entries)];
        const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
        const headers = { 'Content-Type': 'application/json' };
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
        const response = await fetch('/api/admin/provider-private-origins', {
          credentials: 'same-origin',
          method: 'PUT',
          headers,
          body: JSON.stringify({ origins })
        });
        const result = await response.json().catch(() => ({}));
        const status = document.getElementById('providerPrivateOriginsStatus');
        if (!response.ok) {
          if (status) status.textContent = result.error || '保存失败';
          alert(result.error || t('保存失败'));
          return false;
        }
        if (status) status.textContent = t('设置已保存，已立即生效');
        alert(t('设置已保存'));
        return true;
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

        // 私有供应商 origin 仅从受保护的服务端设置接口读取。
        const providerPrivateOriginsInput = document.getElementById('providerPrivateOriginsInput');
        this._providerPrivateOrigins = String(settings['provider_private_origins'] || '').split(',').map(value => value.trim()).filter(Boolean);
        this.renderProviderPrivateOrigins();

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
        this.renderLoginMethods();
      } catch (_) {
        // The settings page remains available when optional settings fail to load.
      }
    },

    async loadFeishuLoginSettings() {
      try {
        const response = await fetch('/api/admin/feishu-login');
        if (!response.ok) {
            return;
        }
        const data = await response.json();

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
        this._authLoginMethodData = this._authLoginMethodData || {};
        this._authLoginMethodData.feishu = {
          enabled: data.enabled === true,
          configured: !!data.appId && !!data.hasAppSecret,
          clientId: data.appId || '',
          redirectUri: data.redirectUri || '',
          source: data.source || 'settings',
        };
        this.renderLoginMethods();
      } catch (_) {
        // Keep the settings page usable if this optional login configuration is unavailable.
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
        this._authLoginMethodData = this._authLoginMethodData || {};
        this._authLoginMethodData.claude = {
          enabled: data.enabled === true,
          configured: !!data.clientId && !!data.hasClientSecret,
          clientId: data.clientId || '',
          redirectUri: data.redirectUri || '',
          source: data.source || 'settings',
        };
        this.renderLoginMethods();
      } catch (error) {
        console.error(t('[Claude 配置] 加载异常:'), error);
      }
    },

    async loadGithubActionsBindingsPolicySettings() {
      try {
        const response = await fetch('/api/admin/github-actions-bindings', { credentials: 'same-origin' });
        if (!response.ok) return;
        const data = await response.json();
        const enabledEl = document.getElementById('ghActionsOidcEnabled');
        const reposEl = document.getElementById('ghActionsOidcAllowedRepos');
        const metaEl = document.getElementById('ghActionsOidcMeta');
        if (enabledEl) enabledEl.checked = data.enabled === true;
        if (reposEl) reposEl.value = Array.isArray(data.allowedRepositories) ? data.allowedRepositories.join(', ') : '';
        if (metaEl) {
          const origin = data.publicOrigin ? `${t('当前公网地址：')}${data.publicOrigin}` : t('未配置公网地址（app.publicOrigin）');
          metaEl.textContent = `${origin} · ${t('已有绑定')}: ${data.boundCount || 0}（${data.boundRepoCount || 0} ${t('个仓库')}）${data.legacyConfigEnabled ? ` · ${t('检测到 config.json 旧版静态 OIDC 配置')}` : ''}`;
        }
      } catch (error) {
        console.warn(t('[GitHub Actions 授权] 加载失败:'), error);
      }
    },

    async saveGithubActionsBindingsPolicySettings() {
      const enabled = document.getElementById('ghActionsOidcEnabled')?.checked === true;
      const allowedRepositories = (document.getElementById('ghActionsOidcAllowedRepos')?.value || '')
        .split(/[\s,]+/).map(item => item.trim()).filter(Boolean);
      const btn = document.getElementById('ghActionsOidcSaveBtn');
      if (btn) { btn.disabled = true; setButtonLoading(btn, t('保存中…')); }
      try {
        const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
        const headers = { 'Content-Type': 'application/json' };
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
        const response = await fetch('/api/admin/github-actions-bindings', {
          method: 'PUT', credentials: 'same-origin', headers, body: JSON.stringify({ enabled, allowedRepositories }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { alert(data.error || t('保存失败')); return; }
        alert(t('GitHub Actions 模型授权设置已保存（即时生效，无需重启）'));
        await this.loadGithubActionsBindingsPolicySettings();
        return true;
      } catch (error) {
        console.error(t('[GitHub Actions 授权] 保存失败:'), error);
        alert(t('保存失败'));
      } finally {
        if (btn) { btn.disabled = false; clearButtonLoading(btn, t('保存 GitHub Actions 授权设置')); }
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
        return true;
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
      const hasSecret = data.hasClientSecret === true || data.clientSecretConfigured === true;
      const enabled = document.getElementById(`${prefix}Enabled`);
      if (enabled) enabled.checked = data.enabled === true;
      set(`${prefix}RedirectUri`, data.redirectUri);
      set(`${prefix}ClientSecret`, '');
      set(`${prefix}PrivateKey`, '');
      if (provider === 'github') {
        set('githubSignup', data.signup || 'auto');
        set('githubAllowedOrganizations', Array.isArray(data.allowedOrganizations) ? data.allowedOrganizations.join(', ') : '');
      }
      if (provider === 'apple') {
        set('appleServicesId', data.servicesId); set('appleTeamId', data.teamId); set('appleKeyId', data.keyId);
        const hint = document.getElementById('appleSecretHint'); if (hint) hint.style.display = data.privateKeyConfigured ? 'block' : 'none';
      } else if (provider === 'google') {
        set('googleClientId', data.clientId);
        const hint = document.getElementById('googleSecretHint'); if (hint) hint.style.display = data.clientSecretConfigured ? 'block' : 'none';
      } else {
        set(`${prefix}ClientId`, data.clientId);
        const hint = document.getElementById(`${prefix}SecretHint`); if (hint) hint.style.display = hasSecret ? 'block' : 'none';
      }
      this[`_${prefix}HasSecret`] = provider === 'apple' ? !!data.privateKeyConfigured : hasSecret;
      this._authLoginMethodData = this._authLoginMethodData || {};
      this._authLoginMethodData[provider] = {
        enabled: data.enabled === true,
        configured: data.configured === true,
        clientId: data.clientId || data.servicesId || '',
        redirectUri: data.redirectUri || '',
        source: data.source || 'settings',
      };
      this.renderLoginMethods();
    },

    loadGoogleLoginSettings() { return this._loadFederatedLoginSettings('google', 'google'); },
    loadAppleLoginSettings() { return this._loadFederatedLoginSettings('apple', 'apple'); },
    loadXLoginSettings() { return this._loadFederatedLoginSettings('x', 'x'); },
    loadOpenAILoginSettings() { return this._loadFederatedLoginSettings('openai', 'openai'); },
    loadLinuxDoLoginSettings() { return this._loadFederatedLoginSettings('linuxdo', 'linuxdo'); },
    loadGithubLoginSettings() { return this._loadFederatedLoginSettings('github', 'github'); },
    loadDiscordLoginSettings() { return this._loadFederatedLoginSettings('discord', 'discord'); },
    loadMicrosoftLoginSettings() { return this._loadFederatedLoginSettings('microsoft', 'microsoft'); },
    loadQQLoginSettings() { return this._loadFederatedLoginSettings('qq', 'qq'); },
    loadWeChatLoginSettings() { return this._loadFederatedLoginSettings('wechat', 'wechat'); },
    loadDingTalkLoginSettings() { return this._loadFederatedLoginSettings('dingtalk', 'dingtalk'); },

    _authLoginMethodSnapshot(provider) {
      this._authLoginMethodData = this._authLoginMethodData || {};
      return this._authLoginMethodData[provider] || { enabled: false, configured: false, clientId: '', redirectUri: '', source: 'settings' };
    },

    renderLoginMethods() {
      const list = document.getElementById('authMethodsList');
      if (!list) return;
      const providers = Object.keys(authLoginMethods);
      const rows = providers.map(provider => {
        const snapshot = this._authLoginMethodSnapshot(provider);
        if (!snapshot.clientId && !snapshot.configured) return null;
        const item = authLoginMethods[provider];
        const status = snapshot.enabled ? t('已启用') : t('已停用');
        const statusClass = snapshot.enabled ? 'is-enabled' : 'is-disabled';
        const sourceLabel = snapshot.source === 'config' ? t('配置文件/环境变量') : t('数据库设置');
        const meta = [snapshot.clientId, sourceLabel].filter(Boolean).map(value => escapeHtml(value)).join(' · ');
        return `<article class="auth-method-card" data-auth-method-card="${provider}">
          <div class="auth-method-card-icon auth-method-card-icon--${provider}">${authLoginMethodIcon(provider)}</div>
          <div class="auth-method-card-main">
            <div class="auth-method-card-title"><strong>${escapeHtml(item.label)}</strong><span class="auth-method-status ${statusClass}">${status}</span></div>
            <p>${escapeHtml(item.description)}</p>
            <span class="auth-method-card-meta">${meta}</span>
          </div>
          <div class="auth-method-card-actions">
            <button type="button" class="blora-button" data-variant="ghost" data-size="sm" onclick="adminApp.openLoginMethodDialog('${provider}')"><span data-fluent-icon="edit-20-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('编辑')}</span></button>
          </div>
        </article>`;
      }).filter(Boolean).join('');
      list.innerHTML = rows;
      window.FluentIcons?.mount?.(list);
      const empty = document.getElementById('authMethodsEmpty');
      if (empty) empty.hidden = rows.length > 0;
    },

    openLoginMethodPicker() {
      if (this._authLoginMethodPickerLoading) return;
      const categoryRequest = this._adminSettingsCategoryRequests?.auth;
      const needsCategory = !this._adminSettingsCategoryLoaded?.auth
        && typeof this._loadAdminSettingsCategory === 'function';
      if (needsCategory && (!this._adminSettingsCategoryRequests || categoryRequest)) {
        const pending = categoryRequest || this._loadAdminSettingsCategory('auth');
        this._authLoginMethodPickerLoading = true;
        Promise.resolve(pending).finally(() => {
          this._authLoginMethodPickerLoading = false;
          this.openLoginMethodPicker();
        });
        return;
      }
      if (!this._authLoginMethodData) {
        this._authLoginMethodPickerLoading = true;
        const loaders = Object.values(authLoginMethodLoaders);
        Promise.allSettled(loaders.map(method => Promise.resolve().then(() => this[method]?.()))).finally(() => {
          this._authLoginMethodPickerLoading = false;
          this.openLoginMethodPicker();
        });
        return;
      }
      if (this._authLoginMethodPickerOpen) return;
      if (document.querySelector('blora-dialog[open]')) return;
      const modal = Dialog.showModal({ title: t('添加登录方式'), content: this._loginMethodPickerMarkup(), width: 520 });
      window.FluentIcons?.mount?.(modal.element);
      modal.element?.addEventListener('click', (event) => {
        const pick = event.target.closest?.('[data-auth-pick]');
        if (!pick) return;
        modal.close();
        this.openLoginMethodDialog(pick.dataset.authPick);
      });
      this._authLoginMethodPickerOpen = true;
      modal.promise.then(() => {
        this._authLoginMethodPickerOpen = false;
      });
    },

    _loginMethodPickerMarkup() {
      const providers = Object.keys(authLoginMethods).filter(provider => {
        const snapshot = this._authLoginMethodSnapshot(provider);
        return !snapshot.clientId && !snapshot.configured;
      });
      if (!providers.length) {
        return `<div class="auth-method-picker-empty"><strong>${escapeHtml(t('所有登录方式都已添加'))}</strong><p>${escapeHtml(t('现在可以直接编辑已添加的登录方式。'))}</p></div>`;
      }
      return `<div class="auth-method-picker-grid">${providers.map(provider => {
        const item = authLoginMethods[provider];
        return `<button type="button" class="auth-method-picker-item" data-auth-pick="${provider}">
          <span class="auth-method-card-icon auth-method-card-icon--${provider}">${authLoginMethodIcon(provider)}</span>
          <span><strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(item.description)}</small></span>
          <span class="auth-method-picker-arrow" data-fluent-icon="chevron-right-16-regular" data-fluent-size="16" aria-hidden="true"></span>
        </button>`;
      }).join('')}</div>`;
    },

    async openLoginMethodDialog(provider) {
      const item = authLoginMethods[provider];
      const host = document.querySelector(`#authMethodForms [data-auth-method="${provider}"]`);
      if (!item || !host) return;
      if (document.querySelector('blora-dialog[open]')) return;
      const loader = authLoginMethodLoaders[provider];
      if (loader) await this[loader]?.();
      if (document.querySelector('blora-dialog[open]')) return;
      const form = host.querySelector('form');
      if (!form) return;
      host.querySelectorAll('[data-auth-save]').forEach(button => button.removeAttribute('onclick'));
      const dialogMarkup = host.innerHTML
        .replace(/id="([^"]+)"/g, 'id="authDialog_$1"')
        .replace(/for="([^"]+)"/g, 'for="authDialog_$1"')
        .replace(/onclick="[^"]*"/g, '')
        .replace(/\s+data-auth-enabled(?:="[^"]*")?/g, '')
        .replace(/\s+data-auth-save(?:="[^"]*")?/g, '');
      const boundMarkup = typeof window.I18N?.applyDom === 'function'
        ? (() => {
            const template = document.createElement('template');
            template.innerHTML = dialogMarkup;
            window.I18N.applyDom(template.content);
            return template.innerHTML;
          })()
        : dialogMarkup;
      const content = `<div class="auth-login-dialog"><div class="auth-login-dialog-summary"><span class="auth-method-card-icon auth-method-card-icon--${provider}">${authLoginMethodIcon(provider)}</span><div><strong>${escapeHtml(item.label)}</strong><p>${escapeHtml(item.description)}</p></div></div>${boundMarkup}</div>`;
      const modal = Dialog.showModal({
        title: item.label,
        content,
        width: provider === 'apple' ? 620 : 560,
      });
      const dialog = modal.element;
      const dialogForm = dialog?.querySelector('.auth-login-dialog');
      if (dialog) window.FluentIcons?.mount?.(dialog);
      const copyButton = dialogForm?.querySelector('[id$="CopyRedirectBtn"]');
      const redirectInput = dialogForm?.querySelector('input[readonly]');
      if (copyButton) copyButton.dataset.authCopy = '';
      if (redirectInput) redirectInput.dataset.authRedirect = '';
      const saveButton = dialogForm?.querySelector('[id$="SaveBtn"]');
      if (saveButton) saveButton.dataset.authSave = '';
      const actionRow = dialogForm?.querySelector('.form-actions');
      if (actionRow) {
        const cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.className = 'blora-button';
        cancelButton.dataset.variant = 'outline';
        cancelButton.dataset.authCancel = '';
        cancelButton.innerHTML = `<span>${escapeHtml(t('取消'))}</span>`;
        actionRow.prepend(cancelButton);
      }
      const hostControls = [...host.querySelectorAll('input, textarea, select')];
      const dialogControls = [...(dialogForm?.querySelectorAll('input, textarea, select') || [])];
      hostControls.forEach((control, index) => {
        const target = dialogControls[index];
        if (!target) return;
        if (control.type === 'checkbox') target.checked = control.checked;
        else target.value = control.value;
      });
      const syncToHost = (control) => {
        const hostControl = control.id
          ? host.querySelector(`#${CSS.escape(control.id.replace(/^authDialog_/, ''))}`)
          : null;
        if (!hostControl) return;
        if (hostControl.type === 'checkbox') hostControl.checked = control.checked;
        else hostControl.value = control.value;
      };
      dialogForm?.querySelectorAll('input, textarea, select').forEach((control) => {
        syncToHost(control);
        control.addEventListener('input', () => syncToHost(control));
        control.addEventListener('change', () => syncToHost(control));
      });
      dialog?.addEventListener('click', (event) => {
        if (event.target.closest?.('[data-auth-cancel]')) {
          modal.close(false);
          return;
        }
        const saveButton = event.target.closest?.('[data-auth-save]');
        if (!saveButton) return;
        host.querySelectorAll('input, textarea, select').forEach((control) => {
          if (!control.id) return;
          const dialogControl = dialog.querySelector(`#${CSS.escape(`authDialog_${control.id}`)}`);
          if (!dialogControl) return;
          if (control.type === 'checkbox') control.checked = dialogControl.checked;
          else control.value = dialogControl.value;
        });
        const saveHandlers = {
          feishu: () => this.saveFeishuLoginSettings(),
          claude: () => this.saveClaudeLoginSettings(),
          google: () => this.saveGoogleLoginSettings(),
          apple: () => this.saveAppleLoginSettings(),
          x: () => this.saveXLoginSettings(),
          openai: () => this.saveOpenAILoginSettings(),
          linuxdo: () => this.saveLinuxDoLoginSettings(),
          github: () => this.saveGithubLoginSettings(),
          discord: () => this.saveDiscordLoginSettings(),
          microsoft: () => this.saveMicrosoftLoginSettings(),
          qq: () => this.saveQQLoginSettings(),
          wechat: () => this.saveWeChatLoginSettings(),
          dingtalk: () => this.saveDingTalkLoginSettings(),
        };
        saveButton.disabled = true;
        setButtonLoading(saveButton, t('保存中…'));
        Promise.resolve(saveHandlers[provider]?.()).then((saved) => {
          clearButtonLoading(saveButton);
          if (saved) modal.close(true);
        }).catch((error) => {
          console.error(error);
          clearButtonLoading(saveButton);
        });
      });
      dialog?.addEventListener('click', (event) => {
        if (event.target.closest?.('[data-auth-copy]')) {
          const redirect = dialog.querySelector('[data-auth-redirect]');
          if (!redirect?.value) return;
          const copy = () => {
            if (navigator.clipboard?.writeText) {
              return navigator.clipboard.writeText(redirect.value).catch(() => {
                redirect.select();
                document.execCommand('copy');
              });
            }
            redirect.select();
            document.execCommand('copy');
            return Promise.resolve();
          };
          Promise.resolve(copy()).then(() => alert(t('回调地址已复制')));
        }
      });
    },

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
      if (payload.enabled && provider === 'linuxdo' && !payload.clientSecret && !this._linuxdoHasSecret) {
        alert(t('启用 LinuxDo 登录时必须填写 Client Secret'));
        return;
      }
      for (const secretProvider of ['discord', 'microsoft', 'qq', 'wechat', 'dingtalk']) {
        if (payload.enabled && provider === secretProvider && !payload.clientSecret && !this[`_${secretProvider}HasSecret`]) {
          alert(t('启用登录时必须填写 Client Secret'));
          return;
        }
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
        return true;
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
    saveLinuxDoLoginSettings() {
      return this._saveFederatedLoginSettings('linuxdo', 'linuxdo', [{ id: 'linuxdoClientId', key: 'clientId' }, { id: 'linuxdoClientSecret', key: 'clientSecret' }]);
    },
    saveGithubLoginSettings() {
      const payload = {
        clientId: (document.getElementById('githubClientId')?.value || '').trim(),
        clientSecret: (document.getElementById('githubClientSecret')?.value || '').trim(),
        redirectUri: (document.getElementById('githubRedirectUri')?.value || '').trim(),
        enabled: document.getElementById('githubEnabled')?.checked === true,
        signup: document.getElementById('githubSignup')?.value || 'auto',
        allowedOrganizations: (document.getElementById('githubAllowedOrganizations')?.value || '')
          .split(/[,\n]/).map(item => item.trim()).filter(Boolean),
      };
      return this._saveGithubLoginSettings(payload);
    },

    async _saveGithubLoginSettings(payload) {
      if (payload.enabled && !payload.clientId) {
        alert(t('启用登录前请填写必填配置'));
        return;
      }
      if (payload.enabled && !payload.redirectUri) {
        alert(t('启用登录前必须填写 OAuth 回调地址'));
        return;
      }
      if (payload.enabled && !payload.clientSecret && !this._githubHasSecret) {
        alert(t('启用登录时必须填写 Client Secret'));
        return;
      }
      if (payload.enabled && payload.signup === 'auto' && payload.allowedOrganizations.length === 0) {
        alert(t('GitHub 自动开户需要至少配置一个允许组织'));
        return;
      }
      const button = document.getElementById('githubSaveBtn');
      if (button) { button.disabled = true; setButtonLoading(button, t('保存中…')); }
      try {
        const response = await fetch('/api/admin/github-login', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { alert(data.error || t('保存失败')); return; }
        alert(t('登录配置已保存'));
        await this._loadFederatedLoginSettings('github', 'github');
        return true;
      } catch (error) {
        console.error(error); alert(t('保存失败'));
      } finally {
        if (button) { button.disabled = false; clearButtonLoading(button); }
      }
    },
    saveDiscordLoginSettings() {
      return this._saveFederatedLoginSettings('discord', 'discord', [{ id: 'discordClientId', key: 'clientId' }, { id: 'discordClientSecret', key: 'clientSecret' }]);
    },
    saveMicrosoftLoginSettings() {
      return this._saveFederatedLoginSettings('microsoft', 'microsoft', [{ id: 'microsoftClientId', key: 'clientId' }, { id: 'microsoftClientSecret', key: 'clientSecret' }]);
    },
    saveQQLoginSettings() {
      return this._saveFederatedLoginSettings('qq', 'qq', [{ id: 'qqClientId', key: 'clientId' }, { id: 'qqClientSecret', key: 'clientSecret' }]);
    },
    saveWeChatLoginSettings() {
      return this._saveFederatedLoginSettings('wechat', 'wechat', [{ id: 'wechatClientId', key: 'clientId' }, { id: 'wechatClientSecret', key: 'clientSecret' }]);
    },
    saveDingTalkLoginSettings() {
      return this._saveFederatedLoginSettings('dingtalk', 'dingtalk', [{ id: 'dingtalkClientId', key: 'clientId' }, { id: 'dingtalkClientSecret', key: 'clientSecret' }]);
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
          alert(data.error || t('保存失败'));
          return;
        }
        alert(t('飞书登录配置已保存'));
        await this.loadFeishuLoginSettings();
        return true;
      } catch (error) {
        alert(t('保存失败'));
      } finally {
        if (btn) {
          btn.disabled = false;
          clearButtonLoading(btn, t('保存飞书配置'));
        }
      }
    },

    _applyGithubActionsOidcView(data) {
      const setVal = (id, value) => { const el = document.getElementById(id); if (el) el.value = value ?? ''; };
      const enabledEl = document.getElementById('crGhOidcEnabled');
      if (enabledEl) enabledEl.checked = data.enabled === true;
      setVal('crGhOidcUserId', data.userId);
      const events = Array.isArray(data.eventNames) ? data.eventNames : [];
      document.querySelectorAll('input[name="crGhOidcEvent"]').forEach(el => {
        el.checked = events.includes(el.value);
      });
      const joinLines = value => (Array.isArray(value) ? value : []).join('\n');
      setVal('crGhOidcRepositories', joinLines(data.repositories));
      setVal('crGhOidcRefs', joinLines(data.refs));
      setVal('crGhOidcWorkflows', joinLines(data.workflows));
      setVal('crGhOidcSubjects', joinLines(data.subjects));
      setVal('crGhOidcRateLimit', data.rateLimit || '');

      const sourceEl = document.getElementById('crGhOidcSource');
      if (sourceEl) {
        sourceEl.textContent = data.source === 'settings'
          ? t('当前配置来源：数据库设置（后台已保存，优先于 config.json）')
          : t('当前配置来源：config.json / 环境变量（后台尚未保存覆盖）');
      }
      const statusEl = document.getElementById('crGhOidcStatus');
      if (statusEl) {
        statusEl.textContent = data.active
          ? t('状态：策略有效，换 token 接口（/oauth/github-actions）已开放')
          : t('状态：策略未生效（未启用，或白名单/publicOrigin 不完整）。未生效时兑换接口返回 404。');
        statusEl.style.color = data.active ? 'var(--success, #16a34a)' : 'var(--muted-foreground)';
      }
      const originEl = document.getElementById('crGhOidcOriginInfo');
      if (originEl) {
        originEl.textContent = data.publicOrigin
          ? `publicOrigin: ${data.publicOrigin}\naudience: ${data.audience}\nendpoint: POST ${data.publicOrigin}/oauth/github-actions`
          : t('未配置 app.publicOrigin（或 CR_APP_PUBLIC_ORIGIN）。启用前请先配置 HTTPS 公网地址。');
        originEl.style.whiteSpace = 'pre-line';
      }
    },

    async loadGithubActionsOidcSettings() {
      try {
        const response = await fetch('/api/admin/github-actions-oidc', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        this._applyGithubActionsOidcView(await response.json());
      } catch (_) {
        // OIDC settings are optional; keep the settings page usable on failure.
      }
    },

    async saveGithubActionsOidcSettings() {
      const button = document.getElementById('crGhOidcSaveBtn');
      if (button?.disabled) return;
      if (button) button.disabled = true;
      try {
        const valueOf = id => document.getElementById(id)?.value || '';
        const linesOf = id => valueOf(id).split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
        const eventNames = Array.from(document.querySelectorAll('input[name="crGhOidcEvent"]:checked')).map(el => el.value);
        const body = {
          enabled: document.getElementById('crGhOidcEnabled')?.checked === true,
          userId: valueOf('crGhOidcUserId').trim(),
          eventNames,
          repositories: linesOf('crGhOidcRepositories'),
          refs: linesOf('crGhOidcRefs'),
          workflows: linesOf('crGhOidcWorkflows'),
          subjects: linesOf('crGhOidcSubjects'),
          rateLimit: valueOf('crGhOidcRateLimit').trim(),
        };
        const response = await fetch('/api/admin/github-actions-oidc', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          alert(data.error || t('保存失败'));
          return;
        }
        this._applyGithubActionsOidcView(data);
        alert(t('设置已保存，立即生效'));
      } catch (err) {
        console.error(t('保存 GitHub Actions OIDC 配置失败:'), err);
        alert(t('保存失败'));
      } finally {
        if (button) button.disabled = false;
      }
    },

    async resetGithubActionsOidcSettings() {
      if (!confirm(t('确定清除后台保存的 OIDC 配置，恢复使用 config.json / 环境变量配置吗？'))) return;
      try {
        const response = await fetch('/api/admin/github-actions-oidc', {
          method: 'DELETE',
          credentials: 'same-origin',
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          alert(data.error || t('操作失败'));
          return;
        }
        this._applyGithubActionsOidcView(data);
        alert(t('已恢复使用 config.json / 环境变量配置'));
      } catch (err) {
        console.error(t('恢复 GitHub Actions OIDC 配置失败:'), err);
        alert(t('操作失败'));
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
        alert(t('回调地址已复制'));
      } catch (err) {
        el.select();
        document.execCommand('copy');
        alert(t('回调地址已复制'));
      }
    }
  });

  window.SettingsShellController?.setConfig('team', {
    aliases: adminSettingsAliases
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
