// public/js/app/settings.js — 27 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  const settingsShellStates = new WeakMap();
  const settingsAliases = { popups: 'notifications', events: 'notifications', notificationHistory: 'notifications' };

  document.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-login-device-revoke]');
    if (!button || !window.app || typeof window.app.revokeLoginDevice !== 'function') return;
    event.preventDefault();
    window.app.revokeLoginDevice(button.dataset.loginDeviceRevoke);
  });

  function settingsShellState(shell) {
    let state = settingsShellStates.get(shell);
    if (state && state.navItems.every(item => item.isConnected) && state.panels.every(panel => panel.isConnected)) {
      return state;
    }
    const navItems = [...shell.querySelectorAll('[data-settings-category]')];
    const panels = [...shell.querySelectorAll('.settings-panel[data-settings-panel]')];
    state = {
      navItems,
      panels,
      navByCategory: new Map(navItems.map(item => [item.dataset.settingsCategory, item])),
      panelByCategory: new Map(panels.map(panel => [panel.dataset.settingsPanel, panel])),
      titleById: new Map(),
    };
    settingsShellStates.set(shell, state);
    return state;
  }

  function categoryTitleShell(item) {
    return item.querySelector('strong') || item.querySelector('.settings-nav-label') || item;
  }

  function setSettingsActive(state, activeCategory) {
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

  function settingsTitle(state, id) {
    if (!state.titleById.has(id)) state.titleById.set(id, document.getElementById(id));
    return state.titleById.get(id);
  }

  Object.assign(parts, {
    showSettingsOverview(options = {}) {
      return window.SettingsShellController?.showOverview('personal', this, options);
    },

    closeSettingsDetail(options = {}) {
      return window.SettingsShellController?.closeDetail('personal', this, options);
    },

    isSettingsDetailOpen() {
      return !!window.SettingsShellController?.isDetailOpen('personal');
    },

    _isCompactSettingsViewport() {
      return window.SettingsShellController ? window.SettingsShellController.isCompact() : Number(window.innerWidth) <= 640;
    },

    showSettingsCategory(category, options = {}) {
      return window.SettingsShellController?.showCategory('personal', this, category, options);
    },

    _settingsQueryUrl(category) {
      return window.SettingsShellController?.queryUrl(category, 'personal');
    },

    _writeSettingsQuery(category) {
      return window.SettingsShellController?.writeQuery(category, 'personal');
    },

    _loadSettingsCategory(category, options = {}) {
      if (!this.user) return;
      this._settingsCategoryLoaded = this._settingsCategoryLoaded || {};
      if (this._settingsCategoryLoaded[category] && !options.force) return;
      if (category === 'profile') {
        this._settingsCategoryLoaded[category] = true;
        this._renderSettingsProfile();
        this._renderSettingsProfileHelp();
        return;
      }
      if (category === 'security') {
        this._settingsCategoryLoaded[category] = true;
        this.load2FAStatus();
        this.loadPasskeys();
        this.loadAccountBindings();
        return;
      }
      if (category === 'devices') {
        this.loadLoginDevices();
        return;
      }
      if (category === 'interface') {
        this._settingsCategoryLoaded[category] = true;
        window.CrewRouterLiquid?.requestScan?.(document.querySelector('#settingsPage [data-settings-panel="interface"]'), { skipLenses: true, skipDroplets: true });
        window.CrewThemes?.refreshPickers?.();
        return;
      }
      if (category === 'notifications') {
        this._settingsCategoryLoaded[category] = true;
        this.loadNotificationSettings();
        this.loadHookNotifySettings();
        this.refreshHarnessHookStatus();
        return;
      }
      if (category === 'signature') {
        this._settingsCategoryLoaded[category] = true;
        this.loadSignatureSettings();
        return;
      }
      if (category === 'masking') {
        this._settingsCategoryLoaded[category] = true;
        window.CrewRouterMaskingConfig?.load?.();
        return;
      }
      if (category === 'plugins') {
        this._settingsCategoryLoaded[category] = true;
        this.loadPluginPrefOptin();
        return;
      }
      if (category === 'desktop') {
        this._settingsCategoryLoaded[category] = true;
        this.loadDesktopSettingsEmbed();
        return;
      }
      if (category === 'about') {
        this._settingsCategoryLoaded[category] = true;
        this._loadSettingsVersion();
      }
    },

    _renderSettingsProfile() {
      if (!this.user) return;
      const username = document.getElementById('settingsSidebarUsername');
      const email = document.getElementById('settingsSidebarEmail');
      if (username) username.textContent = this.user.username || this.user.name || '—';
      if (email) email.textContent = this.user.email || '';
      const avatarInput = document.getElementById('settingsAvatar');
      if (avatarInput) avatarInput.value = this.user.avatar || '';
      const preview = document.getElementById('settingsAvatarPreview');
      if (preview) {
        preview.src = this.user.avatar || '';
        preview.onerror = () => {
          preview.onerror = null;
          preview.src = `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect fill="%233b82f6" width="64" height="64" rx="32"/><text x="50%" y="50%" font-size="24" fill="white" text-anchor="middle" dy=".3em">${(this.user.username || '?').charAt(0).toUpperCase()}</text></svg>`;
        };
      }
    },

    _renderSettingsProfileHelp() {
      if (!this.user) return;
      const panel = document.querySelector('#settingsPage [data-settings-panel="profile"]');
      const accountSection = panel?.querySelector('.settings-account-card')
        || panel?.querySelector('.settings-category-profile + .settings-category-profile');
      if (!accountSection) return;
      let info = accountSection.querySelector('.settings-profile-summary');
      if (!info) {
        info = document.createElement('dl');
        info.className = 'settings-details settings-profile-summary';
        accountSection.insertBefore(info, accountSection.querySelector('p') || accountSection.firstChild);
      }
      const rows = [
        [t('用户名'), this.user?.username || this.user?.name || '—'],
        [t('邮箱'), this.user?.email || '—'],
      ];
      info.replaceChildren(...rows.map(([label, value]) => {
        const dt = document.createElement('dt');
        dt.textContent = label;
        const dd = document.createElement('dd');
        dd.textContent = value;
        return [dt, dd];
      }).flat());
    },

    _setLoginDevicesStatus(message, tone = '') {
      const status = document.getElementById('loginDevicesStatus');
      if (!status) return;
      status.textContent = message || '';
      status.className = `settings-devices-status${tone ? ` is-${tone}` : ''}`;
    },

    _formatLoginDeviceTime(value) {
      if (!value) return '';
      return window.CRTime?.formatTimeHtml
        ? window.CRTime.formatTimeHtml(value, { seconds: false })
        : escapeHtml(value);
    },

    _renderLoginDevices(devices) {
      const list = document.getElementById('loginDevicesList');
      const countEl = document.getElementById('loginDevicesCount');
      const othersBtn = document.getElementById('loginDevicesRevokeOthers');
      if (!list) return;
      const items = Array.isArray(devices) ? devices : [];
      const others = items.filter(device => !device.current);
      if (countEl) countEl.textContent = items.length ? t('共 {count} 台设备', { count: items.length }) : '';
      if (othersBtn) {
        othersBtn.disabled = others.length === 0;
        othersBtn.setAttribute('aria-disabled', others.length === 0 ? 'true' : 'false');
      }
      if (!items.length) {
        list.innerHTML = `<div class="settings-device-empty">${escapeHtml(t('暂无登录设备'))}</div>`;
        return;
      }
      const formatTime = (value) => this._formatLoginDeviceTime(value);
      const cards = items.map((device) => {
        const name = device.deviceName || t('未知设备');
        const meta = [];
        if (device.ip) {
          meta.push(`<span class="settings-device-meta-item"><span data-fluent-icon="globe-16-regular" data-fluent-size="14" aria-hidden="true"></span><span>${escapeHtml(device.ip)}</span></span>`);
        }
        if (device.loginAt) {
          meta.push(`<span class="settings-device-meta-item"><span data-fluent-icon="clock-16-regular" data-fluent-size="14" aria-hidden="true"></span><span>${escapeHtml(t('登录于'))} ${formatTime(device.loginAt)}</span></span>`);
        }
        if (device.lastActiveAt) {
          meta.push(`<span class="settings-device-meta-item"><span data-fluent-icon="arrow-sync-16-regular" data-fluent-size="14" aria-hidden="true"></span><span>${escapeHtml(t('最近活动于'))} ${formatTime(device.lastActiveAt)}</span></span>`);
        }
        if (device.expiresAt) {
          meta.push(`<span class="settings-device-meta-item"><span data-fluent-icon="clock-16-regular" data-fluent-size="14" aria-hidden="true"></span><span>${escapeHtml(t('会话有效期至'))} ${formatTime(device.expiresAt)}</span></span>`);
        }
        const badge = device.current
          ? `<span class="settings-device-badge">${escapeHtml(t('当前设备'))}</span>`
          : '';
        const action = device.current
          ? ''
          : `<button type="button" class="blora-button" data-variant="danger" data-size="sm" data-login-device-revoke="${escapeHtml(device.id || '')}">${escapeHtml(t('退出该设备'))}</button>`;
        const userAgentTitle = device.userAgent ? ` title="${escapeHtml(device.userAgent)}"` : '';
        return `<article class="settings-device-card${device.current ? ' is-current' : ''}" role="listitem">
          <span class="settings-device-icon" aria-hidden="true"><span data-fluent-icon="desktop-20-regular" data-fluent-size="20"></span></span>
          <div class="settings-device-body">
            <div class="settings-device-heading">
              <strong class="settings-device-name"${userAgentTitle}>${escapeHtml(name)}</strong>
              ${badge}
            </div>
            ${meta.length ? `<div class="settings-device-meta">${meta.join('')}</div>` : ''}
          </div>
          ${action ? `<div class="settings-device-action">${action}</div>` : ''}
        </article>`;
      });
      if (!others.length) {
        cards.push(`<div class="settings-device-empty">${escapeHtml(t('暂无其他登录设备'))}</div>`);
      }
      list.innerHTML = cards.join('');
    },

    async loadLoginDevices(options = {}) {
      const list = document.getElementById('loginDevicesList');
      const othersBtn = document.getElementById('loginDevicesRevokeOthers');
      if (!list) return null;
      if (this._loginDevicesLoading) return this._loginDevices || null;
      if (!options.preserveStatus) this._setLoginDevicesStatus('');
      this._loginDevicesLoading = true;
      if (!this._loginDevices) {
        list.innerHTML = `<div class="settings-device-loading" role="status"><span class="loading-spinner sm" aria-hidden="true"></span><span>${escapeHtml(t('正在加载登录设备...'))}</span></div>`;
      }
      try {
        const res = await fetch('/api/user/login-devices', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载登录设备失败'));
        const devices = Array.isArray(data.devices) ? data.devices : [];
        this._loginDevices = devices;
        this._renderLoginDevices(devices);
        return devices;
      } catch (error) {
        this._loginDevices = null;
        list.innerHTML = `<div class="settings-device-empty">${escapeHtml(error.message || t('加载登录设备失败'))}</div>`;
        const countEl = document.getElementById('loginDevicesCount');
        if (countEl) countEl.textContent = '';
        if (othersBtn) othersBtn.disabled = true;
        this._setLoginDevicesStatus(error.message || t('加载登录设备失败'), 'error');
        return null;
      } finally {
        this._loginDevicesLoading = false;
      }
    },

    async revokeLoginDevice(id) {
      if (!id) return;
      if (!await confirm(t('确定退出该设备吗？该设备上的登录会话将立即失效。'))) return;
      try {
        const res = await fetch(`/api/user/login-devices/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: await this._csrfHeaders(),
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('退出设备失败'));
        const devices = await this.loadLoginDevices({ preserveStatus: true });
        if (devices) this._setLoginDevicesStatus(t('已退出该设备'), 'success');
      } catch (error) {
        this._setLoginDevicesStatus(error.message || t('退出设备失败'), 'error');
      }
    },

    async revokeOtherLoginDevices() {
      const others = (this._loginDevices || []).filter(device => !device.current);
      if (!others.length) return;
      if (!await confirm(t('确定退出其他 {count} 台设备吗？这些设备需要重新登录。', { count: others.length }))) return;
      try {
        const res = await fetch('/api/user/login-devices/revoke-others', {
          method: 'POST',
          headers: await this._csrfHeaders(),
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('退出其他设备失败'));
        const revokedCount = Number.isFinite(Number(data.revokedCount)) ? Number(data.revokedCount) : others.length;
        const devices = await this.loadLoginDevices({ preserveStatus: true });
        if (devices) this._setLoginDevicesStatus(t('已退出其他 {count} 台设备', { count: revokedCount }), 'success');
      } catch (error) {
        this._setLoginDevicesStatus(error.message || t('退出其他设备失败'), 'error');
      }
    },

    async _loadSettingsVersion() {
      const version = document.getElementById('settingsVersionLabel');
      if (!version) return;
      try {
        const response = await fetch('/api/version');
        if (!response.ok) throw new Error('version');
        const data = await response.json();
        version.textContent = data.version ? `v${data.version}` : '-';
      } catch (_) {
        version.textContent = '-';
      }
    },

    async loadDesktopSettingsEmbed() {
      const target = document.getElementById('desktopSettingsEmbed');
      const bridge = window.crewrouterDesktop;
      if (!target || !bridge?.getDesktopSettings) return;
      try {
        const data = await bridge.getDesktopSettings();
        const settings = data.settings || {};
        const status = data.status || {};
        target.innerHTML = `<div class="settings-desktop-stack">
          <section class="settings-desktop-block">
            <div class="settings-desktop-block-header"><div><h3>${t('当前连接')}</h3><p class="settings-desktop-block-hint">${t('当前由 Desktop 打开的 CrewRouter 实例')}</p></div><span class="settings-desktop-status-badge">${escapeHtml(status.runtime === 'desktop-local' ? 'Local' : 'Remote')}</span></div>
            <dl class="settings-details settings-desktop-details"><dt>${t('模式')}</dt><dd>${escapeHtml(status.mode || '-')}</dd><dt>${t('目标地址')}</dt><dd class="settings-desktop-url">${escapeHtml(status.target || '-')}</dd><dt>${t('运行时')}</dt><dd>${escapeHtml(status.runtime || '-')}</dd><dt>${t('版本')}</dt><dd>${escapeHtml(status.edition || '-')}</dd></dl>
          </section>
          <section class="settings-desktop-block">
            <div class="settings-desktop-block-header"><div><h3>${t('已保存的 CrewRouter')}</h3><p class="settings-desktop-block-hint">${t('快速切换 Desktop 中保存的连接')}</p></div><button type="button" class="blora-button" data-variant="primary" id="desktopAddConnection">${t('添加连接')}</button></div>
            <div id="desktopProfilesList"></div>
          </section>
          <section class="settings-desktop-block">
            <div class="settings-desktop-block-header"><div><h3>${t('Desktop 偏好')}</h3><p class="settings-desktop-block-hint">${t('控制 Desktop 的启动和显示行为')}</p></div></div>
            <div class="settings-desktop-preferences"><blora-switch id="desktopAutoConnect" label="${t('启动时自动连接上次实例')}" ${settings.autoConnect !== false ? 'checked' : ''}></blora-switch><blora-switch id="desktopNotifications" label="${t('启用桌面通知')}" ${settings.notifications !== false ? 'checked' : ''}></blora-switch><blora-switch id="desktopUpdateChecks" label="${t('检查更新')}" ${settings.updateChecks !== false ? 'checked' : ''}></blora-switch><label class="settings-desktop-theme"><span>${t('主题')}</span><blora-select id="desktopTheme" value="${escapeHtml(settings.theme || 'system')}"><blora-option value="system">${t('跟随系统')}</blora-option><blora-option value="light">${t('浅色')}</blora-option><blora-option value="dark">${t('深色')}</blora-option></blora-select></label></div>
          </section>
          <section class="settings-desktop-block">
            <div class="settings-desktop-block-header"><div><h3>${t('本地 Server')}</h3><p class="settings-desktop-block-hint">${t('仅本地连接提供 Server 管理操作')}</p></div></div><div id="desktopLocalStatus"></div>
          </section>
          <section class="settings-desktop-block">
            <div class="settings-desktop-block-header"><div><h3>${t('诊断')}</h3><p class="settings-desktop-block-hint">${t('用于排查 Desktop 连接问题')}</p></div></div><p class="settings-muted">${t('诊断信息不包含 Token、Cookie 或 API Key。')}</p><button type="button" class="blora-button" data-variant="outline" id="desktopCopyDiagnostics">${t('复制诊断信息')}</button><output id="desktopSettingsMessage" class="settings-output" role="status"></output>
          </section>
          <section class="settings-desktop-block">
            <div class="settings-desktop-block-header"><div><h3>${t('应用程序')}</h3><p class="settings-desktop-block-hint">${t('管理 Desktop 应用生命周期')}</p></div></div><p class="settings-muted">${t('重启会重新加载 Desktop；关闭会停止桌面应用及其管理的本地服务。')}</p><div class="settings-actions"><button type="button" class="blora-button" data-variant="secondary" id="desktopRestartApp">${t('重启 Desktop')}</button><button type="button" class="blora-button" data-variant="danger" id="desktopQuitApp">${t('关闭 Desktop')}</button></div>
          </section>
        </div>`;
        const profiles = data.profiles || [];
        const profileList = target.querySelector('#desktopProfilesList');
        if (status.mode === 'connect') { target.textContent = t('正在连接本地 CrewRouter…'); return; }
        profileList.innerHTML = profiles.length ? profiles.map((profile) => `<div class="desktop-profile-row"><div><strong>${escapeHtml(profile.name)}</strong><small>${escapeHtml(profile.url)} · ${escapeHtml(profile.mode || 'remote')} ${profile.id === status.profile?.id ? t('· 当前') : ''}</small></div><div class="desktop-profile-actions"><button type="button" class="blora-button" data-variant="text" data-profile-switch="${escapeHtml(profile.id)}" ${profile.id === status.profile?.id ? 'disabled' : ''}>${t('切换')}</button><button type="button" class="blora-button" data-variant="text" data-profile-rename="${escapeHtml(profile.id)}">${t('重命名')}</button><button type="button" class="blora-button" data-variant="danger" data-profile-delete="${escapeHtml(profile.id)}" ${profile.id === status.profile?.id ? 'disabled' : ''}>${t('删除')}</button></div></div>`).join('') : `<p class="settings-muted">${t('暂无已保存的 CrewRouter。')}</p>`;
        const localStatus = data.local;
        target.querySelector('#desktopLocalStatus').innerHTML = status.runtime === 'desktop-local' && localStatus ? `<dl class="settings-details"><dt>${t('状态')}</dt><dd>${localStatus.ready ? t('运行中') : t('已停止')}</dd><dt>${t('进程 ID')}</dt><dd>${escapeHtml(localStatus.pid || '-')}</dd><dt>${t('端口')}</dt><dd>${escapeHtml(localStatus.port || '-')}</dd></dl><div class="settings-actions"><button type="button" class="blora-button" data-variant="secondary" id="desktopRestartLocal">${t('安全重启')}</button><button type="button" class="blora-button" data-variant="danger" id="desktopStopLocal">${t('停止')}</button></div>` : `<p class="settings-muted">${t('当前连接不是 Desktop Local，没有可管理的本地 Server。')}</p>`;
        const reloadDesktop = () => this.loadDesktopSettingsEmbed();
        target.querySelector('#desktopAddConnection')?.addEventListener('click', () => bridge.openOobe?.());
        const confirmAction = async (message, action) => {
          if (!await window.confirm(message)) return;
          const output = target.querySelector('#desktopSettingsMessage');
          if (output) output.innerHTML = `<span class="desktop-settings-spinner" aria-hidden="true"></span><span>${t('正在执行…')}</span>`;
          target.classList.add('desktop-settings-is-loading');
          target.querySelectorAll('button, input, select').forEach((control) => { control.disabled = true; });
          try { await action(); } catch (error) { if (output) output.textContent = error.message; } finally { target.classList.remove('desktop-settings-is-loading'); }
        };
        target.querySelectorAll('[data-profile-switch]').forEach((button) => button.addEventListener('click', async () => { const profile = profiles.find((item) => item.id === button.dataset.profileSwitch); confirmAction(`${t('确定切换到“')}${profile?.name || t('这个 CrewRouter')}${t('”吗？')}`, async () => { await bridge.switchProfile(button.dataset.profileSwitch); }); }));
        target.querySelectorAll('[data-profile-rename]').forEach((button) => button.addEventListener('click', async () => { const current = profiles.find((item) => item.id === button.dataset.profileRename)?.name || ''; const name = window.prompt(t('重命名'), current); if (!name || name.trim() === current.trim()) return; if (!window.confirm(`${t('确定将实例重命名为“')}${name.trim()}${t('”吗？')}`)) return; try { await bridge.renameProfile(button.dataset.profileRename, name); reloadDesktop(); } catch (error) { target.querySelector('#desktopSettingsMessage').textContent = error.message; } }));
        target.querySelectorAll('[data-profile-delete]').forEach((button) => button.addEventListener('click', async () => { confirmAction(t('确定删除这个实例吗？删除后将从 Desktop 的已保存实例中移除。'), async () => { await bridge.deleteProfile(button.dataset.profileDelete); reloadDesktop(); }); }));
        const savePreferences = () => bridge.saveDesktopSettings({ autoConnect: target.querySelector('#desktopAutoConnect').checked, notifications: target.querySelector('#desktopNotifications').checked, updateChecks: target.querySelector('#desktopUpdateChecks').checked, theme: target.querySelector('#desktopTheme').value }).then(reloadDesktop);
        const preferenceChanged = (message, control) => { const next = control.checked; control.checked = !next; confirmAction(message, async () => { control.checked = next; await savePreferences(); }); };
        target.querySelector('#desktopAutoConnect').onchange = (event) => preferenceChanged(t('确定修改 Desktop 启动自动连接设置吗？'), event.target);
        target.querySelector('#desktopNotifications').onchange = (event) => preferenceChanged(t('确定修改桌面通知设置吗？'), event.target);
        target.querySelector('#desktopUpdateChecks').onchange = (event) => preferenceChanged(t('确定修改更新检查设置吗？'), event.target);
        target.querySelector('#desktopTheme').onchange = (event) => { const next = event.target.value; reloadDesktop(); confirmAction(t('确定切换 Desktop 主题吗？'), async () => { target.querySelector('#desktopTheme').value = next; await savePreferences(); }); };
        target.querySelector('#desktopRestartLocal')?.addEventListener('click', async () => { confirmAction(t('确定重启本地 Server 吗？当前本地连接会短暂中断。'), async () => { await bridge.restartLocal?.(); reloadDesktop(); }); });
        target.querySelector('#desktopStopLocal')?.addEventListener('click', async () => { confirmAction(t('确定停止本地 Server 吗？停止后本地 CrewRouter 将不可用。'), async () => { await bridge.stopLocal?.(); reloadDesktop(); }); });
        target.querySelector('#desktopCopyDiagnostics').addEventListener('click', async () => { try { await navigator.clipboard.writeText(JSON.stringify(await bridge.getDiagnostics?.(), null, 2)); target.querySelector('#desktopSettingsMessage').textContent = t('已复制'); } catch (error) { target.querySelector('#desktopSettingsMessage').textContent = error.message; } });
        target.querySelector('#desktopRestartApp')?.addEventListener('click', () => { confirmAction(t('确定重启 CrewRouter Desktop 吗？'), () => bridge.restartApp?.()); });
        target.querySelector('#desktopQuitApp')?.addEventListener('click', () => { confirmAction(t('确定关闭 CrewRouter Desktop 吗？'), () => bridge.quit?.()); });
        target.querySelector('#desktopEmbeddedOpen')?.addEventListener('click', () => bridge.openSettings?.());
      } catch (error) {
        target.textContent = error?.message || t('Desktop 设置不可用');
      }
    },

    async loadSettings() {
      const shell = document.querySelector('#settingsPage .settings-shell');
      if (!shell) return;
      if (this._settingsLoading) return;
      this._settingsLoading = true;
      try {
        const params = new URLSearchParams(location.search);
        const requestedCategory = params.get('settings');
        const desktopBridge = window.crewrouterDesktop;
        const desktopNav = document.getElementById('desktopSettingsCard');
        if (desktopNav) desktopNav.hidden = !(desktopBridge && (desktopBridge.getDesktopSettings || desktopBridge.openSettings));
        const desktopPanel = shell.querySelector('[data-settings-panel="desktop"]');
        if (desktopPanel && desktopNav?.hidden) desktopPanel.hidden = true;
        this._renderSettingsProfile();
        this._renderSettingsProfileHelp();
        const binding = params.get('binding');
        if (binding) {
          this.showAccountBindingResult(binding);
          params.delete('binding');
          const query = params.toString();
          history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
        }
        if (requestedCategory && !this.showSettingsCategory(requestedCategory, { skipHistory: true })) {
          const bound = binding ? 'security' : null;
          if (bound) this.showSettingsCategory(bound, { skipHistory: true });
          else this.showSettingsOverview();
        } else if (!requestedCategory) {
          if (!this._activeSettingsCategory) this.showSettingsOverview();
          else this.showSettingsCategory(this._activeSettingsCategory, { skipHistory: true });
        }
        this._settingsLoaded = true;
      } finally {
        this._settingsLoading = false;
      }
    },

    showAccountBindingResult(code) {
      if (!code) return;
      const status = document.getElementById('accountBindingStatus');
      if (!status) return;
      const messages = {
        github_bound: t('GitHub 账号已绑定'),
        feishu_bound: t('飞书账号已绑定'),
        passport_bound: t('PassPort 账号已绑定'),
        github_method_disabled: t('当前实例不支持 GitHub 登录'),
        github_disabled: t('GitHub 登录已关闭'),
        github_not_configured: t('GitHub 登录尚未配置'),
        github_state_invalid: t('GitHub 授权已过期，请重新发起绑定'),
        github_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        github_email_unverified: t('GitHub 未返回已验证的主邮箱'),
        github_organization_not_allowed: t('该 GitHub 账号不在允许的组织内'),
        github_account_disabled: t('当前账号不可用'),
        github_identity_conflict: t('该 GitHub 账号已绑定其他账号'),
        github_provider_already_bound: t('当前账号已绑定其他 GitHub 账号'),
        github_authorization_failed: t('GitHub 授权未完成，请重新发起绑定'),
        github_bind_failed: t('GitHub 绑定失败，请稍后重试'),
        claude_bound: t('Claude 账号已绑定'),
        claude_method_disabled: t('当前实例不支持 Claude 登录'),
        claude_disabled: t('Claude 登录已关闭'),
        claude_not_configured: t('Claude 登录尚未配置'),
        claude_state_invalid: t('Claude 授权已过期，请重新发起绑定'),
        claude_authorization_failed: t('Claude 授权未完成，请重新发起绑定'),
        claude_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        claude_email_unverified: t('Claude 未返回已验证的邮箱'),
        claude_account_disabled: t('当前账号不可用'),
        claude_identity_conflict: t('该 Claude 账号已绑定其他账号'),
        claude_provider_already_bound: t('当前账号已绑定其他 Claude 账号'),
        google_bound: t('Google 账号已绑定'),
        google_method_disabled: t('当前实例不支持 Google 登录'),
        google_disabled: t('Google 登录已关闭'),
        google_not_configured: t('Google 登录尚未配置'),
        google_state_invalid: t('Google 授权已过期，请重新发起绑定'),
        google_authorization_failed: t('Google 授权未完成，请重新发起绑定'),
        google_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        google_email_unverified: t('Google 未返回已验证的邮箱'),
        google_account_disabled: t('当前账号不可用'),
        google_identity_conflict: t('该 Google 账号已绑定其他账号'),
        google_provider_already_bound: t('当前账号已绑定其他 Google 账号'),
        google_bind_failed: t('Google 绑定失败，请稍后重试'),
        apple_bound: t('Apple 账号已绑定'),
        apple_method_disabled: t('当前实例不支持 Apple 登录'),
        apple_disabled: t('Apple 登录已关闭'),
        apple_not_configured: t('Apple 登录尚未配置'),
        apple_state_invalid: t('Apple 授权已过期，请重新发起绑定'),
        apple_authorization_failed: t('Apple 授权未完成，请重新发起绑定'),
        apple_redirect_invalid: t('Apple 登录回调地址配置无效'),
        apple_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        apple_email_unverified: t('Apple 未返回已验证的邮箱'),
        apple_account_disabled: t('当前账号不可用'),
        apple_identity_conflict: t('该 Apple 账号已绑定其他账号'),
        apple_provider_already_bound: t('当前账号已绑定其他 Apple 账号'),
        apple_bind_failed: t('Apple 绑定失败，请稍后重试'),
        x_bound: t('X 账号已绑定'),
        x_method_disabled: t('当前实例不支持 X 登录'),
        x_disabled: t('X 登录已关闭'),
        x_not_configured: t('X 登录尚未配置'),
        x_state_invalid: t('X 授权已过期，请重新发起绑定'),
        x_authorization_failed: t('X 授权未完成，请重新发起绑定'),
        x_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        x_account_disabled: t('当前账号不可用'),
        x_identity_conflict: t('该 X 账号已绑定其他账号'),
        x_provider_already_bound: t('当前账号已绑定其他 X 账号'),
        x_bind_failed: t('X 绑定失败，请稍后重试'),
        openai_bound: t('ChatGPT 账号已绑定'),
        openai_method_disabled: t('当前实例不支持 ChatGPT 登录'),
        openai_disabled: t('ChatGPT 登录已关闭'),
        openai_not_configured: t('ChatGPT 登录尚未配置'),
        openai_state_invalid: t('ChatGPT 授权已过期，请重新发起绑定'),
        openai_authorization_failed: t('ChatGPT 授权未完成，请重新发起绑定'),
        openai_discovery_invalid: t('ChatGPT 登录服务配置无效，请稍后重试'),
        openai_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        openai_email_unverified: t('ChatGPT 未返回已验证的邮箱'),
        openai_account_disabled: t('当前账号不可用'),
        openai_identity_conflict: t('该 ChatGPT 账号已绑定其他账号'),
        openai_provider_already_bound: t('当前账号已绑定其他 ChatGPT 账号'),
        openai_bind_failed: t('ChatGPT 绑定失败，请稍后重试'),
        linuxdo_bound: t('LinuxDo 账号已绑定'),
        linuxdo_method_disabled: t('当前实例不支持 LinuxDo 登录'),
        linuxdo_disabled: t('LinuxDo 登录已关闭'),
        linuxdo_not_configured: t('LinuxDo 登录尚未配置'),
        linuxdo_state_invalid: t('LinuxDo 授权已过期，请重新发起绑定'),
        linuxdo_authorization_failed: t('LinuxDo 授权未完成，请重新发起绑定'),
        linuxdo_discovery_invalid: t('LinuxDo 登录服务配置无效，请稍后重试'),
        linuxdo_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        linuxdo_account_disabled: t('当前账号不可用'),
        linuxdo_identity_conflict: t('该 LinuxDo 账号已绑定其他账号'),
        linuxdo_provider_already_bound: t('当前账号已绑定其他 LinuxDo 账号'),
        linuxdo_bind_failed: t('LinuxDo 绑定失败，请稍后重试'),
        discord_bound: t('Discord 账号已绑定'),
        discord_method_disabled: t('当前实例不支持 Discord 登录'),
        discord_disabled: t('Discord 登录已关闭'),
        discord_not_configured: t('Discord 登录尚未配置'),
        discord_state_invalid: t('Discord 授权已过期，请重新发起绑定'),
        discord_authorization_failed: t('Discord 授权未完成，请重新发起绑定'),
        discord_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        discord_email_unverified: t('Discord 未返回已验证的邮箱'),
        discord_account_disabled: t('当前账号不可用'),
        discord_identity_conflict: t('该 Discord 账号已绑定其他账号'),
        discord_provider_already_bound: t('当前账号已绑定其他 Discord 账号'),
        discord_bind_failed: t('Discord 绑定失败，请稍后重试'),
        microsoft_bound: t('Microsoft 账号已绑定'),
        microsoft_method_disabled: t('当前实例不支持 Microsoft 登录'),
        microsoft_disabled: t('Microsoft 登录已关闭'),
        microsoft_not_configured: t('Microsoft 登录尚未配置'),
        microsoft_state_invalid: t('Microsoft 授权已过期，请重新发起绑定'),
        microsoft_authorization_failed: t('Microsoft 授权未完成，请重新发起绑定'),
        microsoft_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        microsoft_email_unverified: t('Microsoft 未返回已验证的邮箱'),
        microsoft_account_disabled: t('当前账号不可用'),
        microsoft_identity_conflict: t('该 Microsoft 账号已绑定其他账号'),
        microsoft_provider_already_bound: t('当前账号已绑定其他 Microsoft 账号'),
        microsoft_bind_failed: t('Microsoft 绑定失败，请稍后重试'),
        qq_bound: t('QQ 账号已绑定'), qq_method_disabled: t('当前实例不支持 QQ 登录'), qq_disabled: t('QQ 登录已关闭'), qq_not_configured: t('QQ 登录尚未配置'), qq_state_invalid: t('QQ 授权已过期，请重新发起绑定'), qq_authorization_failed: t('QQ 授权未完成，请重新发起绑定'), qq_bind_session_expired: t('登录会话已失效，请重新发起绑定'), qq_account_disabled: t('当前账号不可用'), qq_identity_conflict: t('该 QQ 账号已绑定其他账号'), qq_provider_already_bound: t('当前账号已绑定其他 QQ 账号'), qq_bind_failed: t('QQ 绑定失败，请稍后重试'),
        wechat_bound: t('微信账号已绑定'), wechat_method_disabled: t('当前实例不支持微信登录'), wechat_disabled: t('微信登录已关闭'), wechat_not_configured: t('微信登录尚未配置'), wechat_state_invalid: t('微信授权已过期，请重新发起绑定'), wechat_authorization_failed: t('微信授权未完成，请重新发起绑定'), wechat_bind_session_expired: t('登录会话已失效，请重新发起绑定'), wechat_account_disabled: t('当前账号不可用'), wechat_identity_conflict: t('该微信账号已绑定其他账号'), wechat_provider_already_bound: t('当前账号已绑定其他微信账号'), wechat_bind_failed: t('微信绑定失败，请稍后重试'),
        dingtalk_bound: t('钉钉账号已绑定'), dingtalk_method_disabled: t('当前实例不支持钉钉登录'), dingtalk_disabled: t('钉钉登录已关闭'), dingtalk_not_configured: t('钉钉登录尚未配置'), dingtalk_state_invalid: t('钉钉授权已过期，请重新发起绑定'), dingtalk_authorization_failed: t('钉钉授权未完成，请重新发起绑定'), dingtalk_bind_session_expired: t('登录会话已失效，请重新发起绑定'), dingtalk_account_disabled: t('当前账号不可用'), dingtalk_identity_conflict: t('该钉钉账号已绑定其他账号'), dingtalk_provider_already_bound: t('当前账号已绑定其他钉钉账号'), dingtalk_bind_failed: t('钉钉绑定失败，请稍后重试'),
        oauth_request_failed: t('登录服务请求失败，请稍后重试'),
        oauth_jwks_invalid: t('登录服务密钥配置无效，请稍后重试'),
        feishu_disabled: t('当前实例不支持飞书登录'),
        feishu_error: t('飞书登录配置不可用'),
        feishu_state_invalid: t('飞书授权已过期，请重新发起绑定'),
        feishu_no_code: t('飞书未返回授权码，请重试'),
        feishu_token_failed: t('飞书授权失败，请重试'),
        feishu_userinfo_failed: t('无法读取飞书账号信息'),
        feishu_not_enterprise: t('该飞书账号不属于允许的企业'),
        feishu_tenant_not_allowed: t('该飞书账号所属企业不在允许列表内'),
        feishu_account_disabled: t('当前账号不可用'),
        feishu_conflict: t('该飞书账号已绑定其他账号'),
        feishu_identity_conflict: t('该飞书账号已绑定其他账号'),
        feishu_provider_already_bound: t('当前账号已绑定其他飞书账号'),
        invalid_email: t('第三方账号返回的邮箱格式无效'),
        passport_state_invalid: t('PassPort 授权已过期，请重新发起绑定'),
        passport_disabled: t('当前实例不支持 PassPort 登录'),
        passport_not_configured: t('PassPort 尚未配置'),
        passport_bind_session_expired: t('登录会话已失效，请重新发起绑定'),
        passport_account_disabled: t('当前账号不可用'),
        passport_identity_conflict: t('该 PassPort 账号已绑定其他账号'),
        passport_provider_already_bound: t('当前账号已绑定其他 PassPort 账号'),
      };
      const success = code === 'github_bound' || code === 'claude_bound' || code === 'google_bound'
        || code === 'apple_bound' || code === 'x_bound' || code === 'openai_bound'
        || code === 'linuxdo_bound' || code === 'discord_bound' || code === 'microsoft_bound' || code === 'qq_bound' || code === 'wechat_bound' || code === 'dingtalk_bound'
        || code === 'feishu_bound' || code === 'passport_bound';
      status.textContent = messages[code] || t('绑定失败（{code}）', { code });
      status.style.color = success ? 'var(--lg-green-ink)' : 'var(--lg-red-ink)';
    },

    // 插件偏好授权（preferences:read opt-in）
    async loadPluginPrefOptin() {
      const toggle = document.getElementById('pluginPrefOptin');
      if (!toggle) return;
      try {
        const res = await fetch('/api/user/plugin-pref-optin');
        if (!res.ok) return;
        const data = await res.json();
        toggle.checked = data.optedIn === true;
      } catch (error) { console.error(t('加载插件授权状态失败:'), error); }
    },

    async togglePluginPrefOptin(enabled) {
      const status = document.getElementById('pluginPrefOptinStatus');
      try {
        const res = await fetch('/api/user/plugin-pref-optin', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !!enabled })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('保存失败'));
        if (status) { status.textContent = enabled ? t('已开启') : t('已关闭'); status.style.color = 'var(--lg-green-ink)'; }
      } catch (error) {
        const toggle = document.getElementById('pluginPrefOptin');
        if (toggle) toggle.checked = !enabled;
        if (status) { status.textContent = error.message || t('保存失败'); status.style.color = 'var(--lg-red-ink)'; }
      }
      setTimeout(() => { if (status) status.textContent = ''; }, 3000);
    },

    async loadNotificationSettings() {
      try {
        const res = await fetch('/api/user/notification-settings');
        if (!res.ok) return;
        const data = await res.json();
        const enabled = document.getElementById('barkEnabled');
        if (enabled) enabled.checked = !!data.barkEnabled;
        const key = document.getElementById('barkServerKey');
        if (key) key.value = data.barkServerKey || '';
        const endpoint = document.getElementById('barkEndpoint');
        if (endpoint) endpoint.value = data.barkEndpoint || 'https://api.day.app';
        const quota = document.getElementById('notifyQuota');
        if (quota) quota.checked = data.notifyQuota !== false;
        const errors = document.getElementById('notifyErrors');
        if (errors) errors.checked = data.notifyErrors !== false;
      } catch (error) { console.error(t('加载通知设置失败:'), error); }
    },

    _bindNotificationModalControls() {
      const modal = document.getElementById('notificationsModal');
      if (!modal || modal.dataset.notificationControlsBound === '1') return;
      modal.dataset.notificationControlsBound = '1';
      modal.querySelectorAll('[data-notification-filter]').forEach(btn => {
        btn.addEventListener('click', () => this.setNotificationFilter(btn.dataset.notificationFilter));
      });
    },

    async saveNotificationSettings() {
      const status = document.getElementById('notificationSettingsStatus');
      if (status) { status.textContent = t('保存中...'); status.style.color = 'var(--lg-fg-secondary)'; }
      try {
        const res = await fetch('/api/user/notification-settings', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            barkEnabled: document.getElementById('barkEnabled')?.checked,
            barkServerKey: document.getElementById('barkServerKey')?.value,
            barkEndpoint: document.getElementById('barkEndpoint')?.value,
            notifyQuota: document.getElementById('notifyQuota')?.checked,
            notifyErrors: document.getElementById('notifyErrors')?.checked,
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('保存失败'));
        if (status) { status.textContent = t('保存成功'); status.style.color = 'var(--lg-green-ink)'; }
      } catch (error) {
        if (status) { status.textContent = error.message || t('保存失败'); status.style.color = 'var(--lg-red-ink)'; }
      }
      setTimeout(() => { if (status) status.textContent = ''; }, 3000);
    },

    async testBarkNotification() {
      const status = document.getElementById('notificationSettingsStatus');
      try {
        const res = await fetch('/api/user/notification-settings/test', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('发送失败'));
        if (status) { status.textContent = t('测试通知已发送'); status.style.color = 'var(--lg-green-ink)'; }
      } catch (error) {
        if (status) { status.textContent = error.message || t('发送失败'); status.style.color = 'var(--lg-red-ink)'; }
      }
    },

    _notificationTypeMeta(type) {
      const value = String(type || '').trim();
      const map = {
        quota_insufficient: { label: '额度不足', tone: 'amber', icon: 'warning-20-regular' },
        request_error: { label: '请求异常', tone: 'red', icon: 'warning-20-regular' },
        hook_event: { label: '事件通知', tone: 'violet', icon: 'pulse-20-regular' },
        policy_notice: { label: '策略提醒', tone: 'violet', icon: 'shield-20-regular' },
        policy_admin_notice: { label: '策略管理', tone: 'violet', icon: 'shield-20-regular' },
        shortcut: { label: '快捷指令', tone: 'cyan', icon: 'flash-20-regular' },
      };
      return map[value] || { label: '站内通知', tone: 'blue', icon: 'alert-20-regular' };
    },

    _notificationCategory(item) {
      const metadata = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      if (metadata.digest === true) return 'digest';
      if (item?.category || metadata.category) return String(item.category || metadata.category);
      if (String(item?.title || '').includes('任务完成') || String(item?.title || '').includes('已完成')) return 'completed';
      if (String(item?.title || '').includes('需要你处理') || String(item?.title || '').includes('权限')) return 'attention';
      if (item?.type === 'request_error' || String(item?.title || '').includes('出错') || String(item?.title || '').includes('异常')) return 'error';
      return 'info';
    },

    _notificationBadge(item) {
      const category = this._notificationCategory(item);
      if (category === 'completed') return { label: '已完成', tone: 'green' };
      if (category === 'attention') return { label: '待处理', tone: 'amber' };
      if (category === 'error') return { label: '异常', tone: 'red' };
      if (category === 'digest') return { label: '摘要', tone: 'blue' };
      const meta = this._notificationTypeMeta(item?.type);
      return { label: meta.label, tone: meta.tone };
    },

    _notificationBodyHtml(item) {
      const raw = String(item?.body || '').trim();
      if (!raw) return '';
      const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (lines.length <= 1) return `<p class="notification-body-text">${escapeHtml(raw)}</p>`;
      return `<div class="notification-body-lines">${lines.map(line => `<p class="notification-body-text">${escapeHtml(line)}</p>`).join('')}</div>`;
    },

    _formatDigestWindow(meta) {
      const start = meta?.windowStart ? new Date(meta.windowStart) : null;
      const end = meta?.windowEnd ? new Date(meta.windowEnd) : null;
      const fmt = (value) => {
        if (!value || Number.isNaN(value.getTime())) return '';
        if (window.CRTime?.formatTime) return window.CRTime.formatTime(value, { seconds: false });
        return value.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      };
      const from = fmt(start);
      const to = fmt(end);
      if (!from && !to) return '';
      if (!from || !to || from === to) return to || from;
      return `${from} – ${to}`;
    },

    _renderDigestBody(item) {
      const meta = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
      const counts = meta.counts && typeof meta.counts === 'object' ? meta.counts : null;
      const details = Array.isArray(meta.details) ? meta.details.filter(detail => detail && detail.text) : [];
      if (!counts && !details.length) return '';
      const chips = [];
      if (counts?.attention) chips.push(`<span class="notification-digest-chip is-amber"><strong>${Number(counts.attention)}</strong><span>${escapeHtml(t('待处理'))}</span></span>`);
      if (counts?.error) chips.push(`<span class="notification-digest-chip is-red"><strong>${Number(counts.error)}</strong><span>${escapeHtml(t('错误'))}</span></span>`);
      if (counts?.completed) chips.push(`<span class="notification-digest-chip is-green"><strong>${Number(counts.completed)}</strong><span>${escapeHtml(t('任务完成'))}</span></span>`);
      if (counts?.activity) chips.push(`<span class="notification-digest-chip is-blue"><strong>${Number(counts.activity)}</strong><span>${escapeHtml(t('工具调用'))}</span></span>`);
      const multipleHarnesses = Array.isArray(meta.harnesses) && meta.harnesses.length > 1;
      const detailHtml = details.length
        ? `<ul class="notification-digest-details">${details.map(detail => {
            const tone = detail.category === 'attention' ? 'amber'
              : detail.category === 'error' ? 'red'
                : detail.category === 'completed' ? 'green' : 'blue';
            const prefix = multipleHarnesses && detail.harnessLabel ? `${detail.harnessLabel} · ` : '';
            const count = Number(detail.count) > 1 ? `<span class="notification-digest-detail-count">×${Number(detail.count)}</span>` : '';
            return `<li class="notification-digest-detail is-${tone}"><span class="notification-digest-detail-dot" aria-hidden="true"></span><span class="notification-digest-detail-text">${escapeHtml(prefix + detail.text)}</span>${count}</li>`;
          }).join('')}</ul>`
        : '';
      const windowText = this._formatDigestWindow(meta);
      const footerParts = [];
      if (meta.totalEvents) footerParts.push(t('共 {count} 个事件', { count: Number(meta.totalEvents) }));
      if (windowText) footerParts.push(t('汇总时段 {range}', { range: windowText }));
      const footer = footerParts.length ? `<div class="notification-digest-window">${escapeHtml(footerParts.join(' · '))}</div>` : '';
      return `<div class="notification-digest">${chips.length ? `<div class="notification-digest-chips">${chips.join('')}</div>` : ''}${detailHtml}${footer}</div>`;
    },

    _renderNotificationBody(item) {
      if (this._notificationCategory(item) === 'digest') {
        const digestHtml = this._renderDigestBody(item);
        if (digestHtml) return digestHtml;
      }
      return this._notificationBodyHtml(item);
    },

    _renderNotificationItems(items) {
      return items.map(item => {
        const category = this._notificationCategory(item);
        const typeMeta = category === 'digest'
          ? { tone: 'blue', icon: 'list-20-regular' }
          : this._notificationTypeMeta(item.type);
        const badge = this._notificationBadge(item);
        const unread = !item.read_at;
        return `<article class="notification-card ${unread ? 'is-unread' : 'is-read'}" data-notification-id="${Number(item.id)}" data-notification-type="${escapeHtml(item.type || '')}">` +
          `<div class="notification-header">` +
            `<span class="notification-icon notification-icon--${typeMeta.tone}" aria-hidden="true"><span data-fluent-icon="${typeMeta.icon}" data-fluent-size="18"></span></span>` +
            `<div class="notification-heading"><strong class="notification-title">${escapeHtml(item.title || '')}</strong>` +
              `<div class="notification-meta"><span class="notification-type-pill is-${badge.tone}">${escapeHtml(t(badge.label))}</span>` +
              `<time class="notification-time" title="${escapeHtml(item.created_at || '')}">${escapeHtml(this.formatRelativeTime(item.created_at))}</time></div>` +
            `</div>` +
            `<span class="notification-unread-dot" aria-hidden="true"></span>` +
          `</div>` +
          `${this._renderNotificationBody(item)}` +
          `<div class="notification-actions">` +
            `${unread ? `<button type="button" class="blora-button" data-size="sm" data-variant="secondary" onclick="app.markNotificationRead(${Number(item.id)})">${escapeHtml(t('标记已读'))}</button>` : ''}` +
            `<button type="button" class="blora-button" data-size="sm" data-variant="outline" onclick="app.deleteNotification(${Number(item.id)})">${escapeHtml(t('删除'))}</button>` +
          `</div>` +
        `</article>`;
      }).join('');
    },

    _notificationVisibleItems() {
      const items = Array.isArray(this._notificationItems) ? this._notificationItems : [];
      const filter = this._notificationFilter === 'unread' ? 'unread' : 'all';
      return filter === 'unread' ? items.filter(item => !item.read_at) : items;
    },

    _renderNotificationsEmpty(message) {
      const text = message || (this._notificationFilter === 'unread' ? t('暂无未读通知') : t('暂无通知'));
      return `<div class="notifications-empty">` +
        `<span class="notifications-empty__icon" aria-hidden="true"><span data-fluent-icon="alert-20-regular" data-fluent-size="30"></span></span>` +
        `<strong>${escapeHtml(text)}</strong>` +
        `<p>${escapeHtml(t('新的站内通知会显示在这里。'))}</p>` +
      `</div>`;
    },

    _notificationCounts() {
      const items = Array.isArray(this._notificationItems) ? this._notificationItems : [];
      const localUnread = items.filter(item => !item.read_at).length;
      const globalUnread = window.CrewRouterNotifications?.getUnread?.();
      const unread = Math.max(localUnread, Number(globalUnread) || 0);
      return { total: items.length, unread };
    },

    _syncSettingsNotificationPill(unread) {
      const pill = document.getElementById('settingsNotificationUnreadPill');
      if (!pill) return;
      const count = Number(unread) || 0;
      const hasUnread = count > 0;
      pill.hidden = !hasUnread;
      pill.classList.toggle('is-on', hasUnread);
      pill.classList.toggle('is-off', !hasUnread);
      const label = pill.querySelector('span:last-child');
      if (label) label.textContent = hasUnread ? `${t('有')}${count}${t('条未读')}` : t('暂无未读');
    },

    _syncNotificationSummary() {
      const { total, unread } = this._notificationCounts();
      const summary = document.getElementById('notificationsUnreadSummary');
      if (summary) summary.textContent = unread > 0 ? `${t('有')}${unread}${t('条未读')}` : t('暂无未读');
      const allCount = document.getElementById('notificationsFilterAllCount');
      const unreadCount = document.getElementById('notificationsFilterUnreadCount');
      if (allCount) allCount.textContent = String(total);
      if (unreadCount) unreadCount.textContent = String(unread);
      const readAll = document.getElementById('notificationsReadAllBtn');
      if (readAll) readAll.disabled = unread <= 0;
      document.querySelectorAll('#notificationsModal [data-notification-filter]').forEach(btn => {
        const active = (btn.dataset.notificationFilter || 'all') === (this._notificationFilter || 'all');
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    },

    _renderNotificationsList(options = {}) {
      const list = document.getElementById('notificationsList');
      if (!list) return;
      this._syncNotificationSummary();
      const visible = this._notificationVisibleItems();
      if (!visible.length) {
        setHTML(list, this._renderNotificationsEmpty());
        return;
      }
      setHTML(list, this._renderNotificationItems(visible));
      list.querySelector('[data-notification-more]')?.remove();
      if (this._notificationHasMore && (this._notificationFilter || 'all') === 'all') {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'blora-button notification-more-btn';
        more.dataset.variant = 'secondary';
        more.dataset.notificationMore = '1';
        more.textContent = t('加载更多');
        more.addEventListener('click', () => this.loadNotifications({ reset: false }));
        list.append(more);
      }
      if (options.scrollTop) list.scrollTop = list.scrollTop;
    },

    setNotificationFilter(filter) {
      this._notificationFilter = filter === 'unread' ? 'unread' : 'all';
      this._renderNotificationsList();
    },

    async loadNotifications(options = {}) {
      const list = document.getElementById('notificationsList');
      if (!list) return;
      const reset = options.reset !== false;
      if (reset) {
        this._notificationNextBefore = null;
        this._notificationHasMore = false;
        this._notificationLoadingMore = false;
        this._notificationItems = [];
      } else if (this._notificationLoadingMore || !this._notificationHasMore) {
        return;
      }
      const before = reset ? null : this._notificationNextBefore;
      this._notificationLoadingMore = true;
      try {
        const query = before ? `?limit=20&before=${encodeURIComponent(before)}` : '?limit=20';
        const res = await fetch(`/api/user/notifications${query}`, { credentials: 'same-origin' });
        if (res.status === 403) {
          setHTML(list, this._renderNotificationsEmpty(t('Personal 版暂不提供通知功能')));
          window.CrewRouterNotifications?.setUnread?.(0);
          return;
        }
        if (!res.ok) throw new Error(t('加载失败'));
        const items = await res.json();
        const pageItems = Array.isArray(items) ? items : [];
        if (reset) {
          this._notificationItems = pageItems;
          if (!pageItems.length) {
            setHTML(list, this._renderNotificationsEmpty());
            this._syncNotificationSummary();
            return;
          }
        } else {
          const seen = new Set(this._notificationItems.map(item => Number(item.id)));
          pageItems.forEach(item => { if (!seen.has(Number(item.id))) this._notificationItems.push(item); });
        }
        const lastId = pageItems.length ? Number(pageItems[pageItems.length - 1].id) : null;
        this._notificationNextBefore = Number.isFinite(lastId) ? lastId : null;
        this._notificationHasMore = pageItems.length === 20 && this._notificationNextBefore != null;
        this._renderNotificationsList();
        const localUnread = this._notificationItems.filter(item => !item.read_at).length;
        window.CrewRouterNotifications?.setUnread?.(localUnread);
        this._syncSettingsNotificationPill?.(localUnread);
      } catch (error) {
        if (reset) setHTML(list, this._renderNotificationsEmpty(t('通知加载失败')));
        else this.showToast?.(error.message || t('通知加载失败'), 'error');
      } finally {
        this._notificationLoadingMore = false;
      }
    },

    async markNotificationRead(id) {
      try {
        const res = await fetch(`/api/user/notifications/${id}/read`, { method: 'PUT', credentials: 'same-origin' });
        if (!res.ok) throw new Error(t('操作失败'));
        await this.loadNotifications();
        window.CrewRouterNotifications?.refresh?.();
      } catch (error) {
        this.showToast?.(error.message || t('操作失败'), 'error');
      }
    },

    async markAllNotificationsRead() {
      try {
        const res = await fetch('/api/user/notifications/read-all', { method: 'PUT', credentials: 'same-origin' });
        if (!res.ok) throw new Error(t('操作失败'));
        await this.loadNotifications();
        window.CrewRouterNotifications?.setUnread?.(0);
        this.showToast?.(t('已全部标记为已读'), 'success');
      } catch (error) {
        this.showToast?.(error.message || t('操作失败'), 'error');
      }
    },

    async deleteNotification(id) {
      try {
        const res = await fetch(`/api/user/notifications/${id}`, { method: 'DELETE', credentials: 'same-origin' });
        if (!res.ok) throw new Error(t('删除失败'));
        await this.loadNotifications();
        window.CrewRouterNotifications?.refresh?.();
      } catch (error) {
        this.showToast?.(error.message || t('删除失败'), 'error');
      }
    },

    async clearNotifications() {
      if (!this._notificationItems?.length) return;
      try {
        const res = await fetch('/api/user/notifications', { method: 'DELETE', credentials: 'same-origin' });
        if (!res.ok) throw new Error(t('清空失败'));
        await this.loadNotifications();
        window.CrewRouterNotifications?.setUnread?.(0);
      } catch (error) {
        this.showToast?.(error.message || t('清空失败'), 'error');
      }
    },

    openNotificationsModal() {
      this._bindNotificationModalControls();
      this.showModal('notificationsModal');
      this._notificationFilter = 'all';
      this._syncNotificationSummary();
      const list = document.getElementById('notificationsList');
      if (list) setHTML(list, `<div class="notifications-loading" role="status"><span class="notifications-loading__spinner" aria-hidden="true"></span><span>${escapeHtml(t('加载中...'))}</span></div>`);
      this.loadNotifications();
    },

    closeNotificationsModal() {
      const modal = document.getElementById('notificationsModal');
      if (!modal) return;
      if (typeof modal.close === 'function') modal.close('api');
      else modal.removeAttribute('open');
    },

    // ========== 事件通知（总开关 + 合并推送） ==========
    async loadHookNotifySettings() {
      const toggle = document.getElementById('hookNotifyPushEnabled');
      const digestToggle = document.getElementById('hookNotifyDigestEnabled');
      if (!toggle) return;
      try {
        const res = await fetch('/api/user/hook-notify-rules');
        const data = await res.json();
        toggle.checked = data.pushEnabled === true;
        if (digestToggle) digestToggle.checked = data.digest?.enabled !== false;
        this._hookNotifyDigestWindowSeconds = Number(data.digest?.windowSeconds) > 0 ? Number(data.digest.windowSeconds) : 60;
        this._updateHookNotifyDigestCopy();
        this._hookNotifySelection = data.selection || { harnesses: [], eventTypes: [] };
      } catch (error) {
        toggle.checked = false;
        if (digestToggle) digestToggle.checked = true;
        this._hookNotifyDigestWindowSeconds = 60;
        this._updateHookNotifyDigestCopy();
        this._hookNotifySelection = { harnesses: [], eventTypes: [] };
      }
    },

    _updateHookNotifyDigestCopy() {
      const seconds = this._hookNotifyDigestWindowSeconds || 60;
      const desc = document.getElementById('hookNotifyDigestDesc');
      if (desc) {
        desc.textContent = t('开启后，事件会先暂存在安静窗口内，{seconds} 秒无新事件后合并成一条摘要；摘要会列出待处理与错误的原因，并统计工具调用次数；只有一条可处理事件时保留完整内容。', { seconds });
      }
      const windowLabel = document.getElementById('hookNotifyDigestWindowLabel');
      if (windowLabel) windowLabel.textContent = t('安静 {seconds} 秒', { seconds });
    },

    showHookNotifySelection() {
      const harnesses = ['claude_code', 'codex', 'grok', 'qwen_code', 'opencode', 'openclaw', 'deepseek_harness', 'hermes', 'blora_agent'];
      const events = [['session_start', t('会话开始')], ['session_end', t('会话结束')], ['prompt_submit', t('用户提问')], ['tool_use', t('工具调用（仅计入摘要）')], ['notification', t('客户端通知')], ['response_stop', t('回复完成')], ['response_stop_failure', t('回复异常')], ['tool_use_failure', t('工具调用异常')], ['subagent_stop', t('子代理结束')], ['pre_compact', t('即将压缩')]];
      const sel = this._hookNotifySelection || { harnesses: [], eventTypes: [] };
      const hWrap = document.getElementById('hookNotifyHarnessChecks');
      const eWrap = document.getElementById('hookNotifyEventChecks');
      if (!hWrap || !eWrap) return;
      hWrap.innerHTML = harnesses.map(h => {
        const on = sel.harnesses.includes(h) ? ' checked' : '';
        return `<blora-checkbox class="hn-harness" value="${escapeHtml(h)}" label="${escapeHtml(h)}"${on}></blora-checkbox>`;
      }).join('');
      eWrap.innerHTML = events.map(([v, label]) => {
        const on = sel.eventTypes.includes(v) ? ' checked' : '';
        return `<blora-checkbox class="hn-event" value="${escapeHtml(v)}" label="${escapeHtml(t(label))}"${on}></blora-checkbox>`;
      }).join('');
      this.showModal('hookNotifySelectModal');
    },

    async saveHookNotifySelection() {
      try {
        const harnesses = [...document.querySelectorAll('#hookNotifyHarnessChecks .hn-harness')].filter(c => c.checked).map(c => c.getAttribute('value'));
        const eventTypes = [...document.querySelectorAll('#hookNotifyEventChecks .hn-event')].filter(c => c.checked).map(c => c.getAttribute('value'));
        const res = await fetch('/api/user/hook-notify-rules/selection', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ harnesses, eventTypes })
        });
        if (!res.ok) throw new Error(t('保存失败'));
        this._hookNotifySelection = { harnesses, eventTypes };
        this.closeModals();
        this.showToast(t('事件通知偏好已保存'), 'success');
      } catch (error) {
        this.showToast(error.message || t('保存失败'), 'error');
      }
    },

    async toggleHookNotifyPush(enabled) {
      try {
        const res = await fetch('/api/user/hook-notify-rules/push-enabled', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !!enabled })
        });
        if (!res.ok) throw new Error(t('保存失败'));
        this.showToast(enabled ? t('事件通知已开启') : t('事件通知已关闭'), 'success');
      } catch (error) {
        const toggle = document.getElementById('hookNotifyPushEnabled');
        if (toggle) toggle.checked = !enabled;
        this.showToast(error.message || t('保存失败'), 'error');
      }
    },

    async toggleHookNotifyDigest(enabled) {
      try {
        const res = await fetch('/api/user/hook-notify-rules/digest', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !!enabled })
        });
        if (!res.ok) throw new Error(t('保存失败'));
        this.showToast(enabled ? t('已开启合并推送') : t('已关闭合并推送'), 'success');
      } catch (error) {
        const toggle = document.getElementById('hookNotifyDigestEnabled');
        if (toggle) toggle.checked = !enabled;
        this.showToast(error.message || t('保存失败'), 'error');
      }
    },

    // ========== Harness Hook 上报 ==========
    copyHarnessHookCommand(cli) {
      const text = `cr hooks install ${cli} --yes`;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then((ok) => {
        this.showToast(ok ? t('已复制安装命令') : t('复制失败'), ok ? 'success' : 'error');
      }).catch(() => this.showToast(t('复制失败'), 'error'));
    },

    async refreshHarnessHookStatus() {
      const status = document.getElementById('harnessHookStatus');
      const harnesses = ['claude_code', 'codex', 'qwen_code', 'grok', 'opencode'];
      if (status) status.textContent = t('加载中...');
      try {
        const res = await fetch('/api/client-events/live?window=86400');
        if (!res.ok) throw new Error(t('加载失败'));
        const data = await res.json();
        const byHarness = {};
        (Array.isArray(data.sources) ? data.sources : []).forEach(source => {
          if (source && source.harness) byHarness[source.harness] = source;
        });
        harnesses.forEach((id) => {
          const el = document.querySelector(`[data-hook-last="${id}"]`);
          if (!el) return;
          const source = byHarness[id];
          if (!source || !source.last_event_at) {
            el.textContent = t('近 24 小时无上报');
            el.classList.remove('is-active');
            return;
          }
          el.textContent = `${t('最近上报')} ${this.formatRelativeTime(source.last_event_at)}`;
          el.classList.add('is-active');
        });
        if (status) status.textContent = t('已刷新');
      } catch (error) {
        if (status) status.textContent = error.message || t('加载失败');
      }
    },

    async loadSignatureSettings() {
      const toggle = document.getElementById('apiSignatureToggle');
      const template = document.getElementById('apiSignatureTemplate');
      // 已初始化的表单可能有未保存草稿，导航返回不能用缓存覆盖它。
      if (!toggle || !template || this._signatureFormReady || this._signatureLoading) return;
      const status = document.getElementById('signatureSaveStatus');
      const retry = document.getElementById('signatureLoadRetry');
      const controls = [toggle, template, ...document.querySelectorAll('[onclick="app.resetSignatureTemplate()"]')];
      this._signatureLoading = true;
      controls.forEach(control => { control.disabled = true; });
      retry.hidden = true;
      retry.style.display = 'none';
      status.textContent = t('加载中...');
      try {
        const res = await fetch('/api/user/signature');
        const config = await res.json();
        if (!res.ok || config.error || typeof config.enabled !== 'boolean' || typeof config.template !== 'string' || !config.defaults) {
          throw new Error(config.error || t('加载签名配置失败'));
        }
        this.signatureConfig = config;
        this._signatureDefaults = config.defaults;
        toggle.checked = config.enabled;
        template.value = config.template;
        const update = () => this._updateSignaturePreview();
        this._signatureLastSaved = { enabled: config.enabled, template: config.template };
        template.oninput = () => {
          this._signatureEditRevision = (this._signatureEditRevision || 0) + 1;
          update();
          clearTimeout(this._signatureSaveTimer);
          status.textContent = t('编辑中，停止输入后自动保存');
          status.style.color = 'var(--lg-fg-secondary)';
          this._signatureSaveTimer = setTimeout(() => this.saveSignatureSettings(), 600);
        };
        toggle.onchange = () => {
          this._signatureEditRevision = (this._signatureEditRevision || 0) + 1;
          update();
          this.saveSignatureSettings();
        };
        this._signatureFormReady = true;
        this._renderSignatureVariables();
        update();
        status.textContent = '';
        controls.forEach(control => { control.disabled = false; });
      } catch (error) {
        // 不制造默认配置或成功缓存；保留现有字段，允许显式重试。
        status.textContent = error.message || t('加载签名配置失败');
        status.style.color = 'var(--lg-red-ink)';
        retry.hidden = false;
        retry.style.display = '';
      } finally {
        this._signatureLoading = false;
      }
    },

    _signatureVariables() {
      // 描述、示例值共用一个定义，两个表单不再维护各自的变量 HTML。
      return {
        model: [t('模型 ·'), 'gpt-4o'],
        tokens: [t('Token 数 ·'), '12.3k tokens'],
        cache_hit: [t('缓存命中率 ·'), '78'],
        cached_tokens: [t('缓存命中 Token 数 ·'), '8,400'],
        provider: [t('供应商 ·'), 'OpenAI'],
        cost: [t('费用 ·'), t('0.01 积分')],
        username: [t('用户名 ·'), 'demo'],
        key_name: [t('API Key 名称 ·'), t('生产环境')],
        balance: [t('积分 ·'), '9999'],
        team_name: ['Team ·', t('我的团队')],
        quota_info: [t('限额 ·'), t('5小时限额 35% · 周限额 12%')],
        today_requests: [t('今日调用次数 ·'), '128'],
        today_tokens: [t('今日 Token 数'), '50.2k tokens']
      };
    },

    _renderSignatureVariables() {
      const definitions = this._signatureVariables();
      const variables = this._signatureDefaults?.variables || Object.keys(definitions);
      document.querySelectorAll('[data-signature-variables]').forEach(container => {
        container.replaceChildren(document.createTextNode(t('可用变量：')));
        variables.forEach(name => {
          if (!definitions[name]) return;
          const code = document.createElement('code');
          code.textContent = `{${name}}`;
          container.append(code, document.createTextNode(` ${definitions[name][0]} `));
        });
      });
    },

    _signaturePreviewExample(tpl) {
      const definitions = this._signatureVariables();
      // group_name 是服务端兼容别名，不再作为新变量展示。
      definitions.group_name = definitions.team_name;
      return String(tpl || '').trim().replace(/\{([a-z_]+)\}/g, (match, name) => definitions[name]?.[1] ?? match);
    },

    _signaturePreviewText(enabled, template) {
      if (!enabled) return t('签名已关闭');
      if (!String(template || '').trim()) return t('模板为空');
      return `${t('预览：')}${this._signaturePreviewExample(template)}`;
    },

    _updateSignaturePreview() {
      const preview = document.getElementById('signaturePreview');
      if (preview) preview.textContent = this._signaturePreviewText(
        document.getElementById('apiSignatureToggle')?.checked === true,
        document.getElementById('apiSignatureTemplate')?.value
      );
    },

    async saveSignatureSettings() {
      if (!this._signatureFormReady) return;
      const toggle = document.getElementById('apiSignatureToggle');
      const template = document.getElementById('apiSignatureTemplate');
      const status = document.getElementById('signatureSaveStatus');
      const enabled = toggle.checked === true;
      const signatureTemplate = template.value.trim();
      const saveRevision = this._signatureEditRevision || 0;
      if (this._signatureSaveTimer) {
        clearTimeout(this._signatureSaveTimer);
        this._signatureSaveTimer = null;
      }
      status.style.color = 'var(--lg-red-ink)';
      if (signatureTemplate.length > 2000) {
        this._signatureSavePending = false;
        status.textContent = t('签名模板不能超过 2000 个字符');
        return;
      }
      if (this._signatureSaving) {
        this._signatureSavePending = true;
        status.textContent = t('保存中...');
        status.style.color = 'var(--lg-fg-secondary)';
        return;
      }
      this._signatureSaving = true;
      this._signatureSavePending = false;
      status.textContent = t('保存中...');
      status.style.color = 'var(--lg-fg-secondary)';
      try {
        const res = await fetch('/api/user/signature', {
          method: 'PUT',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ enabled, template: signatureTemplate })
        });
        const data = await res.json();
        if (!res.ok || data.success === false || data.error || typeof data.enabled !== 'boolean' || typeof data.template !== 'string') {
          throw new Error(data.error || t('保存失败'));
        }
        if (saveRevision === this._signatureEditRevision) {
          toggle.checked = data.enabled;
          template.value = data.template;
          this.signatureConfig = { enabled: data.enabled, template: data.template, defaults: this._signatureDefaults };
          this._signatureLastSaved = { enabled: data.enabled, template: data.template };
          status.textContent = t('自动保存成功');
          status.style.color = 'var(--lg-green-ink)';
        }
      } catch (error) {
        if (saveRevision === this._signatureEditRevision) {
          status.textContent = error.message || t('保存失败，请稍后重试');
          status.style.color = 'var(--lg-red-ink)';
        }
      } finally {
        this._signatureSaving = false;
        if (this._signatureEditRevision !== saveRevision || this._signatureSavePending) {
          this._signatureSavePending = false;
          clearTimeout(this._signatureSaveTimer);
          this._signatureSaveTimer = setTimeout(() => this.saveSignatureSettings(), 300);
        }
      }
    },

    resetSignatureTemplate() {
      if (!this._signatureFormReady) return;
      const template = document.getElementById('apiSignatureTemplate');
      if (template) template.value = this._signatureDefaults?.template || '';
      this._signatureEditRevision = (this._signatureEditRevision || 0) + 1;
      this._updateSignaturePreview();
      clearTimeout(this._signatureSaveTimer);
      this._signatureSaveTimer = setTimeout(() => this.saveSignatureSettings(), 0);
    },

    async uploadAvatar(e) {
      const file = e.target.files?.[0];
      if (!file) return;

      const statusEl = document.getElementById('avatarUploadStatus');
      setHTML(statusEl, inlineLoadingHtml(t('上传中...'), 'sm'));
      statusEl.style.color = 'var(--lg-fg-secondary)';

      const formData = new FormData();
      formData.append('image', file);

      try {
        const res = await fetch('/api/user/avatar', {
          method: 'POST',
          body: formData,
        });
        const data = await res.json();

        if (data.success && data.url) {
          document.getElementById('settingsAvatar').value = data.url;
          document.getElementById('settingsAvatarPreview').src = data.url;
          this.user.avatar = data.url;
          this.updateUserInfo();
          statusEl.textContent = t('上传成功');
          statusEl.style.color = 'var(--lg-green-ink)';
        } else {
          statusEl.textContent = data.error || t('上传失败');
          statusEl.style.color = 'var(--lg-red-ink)';
        }
      } catch (err) {
        statusEl.textContent = t('上传失败，请稍后重试');
        statusEl.style.color = 'var(--lg-red-ink)';
      } finally {
        e.target.value = '';
        setTimeout(() => { statusEl.textContent = ''; }, 3000);
      }
    },

    async changePassword() {
      const currentPassword = document.getElementById('currentPassword').value;
      const newPassword = document.getElementById('newPassword').value;
      const confirmPassword = document.getElementById('confirmNewPassword').value;
      const statusEl = document.getElementById('changePasswordStatus');

      if (!newPassword || !confirmPassword) {
        statusEl.textContent = t('请填写新密码并确认');
        statusEl.style.color = 'var(--lg-red-ink)';
        return;
      }
      if (newPassword.length < 6) {
        statusEl.textContent = t('新密码长度至少6位');
        statusEl.style.color = 'var(--lg-red-ink)';
        return;
      }
      if (newPassword !== confirmPassword) {
        statusEl.textContent = t('两次输入的新密码不一致');
        statusEl.style.color = 'var(--lg-red-ink)';
        return;
      }

      try {
        const res = await fetch('/auth/change-password', {
          method: 'POST',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          credentials: 'same-origin',
          body: JSON.stringify({ oldPassword: currentPassword || undefined, newPassword })
        });
        const data = await res.json();
        if (res.ok) {
          statusEl.textContent = data.message || t('密码修改成功');
          statusEl.style.color = 'var(--lg-green-ink)';
          document.getElementById('currentPassword').value = '';
          document.getElementById('newPassword').value = '';
          document.getElementById('confirmNewPassword').value = '';
        } else {
          statusEl.textContent = data.error || t('修改密码失败');
          statusEl.style.color = 'var(--lg-red-ink)';
        }
      } catch (err) {
        statusEl.textContent = t('修改密码失败，请稍后重试');
        statusEl.style.color = 'var(--lg-red-ink)';
      }
    }
  });

  document.addEventListener('i18n:ready', () => {
    const app = window.app || window.CrewShell?.controller;
    app?._updateHookNotifyDigestCopy?.();
  });

  window.SettingsShellController?.setConfig('personal', {
    aliases: settingsAliases,
    onCategoryExtra(category, host) {
      if (category === 'desktop' && typeof host.loadDesktopSettingsEmbed === 'function') host.loadDesktopSettingsEmbed();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
