// public/js/app/core.js — 25 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    // Settings shell 纯委托与通用格式化助手放在核心包，避免导航或模型库渲染触发整页懒加载
    showSettingsOverview(options = {}) {
      return window.SettingsShellController?.showOverview('personal', this, options);
    },

    closeSettingsDetail(options = {}) {
      return window.SettingsShellController?.closeDetail('personal', this, options);
    },

    isSettingsDetailOpen() {
      return !!window.SettingsShellController?.isDetailOpen('personal');
    },

    showSettingsCategory(category, options = {}) {
      return window.SettingsShellController?.showCategory('personal', this, category, options);
    },

    _jsString(value) {
      return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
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

    _consolePageIds() {
      return new Set([
        'home', 'modelLibrary', 'shortcuts', 'myUpstream', 'apiKeys', 'stats', 'projectWork',
        'leaderboard', 'balance', 'suites', 'settings', 'auditLogs', 'prompts', 'sessions', 'bloraAgent',
        'bloraGroups', 'policyCenter'
      ]);
    },

    _parseConsoleHash(hash) {
      const raw = String(hash || '').replace(/^#/, '').trim();
      if (!raw) return { page: null, upstreamTab: null, agentMode: null, groupExtra: null };

      const slash = raw.indexOf('/');
      const pagePart = slash >= 0 ? raw.slice(0, slash) : raw;
      const extra = slash >= 0 ? raw.slice(slash + 1) : null;
      let page = pagePart || null;
      let upstreamTab = null;
      let agentMode = null;
      let groupExtra = null;

      // 旧入口兼容
      if (page === 'dashboard') page = 'modelLibrary';
      if (page === 'myProviders') {
        page = 'myUpstream';
        upstreamTab = 'providers';
      } else if (page === 'myTeamModels') {
        page = 'myUpstream';
        upstreamTab = 'models';
      }

      if (page && !this._consolePageIds().has(page)) page = null;

      if (page === 'myUpstream' && extra) {
        if (extra === 'models' || extra === 'providers') upstreamTab = extra;
      }
      if (page === 'bloraAgent') {
        agentMode = extra === 'imagine' || extra === 'manage' || extra === 'chat' ? extra : 'chat';
      }
      if (page === 'bloraGroups') {
        groupExtra = extra ? String(extra).slice(0, 300) : null;
      }

      return { page, upstreamTab, agentMode, groupExtra };
    },

    _buildConsoleHash(page, options = {}) {
      if (page === 'myUpstream') {
        const tab = options.upstreamTab === 'models' ? 'models' : 'providers';
        return `#myUpstream/${tab}`;
      }
      if (page === 'bloraAgent') {
        const mode = options.agentMode === 'imagine' || options.agentMode === 'manage' || options.agentMode === 'chat'
          ? options.agentMode
          : 'chat';
        return `#bloraAgent/${mode}`;
      }
      if (page === 'bloraGroups') {
        const extra = options.groupExtra != null ? String(options.groupExtra).replace(/^\/+/, '') : '';
        return extra ? `#bloraGroups/${extra}` : '#bloraGroups';
      }
      return `#${page}`;
    },

    _writeConsoleHash(page, options = {}) {
      if (window.CrewShell && (window.CrewShell.isRoutingSuppressed || (window.CrewShell.controller && window.CrewShell.controller !== this))) return;
      const next = this._buildConsoleHash(page, options);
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
        if (!window.CrewShell || window.CrewShell.controller === this) this._syncStatsViewport?.();
      });
      window.addEventListener('hashchange', () => {
        if (this._ignoreHashChange) return;
        if (window.CrewShell && (window.CrewShell.controller !== this || window.CrewShell.isRoutingSuppressed)) return;
        const restored = this._parseConsoleHash(location.hash);
        const page = restored.page || 'modelLibrary';
        if (!restored.page) this._writeConsoleHash(page);
        this.navigateTo(page, {
          skipHash: true,
          upstreamTab: restored.upstreamTab,
          agentMode: restored.agentMode,
          groupExtra: restored.groupExtra
        });
      });
    },

    async init() {
      const editionRequest = window.CrewRouterEditionBadge?.load?.();
      const userRequest = this.loadUserInfo();
      this.restoreSidebarCollapse();
      this.bindEvents();
      this._bindHashRouting();
      await userRequest;
      if (!this.user) return;
      this._initModelTestTasks?.();
      try {
        this.instance = await editionRequest || null;
        if (this.instance?.edition !== 'personal') {
          document.querySelectorAll('[data-personal-only]').forEach((el) => { el.style.display = 'none'; });
        }
        if (this.instance?.capabilities) {
          document.querySelectorAll('[data-capability]').forEach((el) => {
            if (this.instance.capabilities[el.dataset.capability] === false) el.style.display = 'none';
          });
        }
      } catch (_) { /* backend remains authoritative */ }
      if (this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local') {
        document.querySelectorAll('[data-page="myUpstream"] [data-i18n="我的上游"]').forEach(el => { el.dataset.i18n = '供应商管理'; el.textContent = t('供应商管理'); });
      }
      document.addEventListener('i18n:ready', () => {
        this.renderSidebarCollapse(document.querySelector('.app-container')?.classList.contains('sidebar-collapsed'));
        this.rerenderApiKeyPermissionPickers?.();
        // 语言切换后结果统计、空态文案需要用新语言重绘（不重新请求列表）
        if (this.currentPage === 'apiKeys') {
          const empty = document.getElementById('apiKeysFilterEmpty');
          if (empty) {
            const strong = empty.querySelector('strong');
            const hint = empty.querySelector('p');
            const button = empty.querySelector('button');
            if (strong) strong.textContent = t('没有匹配的密钥');
            if (hint) hint.textContent = t('试试其他关键词，或清除搜索与标签筛选');
            if (button) button.textContent = t('清除筛选');
          }
          this._applyKeyTagFilter();
        }
      });
      // 从 URL hash 恢复页面（刷新后保持原位置）
      const restored = this._parseConsoleHash(location.hash);
      const teamHashPages = new Set();
      const safePage = restored.page === 'home'
        ? 'modelLibrary'
        : (teamHashPages.has(restored.page) && this.instance?.capabilities?.teamProjects === false ? 'modelLibrary' : restored.page);
      if (safePage !== restored.page) this._writeConsoleHash(safePage);
      const requestedCategory = new URLSearchParams(location.search).get('settings');
      const requestedStartPage = requestedCategory ? 'settings' : (safePage || 'modelLibrary');
      const startPage = requestedStartPage === 'home' ? 'modelLibrary' : requestedStartPage;
      await this.navigateTo(startPage, {
        skipHash: true,
        upstreamTab: restored.upstreamTab,
        agentMode: restored.agentMode,
        groupExtra: restored.groupExtra
      });
      // 若无 hash，写入默认 hash，便于复制链接
      if (!restored.page) {
        this._writeConsoleHash(startPage, {
          upstreamTab: startPage === 'myUpstream' ? (restored.upstreamTab || 'providers') : null
        });
      }
      this.checkAdminStatus();
      await this._maybeShowStatsConsent();
      this._maybeShowPopupNotices();
    },

    async _maybeShowPopupNotices() {
      if (!window.CrewRouterPopupNotices) return;
      const idle = () => !document.querySelector('blora-dialog[open]');
      for (let i = 0; i < 60; i += 1) {
        if (idle()) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!idle()) return;
      try {
        await window.CrewRouterPopupNotices.mount();
      } catch (error) {
        console.warn(t('加载弹窗通知失败:'), error);
      }
    },

    async loadUserInfo() {
      try {
        const response = await (window.CrewRouterConsoleBoot?.user() || fetch('/auth/me', { credentials: 'same-origin' }));
        if (response.ok) {
          this.user = await response.json();
          // 飞书等无密码账号：强制前往设置密码
          if (this.user.needsPasswordSetup) {
            window.location.replace('/set-password');
            return;
          }
          this.updateUserInfo();
        } else {
          window.location.href = '/';
        }
      } catch (error) {
        console.error(t('加载用户信息失败:'), error);
        window.location.href = '/';
      }
    },

    updateUserInfo() {
      const usernameEl = document.getElementById('username');
      if (usernameEl) usernameEl.textContent = this.user.username;
      window.CrewRouterConsoleBoot?.updateAvatar(this.user);
      window.syncMobileSidebarUserInfo?.();
    },

    _canManageSystemProviders() {
      if (this.user?.providerManager === true) return true;
      if (this.user?.providerManager === false) return false;
      return !!(this.user?.isAdmin || this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local');
    },

    checkAdminStatus() {
      const quickAdd = document.getElementById('libraryQuickAddSystemProvider');
      if (quickAdd) quickAdd.hidden = !this._canManageSystemProviders();
      const adminLink = document.getElementById('adminLink');
      // Personal Edition 将个人管理能力收进控制台，不再把用户带到另一套后台。
      if (adminLink) {
        if (this.instance?.edition === 'personal' || !this.user?.isAdmin) {
          adminLink.style.display = 'none';
        } else {
          adminLink.style.display = 'flex';
          adminLink.onclick = () => window.location.href = '/admin';
        }
      }
      // 「提示词」页读取全局聚合数据（/api/admin/*），仅对管理员显示入口
      const promptsNav = document.getElementById('promptsNav');
      if (promptsNav && this.user.isAdmin) {
        promptsNav.style.display = 'flex';
      }
      // 单壳侧边栏由源 nav 渲染为 Blora 组件，显隐变更后立即同步，避免等待防抖期间入口暂时缺失
      window.CrewShellNav?.syncNavigation?.();
    },

    // 统计上报授权：仅管理员首次进入控制台时，且从未做过决定（stats_report_enabled 未设置）时弹窗
    async _maybeShowStatsConsent() {
      if (!(this.user?.isAdmin || this.instance?.edition === 'personal' || this.instance?.runtime === 'desktop-local')) return;
      try {
        // 演示模式（demo: true）下不询问、不上报
        const cfgRes = await fetch('/api/config', { credentials: 'same-origin' });
        if (cfgRes.ok) {
          const cfg = await cfgRes.json();
          if (cfg.demo) return;
        }
        const res = await fetch('/api/admin/settings', { credentials: 'same-origin' });
        if (!res.ok) return;
        const settings = await res.json();
        if (settings['stats_report_enabled'] !== undefined) return;
        this.showModal('statsConsentModal');
      } catch (error) {
        console.warn(t('检查统计上报授权失败:'), error);
      }
    },

    // HTTPS 反代下 Express 可能仍按 http 计算 requestOrigin，浏览器 Origin(https)
    // 对不上时写请求必须带会话 CSRF；控制台变更类接口统一走这里。
    async _csrfHeaders(extra = {}) {
      const headers = { ...extra };
      try {
        const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : {}))
          .catch(() => ({}));
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
      } catch (_) {}
      return headers;
    },

    async _setStatsConsent(allow) {
      this.closeModals();
      try {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ stats_report_enabled: !!allow, stats_report_granularity: 'detailed' })
        });
        if (!res.ok) {
          console.warn(t('保存统计上报授权失败:'), res.status);
        }
      } catch (error) {
        console.warn(t('保存统计上报授权失败:'), error);
      }
    },

    bindEvents() {
      document.querySelectorAll('.nav-item[data-page]').forEach(item => {
        item.addEventListener('click', () => this.navigateTo(item.dataset.page));
      });

      document.querySelectorAll('[data-settings-category]').forEach(item => {
        item.addEventListener('click', () => this.showSettingsCategory(item.dataset.settingsCategory));
        item.addEventListener('keydown', event => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = [...item.closest('.settings-sidebar').querySelectorAll('[data-settings-category]:not([hidden])')];
          const index = items.indexOf(item);
          if (index < 0) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 0
            : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        });
      });
      document.getElementById('desktopSettingsCard')?.addEventListener('click', () => this.showSettingsCategory('desktop'));
      document.getElementById('settingsBackButton')?.addEventListener('click', () => this.closeSettingsDetail());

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
      document.getElementById('createApiKeyBtn')?.addEventListener('click', () => this.openCreateApiKeyModal());
      document.getElementById('confirmCreateApiKey')?.addEventListener('click', () => this.createApiKey());
      document.getElementById('confirmAddEditModel')?.addEventListener('click', () => this.submitAddEditModel());


      // Avatar upload
      document.getElementById('avatarFileInput')?.addEventListener('change', (e) => this.uploadAvatar(e));
      document.getElementById('pluginPrefOptin')?.addEventListener('change', (e) => this.togglePluginPrefOptin(e.target.checked));
      document.getElementById('hookNotifyPushEnabled')?.addEventListener('change', (e) => this.toggleHookNotifyPush(e.target.checked));
      document.getElementById('hookNotifyDigestEnabled')?.addEventListener('change', (e) => this.toggleHookNotifyDigest(e.target.checked));

      // Change password
      document.getElementById('changePasswordBtn')?.addEventListener('click', () => this.changePassword());

      document.addEventListener('click', (event) => {
        if (!event.target?.closest?.('.modal-close')) return;
        if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
        this.closeModals();
      });

      // 统计上报授权弹窗按钮（首次进入控制台，仅管理员可见）
      document.getElementById('statsConsentAllow')?.addEventListener('click', () => this._setStatsConsent(true));
      document.getElementById('statsConsentReject')?.addEventListener('click', () => this._setStatsConsent(false));

      // 官方 blora-dialog 自带遮罩、Escape、焦点陷阱和焦点回收。

      // Model library filters
      this._ensureLibraryReorderControls();
      this._initLibraryDragDrop();
      // 模型库筛选事件由 ModelLibraryFilterBar 统一管理

      // 模型测试徽章悬停动态时间提示
      document.getElementById('modelLibraryPage')?.addEventListener('blora-select', (e) => {
        this._handleLibraryMoreMenuSelect(e);
      });
      this._renderLibraryHeaderMoreMenu();
      const multBubbleHandler = (e) => {
        const wrap = e.target?.closest?.('.ml-mult-wrap[data-ml-mult-bubble]');
        if (wrap) this._mountLibraryMultiplierBubble?.(wrap);
      };
      document.getElementById('modelLibraryContent')?.addEventListener('focusin', multBubbleHandler);
      document.getElementById('modelLibraryContent')?.addEventListener('mouseover', (e) => {
        const multWrap = e.target?.closest?.('.ml-mult-wrap[data-ml-mult-bubble]');
        if (multWrap) this._mountLibraryMultiplierBubble?.(multWrap);
        const badge = e.target.closest('.ml-model-test-badge');
        if (!badge) return;
        const testedAt = badge.getAttribute('data-tested-at');
        if (!testedAt || badge.getAttribute('title')) return;
        badge.setAttribute('title', this._formatTestTooltip(testedAt));
      });
      document.getElementById('ccsStyleSegment')?.addEventListener('blora-change', (e) => {
        const value = e.detail?.value;
        if (value && value !== this._ccsStyle) this._setCcsStyle(value);
      });
      document.getElementById('keyModelsContent')?.addEventListener('mouseover', (e) => {
        const badge = e.target.closest('.model-test-badge');
        if (!badge) return;
        const testedAt = badge.getAttribute('data-tested-at');
        if (!testedAt || badge.getAttribute('title')) return;
        badge.setAttribute('title', this._formatTestTooltip(testedAt));
      });

      // Stats custom date range toggle
      ['usageLogRequestTypeFilter', 'usageLogRequestSourceFilter', 'usageLogStartDate', 'usageLogEndDate'].forEach(id => {
        document.getElementById(id)?.addEventListener('change', () => this.loadUsageLogs(1));
      });
      document.getElementById('usageLogModelFilter')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); this.loadUsageLogs(1); }
      });

      // 统计页与项目工作筛选事件由 PageFilterBar 统一管理
    },

    async navigateTo(page, options = {}) {
      if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
      // 旧入口重定向到合并页
      let targetPage = ['home', 'modelTrace', 'docs'].includes(page) ? 'modelLibrary' : page;
      const capability = targetPage === 'projectWork' ? 'projects' : (targetPage === 'auditLogs' ? 'auditLogs' : null);
      const capabilityEnabled = capability ? this.instance?.capabilities?.[capability] !== false : true;
      if (capability && !capabilityEnabled) {
        targetPage = 'modelLibrary';
        if (!options.skipHash) this._writeConsoleHash(targetPage);
      }
      let upstreamTab = options.upstreamTab || null;
      const legacyUpstreamEntry = page === 'myProviders' || page === 'myTeamModels';
      if (page === 'myProviders') {
        targetPage = 'myUpstream';
        upstreamTab = upstreamTab || 'providers';
      } else if (page === 'myTeamModels') {
        targetPage = 'myUpstream';
        upstreamTab = upstreamTab || 'models';
      }
      if (legacyUpstreamEntry && this.instance?.capabilities?.personalProviders === false) {
        targetPage = 'modelLibrary';
        upstreamTab = null;
        if (!options.skipHash) this._writeConsoleHash(targetPage);
      }
      document.querySelectorAll(`.nav-item.active:not([data-page="${targetPage}"])`).forEach(i => i.classList.remove('active'));
      document.querySelector(`.nav-item[data-page="${targetPage}"]`)?.classList.add('active');

      const target = document.getElementById(`${targetPage}Page`);
      document.querySelectorAll('.page.active').forEach(p => { if (p !== target) p.classList.remove('active'); });
      target?.classList.add('active');

      const pageTitleText = window.CrewNav ? CrewNav.titleFor(targetPage, this) : targetPage;
      const pageTitleEl = document.getElementById('pageTitle');
      if (pageTitleEl) pageTitleEl.textContent = pageTitleText;
      // 同步移动端顶部标题
      const mobileTitle = document.getElementById('mobilePageTitle');
      if (mobileTitle) mobileTitle.textContent = pageTitleText;
      // 关闭移动端侧边栏
      document.querySelector('.sidebar')?.classList.remove('open');
      document.querySelector('.sidebar-overlay')?.classList.remove('active');
      this.currentPage = targetPage;
      this._pendingUpstreamTab = upstreamTab;
      if (targetPage !== 'settings') {
        this.showSettingsOverview?.({ preserveCategory: true, skipHistory: true });
        const params = new URLSearchParams(location.search);
        if (params.has('settings')) {
          params.delete('settings');
          const query = params.toString();
          history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
        }
      }
      if (targetPage !== 'modelLibrary') {
        this._stopLibraryRequestModelRefresh?.();
        this._syncLibraryStickyVisibility?.(false);
        this.closeLibraryStickyKeyMenu?.();
      }
      if (targetPage !== 'apiKeys') {
        this._syncApiKeysStickyVisibility?.(false);
      }

      // 写入 hash，刷新后可恢复；我的上游附带页签
      if (targetPage === 'bloraAgent') {
        const requestedMode = options.agentMode === 'imagine' || options.agentMode === 'manage' || options.agentMode === 'chat'
          ? options.agentMode
          : 'chat';
        this._agentMode = requestedMode === 'manage' && this.user?.isAdmin !== true ? 'chat' : requestedMode;
      }
      if (targetPage === 'bloraGroups') {
        this._groupExtra = typeof options.groupExtra === 'string' && options.groupExtra ? options.groupExtra : null;
      }
      if (!options.skipHash) {
        this._ignoreHashChange = true;
        this._writeConsoleHash(targetPage, {
          upstreamTab: targetPage === 'myUpstream'
            ? (upstreamTab || this._myUpstreamTab || 'providers')
            : null,
          agentMode: targetPage === 'bloraAgent' ? this._agentMode : null,
          groupExtra: targetPage === 'bloraGroups' ? this._groupExtra : null
        });
        queueMicrotask(() => { this._ignoreHashChange = false; });
      }

      if (targetPage === 'modelLibrary') this._libraryFilterBar?.recheckSticky?.();
      if (targetPage === 'apiKeys') this._apiKeysFilterBar?.recheckSticky?.();
      window.CrewRouterConsoleBoot?.ready();
      if (!(window.CrewShell && window.CrewShell.controller === this && window.CrewShell._suppressHashHandling)) {
        window.dispatchEvent(new Event('crewrouter:page'));
      }
      await this.loadPage(targetPage);
    },

    async loadPage(page) {
      if (window.CrewShell && window.CrewShell.controller !== this && !window.CrewShell._adopting) return;
      // 已迁移到共享 feature 的页面统一交由 CrewFeatures 挂载与驱动
      if (window.CrewFeatures) {
        const handled = await CrewFeatures.mountForPage(page, this, `${page}Page`, { hostTag: 'app' });
        if (handled) {
          if (page === 'prompts') await this.loadInjectPrompts();
          return;
        }
      }
      // 离开页面时统一清理刷新定时器，避免后台继续请求并改写隐藏页面。
      if (this._statsRefreshTimer) {
        clearInterval(this._statsRefreshTimer);
        this._statsRefreshTimer = null;
      }
      this._statsLoadSeq = (this._statsLoadSeq || 0) + 1;
      if (page !== 'bloraGroups' && this._groupExtra) this._groupExtra = null;
      if (page !== 'bloraGroups') window.BloraGroupsPage?.close?.();
      if (page !== 'stats') {
        this._setStatsLoadingState?.(false);
      }
      if (page !== 'projectWork') {
        document.getElementById('projectWorkStatus')?.classList.remove('is-loading');
      }

      this._pageCacheTimes = this._pageCacheTimes || {};
      this._pageCacheLoading = this._pageCacheLoading || Object.create(null);
      const now = Date.now();
      const CACHE_TTL_MS = 30000;
      const runWithLocalCache = async (cacheKey, loader) => {
        const lastLoaded = this._pageCacheTimes[cacheKey] || 0;
        const inFlight = this._pageCacheLoading[cacheKey];
        if (lastLoaded > 0) {
          // 已有本地渲染内容：立即保持当前视图，仅在过期时后台静默刷新
          if (now - lastLoaded >= CACHE_TTL_MS) {
            if (!inFlight) {
              let task;
              task = Promise.resolve()
                .then(loader)
                .then(() => { this._pageCacheTimes[cacheKey] = Date.now(); })
                .catch(() => {})
                .finally(() => {
                  if (this._pageCacheLoading[cacheKey] === task) delete this._pageCacheLoading[cacheKey];
                });
              this._pageCacheLoading[cacheKey] = task;
            }
            return { ranLoader: false, fresh: false };
          }
          return { ranLoader: false, fresh: true };
        }
        if (inFlight) {
          await inFlight;
          return { ranLoader: false, fresh: true };
        }
        let task;
        task = (async () => {
          try {
            await loader();
            this._pageCacheTimes[cacheKey] = Date.now();
          } catch (err) {
            this._pageCacheTimes[cacheKey] = 0;
            throw err;
          } finally {
            if (this._pageCacheLoading[cacheKey] === task) delete this._pageCacheLoading[cacheKey];
          }
        })();
        this._pageCacheLoading[cacheKey] = task;
        await task;
        return { ranLoader: true, fresh: false };
      };

      switch (page) {
        case 'home':
        case 'dashboard':
        case 'modelLibrary':
          const modelLibraryCache = await runWithLocalCache('modelLibrary', async () => {
            await this.loadModelLibrary();
            window.ModelTrace?.sync();
          });
          if (page === 'modelLibrary' && modelLibraryCache.fresh) {
            this._initLibraryStickyBar?.();
            if (!document.hidden) this.refreshLibraryRequestModelState?.().catch(() => {});
          }
          break;
        case 'myUpstream':
        case 'myProviders':
        case 'myTeamModels':
          await runWithLocalCache('myUpstream', () => this.loadMyUpstreamPage());
          break;
        case 'apiKeys':
          await runWithLocalCache('apiKeys', async () => {
            this._apiKeysStickySearchActive = false;
            this._bindApiKeysSearch();
            await this.loadApiKeys();
            this.loadAuthorizations();
            this._initApiKeysStickyBar();
          });
          break;
        case 'stats':
          await runWithLocalCache('stats', () => this.loadStats());
          this.loadYearRecapCard?.().catch(() => {});
          this._syncStatsViewport?.();
          break;
        case 'projectWork':
          await runWithLocalCache('projectWork', () => this.loadProjectWorkStats());
          if (this._statsRefreshTimer) clearInterval(this._statsRefreshTimer);
          this._statsRefreshTimer = setInterval(() => {
            if (this.currentPage !== 'projectWork' || document.hidden) return;
            this.loadProjectWorkStats();
          }, 30000);
          break;
        case 'leaderboard': await runWithLocalCache('leaderboard', () => this.loadLeaderboard()); break;
        case 'balance': await runWithLocalCache('balance', () => this.loadBalance()); break;
        case 'shortcuts':
        case 'routingGroups': await this.loadShortcuts(); break;
        case 'suites': this.loadSuites(); break;
        case 'settings': this.loadSettings(); break;
        case 'auditLogs': await this.loadAuditLogs(1); break;
        case 'policyCenter': await runWithLocalCache('policyCenter', () => this.loadPolicyCenter()); break;
        case 'prompts': await Promise.all([this.loadInjectPrompts(), this.loadCustomPrompts(1)]); break;
        case 'sessions': await runWithLocalCache('sessions', () => this.loadSessions(this._sessionsPage || 1)); break;
        case 'bloraAgent':
          if (window.BloraAgentPage) await window.BloraAgentPage.open(this._agentMode || 'chat');
          break;
        case 'bloraGroups':
          if (window.BloraGroupsPage) await window.BloraGroupsPage.open(this._groupExtra || null);
          break;
      }
    },

    formatRelativeTime(dateStr) {
      if (!dateStr) return '';
      const date = new Date(dateStr);
      const now = new Date();
      const diff = now - date;
      const seconds = Math.floor(diff / 1000);
      const minutes = Math.floor(seconds / 60);
      const hours = Math.floor(minutes / 60);
      const days = Math.floor(hours / 24);

      if (seconds < 60) return t('刚刚');
      if (minutes < 60) return `${minutes}${t('分钟前')}`;
      if (hours < 24) return `${hours}${t('小时前')}`;
      if (days < 30) return `${days}${t('天前')}`;
      return CRTime.formatDate(date);
    },

    getKeyStatus(key) {
      if (key.expires_at) {
        const expireDate = new Date(key.expires_at);
        const now = new Date();
        if (expireDate < now) return { class: 'expired', text: t('已过期') };
        const daysLeft = Math.ceil((expireDate - now) / (1000 * 60 * 60 * 24));
        if (daysLeft <= 7) return { class: 'expiring', text: `${daysLeft}${t('天后过期')}` };
      }
      return { class: 'active', text: t('有效') };
    },

    getSFIcon(name, size) {
      return window.FluentIcons ? FluentIcons.sf(name, size) : '';
    },

    // 模型库图标统一走 Fluent；className 会附加到 svg 上。
    _libIcon(name, size, className) {
      return window.FluentIcons ? FluentIcons.sf(name, size, className) : '';
    },

    async loadPersonalHome() {
      const checklist = document.getElementById('homeSetupChecklist');
      try {
        const [statsRes, keysRes, providersRes] = await Promise.all([
          fetch('/api/user/stats?days=30', { credentials: 'same-origin' }),
          fetch('/api/user/api-keys', { credentials: 'same-origin' }),
          fetch('/api/user/providers', { credentials: 'same-origin' })
        ]);
        const stats = statsRes.ok ? await statsRes.json() : {};
        const keys = keysRes.ok ? await keysRes.json() : [];
        const providers = providersRes.ok ? await providersRes.json() : [];
        const summary = stats.summary || {};
        const totalRequests = Number(summary.total_requests || 0);
        const totalTokens = Number(summary.total_tokens || 0);
        const totalCost = Number(summary.total_cost || 0);
        const providerCount = Array.isArray(providers) ? providers.length : Number(providers.count || 0);
        const keyCount = Array.isArray(keys) ? keys.length : 0;

        document.getElementById('homeTotalRequests').textContent = totalRequests.toLocaleString();
        document.getElementById('homeTotalTokens').textContent = this._formatBigNumber(totalTokens);
        document.getElementById('homeTotalCost').textContent = `${totalCost.toFixed(4)}${t(' 积分')}`;
        document.getElementById('homeKeyCount').textContent = keyCount.toLocaleString();
        document.getElementById('homeRequestsHint').textContent = totalRequests ? t('较上个周期持续累计') : t('还没有调用记录');
        document.getElementById('homeTokensHint').textContent = totalTokens ? t('输入与输出合计') : t('开始调用后显示');

        const steps = [
          { done: providerCount > 0, label: t('接入一个供应商'), action: "app.navigateTo('myUpstream')" },
          { done: keyCount > 0, label: t('创建一个 API Key'), action: "app.navigateTo('apiKeys')" },
          { done: totalRequests > 0, label: t('完成第一次调用'), action: "app.navigateTo('apiKeys')" }
        ];
        if (checklist) setHTML(checklist, steps.map((step, index) => `
          <button type="button" class="personal-checklist-item ${step.done ? 'is-done' : ''}" onclick="${step.action}">
            <span class="personal-checklist-number">${step.done ? '✓' : index + 1}</span>
            <span>${escapeHtml(step.label)}</span>
            <span class="personal-checklist-arrow">${step.done ? t('已完成') : '→'}</span>
          </button>
        `).join(''));
      } catch (error) {
        console.error(t('加载个人工作台失败:'), error);
        if (checklist) setHTML(checklist, `<div class="personal-checklist-error">${t('配置状态暂时无法加载，请稍后重试')}</div>`);
      }
    },

    showModal(id) {
      const modal = document.getElementById(id);
      if (!modal) return;
      if (typeof modal.show === 'function') modal.show();
      else modal.setAttribute('open', '');
    },

    closeModals() {
      this._configRequestId = (this._configRequestId || 0) + 1;
      this._desktopClientConfig = null;
      document.querySelectorAll('blora-dialog').forEach(modal => {
        if (typeof modal.close === 'function') modal.close('api');
        else modal.removeAttribute('open');
      });
      this._summaryModalSessionKey = null;
    },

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
    },

    async logout() {
      try {
        await fetch('/auth/logout');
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
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
