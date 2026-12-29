// public/js/admin/core.js — 26 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    // Settings shell 纯委托放核心包，避免导航切换触发 settings 整页懒加载
    showAdminSettingsOverview(options = {}) {
      return window.SettingsShellController?.showOverview('team', this, options);
    },

    closeAdminSettingsDetail(options = {}) {
      return window.SettingsShellController?.closeDetail('team', this, options);
    },

    isAdminSettingsDetailOpen() {
      return !!window.SettingsShellController?.isDetailOpen('team');
    },

    showAdminSettingsCategory(category, options = {}) {
      return window.SettingsShellController?.showCategory('team', this, category, options);
    },

    _paginate(list, page, pageSize) {
      const items = Array.isArray(list) ? list : [];
      const size = Math.max(1, pageSize || 50);
      const total = items.length;
      const totalPages = Math.max(1, Math.ceil(total / size));
      const safePage = Math.min(Math.max(0, page || 0), totalPages - 1);
      const start = safePage * size;
      return {
        page: safePage,
        totalPages,
        total,
        items: items.slice(start, start + size),
        start,
        end: Math.min(start + size, total)
      };
    },

    _searchQ(inputId) {
      return (document.getElementById(inputId)?.value || '').trim().toLowerCase();
    },

    _matchSearch(q, ...fields) {
      if (!q) return true;
      return fields.some(f => f != null && String(f).toLowerCase().includes(q));
    },

    _debounceSearch(timerKey, fn, delay = 250) {
      clearTimeout(this[timerKey]);
      this[timerKey] = setTimeout(fn, delay);
    },

    _normalizeListResponse(data) {
      if (Array.isArray(data)) {
        return { items: data, total: data.length, serverPaged: false, stats: null, providers: null };
      }
      return {
        items: data.items || data.logs || [],
        total: data.total ?? (data.items || []).length,
        serverPaged: true,
        page: data.page,
        limit: data.limit,
        stats: data.stats || null,
        providers: data.providers || null
      };
    },

    async init() {
      const editionRequest = window.CrewRouterEditionBadge?.load?.();
      const userRequest = this.loadUserInfo();
      this._statsRefreshIntervalSec = 10;
      this._prefetchStatsRefreshInterval().catch(() => {});
      this.restoreSidebarCollapse();
      this.bindEvents();
      this._bindHashRouting();
      await userRequest;
      if (!this.user) return;
      try {
        const instance = await editionRequest || null;
        this._instance = instance;
        if (instance?.capabilities) {
          document.querySelectorAll('[data-capability]').forEach((el) => {
            if (instance.capabilities[el.dataset.capability] === false) el.style.display = 'none';
          });
          if ((instance.capabilities.multiUser === false && (location.hash.startsWith('#adminUsers') || location.hash.startsWith('#adminTeams') || location.hash === '#adminUserGroups')) || (instance.capabilities.teamAuditLogs === false && location.hash === '#adminAuditLogs')) location.hash = '#adminStats';
        }
      } catch (_) { /* backend remains authoritative */ }
      if (this._policyOnly) {
        document.querySelectorAll('.nav-item[data-page]').forEach(el => {
          if (el.dataset.page !== 'adminPolicies') el.style.display = 'none';
        });
      }
      if (this._unifiedProviders) {
        document.documentElement.classList.add('unified-provider-manager');
        document.querySelectorAll('#providerScopeFilter, #adminProvidersStickyScope').forEach(el => { el.value = ''; el.hidden = true; });
      }
      if (this._unifiedProviders && new URLSearchParams(location.search).get('providerManager') === '1') document.documentElement.classList.add('embedded-provider-manager');
      this.initInvitePanel();
      document.addEventListener('i18n:ready', () => {
        this.renderSidebarCollapse(document.querySelector('.app-container')?.classList.contains('sidebar-collapsed'));
      });
      // 从 URL hash 恢复页面（刷新后保持原位置）
      const restored = this._parseAdminHash(location.hash);
      const teamPages = new Set(['adminTeams', 'adminUserGroups', 'adminAuditLogs']);
      const blockedByEdition = (teamPages.has(restored.page) && this._instance?.capabilities?.teamAdmin === false)
        || (restored.page === 'adminPolicies' && this._instance?.capabilities?.teamPolicies === false);
      const safePage = blockedByEdition
        ? (this._unifiedProviders ? 'adminProviders' : 'adminStats') : restored.page;
      if (safePage !== restored.page) this._writeAdminHash(safePage, { replaceHash: true });
      const startPage = this._policyOnly
        ? 'adminPolicies'
        : (new URLSearchParams(location.search).get('adminSettings')
          ? 'adminSettings'
          : (safePage || (this._unifiedProviders ? 'adminProviders' : 'adminStats')));
      await this.navigateTo(startPage, {
        skipHash: true,
        teamId: restored.teamId || null
      });
      // 若无 hash，写入默认 hash，便于复制链接
      if (!restored.page) {
        this._writeAdminHash(startPage, { replaceHash: true });
      }
      // 后台静默检查更新（不打扰；有更新时顶栏提示）
      this.checkUpdateBanner().catch(() => {});
    },

    async initInvitePanel() {
      const section = document.getElementById('passportInvitesSection');
      if (section) section.style.display = 'none';
      try {
        const instance = this._instance || await window.CrewRouterEditionBadge?.load?.();
        this._instance = instance;
        if (section) section.style.display = instance?.capabilities?.teamAdmin === true ? '' : 'none';
      } catch (_) {
        if (section) section.style.display = 'none';
      }
    },

    _adminPageIds() {
      return new Set([
        'adminStats', 'adminUsers', 'adminPolicies', 'adminModels', 'adminProviders',
        'adminSettings', 'adminTeams', 'adminUserGroups',
        'adminGateway',
        'adminErrorLogs',
        'adminAuditLogs'
      ]);
    },

    _parseAdminHash(hash) {
      const raw = String(hash || '').replace(/^#/, '').trim();
      if (!raw) return { page: null, teamId: null };
      const [pagePart, extra] = raw.split('/');
      let page = pagePart || null;
      if (page === 'adminDashboard') page = this._unifiedProviders ? 'adminProviders' : 'adminStats';
      if (page && !this._adminPageIds().has(page)) page = null;
      const teamId = (page === 'adminTeams' && extra && /^\d+$/.test(extra))
        ? parseInt(extra, 10)
        : null;
      return { page, teamId };
    },

    _buildAdminHash(page, options = {}) {
      if (page === 'adminTeams' && options.teamId != null) {
        return `#adminTeams/${options.teamId}`;
      }
      return `#${page}`;
    },

    _writeAdminHash(page, options = {}) {
      if (window.CrewShell && (window.CrewShell.isRoutingSuppressed || (window.CrewShell.controller && window.CrewShell.controller !== this))) return;
      const next = this._buildAdminHash(page, options);
      if (location.hash === next) return;
      // 统一 replace，避免侧边栏切换堆出大量历史记录
      history.replaceState(null, '', `${location.pathname}${location.search}${next}`);
    },

    _bindHashRouting() {
      if (this._hashRouteBound) return;
      this._hashRouteBound = true;
      const isMobileViewport = () => {
        const width = window.innerWidth || document.documentElement?.clientWidth || 0;
        const media = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 640px)').matches : false;
        return width <= 640 || (window.innerWidth === 0 && media);
      };
      let lastMobileViewport = isMobileViewport();
      window.addEventListener('resize', () => {
        const mobileViewport = isMobileViewport();
        if (mobileViewport === lastMobileViewport) return;
        lastMobileViewport = mobileViewport;
        if (!window.CrewShell || window.CrewShell.controller === this) this._syncAdminStatsViewport?.();
      });
      window.addEventListener('hashchange', () => {
        if (this._ignoreHashChange) return;
        if (window.CrewShell && (window.CrewShell.controller !== this || window.CrewShell.isRoutingSuppressed)) return;
        const restored = this._parseAdminHash(location.hash);
        const page = restored.page || 'adminStats';
        this.navigateTo(page, {
          skipHash: true,
          teamId: restored.teamId || null
        });
      });
    },

    async loadUserInfo() {
      try {
        const response = await (window.CrewRouterConsoleBoot?.user() || fetch('/auth/me', { credentials: 'same-origin' }));
        if (response.ok) {
          this.user = await response.json();
          if (this.user.needsPasswordSetup) {
            window.location.replace('/set-password');
            return;
          }
          const instance = await window.CrewRouterEditionBadge?.load?.();
          this._instance = instance;
          this._unifiedProviders = instance?.edition === 'personal' || instance?.runtime === 'desktop-local';
          if (!this.user.isAdmin && !this._unifiedProviders) {
            let policyRole = null;
            try {
              const roleResponse = await fetch('/api/user/policy-role', { credentials: 'same-origin' });
              policyRole = roleResponse.ok ? await roleResponse.json() : null;
            } catch (_) { /* ignore */ }
            if (!policyRole?.canManagePolicies) {
              window.location.href = '/console';
              return;
            }
            this._policyOnly = true;
            this._policyReadOnly = policyRole.readOnly === true;
          }
          this.updateUserInfo();
        } else {
          window.location.href = '/';
        }
      } catch (_) {
        window.location.href = '/';
      }
    },

    updateUserInfo() {
      const usernameEl = document.getElementById('username');
      if (usernameEl) usernameEl.textContent = this.user.username;
      window.CrewRouterConsoleBoot?.updateAvatar(this.user);
      window.syncMobileSidebarUserInfo?.();
    },

    async logout() {
      try {
        await fetch('/auth/logout', { credentials: 'same-origin' });
      } catch (e) {}
      window.location.href = '/';
    },

    toggleSidebarCollapse() {
      const container = document.querySelector('.app-container');
      if (!container) return;
      const collapsed = container.classList.toggle('sidebar-collapsed');
      try { localStorage.setItem('crSidebarCollapsed', collapsed ? '1' : '0'); } catch (_) {}
      this.renderSidebarCollapse(collapsed);
    },

    restoreSidebarCollapse() {
      let collapsed = false;
      try { collapsed = localStorage.getItem('crSidebarCollapsed') === '1'; } catch (_) {}
      document.querySelector('.app-container')?.classList.toggle('sidebar-collapsed', collapsed);
      this.renderSidebarCollapse(collapsed);
    },

    renderSidebarCollapse(collapsed) {
      const button = document.getElementById('sidebarCollapseBtn');
      if (!button) return;
      const label = collapsed ? t('展开侧边栏') : t('收起侧边栏');
      button.title = label;
      button.setAttribute('aria-label', label);
      button.querySelector('[data-sidebar-icon="contract"]')?.toggleAttribute('hidden', collapsed);
      button.querySelector('[data-sidebar-icon="expand"]')?.toggleAttribute('hidden', !collapsed);
    },

    bindEvents() {
      // 导航点击
      const navItems = document.querySelectorAll('.nav-item[data-page]');
      navItems.forEach(item => {
        item.addEventListener('click', () => {
          const page = item.dataset.page;
          this.navigateTo(page);
        });
      });

      document.querySelectorAll('[data-admin-settings-category]').forEach(item => {
        item.addEventListener('click', () => this.showAdminSettingsCategory(item.dataset.adminSettingsCategory));
        item.addEventListener('keydown', event => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = [...item.closest('.settings-sidebar').querySelectorAll('[data-admin-settings-category]:not([hidden])')];
          const index = items.indexOf(item);
          if (index < 0) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 0
            : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        });
      });
      document.getElementById('adminSettingsBackButton')?.addEventListener('click', () => this.closeAdminSettingsDetail());
      document.getElementById('databaseStatsRefreshBtn')?.addEventListener('click', () => {
        this._databaseStatsLoaded = true;
        this.loadDatabaseStats();
      });

      // 登出与侧栏收起
      document.addEventListener('click', (event) => {
        if (!event.target?.closest?.('#sidebarCollapseBtn')) return;
        if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
        this.toggleSidebarCollapse();
      });
      document.addEventListener('click', (event) => {
        const logout = event.target.closest?.('[data-user-logout]');
        if (!logout) return;
        if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
        logout.closest('blora-dropdown')?.close?.();
        this.logout();
      });

      // 添加模型按钮
      const addModelBtn = document.getElementById('addModelBtn');
      if (addModelBtn) {
        addModelBtn.addEventListener('click', () => this.showAddModelModal());
      }

      // 模型管理：事件委托（避免模型名/ID 含引号时 inline onclick 语法错误）
      this._bindAdminModelsListDelegation?.();

      // 全局点击关闭下拉菜单
      document.addEventListener('click', () => {
        document.querySelectorAll('.admin-action-dropdown.open').forEach(el => el.classList.remove('open'));
      });

      // 保存用户按钮
      const saveUserBtn = document.getElementById('saveUserBtn');
      if (saveUserBtn) {
        saveUserBtn.addEventListener('click', () => this.saveUser());
      }

      // 云端 Worker 操作按钮
      const provisionCloudAgentBtn = document.getElementById('editUserCloudAgentProvision');
      if (provisionCloudAgentBtn) {
        provisionCloudAgentBtn.addEventListener('click', () => this.provisionCloudAgent());
      }
      const teardownCloudAgentBtn = document.getElementById('editUserCloudAgentTeardown');
      if (teardownCloudAgentBtn) {
        teardownCloudAgentBtn.addEventListener('click', () => this.teardownCloudAgent());
      }

      // 保存模型按钮
      const saveModelBtn = document.getElementById('saveModelBtn');
      if (saveModelBtn) {
        saveModelBtn.addEventListener('click', () => this.saveModel());
      }

      // 添加供应商按钮 - 向导式
      const addProviderBtn = document.getElementById('addProviderBtn');
      if (addProviderBtn) {
        addProviderBtn.addEventListener('click', () => this.showAddProviderWizard());
      }

      // 查询供应商信息按钮
      const lookupProviderBtn = document.getElementById('lookupProviderBtn');
      if (lookupProviderBtn) {
        lookupProviderBtn.addEventListener('click', () => this.lookupProviderInfo());
      }

      // 保存供应商按钮
      const saveProviderBtn = document.getElementById('saveProviderBtn');
      if (saveProviderBtn) {
        saveProviderBtn.addEventListener('click', () => this.saveProvider());
      }


      const providerCodexConfigFile = document.getElementById('providerCodexConfigFile');
      if (providerCodexConfigFile) providerCodexConfigFile.addEventListener('change', (event) => this.handleProviderCodexConfigFileUpload(event));
      const bindCodexQuotaBtn = document.getElementById('bindCodexQuotaBtn');
      if (bindCodexQuotaBtn) bindCodexQuotaBtn.addEventListener('click', () => this.bindCodexQuotaToProvider());

      // 导入 OpenCode 配置按钮
      const importOpenCodeBtn = document.getElementById('importOpenCodeBtn');
      if (importOpenCodeBtn) {
        importOpenCodeBtn.addEventListener('click', () => this.showImportOpenCodeModal());
      }

      // 确认导入按钮
      const confirmImportBtn = document.getElementById('confirmImportOpenCodeBtn');
      if (confirmImportBtn) {
        confirmImportBtn.addEventListener('click', () => this.importOpenCodeConfig());
      }

      // 文件上传监听
      const configFile = document.getElementById('openCodeConfigFile');
      if (configFile) {
        configFile.addEventListener('change', (e) => this.handleConfigFileUpload(e));
      }

      // 配置文本框输入预览
      const configText = document.getElementById('openCodeConfigText');
      if (configText) {
        configText.addEventListener('input', (e) => {
          const content = e.target.value.trim();
          if (content) {
            this.previewConfig(content);
          } else {
            document.getElementById('importPreview').style.display = 'none';
          }
        });
      }

      // 数据保留配置与手动任务
      const retentionForm = document.getElementById('retentionConfigForm');
      if (retentionForm) retentionForm.addEventListener('submit', (e) => this.saveRetentionConfig(e));
      this.bindRetentionThresholdControls?.();
      document.getElementById('retentionRunCompressPreviewBtn')?.addEventListener('click', () => this.runRetentionTask('compress', true));
      document.getElementById('retentionRunPurgePreviewBtn')?.addEventListener('click', () => this.runRetentionTask('purge', true));
      document.getElementById('retentionRunCompressBtn')?.addEventListener('click', () => this.runRetentionTask('compress', false));
      document.getElementById('retentionRunPurgeBtn')?.addEventListener('click', () => this.runRetentionTask('purge', false));

      // 管理员设置表单：按分组独立保存，保留旧版无 scope 表单的兼容路径
      const adminSettingsForms = document.querySelectorAll('form[data-settings-scope]');
      if (adminSettingsForms.length) {
        adminSettingsForms.forEach(form => form.addEventListener('submit', (e) => this.saveAdminSettings(e)));
      } else {
        const adminSettingsForm = document.getElementById('adminSettingsForm');
        if (adminSettingsForm) adminSettingsForm.addEventListener('submit', (e) => this.saveAdminSettings(e));
      }

      // 系统单代理设置表单
      const systemProxyForm = document.getElementById('systemProxyForm');
      if (systemProxyForm) {
        systemProxyForm.addEventListener('submit', (e) => this.saveSystemProxy(e));
      }

      // 全局代理池设置表单
      const globalProxyPoolForm = document.getElementById('globalProxyPoolForm');
      if (globalProxyPoolForm) {
        globalProxyPoolForm.addEventListener('submit', (e) => this.saveGlobalProxyPool(e));
      }

      // 模型列表添加
      const modelListInput = document.getElementById('modelListInput');
      const modelListAddBtn = document.getElementById('modelListAddBtn');
      if (modelListInput && modelListAddBtn) {
        const addModelTag = () => {
          const val = modelListInput.value.trim();
          if (!val) return;
          if (val === 'fusion') {
            alert(t('fusion 是固定模型，无需添加'));
            return;
          }
          if (!this._modelList) this._modelList = [];
          if (this._modelList.includes(val)) {
            alert(t('该模型 ID 已存在'));
            return;
          }
          this._modelList.push(val);
          this.renderModelList();
          modelListInput.value = '';
        };
        modelListAddBtn.addEventListener('click', addModelTag);
        modelListInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            addModelTag();
          }
        });
      }

      // 全局订阅地址输入时自动检测
      const globalSubUrlInput = document.getElementById('globalProxySubUrl');
      if (globalSubUrlInput) {
        let timer = null;
        globalSubUrlInput.addEventListener('input', () => {
          clearTimeout(timer);
          timer = setTimeout(() => this.checkGlobalProxyPoolStatus(), 800);
        });
      }

      // 计费模式切换：显示/隐藏每次请求价格
      document.querySelectorAll('input[name="billingMode"]').forEach(radio => {
        radio.addEventListener('change', () => {
          document.getElementById('ratePriceGroup').style.display = radio.value === 'rate' && radio.checked ? '' : 'none';
        });
      });

      // 模态框关闭按钮（供应商编辑器使用独立的未保存保护）
      const modalCloseButtons = document.querySelectorAll('.modal-close');
      modalCloseButtons.forEach(btn => {
        if (btn.closest('#addProviderModal')) return;
        btn.addEventListener('click', () => {
          if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
          this.closeModals();
        });
      });
      this._bindProviderEditorEvents?.();

      // 官方 blora-dialog 自带遮罩、Escape、焦点陷阱和焦点回收。

      // 可退款复选框切换手续费率显示
      const codeRefundable = document.getElementById('codeRefundable');
      if (codeRefundable) {
        codeRefundable.addEventListener('change', () => {
          document.getElementById('codeFeeRateGroup').style.display = codeRefundable.checked ? 'block' : 'none';
        });
      }
      const editCodeRefundable = document.getElementById('editCodeRefundable');
      if (editCodeRefundable) {
        editCodeRefundable.addEventListener('change', () => {
          document.getElementById('editCodeFeeRateGroup').style.display = editCodeRefundable.checked ? 'block' : 'none';
        });
      }
      const batchSetRefundable = document.getElementById('batchSetRefundable');
      if (batchSetRefundable) {
        batchSetRefundable.addEventListener('change', () => {
          document.getElementById('batchSetFeeRateGroup').style.display = batchSetRefundable.checked ? 'block' : 'none';
        });
      }
    },

    showModal(id) {
      const modal = document.getElementById(id);
      if (!modal) return;
      if (typeof modal.show === 'function') modal.show();
      else modal.setAttribute('open', '');
    },

    closeModals() {
      document.querySelectorAll('blora-dialog').forEach(modal => {
        if (modal.id === 'addProviderModal' && this._providerEditorDirty && !this._allowProviderClose && !this._providerEditorSaving) return;
        if (typeof modal.close === 'function') modal.close('api');
        else modal.removeAttribute('open');
      });
    },

    _formatBigNumber(num) {
      if (!num && num !== 0) return '-';
      const compact = (value, unit, digits) => {
        const text = Number((value / unit).toFixed(digits)).toString();
        return `${text}${unit === 1000000000 ? 'B' : unit === 1000000 ? 'M' : 'K'}`;
      };
      if (num >= 1000000000) return compact(num, 1000000000, 2);
      if (num >= 1000000) return compact(num, 1000000, 2);
      if (num >= 1000) return compact(num, 1000, 1);
      return Number(num).toLocaleString();
    },

    async navigateTo(page, options = {}) {
      if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
      if (this._policyOnly && page !== 'adminPolicies') page = 'adminPolicies';
      if (this._unifiedProviders && ['adminStats', 'adminUsers', 'adminPolicies', 'adminTeams', 'adminUserGroups', 'adminAuditLogs'].includes(page)) page = 'adminProviders';
      if (document.documentElement.classList.contains('embedded-provider-manager') && !['adminProviders', 'adminModels'].includes(page)) page = 'adminProviders';
      if (page === 'adminUserGroups') page = 'adminTeams';
      if (page !== 'adminPolicies') this.policyApp?.onHide?.();
      // 兼容旧「仪表盘」入口，统一到统计信息
      if (page === 'adminDashboard') page = this._unifiedProviders ? 'adminProviders' : 'adminStats';

      // 更新导航状态
      document.querySelectorAll(`.nav-item.active:not([data-page="${page}"])`).forEach(item => item.classList.remove('active'));
      document.querySelector(`.nav-item[data-page="${page}"]`)?.classList.add('active');

      const target = document.getElementById(`${page}Page`);
      document.querySelectorAll('.page.active').forEach(p => { if (p !== target) p.classList.remove('active'); });
      target?.classList.add('active');

      // 更新页面标题
      const pageTitleText = window.CrewNav ? CrewNav.titleFor(page, this) : page;
      const pageTitleEl = document.getElementById('pageTitle');
      if (pageTitleEl) pageTitleEl.textContent = pageTitleText;
      // 同步移动端顶部标题
      const mobileTitle = document.getElementById('mobilePageTitle');
      if (mobileTitle) mobileTitle.textContent = pageTitleText;
      // 关闭移动端侧边栏
      document.querySelector('.sidebar')?.classList.remove('open');
      document.querySelector('.sidebar-overlay')?.classList.remove('active');

      this.currentPage = page;
      if (page !== 'adminSettings') {
        this.showAdminSettingsOverview?.({ preserveCategory: true, skipHistory: true });
        const params = new URLSearchParams(location.search);
        if (params.has('adminSettings')) {
          params.delete('adminSettings');
          const query = params.toString();
          history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
        }
      }

      // 离开对应页时隐藏悬浮顶栏
      if (page !== 'adminModels') this._syncAdminModelsStickyVisibility?.(false);
      if (page !== 'adminProviders') this._syncAdminProvidersStickyVisibility?.(false);
      if (page !== 'adminTeams') {
        this._syncAdminTeamsStickyVisibility?.(false);
        this._syncAdminTeamModelsStickyVisibility?.(false);
      }

      // 回到 Team 管理时：若详情仍打开，带上 teamId 以便重新拉取模型权限
      // （供应商同步启用/禁用后，内存中的 _teamModelsFlat 会过期）
      if (page === 'adminTeams' && options.teamId == null && this.currentTeamId != null) {
        const panel = document.getElementById('teamDetailPanel');
        if (panel && panel.style.display !== 'none') {
          options = { ...options, teamId: this.currentTeamId };
        }
      }

      // 写入 hash，刷新后可恢复；Team 详情附带 teamId
      if (!options.skipHash) {
        const hashOpts = {
          teamId: options.teamId != null
            ? options.teamId
            : (page === 'adminTeams' ? this.currentTeamId : null)
        };
        if (page !== 'adminTeams') hashOpts.teamId = null;
        this._ignoreHashChange = true;
        this._writeAdminHash(page, hashOpts);
        queueMicrotask(() => { this._ignoreHashChange = false; });
      }

      window.CrewRouterConsoleBoot?.ready();
      if (!(window.CrewShell && window.CrewShell.controller === this && window.CrewShell._suppressHashHandling)) {
        window.dispatchEvent(new Event('crewrouter:page'));
      }
      await this.loadPage(page, options);
    },

    _getStatsRefreshIntervalMs() {
      const sec = parseInt(this._statsRefreshIntervalSec, 10);
      const clamped = Number.isFinite(sec) ? Math.min(300, Math.max(3, sec)) : 10;
      return clamped * 1000;
    },

    async _prefetchStatsRefreshInterval() {
      try {
        const response = await fetch('/api/admin/settings');
        if (!response.ok) return;
        const settings = await response.json();
        let refreshSec = parseInt(settings['stats_refresh_interval_sec'], 10);
        if (!Number.isFinite(refreshSec)) refreshSec = 10;
        refreshSec = Math.min(300, Math.max(3, refreshSec));
        this._statsRefreshIntervalSec = refreshSec;
        // 若已在统计页，按最新间隔重启轮询
        if (this.currentPage === 'adminStats') {
          this._startStatsRefreshTimer();
        }
      } catch (e) {
        // 保持构造时的默认值
      }
    },

    _startStatsRefreshTimer() {
      if (this._statsRefreshTimer) {
        clearInterval(this._statsRefreshTimer);
        this._statsRefreshTimer = null;
      }
      if (this.currentPage !== 'adminStats') return;
      const ms = this._getStatsRefreshIntervalMs();
      const timerPage = this.currentPage;
      this._statsRefreshTimer = setInterval(() => {
        if (this.currentPage !== timerPage) {
          clearInterval(this._statsRefreshTimer);
          this._statsRefreshTimer = null;
          return;
        }
        if (document.hidden) return;
        if (this._statsRefreshInFlight) return;
        this._statsRefreshInFlight = true;
        Promise.resolve(this.loadStats()).finally(() => { this._statsRefreshInFlight = false; });
      }, ms);
    },

    async loadPage(page, options = {}) {
      if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
      // 已迁移到共享 feature 的页面统一交由 CrewFeatures 挂载与驱动
      if (window.CrewFeatures && await CrewFeatures.mountForPage(page, this, `${page}Page`, { hostTag: 'admin' })) {
        return;
      }
      // 清除自动刷新定时器
      if (this._statsRefreshTimer) {
        clearInterval(this._statsRefreshTimer);
        this._statsRefreshTimer = null;
      }
      this._statsLoadSeq = (this._statsLoadSeq || 0) + 1;

      switch (page) {
        case 'adminStats':
          await this.loadStats();
          // 启动自动刷新（间隔来自系统设置，默认 10s）
          this._startStatsRefreshTimer();
          break;
        case 'adminUsers':
          this.userPage = 0;
          await this.loadUsers();
          break;
        case 'adminPolicies':
          if (!this.policyApp) this.policyApp = new AdminPoliciesApp(this);
          await this.policyApp.mount(document.getElementById('adminPoliciesPage'));
          break;
        case 'adminModels':
          await this.loadModels({ resetPage: true, clearSelection: true });
          this._initAdminModelsStickyBar();
          break;
        case 'adminProviders':
          this.providerPage = 0;
          this.globalProviderPage = 0;
          this.userProviderPage = 0;
          await this.loadProviders({ resetPage: true });
          this._initAdminProvidersStickyBar();
          break;
        case 'adminSettings':
          await this.loadSettings();
          break;
        case 'adminTeams':
          await this.loadTeams();
          if (options.teamId) {
            await this.showTeamDetail(options.teamId);
          } else if (this._teamModelsStale && this.currentTeamId) {
            // 模型目录已变但详情仍挂着旧 DOM：强制重开详情刷新
            const panel = document.getElementById('teamDetailPanel');
            if (panel && panel.style.display !== 'none') {
              await this.showTeamDetail(this.currentTeamId);
            } else {
              this._initAdminTeamsStickyBar();
              this._syncAdminTeamModelsStickyVisibility?.(false);
            }
          } else {
            this._initAdminTeamsStickyBar();
            this._syncAdminTeamModelsStickyVisibility?.(false);
          }
          break;
        case 'adminGateway':
          await this.loadGatewayConsole();
          break;
        case 'adminErrorLogs':
          await this.loadErrorLogs(1);
          break;
        case 'adminAuditLogs':
          await this.loadAdminAuditLogs(1);
          break;
        case 'adminPrompts':
          await this.loadAdminCustomPrompts(1);
          break;
      }
    },

    // 供应商管理
    showToast(message, type = 'info') {
      if (window.CrewRouterLiquid && typeof CrewRouterLiquid.toast === 'function') {
        CrewRouterLiquid.toast(message, type);
        return;
      }
      const run = () => window.CrewRouterLiquid?.toast?.(message, type);
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', run, { once: true });
      } else {
        setTimeout(run, 0);
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
