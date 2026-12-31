(() => {
  'use strict';

  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const tr = (key, vars) => window.AdminLibraryText ? window.AdminLibraryText(key, vars) : String(key).replace(/\{(\w+)\}/g, (match, name) => vars?.[name] ?? match);
  const html = (key, vars) => esc(tr(key, vars));
  const bool = value => value === true || value === 'true' || value === 1;
  const modelId = model => String(model.model_id ?? model.id ?? '');
  const providerId = provider => String(provider.provider_id ?? provider.id ?? provider.provider ?? '');
  const button = (action, label, attrs = '', raw = false) => `<button type="button" class="blora-button aml-button" data-variant="secondary" data-size="sm" data-action="${action}" ${attrs}>${raw ? label : html(label)}</button>`;

  class AdminModelLibrary {
    constructor(adminApp) {
      this.app = adminApp;
      this.teamId = '';
      this.filters = { q: '', provider: '', series: '', tag: '', format: '', free: '', test: '', systemEnabled: '', teamEnabled: '', sort: 'name' };
      this.providers = [];
      this.gateways = [];
      this.flatItems = [];
      this.teams = [];
      this.selected = new Set();
      this.groups = new Map();
      this.expanded = new Set();
      this.viewMode = 'providers';
      this.manualView = false;
      this.filterBar = null;
      this.page = 1;
      this.limit = 20;
      this.modelLimit = 24;
      this.generation = 0;
      this.busy = false;
      this.controllers = new Set();
      this._click = event => this.onClick(event);
      this._change = event => this.onChange(event);
      this._input = event => this.onInput(event);
      this._language = () => this.renderLanguage();
      this._select = event => this.onSelect(event);
      this._debugSequence = 0;
    }

    debug(action, detail = {}) {
      console.debug('[admin-model-library]', {
        sequence: ++this._debugSequence,
        action,
        teamId: this.teamId || null,
        filters: { ...this.filters },
        detail
      });
    }

    renderLanguage() {
      if (!this.container || !this.shell) return;
      const template = document.createElement('template');
      template.innerHTML = this.shell();
      const header = template.content.querySelector('.aml-header');
      if (header) this.container.querySelector('.aml-header')?.replaceWith(header);
      const more = this.container.querySelector('.aml-team-more-trigger > span:first-child');
      if (more) more.textContent = tr('更多 TEAM');
      const search = this.container.querySelector('[data-team-search]');
      if (search) {
        search.placeholder = tr('搜索 TEAM 名称');
        search.setAttribute('aria-label', tr('搜索更多 TEAM'));
      }
      this.container.querySelector('.aml-scope')?.setAttribute('aria-label', tr('模型范围'));
      this.container.querySelector('.aml-team-tabs')?.setAttribute('aria-label', tr('选择 TEAM'));
      this.filterBar?.render();
      this.renderTeams();
      if (this.optionData) this.updateOptions(this.optionData);
      else this.syncControls();
      if (this.total != null) {
        this.renderListSummary(this.total, this.stats?.model_count ?? '—');
        this.renderDirectory();
        window.CrewRouterStatsBento?.renderAdminModelLibraryPills(this);
        for (const [id, group] of this.groups) {
          if (group.error) {
            const grid = this.providerElement(id)?.querySelector('.aml-model-grid');
            if (grid) grid.innerHTML = `<div class="aml-empty"><p>${html(tr('模型加载失败：{error}'), { error: group.error })}</p>${button('retry-provider', tr('重试'), `data-id="${esc(id)}"`)}</div>`;
          } else if (group.items && !group.loading) this.renderProvider(id);
          else {
            const grid = this.providerElement(id)?.querySelector('.aml-model-grid');
            if (grid) grid.innerHTML = `<div class="aml-empty" role="status">${html(tr('正在加载模型…'))}</div>`;
          }
        }
      }
      this.renderSelection();
      window.FluentIcons?.mount(this.container);
      if (this.container) window.CrewRouterLiquid?.scan?.(this.container);
      else window.CrewRouterLiquid?.scan?.();
      if (this._quotaProviders) this.renderQuotaOverview();
      window.CrewRouterQuotaStats?.syncSummaries?.('admin');
    }

    canManageTeams() {
      return this.app._instance?.capabilities?.teamAdmin !== false;
    }

    mergeQuotaProviders(snapshots, statsData) {
      const fromSnapshots = (Array.isArray(snapshots) ? snapshots : []).filter(Boolean);
      const fromStats = window.CrewRouterQuotaOverview?.overviewRowsToProviderCards
        ? window.CrewRouterQuotaOverview.overviewRowsToProviderCards(statsData?.accounts, { t: tr })
        : [];
      const seenIds = new Set(fromSnapshots.map(item => String(item.id ?? item.provider_id ?? '')));
      const seenNames = new Set(fromSnapshots.map(item => String(item.name || '').trim()).filter(Boolean));
      const merged = [...fromSnapshots];
      for (const item of fromStats) {
        const id = String(item.id || '');
        const name = String(item.name || '').trim();
        if (seenIds.has(id) || (name && seenNames.has(name))) continue;
        if (id) seenIds.add(id);
        if (name) seenNames.add(name);
        merged.push(item);
      }
      return merged;
    }

    async fetchMergedQuotaProviders() {
      const [snapRes, statsRes] = await Promise.all([
        this.request('/api/admin/providers/quota').catch(error => ({ __error: error })),
        this.request('/api/admin/stats/provider-quota?days=30').catch(() => null)
      ]);
      const snapError = snapRes && snapRes.__error;
      const snapshots = Array.isArray(snapRes?.providers) ? snapRes.providers : [];
      const merged = this.mergeQuotaProviders(snapshots, statsRes);
      const error = !merged.length && (snapError || !statsRes) ? (snapError?.message || tr('额度数据加载失败')) : '';
      return { merged, error };
    }

    async loadQuotaOverview() {
      if (this._quotaLoadPromise) return this._quotaLoadPromise;
      const section = this.container?.querySelector('[data-quota-section]');
      if (!section) return Promise.resolve();
      this._quotaLoadedOnce ||= false;
      if (!this._quotaLoadedOnce) {
        section.style.display = 'block';
        const grid = section.querySelector('[data-quota-grid]');
        if (grid) grid.innerHTML = `<p class="ml-model-quota-empty-note">${html(tr('正在加载供应商额度...'))}</p>`;
      }
      this._quotaLoadPromise = this.fetchMergedQuotaProviders()
        .then(({ merged, error }) => {
          if (!this.container) return;
          this._quotaProviders = merged;
          this._quotaLoadError = error;
          this._quotaLoadedOnce = true;
          this.renderQuotaOverview();
        })
        .catch(error => {
          if (error.name !== 'AbortError' && this.container) {
            this._quotaLoadError = error.message || tr('额度数据加载失败');
            this._quotaLoadedOnce = true;
            this.renderQuotaOverview();
          }
        })
        .finally(() => { this._quotaLoadPromise = null; });
      return this._quotaLoadPromise;
    }

    renderQuotaOverview() {
      const section = this.container?.querySelector('[data-quota-section]');
      const grid = section?.querySelector('[data-quota-grid]');
      if (!section || !grid) return;
      section.style.display = 'block';
      const providers = this._quotaProviders || [];
      window.CrewRouterQuotaStats?.setProviderSummaries?.('admin', providers);
      if (!providers.length) {
        grid.innerHTML = `<p class="ml-model-quota-empty-note" role="status">${html(this._quotaLoadError ? tr('额度数据加载失败：{error}，可点击右上角刷新重试。', { error: this._quotaLoadError }) : tr('暂无已开启额度查询的供应商，可点击右上角刷新按钮实时查询。'))}</p>`;
        window.FluentIcons?.mount(section);
        return;
      }
      grid.innerHTML = window.CrewRouterQuotaOverview.renderProviderCards(providers, {
        t: tr,
        escapeHtml: esc,
        formatTime: value => window.CRTime?.formatTime ? window.CRTime.formatTime(value) : String(value),
        collapseAfter: 5
      });
      grid.querySelectorAll('[data-quota-provider]').forEach(button => button.addEventListener('click', () => {
        window.CrewRouterQuotaStats?.open('admin', button.dataset.quotaProvider);
      }));
      window.FluentIcons?.mount(section);
    }

    async refreshProviderQuota() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      const button = this.container?.querySelector('[data-quota-section] .ml-model-quota-refresh');
      const setLoading = loading => {
        if (!button) return;
        button.classList.toggle('is-loading', loading);
        button.disabled = loading;
        if (loading) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
      };
      setLoading(true);
      this._quotaRefreshPromise = this.request('/api/admin/providers/quota/refresh', { method: 'POST' })
        .then(async data => {
          const snapshots = Array.isArray(data?.providers) ? data.providers : (await this.request('/api/admin/providers/quota').catch(() => ({ providers: this._quotaProviders }))).providers;
          const statsRes = await this.request('/api/admin/stats/provider-quota?days=30').catch(() => null);
          return { merged: this.mergeQuotaProviders(snapshots, statsRes), error: '' };
        })
        .then(({ merged, error }) => {
          this._quotaProviders = merged;
          this._quotaLoadError = error;
          this._quotaLoadedOnce = true;
          this.renderQuotaOverview();
        })
        .catch(error => {
          if (error.name !== 'AbortError') {
            this._quotaLoadError = error.message || tr('刷新失败');
            this.renderQuotaOverview();
          }
        })
        .finally(() => {
          setLoading(false);
          this._quotaRefreshPromise = null;
        });
      return this._quotaRefreshPromise;
    }

    mount(container) {
      if (typeof container === 'string') container = document.querySelector(container);
      if (!container) throw new Error(tr('模型库挂载容器不存在'));
      this.destroy();
      this.expanded.clear();
      this._quotaProviders = null;
      this.container = container;
      const restored = this.app._parseAdminHash?.(window.location?.hash || '');
      this.teamId = this.canManageTeams() ? String(restored?.teamId ?? this.teamId ?? '') : '';
      container.classList.remove?.('blora-model-library');
      container.classList.add('admin-model-library', 'lg-page');
      this.shell = () => {
        return `<div id="adminModelLibraryPills" class="cr-library-pills-host"></div>
        <header class="aml-header model-library-header" data-liquid-surface="panel">
          <div class="aml-header-copy model-library-header-left">
            <h2>${html(tr('模型库'))}</h2>
            <span class="model-library-header-hint">${html(tr('浏览供应商模型，管理系统可用状态与 TEAM 授权。'))}</span>
          </div>
          <div class="aml-header-actions model-library-header-actions">
            ${button('manage-providers', tr('供应商管理'))}
            ${button('add-provider', tr('添加供应商'))}
            ${button('add-model', tr('添加模型'))}
            ${this.canManageTeams() ? button('create-team', tr('创建 TEAM')) : ''}
            ${button('manage-models', tr('模型管理'))}
            ${this.canManageTeams() ? button('manage-teams', tr('TEAM 管理')) : ''}
            ${button('refresh', tr('刷新'))}
          </div>
        </header>
        <section class="aml-scope model-library-binding-bar" data-liquid-surface="panel" aria-label="${html(tr('模型范围'))}">
          <div class="model-library-binding-main">
            <div class="aml-scope-tabs">
              <span class="aml-scope-label">${html(tr('范围'))}</span>
              <div class="aml-team-tabs" role="group" aria-label="${html(tr('选择 TEAM'))}"></div>
              <details class="aml-team-more"><summary class="aml-team-more-trigger"><span>${html(tr('更多 TEAM'))}</span><span data-fluent-icon="chevron-down-16-regular" data-fluent-size="12" aria-hidden="true"></span></summary><div class="aml-team-panel"><input type="search" data-team-search placeholder="${html(tr('搜索 TEAM 名称'))}" aria-label="${html(tr('搜索更多 TEAM'))}"><div class="aml-team-results"></div></div></details>
            </div>
            <div class="aml-toolbar-context model-library-binding-summary"></div>
            <span class="aml-team-error" role="status"></span>
          </div>
        </section>
        <section class="ml-model-quota-section aml-quota-overview" data-liquid-surface="panel" aria-label="${html(tr('供应商额度'))}" data-quota-section style="display:block;">
          <div class="ml-model-quota-section-header">
            <div class="ml-model-quota-title" role="button" tabindex="0" aria-expanded="true" data-action="toggle-quota-section" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}"><span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span><h3>${html(tr('供应商额度'))}</h3></div>
            <button type="button" class="ml-model-quota-refresh" data-action="refresh-quotas" title="${html(tr('刷新额度'))}" aria-label="${html(tr('刷新额度'))}"><span data-fluent-icon="arrow-sync-16-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-loading-spinner sm" aria-hidden="true"></span></button>
          </div>
          <div class="ml-model-quota-grid" data-quota-grid data-blora-state="loading"><p class="ml-model-quota-empty-note">${html(tr('正在加载供应商额度...'))}</p></div>
        </section>
        <div class="aml-selection ml-library-reorder-toolbar" hidden>
          <div class="ml-library-reorder-toolbar-main">
            <span data-selection-count>${html(tr('未选择模型'))}</span>
            <span class="ml-library-reorder-toolbar-hint aml-selection-hint">${html(tr('勾选只用于批量操作，不改变开关'))}</span>
          </div>
          <div class="ml-library-reorder-toolbar-actions">
            <div class="aml-batch-entry"></div>
            ${button('enable', tr('启用选中'), 'data-batch')}${button('disable', tr('关闭选中'), 'data-batch')}${button('test-selected', tr('测试选中'), 'data-batch')}
            ${button('clear-selection', tr('清空选择'))}
          </div>
        </div>
        <div id="adminModelLibraryFilters" class="aml-filter-host"></div>
        <div class="aml-notice" role="status" aria-live="polite" hidden></div>
        <div id="adminModelLibraryCount" class="model-library-count" hidden></div>
        <div class="aml-directory model-library-grid" aria-busy="false"></div>
        <div class="aml-directory-pages"></div>`;
      };
      const originalShell = this.shell;
      this.shell = () => window.AdminLibraryConsoleView.shell(originalShell(), this);
      container.innerHTML = this.shell();
      this.mountFilterBar();
      container.addEventListener('click', this._click);
      container.addEventListener('change', this._change);
      container.addEventListener('input', this._input);
      container.addEventListener('blora-select', this._select);
      document.addEventListener?.('i18n:ready', this._language);
      this.renderTeams();
      this.syncControls();
      this.loadQuotaOverview();
      this.loadTeams();
      window.FluentIcons?.mount(container);
      window.CrewRouterLiquid?.scan?.(container);
      return this;
    }

    mountFilterBar() {
      const host = this.container?.querySelector('#adminModelLibraryFilters');
      if (!host || typeof window.ModelLibraryFilterBar !== 'function') return;
      this.filterBar?.destroy?.();
      this.filterBar = new window.ModelLibraryFilterBar({
        container: host,
        t: (k, v) => tr(k, v),
        showViewToggle: false,
        view: this.viewMode,
        searchLabel: '搜索模型',
        searchPlaceholder: '搜索模型、别名或供应商',
        defaults: {
          q: '',
          provider: '',
          series: '',
          tag: '',
          format: '',
          free: '',
          test: '',
          systemEnabled: '',
          teamEnabled: '',
          sort: 'name'
        },
        labels: {
          systemEnabled: '系统状态',
          teamEnabled: 'TEAM 授权',
          free: '价格'
        },
        quickChips: [],
        sortOptions: [
          { value: 'name', label: '名称排序' },
          { value: 'newest', label: '最新添加' },
          { value: 'price_asc', label: '价格从低到高' },
          { value: 'price_desc', label: '价格从高到低' },
          { value: 'name_desc', label: '名称倒序' },
          { value: 'test_latency', label: '测试延迟' },
          { value: 'test_speed', label: '测试速度' }
        ],
        advancedFields: [
          { key: 'provider', label: '供应商', allLabel: '全部供应商' },
          { key: 'series', label: '系列', allLabel: '全部系列' },
          { key: 'tag', label: '供应商标签', allLabel: '全部标签' },
          {
            key: 'format',
            label: '协议格式',
            allLabel: '全部格式',
            options: [
              { value: 'openai', label: 'Chat Completions' },
              { value: 'responses', label: 'Responses' },
              { value: 'anthropic', label: 'Anthropic' },
              { value: 'gemini', label: 'Gemini' }
            ]
          },
          {
            key: 'test',
            label: '测试结果',
            allLabel: '全部结果',
            options: [
              { value: 'pass', label: '测试成功' },
              { value: 'fail', label: '测试失败' },
              { value: 'untested', label: '未测试' }
            ]
          },
          {
            key: 'systemEnabled',
            label: '系统状态',
            allLabel: '全部状态',
            options: [
              { value: 'true', label: '系统已启用' },
              { value: 'false', label: '系统已关闭' }
            ]
          },
          {
            key: 'free',
            label: '价格',
            allLabel: '全部价格',
            options: [
              { value: 'true', label: '免费模型' },
              { value: 'false', label: '收费模型' }
            ]
          },
          {
            key: 'teamEnabled',
            label: 'TEAM 授权',
            allLabel: '全部授权',
            visible: () => !!(this.teamId && this.canManageTeams()),
            options: [
              { value: 'true', label: '已授权' },
              { value: 'false', label: '未授权' }
            ]
          }
        ],
        stickyRightHtml: `<div class="model-library-sticky-key-wrap aml-sticky-team-wrap"${this.canManageTeams() ? '' : ' hidden'}><button type="button" class="blora-button model-library-sticky-key" data-variant="outline" data-action="sticky-team"><span class="sticky-key-name" data-sticky-team-label>${html(tr('全部模型'))}</span></button></div>`,
        onChange: (state) => {
          this.filters = { ...this.filters, ...state };
          this.page = 1;
          this.load();
        },
        onViewChange: (view) => {
          this.manualView = true;
          this.viewMode = view;
          this.page = 1;
          this.load();
        }
      });
      this.filterBar.mount();
    }

    shouldUseModelsView() {
      if (this.manualView) return this.viewMode === 'models';
      const f = this.filters;
      return !!(f.q || f.series || f.test || f.free || f.systemEnabled || f.teamEnabled || (f.sort && f.sort !== 'name'));
    }

    destroy() {
      clearTimeout(this.inputTimer);
      document.removeEventListener?.('i18n:ready', this._language);
      this.filterBar?.destroy?.();
      this.filterBar = null;
      this.generation++;
      this.teamGeneration = (this.teamGeneration || 0) + 1;
      this.controllers.forEach(controller => controller.abort());
      this.controllers.clear();
      if (this.container) {
        this.container.removeEventListener('click', this._click);
        this.container.removeEventListener('change', this._change);
        this.container.removeEventListener('input', this._input);
        this.container.removeEventListener('blora-select', this._select);
      }
      this.container = null;
      this.groups.clear();
    }

    async request(url, options = {}) {
      this.debug('request:start', { method: options.method || 'GET', url });
      if (!this.canManageTeams() && /^\/api\/admin\/teams(?:\/|\?|$)/.test(url)) throw new Error(tr('当前版本不支持 TEAM 管理'));
      const controller = new AbortController();
      this.controllers.add(controller);
      try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success === false) throw new Error(data.error || data.message || tr('请求失败 ({status})', { status: response.status }));
        this.debug('request:success', { method: options.method || 'GET', url, status: response.status });
        return data;
      } catch (error) {
        this.debug('request:error', { method: options.method || 'GET', url, error: error.message, name: error.name });
        throw error;
      } finally {
        this.controllers.delete(controller);
      }
    }

    async loadTeams() {
      if (!this.canManageTeams()) { this.teams = []; this.teamId = ''; return; }
      const generation = (this.teamGeneration || 0) + 1;
      this.teamGeneration = generation;
      try {
        const data = await this.request('/api/admin/teams');
        if (generation !== this.teamGeneration) return;
        this.teams = Array.isArray(data) ? data : data.items || data.teams || [];
        if (this.container) {
          this.renderTeams();
          this.container.querySelector('.aml-team-error').textContent = '';
        }
      } catch (error) {
        if (error.name !== 'AbortError' && this.container) this.container.querySelector('.aml-team-error').innerHTML = `${html(tr('TEAM 加载失败：{error}'), { error: error.message })} ${button('retry-teams', tr('重试'))}`;
      }
    }

    renderTeams(query = '') {
      if (!this.container) return;
      this.container.querySelector('.aml-scope').hidden = !this.canManageTeams();
      const teamLabel = team => `${esc(team.name ?? team.team_name)} <small>${html(tr('{count} 成员'), { count: team.member_count ?? 0 })}${team.is_default ? html(tr(' · 默认')) : ''}${team.is_frontier ? html(tr(' · 前沿')) : ''}${team.model_count != null || team.enabled_model_count != null ? ` · ${html(tr('{count} 授权'), { count: team.enabled_model_count ?? team.model_count })}` : ''}</small>`;
      const chip = (id, name) => button('team', name, `data-team="${esc(id)}" aria-pressed="${String(id) === this.teamId}"`, true);
      const current = this.teams.find(team => String(team.id ?? team.team_id) === this.teamId);
      const visible = this.teams.filter(team => !team.is_personal).slice(0, 5);
      if (current && !visible.includes(current)) visible.push(current);
      this.container.querySelector('.aml-team-tabs').innerHTML = chip('', html(tr('全部模型'))) + visible.map(team => chip(String(team.id ?? team.team_id), teamLabel(team))).join('');
      const search = this.container.querySelector('[data-team-search]');
      query = query || search.value || '';
      const matches = this.teams.filter(team => `${team.name ?? team.team_name ?? ''} ${team.description || ''}`.toLowerCase().includes(query.toLowerCase()));
      const chips = teams => teams.map(team => chip(String(team.id ?? team.team_id), teamLabel(team))).join('');
      const personal = matches.filter(team => team.is_personal);
      const results = this.container.querySelector('.aml-team-results');
      const personalOpen = results.querySelector?.('.aml-personal-teams')?.open || false;
      results.innerHTML = chips(matches.filter(team => !team.is_personal)) + (personal.length ? `<details class="aml-personal-teams" ${query || personalOpen ? 'open' : ''}><summary>${html(tr('个人'))} TEAM (${personal.length})</summary>${chips(personal)}</details>` : '') || `<p>${html(tr('没有匹配的 TEAM'))}</p>`;
      const context = this.container.querySelector('.aml-toolbar-context');
      context.innerHTML = this.teamId ? `<strong>${esc(current?.name ?? current?.team_name ?? tr('当前 TEAM'))}</strong><span class="aml-team-stats">${html(tr('{count} 成员'), { count: current?.member_count ?? 0 })}${current?.is_default ? html(tr(' · 默认')) : ''}${current?.is_frontier ? html(tr(' · 前沿')) : ''} · ${html(tr('{count} 个筛选内授权'), { count: this.stats?.team_enabled_count ?? current?.enabled_model_count ?? current?.model_count ?? '—' })}</span><span>${html(tr('开关控制 TEAM 授权；系统或供应商关闭时仍不可调用。'))}</span>${button('manage-teams', tr('管理此 TEAM'))}` : `<span>${html(tr('开关控制全局启用状态（模型系统启用、供应商全局启用），影响所有 TEAM。'))}</span>`;
      this.filterBar?.refreshVisibility?.();
      const teamWrap = this.container.querySelector('.aml-sticky-team-wrap');
      if (teamWrap) teamWrap.hidden = !this.canManageTeams();
      const stickyLabel = this.container.querySelector('[data-sticky-team-label]');
      if (stickyLabel) stickyLabel.textContent = this.teamId ? (current?.name ?? current?.team_name ?? tr('当前 TEAM')) : tr('全部模型');
    }

    syncControls() {
      if (!this.container) return;
      if (this.filterBar) {
        this.filterBar.setState(this.filters, { silent: true, syncHash: false });
        this.filterBar.setView(this.viewMode, { silent: true });
      }
      this.renderSelection();
    }

    renderListSummary(providers, models) {
      const summary = tr('{providers} 个供应商 · {models} 个模型', { providers, models });
      this.filterBar?.setResultCount(summary);
      const count = this.container?.querySelector('.model-library-count');
      if (count) {
        count.textContent = summary;
        count.hidden = !providers && providers !== 0;
      }
    }

    activeFilterEntries() {
      return this.filterBar?._getActiveEntries?.() || [];
    }

    renderActiveFilters() {
      this.filterBar?.renderActiveBar?.();
    }

    query(mode, extra = {}) {
      const params = new URLSearchParams({ mode, view: mode, page: String(this.page), limit: String(this.limit), ...this.filters, ...extra });
      if (this.teamId && this.canManageTeams()) params.set('teamId', this.teamId);
      else { params.delete('teamId'); params.delete('teamEnabled'); }
      for (const [key, value] of [...params]) if (value === '') params.delete(key);
      return `/api/admin/model-library?${params}`;
    }

    async load(options = {}) {
      let teamChanged = false;
      if (Object.prototype.hasOwnProperty.call(options, 'teamId')) {
        const next = this.canManageTeams() ? String(options.teamId ?? '') : '';
        if (next !== this.teamId) {
          teamChanged = true;
          this.teamId = next;
          this.selected.clear();
          this.expanded.clear();
          this.filters.teamEnabled = '';
          this.stats = {};
          this.page = 1;
        }
      }
      if (!this.canManageTeams()) { this.teamId = ''; this.filters.teamEnabled = ''; }
      if (!this.container) return;
      clearTimeout(this.inputTimer);
      this.loadQuotaOverview();
      const nextViewMode = this.shouldUseModelsView() ? 'models' : 'providers';
      const directory = this.container.querySelector('.aml-directory');
      // 操作后的刷新保留当前列表与已加载模型，不闪骨架屏、不清空展开状态
      const keepRendered = options.silent === true && !teamChanged && nextViewMode === this.viewMode
        && Boolean(directory.querySelector?.('.aml-provider, .aml-card'));
      const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
      const focusKey = keepRendered && activeElement && directory.contains(activeElement)
        ? { action: activeElement.dataset?.action, id: activeElement.dataset?.id } : null;
      const scrollY = keepRendered && typeof window.scrollY === 'number' ? window.scrollY : null;
      this.viewMode = nextViewMode;
      const generation = ++this.generation;
      if (!keepRendered) {
        this.groups.clear();
        this.flatItems = [];
      }
      this.renderTeams();
      this.syncControls();
      directory.setAttribute('aria-busy', 'true');
      if (!keepRendered) {
        directory.innerHTML = this.skeleton();
        this.container.querySelector('.aml-directory-pages').innerHTML = '';
      }
      try {
        const reqLimit = this.viewMode === 'models' ? this.modelLimit : this.limit;
        const data = await this.request(this.query(this.viewMode, { limit: String(reqLimit) }));
        if (generation !== this.generation || !this.container) return;
        if (this.viewMode === 'models') {
          this.flatItems = data.items || [];
          this.providers = data.providers || [];
        } else {
          this.providers = data.items || data.providers || [];
        }
        this.gateways = Array.isArray(data.gateways) ? data.gateways : [];
        this.total = Number(data.total ?? (this.viewMode === 'models' ? this.flatItems.length : this.providers.length));
        this.page = Number(data.page || this.page);
        this.stats = data.stats || {};
        this.renderTeams();
        this.updateOptions(data);
        const providerCount = this.stats.provider_count ?? this.providers.length;
        const modelCount = this.stats.model_count ?? this.stats.total_models ?? this.stats.models ?? '—';
        this.renderListSummary(providerCount, modelCount);
        this.renderDirectory();
        window.CrewRouterStatsBento?.renderAdminModelLibraryPills(this);
        if (focusKey?.action) {
          const match = [...directory.querySelectorAll('[data-action]')].find(el => el.dataset.action === focusKey.action && String(el.dataset.id || '') === String(focusKey.id || ''));
          match?.focus?.({ preventScroll: true });
        }
        if (scrollY !== null && typeof window.scrollTo === 'function') window.scrollTo(0, scrollY);
        if (this.viewMode === 'providers') {
          const expandedItems = this.providers.filter(provider => this.expanded.has(providerId(provider)));
          if (keepRendered) {
            for (const provider of expandedItems) {
              const pid = providerId(provider);
              if (this.groups.has(pid)) this.renderProvider(pid);
            }
          }
          await Promise.all(expandedItems.map(provider => {
            const pid = providerId(provider);
            const cachedPage = this.groups.get(pid)?.page || 1;
            return this.loadProvider(pid, cachedPage, { silent: keepRendered });
          }));
        }
      } catch (error) {
        if (generation !== this.generation || error.name === 'AbortError' || !this.container) return;
        if (keepRendered) {
          this.notice(error.message || tr('加载失败'), true);
          return;
        }
        directory.innerHTML = `<div class="aml-empty"><strong>${html(tr('供应商目录加载失败'))}</strong><p>${esc(error.message)}</p>${button('refresh', tr('重试'))}${button('manage-providers', tr('进入供应商管理'))}</div>`;
      } finally {
        if (generation === this.generation && this.container) directory.setAttribute('aria-busy', 'false');
      }
    }

    updateOptions(data) {
      this.optionData = data;
      const providers = data.provider_options || data.providers || this.providers;
      const providerItems = providers.map(p => ({
        value: providerId(p),
        label: p.provider_name ?? p.name ?? p.provider
      }));
      const seriesItems = (data.series_options || []).length
        ? data.series_options.map(item => {
          if (typeof item !== 'object' || !item) {
            const name = String(item ?? '');
            return { value: name, label: name, name, series: name, model_series: name, series_icon_url: '', icon_url: '' };
          }
          const name = String(item.value ?? item.name ?? item.series ?? '');
          return {
            ...item,
            value: name,
            label: String(item.label ?? item.name ?? name),
            name: String(item.name || name),
            series: String(item.series || item.model_series || name),
            model_series: String(item.model_series || item.series || name),
            series_icon_url: item.series_icon_url || item.icon_url || '',
            icon_url: item.icon_url || ''
          };
        })
        : (data.series || []).map(item => {
          if (typeof item !== 'object' || !item) {
            const name = String(item ?? '');
            return { value: name, label: name, name, series: name, model_series: name, series_icon_url: '', icon_url: '' };
          }
          const name = String(item.value ?? item.name ?? item.series ?? '');
          return {
            ...item,
            value: name,
            label: String(item.label ?? item.name ?? name),
            name: String(item.name || name),
            series: String(item.series || item.model_series || name),
            model_series: String(item.model_series || item.series || name),
            series_icon_url: item.series_icon_url || item.icon_url || '',
            icon_url: item.icon_url || ''
          };
        });
      const tags = new Map();
      providers.forEach(p => (p.tags || []).forEach(tg => tags.set(String(tg.id), tg.name)));
      const tagItems = [...tags].map(([id, name]) => ({ value: id, label: name }));

      if (this.filterBar) {
        this.filterBar.setOptions('provider', providerItems);
        this.filterBar.setOptions('series', seriesItems);
        this.filterBar.setOptions('tag', tagItems);
      }
      this.syncControls();
    }

    skeleton(count = 4) {
      return `<div class="aml-skeleton-grid" role="status" aria-label="${html(tr('正在加载供应商目录…'))}">${'<div class="aml-skeleton"></div>'.repeat(count)}</div>`;
    }

    renderDirectory() {
      const directory = this.container.querySelector('.aml-directory');
      if (this.viewMode === 'models') {
        const cards = this.flatItems.map(model => this.card(model)).join('');
        directory.innerHTML = cards
          ? `<div class="model-library-list aml-model-grid aml-flat-grid">${cards}</div>`
          : `<div class="aml-empty"><strong>${html(tr('没有符合条件的模型'))}</strong><p>${html(tr('清空筛选，或调整搜索条件。'))}</p>${button('reset', tr('清空筛选'))}${button('manage-providers', tr('供应商管理'))}</div>`;
        this.container.querySelector('.aml-directory-pages').innerHTML = this.pagination(this.page, this.modelLimit, this.total, 'directory-page');
        window.FluentIcons?.mount(directory);
        this.renderSelection();
        this.refreshVisibleUptime();
        return;
      }
      const gatewayById = new Map((this.gateways || []).map(gw => [String(gw.id), gw]));
      const renderedGateways = new Set();
      const chunks = [];
      for (const provider of this.providers) {
        const gatewayId = provider.gateway_id ? String(provider.gateway_id) : '';
        if (gatewayId && !renderedGateways.has(gatewayId)) {
          renderedGateways.add(gatewayId);
          const gatewayMeta = gatewayById.get(gatewayId) || {
            id: gatewayId,
            name: provider.gateway_name || tr('网关系统'),
            type: provider.gateway_type || '',
            enabled: true,
          };
          const children = this.providers.filter(item => item.gateway_id && String(item.gateway_id) === gatewayId);
          chunks.push(`<div class="aml-gateway-group" data-gateway-group="${esc(gatewayId)}">${window.AdminLibraryConsoleView.gateway ? window.AdminLibraryConsoleView.gateway(this, gatewayMeta) : ''}${children.map(child => window.AdminLibraryConsoleView.provider(this, child)).join('')}</div>`);
          continue;
        }
        if (gatewayId) continue;
        chunks.push(window.AdminLibraryConsoleView.provider(this, provider));
      }
      const scopeTeam = this.teams.find(t => String(t.id ?? t.team_id) === String(this.teamId));
      const groupTitle = this.teamId ? (scopeTeam?.name ?? scopeTeam?.team_name ?? `TEAM ${this.teamId}`) : tr('全部模型');
      const providerTotal = this.stats?.provider_count ?? this.providers.length;
      directory.innerHTML = `<div class="model-library-team aml-directory-group"><div class="model-library-team-header aml-directory-group-header" data-action="toggle-directory-group" role="button" tabindex="0" aria-expanded="true"><span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span><h3>${esc(groupTitle)}</h3><span class="ml-header-spacer"></span><span class="ml-provider-model-count">${html('{count} 个供应商', { count: providerTotal })}</span></div><div class="model-library-team-content aml-directory-providers">${chunks.join('') || `<div class="aml-empty"><strong>${html(tr('没有符合条件的供应商'))}</strong><p>${html(tr('清空筛选，或进入供应商管理添加供应商。'))}</p>${button('reset', tr('清空筛选'))}${button('manage-providers', tr('供应商管理'))}</div>`}</div></div>`;
      this.container.querySelector('.aml-directory-pages').innerHTML = this.pagination(this.page, this.limit, this.total, 'directory-page');
      window.FluentIcons?.mount(directory);
      window.CrewRouterQuotaStats?.syncSummaries?.('admin');
      this.refreshVisibleUptime();
    }

    providerElement(id) {
      return [...(this.container?.querySelectorAll('.aml-provider') || [])].find(element => element.dataset.provider === String(id));
    }

    pagination(page, limit, total, action, id = '') {
      const pages = Math.max(1, Math.ceil(total / limit));
      if (pages <= 1) return '';
      return `<div class="aml-pagination">${button(action, tr('上一页'), `data-page="${page - 1}" data-id="${esc(id)}" ${page <= 1 ? 'disabled' : ''}`)}<span>${html(tr('第 {page} / {pages} 页，共 {total} 个'), { page, pages, total })}</span>${button(action, tr('下一页'), `data-page="${page + 1}" data-id="${esc(id)}" ${page >= pages ? 'disabled' : ''}`)}</div>`;
    }

    async loadProvider(id, page = 1, options = {}) {
      const generation = this.generation;
      const token = {};
      const previous = this.groups.get(id);
      this.groups.set(id, { ...previous, token, loading: true });
      const element = this.providerElement(id);
      if (!element) return;
      const grid = element.querySelector('.aml-model-grid');
      const showSkeleton = !options.silent || !grid?.querySelector?.('.aml-card');
      if (showSkeleton) {
        grid.innerHTML = `<div class="aml-skeleton-grid" role="status" aria-label="${html(tr('正在加载模型…'))}">${'<div class="aml-skeleton"></div>'.repeat(3)}</div>`;
        element.querySelector('.aml-model-pages').innerHTML = '';
      }
      try {
        const data = await this.request(this.query('models', { provider: id, page: String(page), limit: String(this.modelLimit) }));
        if (generation !== this.generation || this.groups.get(id)?.token !== token || !this.container) return;
        this.groups.set(id, { items: data.items || [], page: Number(data.page || page), limit: Number(data.limit || this.modelLimit), total: Number(data.total ?? data.items?.length ?? 0), token });
        this.renderProvider(id, { animate: !options.silent });
      } catch (error) {
        if (generation !== this.generation || this.groups.get(id)?.token !== token || error.name === 'AbortError') return;
        if (options.silent && previous?.items?.length) {
          this.groups.set(id, { ...previous, loading: false });
          return;
        }
        this.groups.set(id, { token, items: [], error: error.message });
        const current = this.providerElement(id);
        if (current) current.querySelector('.aml-model-grid').innerHTML = `<div class="aml-empty"><p>${html(tr('模型加载失败：{error}'), { error: error.message })}</p>${button('retry-provider', tr('重试'), `data-id="${esc(id)}"`)}</div>`;
      }
    }

    renderProvider(id, options = {}) {
      const group = this.groups.get(id);
      const element = this.providerElement(id);
      if (!group || !element) return;
      const summaryEl = element.querySelector('[data-provider-test-summary]');
      if (summaryEl && window.AdminLibraryConsoleView?.providerTestSummary) {
        const summary = window.AdminLibraryConsoleView.providerTestSummary(group.items);
        if (summary) {
          summaryEl.hidden = false;
          summaryEl.dataset.variant = summary.variant;
          summaryEl.textContent = summary.text;
          summaryEl.title = summary.title;
        }
      }
      const grid = element.querySelector('.aml-model-grid');
      grid.innerHTML = group.items.map(model => this.card(model)).join('') || `<div class="aml-empty">${html(tr('该供应商下暂无符合条件的模型。可清空筛选或通过「同步模型」添加。'))}</div>`;
      if (options.animate && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        grid.querySelectorAll('.aml-card').forEach((cardEl, index) => {
          const delay = Math.min(index * 35, 420);
          cardEl.style.animationDelay = `${delay}ms`;
          cardEl.classList.add('aml-card-stagger-in');
        });
      }
      element.querySelector('.aml-model-pages').innerHTML = this.pagination(group.page, group.limit, group.total, 'model-page', id);
      window.FluentIcons?.mount(element);
      this.renderSelection();
      this.scheduleRefreshVisibleUptime();
    }

    // 批量合并多个供应商并发渲染完成后的刷新请求，避免每来一个供应商就全量重画一次 uptime。
    scheduleRefreshVisibleUptime() {
      if (this._uptimeRefreshScheduled || !this.container) return;
      this._uptimeRefreshScheduled = true;
      const run = () => {
        this._uptimeRefreshScheduled = false;
        this.refreshVisibleUptime();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 0);
    }

    refreshVisibleUptime() {
      if (!this.container) return;
      const cards = [...this.container.querySelectorAll('.ml-card-uptime[data-uptime-model]')];
      const ids = cards.map(el => el.dataset.uptimeModel).filter(Boolean);
      if (!ids.length) return;
      const renderOne = el => {
        const id = el.dataset.uptimeModel;
        const summary = this.app?._uptimeCache?.[id] || null;
        const next = window.AdminLibraryConsoleView?.uptimeHtml?.(id, el.dataset.uptimeName || id, summary);
        if (!next) return;
        // 内容未变化时不替换 DOM 节点（初始卡片本就是 summary=null 的输出）。
        if (el.__crUptimeHtml !== undefined) {
          if (el.__crUptimeHtml === next) return;
        } else if (!summary) {
          el.__crUptimeHtml = next;
          return;
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = next;
        const fresh = tmp.firstElementChild;
        if (fresh) {
          fresh.__crUptimeHtml = next;
          el.replaceWith(fresh);
        }
      };
      cards.forEach(renderOne);
      this._uptimeRequestedIds ||= new Set();
      const toFetch = ids.filter(id => !this.app?._uptimeCache?.[id] && !this._uptimeRequestedIds.has(id));
      if (toFetch.length && typeof this.app?._loadModelUptimeForIds === 'function') {
        toFetch.forEach(id => this._uptimeRequestedIds.add(id));
        Promise.resolve(this.app._loadModelUptimeForIds(toFetch)).then(() => {
          if (!this.container) return;
          this.container.querySelectorAll('.ml-card-uptime[data-uptime-model]').forEach(renderOne);
        }).catch(() => {}).finally(() => {
          toFetch.forEach(id => this._uptimeRequestedIds?.delete(id));
        });
      }
    }

    card(model) {
      return window.AdminLibraryConsoleView.card(this, model);
    }

    renderSelection() {
      if (!this.container) return;
      const selection = this.container.querySelector('.aml-selection');
      if (selection) selection.hidden = !this.selected.size;
      this.container.querySelector('[data-selection-count]').textContent = this.selected.size ? tr('已选择 {count} 个模型（含其他页）', { count: this.selected.size }) : tr('未选择模型');
      this.container.querySelectorAll('[data-batch]').forEach(control => { control.disabled = !this.selected.size || this.busy; });
      this.container.querySelectorAll('[data-select]').forEach(control => {
        control.checked = this.selected.has(control.dataset.select);
        control.disabled = this.busy;
        control.closest('.aml-card').classList.toggle('is-selected', control.checked);
        control.closest('.aml-card').classList.toggle('selected', control.checked);
      });
      this.container.querySelectorAll('[data-action="toggle-model"], [data-action="toggle-provider"]').forEach(control => {
        const locked = control.dataset.systemLocked === 'true';
        control.disabled = this.busy || locked;
        if (control.hasAttribute('aria-checked')) return;
        control.setAttribute('aria-checked', control.checked || control.hasAttribute('checked') ? 'true' : 'false');
      });
      this.container.querySelectorAll('[data-action="team"], [data-action="select-page"], [data-action="clear-selection"]').forEach(control => { control.disabled = this.busy; });
    }

    notice(message, error = false) {
      if (!this.container) return;
      const notice = this.container.querySelector('.aml-notice');
      notice.hidden = false;
      notice.classList.toggle('is-error', error);
      notice.textContent = message;
    }

    findModel(id) {
      const flat = this.flatItems?.find(item => modelId(item) === String(id));
      if (flat) return flat;
      for (const group of this.groups.values()) {
        const model = group.items?.find(item => modelId(item) === String(id));
        if (model) return model;
      }
      return null;
    }

    setSwitchState(el, checked) {
      if (!el) return;
      el.toggleAttribute('checked', checked);
      el.setAttribute('aria-checked', String(checked));
      if (el.dataset) el.dataset.enabled = String(!checked);
      const input = el.querySelector?.('input[type="checkbox"]');
      if (input) input.checked = checked;
    }

    syncModelSwitches() {
      if (!this.container?.querySelectorAll) return;
      this.container.querySelectorAll('blora-switch[data-action="toggle-model"][data-id]').forEach(sw => {
        const model = this.findModel(sw.dataset.id);
        if (!model) return;
        const enabled = this.teamId ? bool(model.team_enabled) : bool(model.system_enabled ?? model.enabled);
        this.setSwitchState(sw, enabled);
      });
    }

    syncProviderSwitches() {
      if (!this.container?.querySelectorAll) return;
      const byId = new Map((this.providers || []).map(item => [providerId(item), item]));
      this.container.querySelectorAll('blora-switch[data-action="toggle-provider"][data-id]').forEach(sw => {
        const item = byId.get(String(sw.dataset.id));
        if (!item) return;
        this.setSwitchState(sw, window.AdminLibraryConsoleView.providerSwitchChecked(this, item));
      });
    }

    syncSwitches() {
      this.syncModelSwitches();
      this.syncProviderSwitches();
    }

    applyModelEnabled(ids, enabled) {
      const wanted = new Set(ids.map(String));
      const seen = new Set();
      const apply = model => {
        if (!model || !wanted.has(modelId(model)) || seen.has(model)) return;
        seen.add(model);
        if (this.teamId) model.team_enabled = enabled;
        else { model.system_enabled = enabled; model.enabled = enabled; }
        model.effective_available = enabled && model.provider_enabled !== false && (!this.teamId || bool(model.system_enabled));
      };
      (this.flatItems || []).forEach(apply);
      for (const group of this.groups.values()) (group.items || []).forEach(apply);
    }

    async setEnabled(ids, enabled, single = false, range = tr('选中模型')) {
      if (!ids.length || this.busy) { this.syncSwitches(); return; }
      ids = [...new Set(ids)];
      const generation = this.generation;
      const teamId = this.canManageTeams() ? this.teamId : '';
      const team = this.teams.find(item => String(item.id ?? item.team_id) === teamId);
      const teamName = team?.name ?? team?.team_name ?? teamId;
      const actionText = teamId ? (enabled ? tr('授权') : tr('取消')) : (enabled ? tr('启用') : tr('关闭'));
      const warning = !enabled ? (teamId ? tr('\n取消授权后相关 API Key 模型绑定将被清理。') : tr('\n关闭后相关 API Key 模型绑定将被清理。')) : '';
      const confirmText = teamId
        ? `${tr('确定{action}{count} 个模型的 TEAM「{team}」授权？', { action: actionText, count: ids.length, team: teamName })}\n${tr('范围：{range}', { range })}。${warning}`
        : `${tr('确定{action}{count} 个模型的全局启用状态？', { action: actionText, count: ids.length })}\n${tr('范围：{range}', { range })}。${warning}`;
      if ((!enabled || !single) && !await window.confirm(confirmText)) { this.syncSwitches(); return; }
      if (generation !== this.generation || teamId !== (this.canManageTeams() ? this.teamId : '')) { this.syncSwitches(); this.notice(tr('范围已变更，请重新执行操作。'), true); return; }
      this.busy = true;
      this.mutating = true;
      this.renderSelection();
      let result;
      try {
        let url = '/api/admin/models/batch-update';
        let method = 'POST';
        let body = { ids, enabled };
        if (teamId) {
          url = `/api/admin/teams/${encodeURIComponent(teamId)}/models/${single ? encodeURIComponent(ids[0]) : 'batch'}`;
          method = single ? 'PUT' : 'POST';
          body = single ? { enabled } : { modelIds: ids, enabled };
        }
        result = await this.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        this.applyModelEnabled(ids, enabled);
        this.app._invalidateAdminProviderModelsCache?.();
        this.app._notifyModelsCatalogChanged?.();
        this.container?.dispatchEvent(new CustomEvent('admin-model-library:changed', { bubbles: true, detail: { teamId: teamId || null, modelIds: ids, enabled, result } }));
      } catch (error) {
        this.notice(tr('操作失败：{error}，请刷新确认状态后重试。', { error: error.message }), true);
      } finally {
        this.busy = false;
        this.mutating = false;
        this.syncSwitches();
        this.renderSelection();
      }
      if (result) {
        await this.load({ silent: true });
        const baseNotice = teamId
          ? (enabled ? tr('已授权 {count} 个模型给 TEAM「{team}」。', { count: result.updated ?? ids.length, team: teamName }) : tr('已取消 {count} 个模型的 TEAM「{team}」授权。', { count: result.updated ?? ids.length, team: teamName }))
          : tr('已{action} {count} 个模型。', { action: tr(enabled ? '启用' : '关闭'), count: result.updated ?? ids.length });
        this.notice(result.cleared_keys ? `${baseNotice}${tr('清理 {keys} 个 Key 绑定。', { keys: result.cleared_keys })}` : baseNotice);
      }
    }

    async collectModelIds(provider = null) {
      const generation = this.generation;
      const ids = new Set();
      const signature = JSON.stringify({ teamId: this.teamId, filters: this.filters });
      const extra = provider ? { provider, q: '', series: '', tag: '', test: '', systemEnabled: '', teamEnabled: '' } : {};
      for (let page = 1; ; page++) {
        const data = await this.request(this.query('models', { ...extra, page: String(page), limit: '200' }));
        if (generation !== this.generation || signature !== JSON.stringify({ teamId: this.teamId, filters: this.filters })) throw new Error(tr('范围已变更，请重新执行批量操作'));
        const items = data.items || [];
        items.forEach(model => ids.add(modelId(model)));
        if (page * Number(data.limit || 200) >= Number(data.total || 0)) break;
        if (!items.length) throw new Error(tr('分页返回不完整，未执行批量操作'));
      }
      return [...ids];
    }

    async setProviderTeamAuthorized(id, enabled) {
      if (this.busy || !this.teamId || !this.canManageTeams()) { this.syncProviderSwitches(); return; }
      const generation = this.generation;
      const teamId = this.teamId;
      const item = this.providers.find(p => providerId(p) === id);
      const name = item?.name ?? item?.provider_name ?? id;
      const team = this.teams.find(entry => String(entry.id ?? entry.team_id) === String(teamId));
      const teamName = team?.name ?? team?.team_name ?? teamId;
      const warning = !enabled ? tr('\n取消授权后相关 API Key 模型绑定将被清理。') : '';
      const prompt = `${tr('确定{verb}供应商「{name}」下全部模型给 TEAM「{team}」？', { verb: enabled ? tr('授权') : tr('取消授权'), name, team: teamName })}${warning}`;
      if (!await window.confirm(prompt)) { this.syncProviderSwitches(); return; }
      if (generation !== this.generation || teamId !== this.teamId) { this.syncProviderSwitches(); return; }
      this.busy = true;
      this.mutating = true;
      this.renderSelection();
      let result;
      try {
        result = await this.request(`/api/admin/teams/${encodeURIComponent(teamId)}/models/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled, provider: id })
        });
        this.app._invalidateAdminProviderModelsCache?.();
        this.app._notifyModelsCatalogChanged?.();
        this.container?.dispatchEvent(new CustomEvent('admin-model-library:changed', { bubbles: true, detail: { teamId, providerId: id, enabled, result } }));
      } catch (error) {
        this.notice(tr('操作失败：{error}，请刷新确认状态后重试。', { error: error.message }), true);
      } finally {
        this.busy = false;
        this.mutating = false;
        this.syncSwitches();
        this.renderSelection();
      }
      await this.load({ silent: true });
      if (result) {
        const base = enabled
          ? tr('已将供应商「{name}」的 {count} 个模型授权给 TEAM「{team}」。', { name, count: result.updated ?? 0, team: teamName })
          : tr('已取消供应商「{name}」下 {count} 个模型的 TEAM「{team}」授权。', { name, count: result.updated ?? 0, team: teamName });
        this.notice(result.cleared_keys ? `${base}${tr('清理 {keys} 个 Key 绑定。', { keys: result.cleared_keys })}` : base);
      }
    }

    async runAutoMultiplierOnce() {
      if (this._autoMultiplierRunning) return;
      const prompt = tr('确定立即手动激活一次自动倍率？将同步公开报价并更新符合规则的模型倍率。');
      if (!await window.confirm(prompt)) return;
      this._autoMultiplierRunning = true;
      const toast = (message, type = 'info') => {
        if (typeof this.app?.showToast === 'function') this.app.showToast(message, type);
        else this.notice(message, type === 'error');
      };
      toast(tr('正在执行一次自动倍率，同步报价可能需要几十秒，请稍候…'), 'info');
      try {
        const result = await this.request('/api/admin/billing-rates/run-now', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        toast(tr('已手动完成一次自动倍率调整，更新 {count} 个模型', { count: result.updated ?? 0 }), 'success');
        await this.load({ silent: true });
      } catch (error) {
        if (error.name !== 'AbortError') {
          toast(error.message || tr('自动倍率执行失败'), 'error');
          if (/尚未启用/.test(error.message || '') && await window.confirm(tr('自动倍率当前未启用，是否前往「系统设置 → 计费与倍率」开启？'))) {
            try {
              await this.app.navigateTo('adminSettings');
              this.app.showAdminSettingsCategory?.('billing');
            } catch (_) { /* 导航失败保持原页面 */ }
          }
        }
      } finally {
        this._autoMultiplierRunning = false;
      }
    }

    async batchRange(enabled, provider) {
      if (this.busy || this.collecting || (provider && (!this.teamId || !this.canManageTeams()))) return;
      this.collecting = true;
      let ids;
      try { ids = await this.collectModelIds(provider); } finally { this.collecting = false; }
      if (!ids.length) { this.notice(tr('该范围没有模型可操作。')); return; }
      const item = this.providers.find(item => providerId(item) === provider);
      const range = provider ? tr('供应商「{name}」全部模型（不受当前筛选限制）', { name: item?.name ?? item?.provider_name ?? provider }) : tr('当前筛选匹配的全部模型（跨所有分页）：{filters}', { filters: Object.entries(this.filters).filter(([key, value]) => value && key !== 'sort').map(([key, value]) => `${key}=${value}`).join(', ') || tr('无筛选') });
      await this.setEnabled(ids, enabled, false, range);
    }

    async openManager(kind, id) {
      if (kind === 'teams' && !this.canManageTeams()) return;
      if (typeof this.app.openLibraryManager !== 'function') throw new Error(tr('管理面板尚未接入，请联系管理员'));
      await this.app.openLibraryManager(kind, id || undefined);
    }

    async catalogChanged(options = {}) {
      if (this.mutating) return;
      if (this.catalogPromise) return this.catalogPromise;
      this.catalogPromise = this.refreshCatalog(options).finally(() => { this.catalogPromise = null; });
      return this.catalogPromise;
    }

    async refreshCatalog(options) {
      if (options.teams) await this.loadTeams();
      if (options.clearSelection) this.selected.clear();
      await this.load({ silent: true });
    }

    onInput(event) {
      const target = event.target.closest('blora-search[data-filter]') || event.target;
      this.debug('input', { target: target.id || target.dataset.filter || target.tagName, value: target.value });
      if (target.matches('[data-team-search]')) {
        this.renderTeams(target.value.trim());
        return;
      }
      if (!target.matches('input[data-filter], blora-search[data-filter]')) return;
      this.filters[target.dataset.filter] = target.value.trim();
      clearTimeout(this.inputTimer);
      this.inputTimer = setTimeout(() => { this.page = 1; this.load(); }, 250);
    }

    onSelect(event) {
      const target = event.target;
      this.debug('select', { target: target.id || target.tagName, value: event.detail?.value ?? target.value, open: event.detail?.open });
      if (target.matches('blora-select[data-filter]')) {
        this.filters[target.dataset.filter] = target.value;
        this.page = 1;
        this.load();
      } else if (target.matches('blora-dropdown')) {
        const value = String(event.detail?.value || '');
        if (!value.startsWith('admin-library:')) return;
        try {
          const [action, id] = JSON.parse(decodeURIComponent(value.slice(14)));
          this.onClick({ target: { closest: () => ({ dataset: { action, id } }) }, libraryMenu: target });
        } catch (error) {
          this.notice(tr('操作失败，请重试。'), true);
        }
      }
    }

    onChange(event) {
      const target = event.target;
      this.debug('change', { target: target.id || target.dataset.action || target.dataset.filter || target.tagName, value: target.value, checked: target.checked });
      if (target.closest?.('blora-switch[data-action="toggle-model"], blora-switch[data-action="toggle-provider"]')) return;
      if (target.matches('[data-select]')) {
        if (target.checked) this.selected.add(target.dataset.select);
        else this.selected.delete(target.dataset.select);
        this.renderSelection();
      } else if (target.matches('select[data-filter], blora-select[data-filter]')) {
        const key = target.dataset.filter;
        const value = target.value;
        if (this.filters[key] === value) return;
        this.filters[key] = value;
        this.page = 1;
        this.load();
      }
    }

    async onClick(event) {
      const control = event.target.closest('[data-action]');
      if (!control || !this.container?.contains(event.libraryMenu || control) || control.disabled) return;
      const action = control.dataset.action;
      const id = control.dataset.id;
      this.debug('click', { action, id: id || null, target: event.target?.id || event.target?.tagName });
      try {
        if (action === 'team') {
          if (this.busy || !this.canManageTeams()) return;
          this.app._writeAdminHash?.('adminModelLibrary', { teamId: control.dataset.team || null });
          const teamMore = this.container.querySelector('.aml-team-more');
          if (teamMore) teamMore.open = false;
          await this.load({ teamId: control.dataset.team });
        } else if (action === 'toggle-more-filters') {
          const details = this.container.querySelector('.aml-more-filters');
          if (details) details.open = !details.open;
          this.moreFiltersOpen = !!details?.open;
          this.syncMoreFilters();
        } else if (action === 'sticky-team') {
          this.container.querySelector('.aml-scope')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
          const teamMore = this.container.querySelector('.aml-team-more');
          if (teamMore && this.canManageTeams()) teamMore.open = true;
        } else if (action === 'add-provider') { await this.app.showAddProviderWizard('library'); }
        else if (action === 'add-gateway') { await this.app.showAddGatewayWizard?.('library'); }
        else if (action === 'edit-gateway') { await this.app.editGatewayById?.(id, 'library'); }
        else if (action === 'sync-gateway') {
          this.mutating = true;
          try { await this.app.syncGateway?.(id); } finally { this.mutating = false; }
          await this.load({ silent: true });
        }
        else if (action === 'toggle-gateway') {
          if (this._toggleLock) { this.setSwitchState(control, control.dataset.enabled !== 'true'); return; }
          this._toggleLock = true;
          try {
            const enabled = control.dataset.enabled === 'true';
            if (!enabled && !await window.confirm(tr('关闭此网关？将禁用其全部子供应商，影响所有 TEAM 的调用。'))) { this.setSwitchState(control, !enabled); return; }
            await this.app.toggleGateway?.(id, enabled);
            await this.load({ silent: true });
          } finally { this._toggleLock = false; }
        }
        else if (action === 'delete-gateway') {
          const deleted = await this.app.deleteGateway?.(id);
          if (deleted) await this.load({ silent: true });
        }
        else if (action === 'add-model') { this.app.showAddModelModal(); }
        else if (action === 'create-team') { if (!this.canManageTeams()) return; await this.openManager('teams'); this.app.showCreateTeamModal(); }
        else if (action === 'system-enable') { this.filters.q = id; this.filters.provider = ''; this.filters.series = ''; this.filters.tag = ''; this.filters.test = ''; this.filters.systemEnabled = ''; this.app._writeAdminHash?.('adminModelLibrary', { teamId: null }); await this.load({ teamId: null }); this.notice(tr('已切换全部模型，请启用系统模型后返回 TEAM 配置。')); }
        else if (action === 'trace-model') window.ModelTrace?.open(id);
        else if (action === 'trace-provider') window.ModelTrace?.open(null, { providerId: id });
        else if (action === 'uptime-model') await this.app.showModelUptimeDetail(id, this.findModel(id) || id);
        else if (action === 'quota-provider') { await this.app.checkProviderQuota(id); }
        else if (action === 'quota-history') window.CrewRouterQuotaStats?.open('admin');
        else if (action === 'refresh-quotas') await this.refreshProviderQuota();
        else if (action === 'toggle-quota-section') {
          const section = control.closest('.ml-model-quota-section');
          if (section) {
            const collapsed = section.classList.toggle('collapsed');
            control.setAttribute('aria-expanded', String(!collapsed));
          }
        }
        else if (action === 'toggle-provider') {
          if (this._toggleLock) { this.syncProviderSwitches(); return; }
          if (this.teamId && this.canManageTeams()) {
            this._toggleLock = true;
            try { await this.setProviderTeamAuthorized(id, control.dataset.enabled === 'true'); }
            finally { this._toggleLock = false; }
            return;
          }
          this._toggleLock = true;
          try {
            const enabled = control.dataset.enabled === 'true';
            if (!enabled && !await window.confirm(tr('关闭此供应商？将影响所有 TEAM 的调用。'))) { this.syncProviderSwitches(); return; }
            this.mutating = true;
            try { await this.app.toggleProviderEnabled(id, enabled); } finally { this.mutating = false; }
            await this.load({ silent: true });
          } finally { this._toggleLock = false; }
        } else if (['enable-provider', 'disable-provider', 'enable-filtered', 'disable-filtered'].includes(action)) {
          await this.batchRange(action.startsWith('enable'), action.endsWith('provider') ? id : null);
        } else if (action === 'run-auto-multiplier') await this.runAutoMultiplierOnce();
        else if (action === 'refresh') await this.load();
        else if (action === 'retry-teams') await this.loadTeams();
        else if (action === 'reset' || action === 'clear-filters') {
          Object.keys(this.filters).forEach(key => { this.filters[key] = key === 'sort' ? 'name' : ''; });
          this.manualView = false;
          this.page = 1;
          this.syncControls();
          await this.load();
        } else if (action === 'remove-filter') {
          const filter = control.dataset.filter;
          if (Object.prototype.hasOwnProperty.call(this.filters, filter)) {
            this.filters[filter] = filter === 'sort' ? 'name' : '';
            this.page = 1;
            this.syncControls();
            await this.load();
          }
        } else if (action === 'toggle-directory-group') {
          const groupEl = control.closest('.model-library-team');
          if (groupEl) {
            groupEl.classList.toggle('collapsed');
            control.setAttribute('aria-expanded', String(!groupEl.classList.contains('collapsed')));
          }
        } else if (action === 'expand') {
          const element = this.providerElement(id);
          if (!element) return;
          const expanded = !this.expanded.has(id);
          const content = element.querySelector('.aml-provider-content');
          control.setAttribute('aria-expanded', String(expanded));
          if (expanded) {
            this.expanded.add(id);
            element.classList.remove('collapsed');
            if (content) content.hidden = false;
            if (!this.groups.has(id)) await this.loadProvider(id);
            else if (!this.groups.get(id)?.loading) this.renderProvider(id, { animate: true });
          } else {
            this.expanded.delete(id);
            element.classList.add('collapsed');
            if (content) content.hidden = true;
          }
        } else if (action === 'model-page' || action === 'retry-provider') await this.loadProvider(id, Number(control.dataset.page || 1));
        else if (action === 'directory-page') { this.page = Number(control.dataset.page); await this.load(); }
        else if (action === 'select-page') {
          if (this.viewMode === 'models') {
            this.flatItems.forEach(model => this.selected.add(modelId(model)));
          } else {
            for (const provider of this.providers) {
              const key = providerId(provider);
              if (this.expanded.has(key)) this.groups.get(key)?.items?.forEach(model => this.selected.add(modelId(model)));
            }
          }
          this.renderSelection();
        } else if (action === 'clear-selection') { this.selected.clear(); this.renderSelection(); }
        else if (action === 'toggle-model') {
          if (this._toggleLock) return;
          this._toggleLock = true;
          try { await this.setEnabled([id], control.dataset.enabled === 'true', true); }
          finally { this._toggleLock = false; }
        }
        else if (action === 'enable' || action === 'disable') await this.setEnabled([...this.selected], action === 'enable');
        else if (action === 'manage-providers' || action === 'provider-manager') await this.openManager('providers', id);
        else if (action === 'manage-models' || action === 'model-manager') await this.openManager('models', id);
        else if (action === 'manage-teams') await this.openManager('teams', this.teamId);
        else if (action === 'edit-provider') { await this.app.editProviderById(id, 'library'); }
        else if (action === 'sync-provider') { await this.app.fetchProviderModels(id); }
        else if (action === 'test-provider') { await this.app.pingProvider(id); }
        else if (action === 'edit-model') {
          const summary = this.findModel(id);
          const params = new URLSearchParams({ page: '1', limit: '1', id });
          if (summary?.provider_id) params.set('provider', summary.provider_id);
          const data = await this.request(`/api/admin/models?${params}`);
          const model = (Array.isArray(data) ? data : data.items || []).find(item => String(item.id) === id);
          if (!model) throw new Error(tr('模型不存在，请刷新后重试'));
          this.app.editModel(model);
        } else if (action === 'test-model') {
          await this.app.testModel(id, null);
          await this.load({ silent: true });
        } else if (action === 'test-selected') {
          const ids = [...this.selected];
          if (!ids.length || !await window.confirm(tr('测试选中的 {count} 个模型？测试会发送真实请求并正常扣除积分。', { count: ids.length }))) return;
          await this.app._runBatchTest(ids, tr('正在测试选中的模型…'));
          await this.load({ silent: true });
        }
      } catch (error) {
        if (error.name !== 'AbortError') this.notice(error.message || tr('操作失败，请重试。'), true);
      }
    }
  }

  window.AdminModelLibrary = AdminModelLibrary;
})();
