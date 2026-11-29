// public/js/app/model-library-05-key-picker.js — extracted model library methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _applyUptimeCacheToDom(modelIds) {
      if (!this._uptimeCache) return;
      const ids = modelIds || Object.keys(this._uptimeCache);
      for (const id of ids) {
        const summary = this._uptimeCache[id];
        if (!summary) continue;
        document.querySelectorAll(`.model-uptime[data-uptime-model="${CSS.escape(String(id))}"], .ml-model-uptime[data-uptime-model="${CSS.escape(String(id))}"]`).forEach(el => {
          const name = el.getAttribute('data-uptime-name') || id;
          const wrap = document.createElement('div');
          const html = this._renderModelUptimeCompact(id, name, summary);
          // 控制台模型库用 ml- 前缀类名，避开共享 CSS
          setHTML(wrap, el.closest('#modelLibraryPage') ? this._renderLibraryUptime(id, name, summary, { compact: !el.closest('.binding-uptime') }) : html);
          const next = wrap.firstElementChild;
          if (next) el.replaceWith(next);
        });
      }
    },

    async showModelUptimeDetail(modelId, modelName) {
      const title = document.getElementById('modelUptimeModalTitle');
      const body = document.getElementById('modelUptimeModalBody');
      if (!body) return;
      if (title) title.textContent = `${modelName || modelId}${t('· 调用状态（近 24 小时）')}`;
      setHTML(body, pageLoadingHtml(t('加载中...'), { compact: true }));
      this.showModal('modelUptimeModal');
      try {
        const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/uptime?days=${this._uptimeDays}`);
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
        setHTML(body, this._renderModelUptimeDetailHtml(data, modelName || modelId));
      } catch (e) {
        setHTML(body, `${'<div class="empty-state"><p style="color:var(--destructive);">' + t('加载失败：')}${escapeHtml(e.message || e)}</p></div>`);
      }
    },

    _renderModelUptimeDetailHtml(data, modelName) {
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
      return `
        <div class="model-uptime-detail">
          <div class="model-uptime-detail-header">
            <div class="model-uptime-detail-title">
              <span>${escapeHtml(modelName || data.model_id || t('模型'))}</span>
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
            <span><i class="ok"></i>正常 (&lt;1% 失败)</span>
            <span><i class="degraded"></i>降级 (1–5%)</span>
            <span><i class="outage"></i>异常 (≥5%)</span>
            <span><i class="none"></i>无流量</span>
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
            ? `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="ghost" data-size="sm" data-icon-only aria-label="${escapeHtml(triggerLabel)}" title="${escapeHtml(triggerLabel)}"><span data-icon="more-horizontal" aria-hidden="true"></span></button>`
            : `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="${options.variant || 'secondary'}" data-size="sm" data-icon="chevron-down" data-icon-position="end" aria-label="${escapeHtml(triggerLabel)}">
            <span>${escapeHtml(triggerLabel)}</span>
          </button>`}
          ${menuItems}
        </blora-dropdown>`;
    },

    // 顶部操作栏「更多」菜单：标签随显示已隐藏 / 排序模式 / 连通性检测状态整体重绘

    _renderLibraryHeaderMoreMenu() {
      const host = document.getElementById('libraryMoreDropdown');
      if (!host) return;
      const hiddenCount = this._libraryData ? this._countLibraryHidden().total : 0;
      const items = [
        { label: t('展开全部 Team'), onClick: 'app.expandAllTeams()' },
        { label: t('折叠全部 Team'), onClick: 'app.collapseAllTeams()' },
        { label: t('展开全部 供应商'), onClick: 'app.expandAllProviders()' },
        { label: t('折叠全部 供应商'), onClick: 'app.collapseAllProviders()' },
        { type: 'divider' },
        { label: t('测试全部模型'), onClick: 'app.testAllModels()' },
        { label: t('测试当前 Team'), onClick: 'app.testAllCurrentTeamModels()' },
        { label: t('测试当前供应商'), onClick: 'app.testAllCurrentProviderModels()' },
        { type: 'divider' },
        { label: this._libraryPingingAll ? t('检测中...') : t('一键检测连通性'), onClick: 'app.pingAllLibraryProviders()', disabled: !!this._libraryPingingAll },
        { type: 'divider' },
        { label: this.libraryShowHidden ? t('隐藏已隐藏项') : t('显示已隐藏'), onClick: 'app.toggleLibraryShowHidden()' },
        ...(this.libraryShowHidden && hiddenCount > 0 ? [{ label: t('清除隐藏'), onClick: 'app.clearLibraryHidden()' }] : []),
        { label: this.libraryReorderMode ? t('退出排序') : t('排序模式'), onClick: 'app.toggleLibraryReorderMode()' },
        ...(this.libraryReorderMode ? [{ label: t('重置排序'), onClick: 'app.resetLibraryOrder()' }] : []),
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
      if (!btn.querySelector('[data-icon="sliders-horizontal"], svg')) {
        const icon = document.createElement('span');
        icon.dataset.icon = 'sliders-horizontal';
        icon.setAttribute('aria-hidden', 'true');
        btn.insertBefore(icon, span);
      }
    },

    _handleLibraryMoreMenuSelect(event) {
      const value = event.detail?.value;
      if (!value || !String(value).startsWith('library-action:')) return;
      const action = decodeURIComponent(String(value).slice('library-action:'.length));
      if (!/^app\.[A-Za-z_$][\w$]*\(.*\)$/.test(action)) return;
      try {
        Function(`"use strict"; ${action}`).call(window);
      } catch (error) {
        console.error(t('模型库菜单操作失败:'), error);
      }
    },

    closeLibraryMoreMenus() {
      document.querySelectorAll('.ml-library-more-menu').forEach(menu => {
        menu.close?.();
      });
    },

    toggleLibraryMoreMenu(event, btn) {
      event.stopPropagation();
      btn?.closest('.ml-library-more-menu')?.toggle?.();
    },

    toggleTeam(teamIndex) {
      const teamEl = document.querySelector(`[data-team-index="${teamIndex}"]`);
      if (teamEl) {
        teamEl.classList.toggle('collapsed');
      }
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
      if (!providerEl.classList.contains('collapsed')) {
        providerEl.classList.add('collapsed');
        return;
      }

      // 展开状态：若尚未加载模型明细，则按需加载
      const teamId = providerEl.getAttribute('data-team-id');
      const providerId = providerEl.getAttribute('data-provider-id');
      const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
      if (!team || !provider) return;

      providerEl.classList.remove('collapsed');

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
            freshEl.classList.remove('collapsed');
            try { this._renderProviderModelsInto(freshEl, provider, team); } catch (renderErr) {
              console.warn(t('[模型库] 渲染已加载模型失败:'), renderErr);
            }
          }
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
        if (list) setHTML(list, `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`);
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
          freshEl.classList.remove('collapsed');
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
              setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">渲染失败，<a href="#" onclick="event.preventDefault();app._retryLoadProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
            }
          }
        }
        try { this._refreshProviderTestSummary(team, provider); } catch (_) { /* ignore */ }
        try { this._rebuildSeriesFilter(); } catch (_) { /* ignore */ }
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
          if (listEl) setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">加载失败，<a href="#" onclick="event.preventDefault();app._retryLoadProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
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

      // 取消之前的渐进渲染任务
      if (this._pendingProviderRenderRaf) {
        cancelAnimationFrame(this._pendingProviderRenderRaf);
        this._pendingProviderRenderRaf = null;
      }

      if (!provider.models_loaded || provider.models_query_key !== queryKey) {
        this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        return;
      }

      if (!provider.models || provider.models.length === 0) {
        const hasActiveFilter = this.librarySearch || this.librarySeriesFilter !== 'all' || this.libraryTestFilter !== 'all';
        setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text">${hasActiveFilter ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型')}</span></div>`);
        return;
      }

      const _buildItem = (m) => this._renderModelLibraryItem(m, team, currentModel, isProviderDisabled, { showProvider: false });
      setHTML(listEl, provider.models.map(m => _buildItem(m)).join('') + this._renderProviderPagination(team, provider));
      this._loadModelUptimeForIds(provider.models.map(m => m.model_id || m.id));

      // 更新计数显示
      const countEl = providerEl.querySelector('.ml-provider-model-count');
      if (countEl) {
        const displayCount = this.libraryShowHidden
          ? (provider.model_count ?? provider.pagination?.total ?? provider.models.length)
          : (provider.visible_model_count != null
            ? provider.visible_model_count
            : (provider.pagination?.total ?? provider.models.length));
        countEl.textContent = `${displayCount}${t('个模型')}`;
      }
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
          <button class="model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current - 1})">上一页</button>
          ${pageButtons}
          <button class="model-library-page-btn" ${pagination.has_next ? '' : 'disabled'} onclick="event.stopPropagation();app.loadProviderModelsPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current + 1})">下一页</button>
          <span class="model-library-page-summary">共 ${pagination.total} 个</span>
        </div>
      `;
    },

    async loadProviderModelsPage(teamId, providerId, page) {
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      if (!team || !provider) return;
      const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`);
      if (!providerEl) return;
      providerEl.classList.remove('collapsed');
      await this._loadProviderModels(team, provider, providerEl, { page, force: true });
    },

    // 加载所有供应商的模型明细（用于"测试全部模型"前置加载）

    async _ensureAllProviderModelsLoaded() {
      if (!this._libraryData) return;
      const tasks = [];
      for (const team of this._libraryData.teams || []) {
        for (const p of team.providers || []) {
          if (!p.models_loaded) {
            const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
            if (providerEl) tasks.push(this._loadProviderModels(team, p, providerEl));
          }
        }
      }
      if (tasks.length) await Promise.all(tasks);
    },

    // 加载指定 Team 下所有供应商的模型明细

    async _ensureTeamProviderModelsLoaded(team) {
      if (!team) return;
      const tasks = [];
      for (const p of team.providers || []) {
        if (!p.models_loaded) {
          const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
          if (providerEl) tasks.push(this._loadProviderModels(team, p, providerEl));
        }
      }
      if (tasks.length) await Promise.all(tasks);
    },

    // 对单个供应商下的模型应用搜索/系列/测试状态/排序筛选（与 filterAndRenderModelLibrary 同口径）

    _filterProviderModels(provider) {
      const search = this.librarySearch.toLowerCase();
      const series = this.librarySeriesFilter;
      const testFilter = this.libraryTestFilter;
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
      document.querySelectorAll('.model-library-team').forEach(el => el.classList.remove('collapsed'));
      this.closeLibraryMoreDropdown();
    },

    collapseAllTeams() {
      document.querySelectorAll('.model-library-team').forEach(el => el.classList.add('collapsed'));
      this.closeLibraryMoreDropdown();
    },

    async expandAllProviders() {
      this.closeLibraryMoreDropdown();
      // 展开全部供应商，并按需加载未加载明细的供应商
      const tasks = [];
      document.querySelectorAll('.model-library-provider').forEach(el => {
        el.classList.remove('collapsed');
        if (el.classList.contains('provider-disabled')) return;
        const teamId = el.getAttribute('data-team-id');
        const providerId = el.getAttribute('data-provider-id');
        const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
        const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
        if (provider && !provider.models_loaded) {
          tasks.push(this._loadProviderModels(team, provider, el));
        }
      });
      if (tasks.length) await Promise.all(tasks);
    },

    collapseAllProviders() {
      document.querySelectorAll('.model-library-provider').forEach(el => el.classList.add('collapsed'));
      this.closeLibraryMoreDropdown();
    },

    // ===== 模型库 Key 选择器 =====

    async _loadLibraryKeys() {
      const prevSelected = this._librarySelectedKeyId;
      this._libraryKeys = [];
      this._libraryKeysExpanded = false;
      this._libraryAllKeysClosed = false;
      this._libraryNoAiKeys = false;
      try {
        const res = await fetch('/api/user/api-keys');
        if (!res.ok) {
          this._librarySelectedKeyId = null;
          this._renderLibraryKeySelector();
          this._updateLibraryBindingBar();
          return;
        }
        const allKeys = await res.json();
        if (!Array.isArray(allKeys) || allKeys.length === 0) {
          this._librarySelectedKeyId = null;
          this._renderLibraryKeySelector();
          this._updateLibraryBindingBar();
          return;
        }
        // 已关闭（已禁用）的 Key 不进入模型库顶部的切换与绑定区域
        const aiKeys = allKeys.filter(k => this._keyHasAiCapability(k));
        const keys = aiKeys.filter(k => k.enabled !== false);
        this._libraryNoAiKeys = aiKeys.length === 0;
        this._libraryAllKeysClosed = aiKeys.length > 0 && keys.length === 0;
        this._libraryKeys = keys;

        // 优先保留用户已选 Key；否则选绑定了当前模型的 Key；否则选第一个
        const prevStillValid = prevSelected && keys.some(k => k.id === prevSelected);
        let selectedId;
        if (prevStillValid) {
          selectedId = prevSelected;
        } else if (this._libraryCurrentModel) {
          const activeKey = keys.find(k => String(k.current_model_id) === String(this._libraryCurrentModel.id));
          selectedId = activeKey ? activeKey.id : keys[0]?.id;
        } else {
          selectedId = keys[0]?.id;
        }
        this._librarySelectedKeyId = selectedId || null;

        // 选中的 Key 被关闭等原因导致切换时，以新选中 Key 的绑定为准，避免顶部信息与列表高亮不一致
        if (prevSelected && selectedId !== prevSelected) {
          const selectedKey = keys.find(k => k.id === selectedId);
          if (selectedKey) this._applyLibraryKeyCurrentModel(selectedKey);
        }

        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
      } catch (e) {
        console.warn(t('[模型库] 加载 API Keys 失败:'), e);
        this._updateLibraryBindingBar();
      }
    },

    _applyLibraryKeyCurrentModel(key) {
      if (key?.current_model_id) {
        this._libraryCurrentModel = {
          id: key.current_model_id,
          name: key.current_model_name || key.current_model_id,
          provider_name: key.current_model_provider_name || ''
        };
      } else {
        this._libraryCurrentModel = null;
      }
    },

    _getSelectedLibraryKey() {
      if (!this._librarySelectedKeyId) return null;
      return (this._libraryKeys || []).find(k => k.id === this._librarySelectedKeyId) || null;
    },

    _updateLibraryBindingBar() {
      if (this._libraryIsDemo === undefined && !this._libraryDemoProbe) {
        this._libraryDemoProbe = fetch('/api/config', { credentials: 'same-origin' })
          .then(r => (r.ok ? r.json() : {}))
          .then(cfg => { this._libraryIsDemo = !!cfg.demo; if (this._libraryIsDemo) this._updateLibraryBindingBar(); })
          .catch(() => { this._libraryIsDemo = false; });
      }
      const summary = document.getElementById('modelLibraryBindingSummary');
      if (!summary) return;

      const keys = this._libraryKeys || [];
      if (!keys.length) {
        // 区分为「一个 Key 都没有」与「Key 都被关闭」两种空态，引导动作才准确
        const allClosed = !!this._libraryAllKeysClosed;
        setHTML(summary, `
          <div class="binding-empty">
            <span class="binding-empty-icon" data-icon="key-round" aria-hidden="true"></span>
            <div class="binding-empty-title">${this._libraryNoAiKeys ? t('暂无具备 AI 功能的 API Key') : allClosed ? t('API Key 都已关闭') : t('还没有 API Key')}</div>
            <div class="binding-empty-desc">${this._libraryNoAiKeys ? t('请为密钥开放至少一个 AI 接口权限') : t('绑定模型前需要一个可用的 Key')}</div>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.navigateTo('apiKeys')">${this._libraryNoAiKeys ? t('去配置 AI 权限') : allClosed ? t('去启用 API Key') : t('去创建 API Key')}</button>
          </div>`);
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const key = this._getSelectedLibraryKey() || keys[0];
      const keyName = escapeHtml(key.name || 'API Key');
      // 绑定信息区：每项上为小标签、下为值，空值显示「未选择」
      const item = (label, valueHtml) => `<div class="ml-binding-item"><span class="ml-binding-item-label">${escapeHtml(label)}</span><span class="ml-binding-item-value">${valueHtml || `<span class="ml-binding-unset">${t('未选择')}</span>`}</span></div>`;
      const keyBtn = `<button type="button" class="blora-button binding-key-button" data-variant="secondary" data-size="sm"
                data-key-id="${key.id}"
                onclick="app.selectLibraryKey(${key.id}, event)"
                title="${t('再次点击打开菜单')}">${keyName}</button>`;
      // 当前 Key 按钮与下方完整的 Key 切换列表分开，列表放在状态时间线后。
      const keyValueHtml = `<span class="ml-binding-key-value">${keyBtn}</span>`;
      const keySwitchRow = `<div class="ml-binding-key-switch-row"><span id="libraryKeyChips" class="ml-key-switch"></span></div>`;
      const bindTarget = this._libraryBindTarget || 'default';
      const isHarnessMode = bindTarget !== 'default';
      const harnessMeta = isHarnessMode ? this._usageRequestSourceMeta(bindTarget) : null;
      const harnessBinding = isHarnessMode ? this._getKeyHarnessBinding(key, bindTarget) : null;

      // Harness 绑定模式：引导用户点选模型，同时保留独立的请求名映射管理。
      if (isHarnessMode) {
        const boundName = harnessBinding?.name || '';
        const iconHtml = this._harnessIconHtml(bindTarget, 16);
        setHTML(summary, `
          <div class="binding-active binding-harness-mode">
            <div class="binding-mode-banner">
              ${iconHtml}
              <span>正在为 <strong>${escapeHtml(harnessMeta.label)}</strong> 选择模型</span>
              <button type="button" class="blora-button binding-mode-exit" data-variant="ghost" data-size="sm" onclick="app.exitLibraryHarnessBindMode()">退出</button>
            </div>
            <div class="binding-key-row">
              ${item(t('Key'), `<span class="binding-key-name">${keyName}</span>`)}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('Harness'), `<span class="blora-tag binding-harness-tag" data-variant="neutral">${this._harnessIconHtml(bindTarget, 12)}${escapeHtml(harnessMeta.label)}</span>`)}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('模型'), boundName ? `<span class="binding-model-name">${escapeHtml(boundName)}</span>` : `<span class="binding-model-unset">${t('跟随默认 · 点击下方模型单独绑定')}</span>`)}
            </div>
            <div class="binding-hint">点击列表中的模型，仅影响 ${escapeHtml(harnessMeta.label)}；请求名映射可在当前 Key 菜单中管理。</div>
          </div>`);
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const currentMatchesKey = this._libraryCurrentModel
        && String(this._libraryCurrentModel.id) === String(key.current_model_id || this._libraryCurrentModel.id);
      const modelName = key.current_model_name
        || (currentMatchesKey ? this._libraryCurrentModel.name : '')
        || '';

      const harnessList = Array.isArray(key.harness_models) ? key.harness_models : [];
      const harnessChips = harnessList.length
        ? `<div class="binding-harness-chips">${harnessList.map(h => {
            const meta = this._usageRequestSourceMeta(h.harness);
            return `<button type="button" class="binding-harness-chip" style="--h-color:${meta.color};"
              title="${escapeHtml(meta.label)} → ${escapeHtml(h.name || h.model_id || '')}"
              onclick="event.stopPropagation();app.enterLibraryHarnessBindMode('${this._jsString(h.harness)}')">
              ${this._harnessIconHtml(h.harness, 12)}
              <span class="binding-harness-chip-label">${escapeHtml(meta.label)}</span>
              <span class="binding-harness-chip-model">${escapeHtml(h.name || h.model_id || '')}</span>
            </button>`;
          }).join('')}</div>`
        : '';

      // 无绑定模型时显示简洁提示
      if (!modelName) {
        setHTML(summary, `
          <div class="binding-active">
            <div class="binding-key-row">
              ${item(t('Key'), keyValueHtml)}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('供应商'), '')}
              <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
              ${item(t('模型'), '')}
            </div>
            ${keySwitchRow}
            ${harnessChips}
            <div class="binding-hint">在下方列表中点击一个模型即可绑定 · 再次点击 Key 可打开工具菜单</div>
          </div>`);
        this._renderLibraryKeySelector();
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const providerName = key.current_model_provider_name
        || (currentMatchesKey ? (this._libraryCurrentModel.provider_name || '') : '')
        || '';
      const speedMeta = this._renderBindingSpeedMeta(key);
      const modelId = key.current_model_id || '';
      const uptimeHtml = modelId
        ? `<div class="binding-uptime">${this._renderLibraryUptime(String(modelId), modelName, null)}</div>`
        : '';

      setHTML(summary, `
        <div class="binding-active">
          <div class="binding-key-row">
            ${item(t('Key'), keyValueHtml)}
            <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
            ${item(t('供应商'), providerName ? renderProviderNameTag(providerName) : '')}
            <span class="binding-arrow" aria-hidden="true"><span data-icon="arrow-right" aria-hidden="true"></span></span>
            ${item(t('模型'), `<span class="ml-binding-model-line"><span class="binding-model-name">${escapeHtml(modelName)}</span>${speedMeta}</span>`)}
          </div>
          ${uptimeHtml}
          ${keySwitchRow}
          ${harnessChips}
        </div>`);

      this._renderLibraryKeySelector();
      if (modelId) {
        this._loadModelUptimeForIds([String(modelId)]);
      }
      this._renderLibraryStickyKeyBtn();
    },

    _renderLibraryKeySelector() {
      const container = document.getElementById('modelLibraryKeySelector');
      // 优先取绑定卡内的切换控件宿主（侧栏已不再放 #libraryKeyChips）
      const chipsContainer = document.querySelector('#modelLibraryBindingSummary #libraryKeyChips')
        || document.getElementById('libraryKeyChips');
      // page2-step2b：侧栏「切换 Key」列废弃，控件并入绑定卡 Key 值
      if (container) container.style.display = 'none';
      if (!chipsContainer) return;

      if (this._libraryKeys.length === 0) {
        // Key 被全部关闭等场景下要清掉旧芯片，避免残留已不可用的 Key
        this._libraryKeysExpanded = false;
        setHTML(chipsContainer, '');
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const keys = [...this._libraryKeys].sort((a, b) => {
        const aTime = a.last_used_at ? new Date(a.last_used_at).getTime() : 0;
        const bTime = b.last_used_at ? new Date(b.last_used_at).getTime() : 0;
        return bTime - aTime;
      });
      const selectedId = String(this._librarySelectedKeyId ?? keys[0]?.id ?? '');
      // 每次重新加载 Key 后恢复为收起状态，用户可通过展开按钮查看完整列表。
      const visibleKeys = this._libraryKeysExpanded ? keys : keys.slice(0, 5);
      const remainingCount = keys.length - visibleKeys.length;
      const groups = new Map();
      for (const key of visibleKeys) {
        const groupName = key.is_co_key ? t('Co-Key') : (String(key.key_group || '').trim() || t('未分组'));
        if (!groups.has(groupName)) groups.set(groupName, []);
        groups.get(groupName).push(key);
      }
      const expandButton = remainingCount > 0
        ? `<button type="button" class="ml-key-choice ml-key-expand" aria-expanded="false" onclick="app.toggleLibraryKeysExpand()">${escapeHtml(t('展开余下的 {count} 个 Key', { count: remainingCount }))}</button>`
        : this._libraryKeysExpanded && keys.length > 5
          ? `<button type="button" class="ml-key-choice ml-key-expand" aria-expanded="true" onclick="app.toggleLibraryKeysExpand()">${escapeHtml(t('收起'))}</button>`
          : '';
      const groupEntries = [...groups.entries()];
      const html = `<div class="ml-key-choices" role="group" aria-label="${escapeHtml(t('切换 Key'))}">
        ${groupEntries.map(([groupName, groupKeys], index) => `<div class="ml-key-choice-group"><span class="ml-key-choice-group-title">${escapeHtml(groupName)}</span>${groupKeys.map(key => {
          const keyName = key.name || 'API Key';
          const modelName = key.current_model_name || key.current_model_id || t('未绑定');
          const accessedAt = key.last_used_at ? new Date(key.last_used_at).getTime() : 0;
          const isRecentlyActive = accessedAt > 0 && Date.now() - accessedAt <= 5 * 60 * 1000;
          return `<button type="button" class="ml-key-choice${String(key.id) === selectedId ? ' is-selected' : ''}" aria-pressed="${String(key.id) === selectedId}" title="${escapeHtml(`${keyName} → ${modelName}`)}" onclick="app.selectLibraryKey('${escapeHtml(String(key.id))}', event)">${isRecentlyActive ? '<span class="ml-key-choice-activity" role="img" aria-label="最近 5 分钟内有请求"></span>' : ''}<span class="ml-key-choice-name">${escapeHtml(keyName)}</span><span class="ml-key-choice-model${!key.current_model_id && !key.current_model_name ? ' is-unbound' : ''}">${escapeHtml(String(modelName))}</span></button>`;
        }).join('')}${index === groupEntries.length - 1 ? expandButton : ''}</div>`).join('')}
      </div>`;
      setHTML(chipsContainer, html);
      this._renderLibraryStickyKeyBtn();
    },

    toggleLibraryKeysExpand() {
      this._libraryKeysExpanded = !this._libraryKeysExpanded;
      this._renderLibraryKeySelector();
    },

    selectLibraryKey(keyId, event, options = {}) {
      event?.stopPropagation?.();
      const id = Number(keyId);
      const forceSelect = options.forceSelect === true;
      const isReselect = this._librarySelectedKeyId === id;

      // 再次点击同一 Key：切换气泡菜单（除非强制仅选中）
      if (isReselect && !forceSelect) {
        if (this._isLibraryKeyBubbleOpen()) {
          this.closeLibraryKeyBubble();
        } else {
          this._openLibraryKeyBubble(id, event?.currentTarget || event?.target);
        }
        return;
      }

      // 首次点击 / 切换 Key：选中并退出 harness 绑定模式
      this.closeLibraryKeyBubble();
      this._librarySelectedKeyId = id;
      this._libraryBindTarget = 'default';
      this._renderLibraryKeySelector();
      this._updateLibraryBindingBar();
      this.closeLibraryStickyKeyMenu();

      // 同步高亮：用该 Key 默认绑定的模型作为「当前模型」展示
      const key = this._getSelectedLibraryKey();
      if (key?.current_model_id) {
        this._libraryCurrentModel = {
          id: key.current_model_id,
          name: key.current_model_name || key.current_model_id,
          provider_name: key.current_model_provider_name || ''
        };
        this._refreshExpandedProviderLists();
      } else {
        this._libraryCurrentModel = null;
        this._refreshExpandedProviderLists();
      }
    },

    _ensureLibraryKeyBubbleEl() {
      let menu = document.getElementById('libraryKeyBubbleMenu');
      if (menu) return menu;
      menu = document.createElement('div');
      menu.id = 'libraryKeyBubbleMenu';
      menu.className = 'library-key-bubble-menu lg-scope';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-hidden', 'true');
      menu.hidden = true;
      menu.style.position = 'fixed';
      menu.style.zIndex = '1200';
      document.body.appendChild(menu);
      return menu;
    },

    _isLibraryKeyBubbleOpen() {
      const menu = document.getElementById('libraryKeyBubbleMenu');
      return !!(menu && menu.classList.contains('is-open') && !menu.classList.contains('is-closing'));
    },

    _openLibraryKeyBubble(keyId, anchorEl, submenu = false) {
      const key = (this._libraryKeys || []).find(k => k.id === keyId);
      if (!key) return;

      // 取消进行中的关闭动画
      if (this._libraryKeyBubbleCloseTimer) {
        clearTimeout(this._libraryKeyBubbleCloseTimer);
        this._libraryKeyBubbleCloseTimer = null;
      }

      const menu = this._ensureLibraryKeyBubbleEl();
      const defaultModel = key.current_model_name || key.current_model_id || t('未绑定');
      this._libraryKeyBubbleAnchor = anchorEl || this._libraryKeyBubbleAnchor;
      const requestMappingCount = Array.isArray(key.request_model_bindings) ? key.request_model_bindings.length : 0;
      const harnessItems = this._libraryHarnessList().map(h => {
        const bound = this._getKeyHarnessBinding(key, h.id);
        const modelText = bound?.name || t('跟随默认');
        const hasOverride = !!bound;
        return `
          <button type="button" class="library-key-bubble-item" role="menuitem"
                  onclick="app.onLibraryKeyBubbleHarness('${h.id}')">
            <span class="library-key-bubble-item-main">
              ${this._harnessIconHtml(h.id, 14)}
              <span>${escapeHtml(h.label)}</span>
            </span>
            <span class="library-key-bubble-item-meta ${hasOverride ? 'is-override' : ''}">${escapeHtml(modelText)}</span>
          </button>`;
      }).join('');

      const managementItems = [
        ['models', '模型队列'], ['options', '密钥选项'],
        ...(key.is_owner !== false ? [['permissions', '权限管理'], ['group', '设置分组']] : []),
        ['usage', '用量详情'], ['manage', '管理此 Key']
      ].map(([action, label]) => `<button type="button" class="library-key-bubble-item" role="menuitem" onclick="app.onLibraryKeyBubbleManage('${action}')"><span class="library-key-bubble-item-main">${escapeHtml(t(label))}</span></button>`).join('');
      const bindTarget = this._libraryBindTarget || 'default';
      const hasBinding = bindTarget === 'default'
        ? !!(key.current_model_id || key.current_model_name)
        : !!this._getKeyHarnessBinding(key, bindTarget);
      setHTML(menu, submenu ? `
        <button type="button" class="library-key-bubble-item" role="menuitem" onclick="app.toggleLibraryKeyHarnessSubmenu(false)">
          <span class="library-key-bubble-item-main">← ${escapeHtml(t('返回 Key 菜单'))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <div class="library-key-bubble-section-label">${escapeHtml(t('按 Harness 工具绑定'))}</div>
        ${harnessItems}
      ` : `
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleLocate()">
          <span class="library-key-bubble-item-main">跳转到绑定模型</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(defaultModel)}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item ${this._libraryBindTarget === 'default' ? 'active' : ''}" role="menuitem"
                onclick="app.onLibraryKeyBubbleDefault()">
          <span class="library-key-bubble-item-main">默认绑定</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(defaultModel)}</span>
        </button>
        <div class="library-key-bubble-section-label">按请求名映射</div>
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleRequestModelBindings()">
          <span class="library-key-bubble-item-main">${escapeHtml(t('配置请求模型名'))}</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(t('{count} 条规则', { count: requestMappingCount }))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item" role="menuitem" aria-haspopup="menu" aria-expanded="false"
                onclick="app.toggleLibraryKeyHarnessSubmenu(true)">
          <span class="library-key-bubble-item-main">${escapeHtml(t('按 Harness 工具绑定'))}</span>
          <span aria-hidden="true">›</span>
        </button>
        <button type="button" class="library-key-bubble-item is-danger" role="menuitem" ${hasBinding ? '' : 'disabled'} onclick="app.removeLibraryKeyBinding()">
          <span class="library-key-bubble-item-main">${escapeHtml(bindTarget === 'default' ? t('移除默认绑定') : t('移除当前 Harness 绑定'))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <div class="library-key-bubble-section-label">${escapeHtml(t('Key 管理'))}</div>
        ${managementItems}
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleExportConfig()">
          <span class="library-key-bubble-item-main">导出客户端配置</span>
        </button>
      `);

      const anchor = anchorEl?.closest?.('.model-library-key-item, .binding-key-button, .model-library-sticky-key')
        || anchorEl
        || document.querySelector(`.model-library-key-item[data-key-id="${keyId}"]`)
        || document.querySelector('.binding-key-button');

      // 先以收起态显示，测量尺寸后再定位并播放打开动画
      menu.hidden = false;
      menu.scrollTop = 0;
      menu.classList.remove('is-open', 'is-closing', 'origin-top-right');
      menu.style.visibility = 'hidden';
      menu.style.left = '0px';
      menu.style.top = '0px';

      const rect = anchor?.getBoundingClientRect?.();
      const menuW = Math.max(menu.offsetWidth || 200, 200);
      const menuH = Math.max(menu.offsetHeight || 200, 120);
      let left = 16;
      let top = 80;
      let originRight = false;
      if (rect) {
        left = rect.left;
        top = rect.bottom + 4;
        if (left + menuW > window.innerWidth - 8) {
          left = Math.max(8, rect.right - menuW);
          originRight = true;
        }
        if (top + menuH > window.innerHeight - 8) {
          top = Math.max(8, rect.top - 4 - menuH);
        }
      }
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.classList.toggle('origin-top-right', originRight);
      menu.style.visibility = '';
      menu.setAttribute('aria-hidden', 'false');

      // 强制 reflow，确保从收起态过渡到打开态
      void menu.offsetWidth;
      menu.classList.add('is-open');

      if (this._libraryKeyBubbleCloser) {
        document.removeEventListener('click', this._libraryKeyBubbleCloser);
        this._libraryKeyBubbleCloser = null;
      }
      const closer = (e) => {
        if (menu.contains(e.target)) return;
        if (anchor && anchor.contains?.(e.target)) return;
        this.closeLibraryKeyBubble();
      };
      this._libraryKeyBubbleCloser = closer;
      setTimeout(() => document.addEventListener('click', closer), 0);
    },

    closeLibraryKeyBubble() {
      const menu = document.getElementById('libraryKeyBubbleMenu');
      if (this._libraryKeyBubbleCloser) {
        document.removeEventListener('click', this._libraryKeyBubbleCloser);
        this._libraryKeyBubbleCloser = null;
      }
      if (!menu || menu.hidden) return;

      // 已在关闭中则不重复
      if (menu.classList.contains('is-closing')) return;

      menu.classList.remove('is-open');
      menu.classList.add('is-closing');
      menu.setAttribute('aria-hidden', 'true');

      if (this._libraryKeyBubbleCloseTimer) {
        clearTimeout(this._libraryKeyBubbleCloseTimer);
      }
      this._libraryKeyBubbleCloseTimer = setTimeout(() => {
        this._libraryKeyBubbleCloseTimer = null;
        menu.classList.remove('is-closing', 'is-open', 'origin-top-right');
        menu.hidden = true;
      }, 160);
    },

    toggleLibraryKeyHarnessSubmenu(open) {
      this._openLibraryKeyBubble(this._librarySelectedKeyId, this._libraryKeyBubbleAnchor, open);
      document.querySelector('#libraryKeyBubbleMenu button')?.focus({ preventScroll: true });
    },

    async onLibraryKeyBubbleManage(action) {
      const keyId = this._librarySelectedKeyId;
      if (!keyId) return;
      this.closeLibraryKeyBubble();
      if (action === 'usage') {
        window.location.href = `/usage?keyId=${encodeURIComponent(String(keyId))}`;
        return;
      }
      await this.navigateTo('apiKeys');
      const handlers = {
        models: () => this.showKeyModels(keyId),
        options: () => this.showKeyOptions(keyId),
        permissions: () => this.showKeyPermissions(keyId),
        group: () => this.editApiKeyGroup(keyId)
      };
      if (handlers[action]) await handlers[action]();
      else document.querySelector(`.api-key-card[data-key-id="${Number(keyId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    },

    async removeLibraryKeyBinding() {
      const key = this._getSelectedLibraryKey();
      if (!key) return;
      const target = this._libraryBindTarget || 'default';
      this.closeLibraryKeyBubble();
      const message = target === 'default'
        ? t('将清空此 Key 的默认模型队列；Harness 单独绑定和请求名映射会保留。')
        : t('移除此 Harness 的单独绑定后，将跟随默认模型。');
      if (!await Dialog.confirm(t('移除模型绑定'), message, { danger: true, size: 'sm', confirmText: t('移除绑定') })) return;
      if (this._librarySelectedKeyId !== key.id) return;
      if (target !== 'default') return this.clearLibraryHarnessBinding(target);
      try {
        const res = await fetch(`/api/user/api-keys/${key.id}/models`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds: [] })
        });
        if (!res.ok) {
          const error = await res.json().catch(() => ({}));
          throw new Error(error.error || t('移除绑定失败'));
        }
        key.current_model_id = null;
        key.current_model_name = null;
        key.current_model_provider_name = null;
        if (this._librarySelectedKeyId === key.id) this._libraryCurrentModel = null;
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
        this._refreshExpandedProviderLists();
        this.showToast(t('已移除默认模型绑定'), 'success');
      } catch (error) {
        this.showToast(error.message || t('移除绑定失败'), 'error');
      }
    },

    onLibraryKeyBubbleLocate() {
      this.closeLibraryKeyBubble();
      const keyId = this._librarySelectedKeyId;
      if (keyId) this._expandProviderForSelectedKey(keyId);
    },

    onLibraryKeyBubbleDefault() {
      this.closeLibraryKeyBubble();
      this._libraryBindTarget = 'default';
      this._updateLibraryBindingBar();
      this.showToast(t('已切换为默认绑定：点击模型将绑定到全部工具'), 'info');
    },

    onLibraryKeyBubbleHarness(harnessId) {
      this.closeLibraryKeyBubble();
      this.enterLibraryHarnessBindMode(harnessId);
    },

    onLibraryKeyBubbleRequestModelBindings() {
      this.closeLibraryKeyBubble();
      this.openLibraryRequestModelBindingDialog();
    },

    onLibraryKeyBubbleExportConfig() {
      this.closeLibraryKeyBubble();
      const keyId = this._librarySelectedKeyId;
      if (keyId) this.generateClaudeConfig(keyId);
    },

    enterLibraryHarnessBindMode(harnessId) {
      if (!harnessId || harnessId === 'default') {
        this._libraryBindTarget = 'default';
      } else {
        this._libraryBindTarget = harnessId;
      }
      this._updateLibraryBindingBar();
      const label = this._harnessLabel(this._libraryBindTarget);
      if (this._libraryBindTarget !== 'default') {
        this.showToast(`${t('请选择模型，将单独绑定到')}${label}`, 'info');
      }
    },

    exitLibraryHarnessBindMode() {
      this._libraryBindTarget = 'default';
      this._updateLibraryBindingBar();
    },

    async clearLibraryHarnessBinding(harnessId) {
      const keyId = this._librarySelectedKeyId;
      if (!keyId || !harnessId) return;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/harness-models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ harness: harnessId, modelId: null })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('清除失败'), 'error');
          return;
        }
        const keyObj = this._libraryKeys.find(k => k.id === keyId);
        if (keyObj && Array.isArray(keyObj.harness_models)) {
          keyObj.harness_models = keyObj.harness_models.filter(h => h.harness !== harnessId);
        }
        this.showToast(`${t('已清除')}${this._harnessLabel(harnessId)}${t('的单独绑定，将跟随默认')}`, 'success');
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
      } catch (e) {
        this.showToast(t('清除失败'), 'error');
      }
    },

    // ===== 模型库悬浮顶栏 =====

    _onLibrarySearchInput(value, source) {
      this.librarySearch = value;
      // 在悬浮栏里搜索时，结果变少页面变短也要让悬浮栏留着，才能在里面清空
      this._libraryStickySearchActive = source === 'sticky' && !!value;
      const mainInput = document.getElementById('librarySearchInput');
      const stickyInput = document.getElementById('libraryStickySearchInput');
      if (source !== 'main' && mainInput && mainInput.value !== value) mainInput.value = value;
      if (source !== 'sticky' && stickyInput && stickyInput.value !== value) stickyInput.value = value;
      if (this._libraryGlobalSearchTimer) clearTimeout(this._libraryGlobalSearchTimer);
      this._libraryGlobalSearchTimer = setTimeout(() => this.filterAndRenderModelLibrary(), 280);
    },

    _onLibraryProviderFilterChange(value, source) {
      this.libraryProviderFilter = value;
      const mainSelect = document.getElementById('libraryProviderFilter');
      const stickySelect = document.getElementById('libraryStickyProviderFilter');
      if (source !== 'main' && mainSelect && mainSelect.value !== value) mainSelect.value = value;
      if (source !== 'sticky' && stickySelect && stickySelect.value !== value) stickySelect.value = value;
      this.filterAndRenderModelLibrary();
    },

    _syncPairedSelects(mainId, stickyId, value, source) {
      const mainSelect = document.getElementById(mainId);
      const stickySelect = document.getElementById(stickyId);
      if (source !== 'main' && mainSelect && mainSelect.value !== value) mainSelect.value = value;
      if (source !== 'sticky' && stickySelect && stickySelect.value !== value) stickySelect.value = value;
    },

    _onLibrarySeriesFilterChange(value, source) {
      this.librarySeriesFilter = value;
      this._syncPairedSelects('librarySeriesFilter', 'libraryStickySeriesFilter', value, source);
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _onLibraryTestFilterChange(value, source) {
      this.libraryTestFilter = value;
      this._syncPairedSelects('libraryTestFilter', 'libraryStickyTestFilter', value, source);
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _onLibraryProviderTagFilterChange(value, source) {
      this.libraryProviderTagFilter = value;
      this._syncPairedSelects('libraryProviderTagFilter', 'libraryStickyProviderTagFilter', value, source);
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _onLibrarySortChange(value, source) {
      this.librarySort = value;
      this._syncPairedSelects('librarySort', 'libraryStickySort', value, source);
      if (this.librarySort !== 'default' && this.libraryReorderMode) {
        this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
      }
      this._updateLibraryMoreFiltersButtons();
      this.filterAndRenderModelLibrary();
    },

    _initLibraryStickyBar() {
      const sentinel = document.getElementById('modelLibraryStickySentinel');
      if (!sentinel) return;

      if (!this._libraryStickyEventsBound) {
        this._libraryStickyEventsBound = true;
        // 焦点离开悬浮栏且搜索为空时，回到按滚动位置判断显隐
        document.getElementById('modelLibraryStickyBar')?.addEventListener('focusout', () => {
          setTimeout(() => this._resyncLibraryStickyByScroll(), 0);
        });
        window.addEventListener('scroll', () => {
          if (!this._libraryStickySearchActive) return;
          const bar = document.getElementById('modelLibraryStickyBar');
          if (bar && !bar.contains(document.activeElement) && !this.librarySearch) this._resyncLibraryStickyByScroll();
        }, { passive: true });
        document.getElementById('libraryStickySearchInput')?.addEventListener('input', (e) => {
          this._onLibrarySearchInput(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickyProviderFilter')?.addEventListener('change', (e) => {
          this._onLibraryProviderFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickySeriesFilter')?.addEventListener('change', (e) => {
          this._onLibrarySeriesFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickyTestFilter')?.addEventListener('change', (e) => {
          this._onLibraryTestFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickyProviderTagFilter')?.addEventListener('change', (e) => {
          this._onLibraryProviderTagFilterChange(e.target.value, 'sticky');
        });
        document.getElementById('libraryStickySort')?.addEventListener('change', (e) => {
          this._onLibrarySortChange(e.target.value, 'sticky');
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            this.closeLibraryStickyKeyMenu();
            this.closeLibraryKeyBubble();
          }
        });
      }

      if (this._libraryStickyObserver) {
        this._libraryStickyObserver.disconnect();
        this._libraryStickyObserver = null;
      }

      this._libraryStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        // 仅当筛选哨兵滚过视口顶部才显示（下方未进入视口时不显示）
        const show = this._isStickySentinelPastTop(entry) && this.currentPage === 'modelLibrary';
        this._syncLibraryStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._libraryStickyObserver.observe(sentinel);
      // 初始化时根据当前滚动位置同步一次
      this._syncLibraryStickyVisibility(
        this._isStickySentinelPastTop(sentinel) && this.currentPage === 'modelLibrary'
      );
      this._renderLibraryStickyKeyBtn();
    },

    _syncLibraryStickyVisibility(visible) {
      const bar = document.getElementById('modelLibraryStickyBar');
      if (!bar) return;
      const onLibrary = this.currentPage === 'modelLibrary';
      const keep = bar.contains(document.activeElement) || this._libraryStickySearchActive;
      const shouldShow = onLibrary && (!!visible || (keep && !bar.hidden));
      if (shouldShow) this._positionLibraryStickyBar(bar);
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
      bar.hidden = !shouldShow;
      if (!shouldShow) this.closeLibraryStickyKeyMenu();
    },

    _resyncLibraryStickyByScroll() {
      const bar = document.getElementById('modelLibraryStickyBar');
      const sentinel = document.getElementById('modelLibraryStickySentinel');
      if (!bar || !sentinel || bar.contains(document.activeElement)) return;
      if (!this.librarySearch) this._libraryStickySearchActive = false;
      this._syncLibraryStickyVisibility(this._isStickySentinelPastTop(sentinel));
    },

    // 悬浮栏对齐内容区（侧栏宽度会随折叠/响应式变化，不写死）

    _positionLibraryStickyBar(bar) {
      const page = document.getElementById('modelLibraryPage');
      if (!page) return;
      const r = page.getBoundingClientRect();
      bar.style.setProperty('--ml-sticky-left', `${r.left}px`);
      bar.style.setProperty('--ml-sticky-width', `${r.width}px`);
    },

    _syncLibraryStickyControlsFromState() {
      const stickySearch = document.getElementById('libraryStickySearchInput');
      const mainSearch = document.getElementById('librarySearchInput');
      const value = this.librarySearch || '';
      if (stickySearch && stickySearch.value !== value) stickySearch.value = value;
      if (mainSearch && mainSearch.value !== value) mainSearch.value = value;

      const pairs = [
        ['libraryProviderFilter', 'libraryStickyProviderFilter', this.libraryProviderFilter || 'all'],
        ['librarySeriesFilter', 'libraryStickySeriesFilter', this.librarySeriesFilter || 'all'],
        ['libraryProviderTagFilter', 'libraryStickyProviderTagFilter', this.libraryProviderTagFilter || 'all'],
        ['libraryTestFilter', 'libraryStickyTestFilter', this.libraryTestFilter || 'all'],
        ['librarySort', 'libraryStickySort', this.librarySort || 'default'],
      ];
      for (const [mainId, stickyId, val] of pairs) {
        const mainEl = document.getElementById(mainId);
        const stickyEl = document.getElementById(stickyId);
        if (mainEl) mainEl.value = val;
        if (stickyEl) stickyEl.value = val;
      }

      // 保持「更多筛选」展开态与按钮高亮一致
      const mainOpen = document.getElementById('libraryAdvancedFilters')?.style.display !== 'none';
      if (mainOpen) this._setLibraryMoreFiltersOpen(true);
      else this._updateLibraryMoreFiltersButtons();

      this._renderLibraryStickyKeyBtn();
    },

    _renderLibraryStickyKeyBtn() {
      const wrap = document.getElementById('libraryStickyKeyWrap');
      const btn = document.getElementById('libraryStickyKeyBtn');
      if (!wrap || !btn) return;

      const keys = this._libraryKeys || [];
      if (!keys.length) {
        wrap.style.display = 'none';
        this.closeLibraryStickyKeyMenu();
        return;
      }

      wrap.style.display = '';
      const key = this._getSelectedLibraryKey() || keys[0];
      const keyName = escapeHtml(key.name || 'API Key');
      const bindTarget = this._libraryBindTarget || 'default';
      const harnessBinding = bindTarget !== 'default' ? this._getKeyHarnessBinding(key, bindTarget) : null;
      const modelName = bindTarget !== 'default'
        ? (harnessBinding?.name || t('跟随默认'))
        : (key.current_model_name
          || (this._libraryCurrentModel && String(this._libraryCurrentModel.id) === String(key.current_model_id)
            ? this._libraryCurrentModel.name
            : '')
          || '');
      // 始终可点：打开 Key 工具气泡（含切换/定位/harness）
      const tip = bindTarget !== 'default'
        ? `${key.name || 'API Key'} · ${this._harnessLabel(bindTarget)}${modelName ? ' → ' + modelName : ''}${t('（点击打开菜单）')}`
        : `${key.name || 'API Key'}${modelName ? ' → ' + modelName : ''}${t('（点击打开菜单）')}`;

      btn.disabled = false;
      btn.setAttribute('aria-haspopup', 'menu');
      btn.title = tip;
      btn.onclick = (e) => this.toggleLibraryStickyKeyOrBubble(e);
      setHTML(btn, `
        <span class="ml-sticky-key-name">${keyName}</span>
        ${bindTarget !== 'default'
          ? `<span class="blora-tag" data-variant="info">${this._harnessIconHtml(bindTarget, 12)} ${escapeHtml(this._harnessLabel(bindTarget))}</span>`
          : ''}
        ${modelName
          ? `<span class="blora-tag" data-variant="neutral">${escapeHtml(modelName)}</span>`
          : `<span class="blora-tag" data-variant="danger">${t('未绑定')}</span>`}
        <span class="ml-sticky-key-chevron" data-icon="chevron-down" aria-hidden="true"></span>
      `);
    },

    toggleLibraryStickyKeyOrBubble(event) {
      event?.stopPropagation();
      event?.preventDefault();
      // 多 Key 时仍可用原切换菜单；优先打开工具气泡（含 harness）
      const keyId = this._librarySelectedKeyId || this._libraryKeys?.[0]?.id;
      if (!keyId) return;
      this.closeLibraryStickyKeyMenu();
      this._openLibraryKeyBubble(keyId, event?.currentTarget || document.getElementById('libraryStickyKeyBtn'));
    },

    closeLibraryStickyKeyMenu() {
      const menu = document.getElementById('libraryStickyKeyMenu');
      const wrap = document.getElementById('libraryStickyKeyWrap');
      const btn = document.getElementById('libraryStickyKeyBtn');
      if (menu) menu.style.display = 'none';
      if (wrap) wrap.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
      if (this._libraryStickyKeyMenuCloser) {
        document.removeEventListener('click', this._libraryStickyKeyMenuCloser);
        this._libraryStickyKeyMenuCloser = null;
      }
    },

    async _expandProviderForSelectedKey(keyId) {
      const key = this._libraryKeys.find(k => k.id === keyId);
      if (!key || !key.current_model_id || !this._libraryData?.teams) return;
      if (this._libraryLocatingModel) return;

      const modelId = key.current_model_id;
      this._libraryLocatingModel = true;
      try {
        // 1) 已加载明细的供应商：直接定位，绝不批量加载
        for (const team of this._libraryData.teams) {
          for (const provider of team.providers || []) {
            if (!provider.models_loaded) continue;
            const found = (provider.models || []).find(m => String(m.model_id || m.id) === String(modelId));
            if (found) {
              await this._revealModelInProvider(team, provider, modelId);
              return;
            }
          }
        }

        // 2) 通过模型信息拿到 provider_id，只展开对应的那一个供应商
        let providerId = null;
        try {
          const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/info`);
          if (res.ok) {
            const info = await res.json();
            providerId = info.provider_id || info.provider || null;
          }
        } catch (_) { /* ignore */ }

        if (!providerId) {
          this.showToast(t('无法定位该 Key 绑定的模型'), 'error');
          return;
        }

        // 优先个人 Team / 默认 Team，再找第一个包含该供应商的 Team
        const candidates = [];
        for (const team of this._libraryData.teams) {
          const provider = (team.providers || []).find(p => String(p.provider_id) === String(providerId));
          if (provider) candidates.push({ team, provider });
        }
        if (!candidates.length) {
          this.showToast(t('绑定模型所在供应商当前不可见（可能已隐藏）'), 'info');
          return;
        }
        candidates.sort((a, b) => {
          const score = (t) => (t.is_personal ? 2 : 0) + (t.is_default ? 1 : 0);
          return score(b.team) - score(a.team);
        });

        const { team, provider } = candidates[0];
        await this._revealModelInProvider(team, provider, modelId);
      } finally {
        this._libraryLocatingModel = false;
      }
    },

    async _revealModelInProvider(team, provider, modelId) {
      const teamId = team.team_id;
      const providerId = provider.provider_id;
      const selector = `.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`;

      let providerEl = document.querySelector(selector);
      if (!providerEl) return;

      // 展开所属 Team
      const teamEl = providerEl.closest('.model-library-team');
      if (teamEl) teamEl.classList.remove('collapsed');

      providerEl.classList.remove('collapsed');

      // 按需加载该供应商（仅此一个）
      if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
        await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        providerEl = document.querySelector(selector) || providerEl;
        providerEl.classList.remove('collapsed');
      }

      // 当前页找不到时，用模型名搜索该供应商分页
      let found = (provider.models || []).find(m => String(m.model_id || m.id) === String(modelId));
      if (!found) {
        const prevSearch = this.librarySearch;
        // 临时带 search 拉该供应商（不影响全局搜索模式：直接用 provider models API）
        try {
          const params = new URLSearchParams({
            page: '1',
            limit: String(this._libraryProviderPageSize || 50),
            search: String(modelId)
          });
          const res = await fetch(
            `/api/user/team/${encodeURIComponent(teamId)}/provider/${encodeURIComponent(providerId)}/models?${params}`
          );
          if (res.ok) {
            const data = await res.json();
            const hit = (data.models || []).find(m => String(m.model_id || m.id) === String(modelId));
            if (hit) {
              // 合并进当前列表以便渲染
              provider.models = data.models || [];
              provider.models_loaded = true;
              provider.models_page = data.pagination?.page || 1;
              provider.pagination = data.pagination;
              provider.models_query_key = null; // 标记为定位临时结果，避免污染默认缓存键
              this._renderProviderModelsInto(providerEl, provider, team);
              found = hit;
            }
          }
        } catch (_) { /* ignore */ }
        this.librarySearch = prevSearch;
      } else {
        this._renderProviderModelsInto(providerEl, provider, team);
      }

      // 滚动到模型
      requestAnimationFrame(() => {
        setTimeout(() => {
          const modelEl = document.querySelector(
            `.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"] .model-library-item[data-model-id="${CSS.escape(String(modelId))}"]`
          ) || document.querySelector(`.model-library-item[data-model-id="${CSS.escape(String(modelId))}"]`);
          if (modelEl) modelEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 120);
      });
    },

    async selectModel(modelId) {
      // 确保有可用 Key；优先使用顶部当前 Key，避免二次弹窗
      if (!this._libraryKeys?.length) {
        await this._loadLibraryKeys();
      }

      if (!this._libraryKeys?.length) {
        // Key 被全部关闭与从未创建 Key 的引导文案不同
        this.showToast(this._libraryNoAiKeys ? t('请先为 API Key 开放 AI 接口权限') : this._libraryAllKeysClosed ? t('API Key 已全部关闭，请先启用') : t('请先创建 API Key'), 'error');
        this.navigateTo('apiKeys');
        return;
      }

      let keyId = this._librarySelectedKeyId;
      if (!keyId || !this._libraryKeys.some(k => k.id === keyId)) {
        keyId = this._libraryKeys[0].id;
        this._librarySelectedKeyId = keyId;
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
      }

      await this.applyModelToKey(keyId, modelId);
    },

    async applyModelToKey(keyId, modelId) {
      const bindTarget = this._libraryBindTarget || 'default';
      if (bindTarget !== 'default') {
        return this.applyHarnessModelToKey(keyId, bindTarget, modelId);
      }

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId })
        });
        if (res.ok) {
          await this._setCurrentModelLocally(modelId, { toastLabel: null });

          // 更新本地 Key 数据的当前模型/供应商，让顶部信息卡片与芯片同步更新
          const current = this._libraryCurrentModel || {};
          const modelName = current.name || '';
          const keyObj = this._libraryKeys.find(k => k.id === keyId);
          if (keyObj) {
            keyObj.current_model_name = modelName;
            keyObj.current_model_id = modelId;
            keyObj.current_model_provider_name = current.provider_name || '';
            keyObj.current_model_test_ok = current.test_ok ?? null;
            keyObj.current_model_test_latency_ms = current.test_latency_ms ?? null;
            keyObj.current_model_test_tokens_per_second = current.test_tokens_per_second ?? null;
            keyObj.current_model_test_tested_at = current.test_tested_at ?? null;
          }
          // 绑定后保持该 Key 为当前选中
          this._librarySelectedKeyId = keyId;
          this._renderLibraryKeySelector();
          this._updateLibraryBindingBar();
          this.showToast(`${t('已绑定：')}${modelName || modelId}`, 'success');
        } else {
          const err = await res.json().catch(() => ({}));
          console.error(t('[模型库] 应用模型失败:'), err);
          this.showToast(err.error || t('设置失败'), 'error');
        }
      } catch (error) {
        console.error(t('[模型库] 设置模型异常:'), error);
        this.showToast(t('设置失败'), 'error');
      }
    },

    async openLibraryRequestModelBindingDialog(editRequestModelName = '', editHarness = '') {
      const keyId = this._librarySelectedKeyId;
      if (!keyId) return;
      try {
        const response = await fetch(`/api/user/api-keys/${keyId}/request-model-bindings`, { credentials: 'same-origin' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('加载失败'));
        const key = this._libraryKeys.find(item => String(item.id) === String(keyId));
        const models = Array.isArray(data.models) ? data.models : [];
        const harnesses = Array.isArray(data.available_harnesses) ? data.available_harnesses : [];
        const modelLabel = id => models.find(item => String(item.id) === String(id))?.name || String(id || '');
        const harnessLabel = id => harnesses.find(item => item.id === id)?.label || String(id || '');
        const draft = (Array.isArray(data.bindings) ? data.bindings : [])
          .map(item => ({ request_model_name: String(item.request_model_name || ''), harness: item.harness || null, model_id: String(item.model_id || '') }));
        let editIndex = editRequestModelName
          ? draft.findIndex(item => item.request_model_name.toLowerCase() === editRequestModelName.toLowerCase() && (item.harness || '') === (editHarness || ''))
          : -1;
        const nameSuggestions = [...new Set(models.flatMap(item => [item.id, item.name, item.alias, item.upstream_model_id]).filter(Boolean))];
        const harnessOptions = harnesses.map(item => `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</blora-option>`).join('');
        const modelOptions = models.map(item => `<blora-option value="${escapeHtml(item.id)}">${escapeHtml(item.name || item.id)} · ${escapeHtml(item.id)}</blora-option>`).join('');

        const dialog = Dialog.showModal({
          title: t('请求模型名映射'),
          width: 'min(620px, 96vw)',
          content: `<div class="ml-request-bindings lg-scope">
            <p class="ml-request-bindings-hint">${escapeHtml(t('客户端请求的 model 名称命中规则时改走指定模型；Harness 专属规则优先于「所有 Harness」规则。'))}</p>
            <div class="ml-request-bindings-list" id="mlRequestBindingRows" role="list"></div>
            <div class="ml-request-binding-form" id="mlRequestBindingForm">
              <div class="ml-request-binding-form-heading" id="mlRequestBindingFormHeading">${escapeHtml(t('新增规则'))}</div>
              <label>${escapeHtml(t('作用范围'))}<blora-select id="mlRequestBindingHarness" aria-label="${escapeHtml(t('作用范围'))}"><blora-option value="">${escapeHtml(t('所有 Harness'))}</blora-option>${harnessOptions}</blora-select></label>
              <label>${escapeHtml(t('请求 model 名称'))}<input class="blora-input" type="text" id="mlRequestBindingName" list="mlRequestBindingNames" maxlength="255" placeholder="例如 fast-chat" autocomplete="off"><datalist id="mlRequestBindingNames">${nameSuggestions.map(value => `<option value="${escapeHtml(value)}"></option>`).join('')}</datalist></label>
              <label>${escapeHtml(t('映射目标模型'))}<blora-select id="mlRequestBindingTarget" aria-label="${escapeHtml(t('映射目标模型'))}"><blora-option value="">${escapeHtml(t('选择目标模型'))}</blora-option>${modelOptions}</blora-select></label>
              <p class="ml-request-binding-error" id="mlRequestBindingError" role="alert" hidden></p>
              <div class="ml-request-binding-form-actions">
                <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="mlRequestBindingApply">${escapeHtml(t('添加到列表'))}</button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" id="mlRequestBindingReset" hidden>${escapeHtml(t('取消编辑'))}</button>
              </div>
            </div>
          </div>`,
          footer: `
            <button type="button" class="blora-button" data-variant="outline" id="mlRequestBindingCancel">${escapeHtml(t('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" id="mlRequestBindingSave">${escapeHtml(t('保存映射'))}</button>
          `,
        });
        const root = dialog.element;
        root.classList.add('lg-scope');
        const rowsEl = root.querySelector('#mlRequestBindingRows');
        const formHeading = root.querySelector('#mlRequestBindingFormHeading');
        const harnessSelect = root.querySelector('#mlRequestBindingHarness');
        const nameInput = root.querySelector('#mlRequestBindingName');
        const targetSelect = root.querySelector('#mlRequestBindingTarget');
        const errorEl = root.querySelector('#mlRequestBindingError');
        const applyBtn = root.querySelector('#mlRequestBindingApply');
        const resetBtn = root.querySelector('#mlRequestBindingReset');
        const cancelBtn = root.querySelector('#mlRequestBindingCancel');
        const saveBtn = root.querySelector('#mlRequestBindingSave');
        let busy = false;

        const showError = message => {
          errorEl.textContent = message || '';
          errorEl.hidden = !message;
        };
        const fillForm = () => {
          const binding = draft[editIndex];
          harnessSelect.value = binding?.harness || '';
          nameInput.value = binding?.request_model_name || '';
          targetSelect.value = binding?.model_id || '';
          formHeading.textContent = binding ? t('编辑规则') : t('新增规则');
          applyBtn.textContent = binding ? t('更新到列表') : t('添加到列表');
          resetBtn.hidden = !binding;
          showError('');
        };
        const renderRows = () => {
          if (!draft.length) {
            rowsEl.innerHTML = `<div class="ml-request-bindings-empty">${escapeHtml(t('还没有规则。新增后，客户端请求对应 model 名称时会改走映射模型。'))}</div>`;
            return;
          }
          rowsEl.innerHTML = draft.map((item, index) => `
            <div class="ml-request-binding-row${index === editIndex ? ' is-editing' : ''}" role="listitem">
              <div class="ml-request-binding-main">
                <span class="ml-request-binding-name">${escapeHtml(item.request_model_name)}</span>
                <span class="ml-request-binding-scope">${escapeHtml(item.harness ? `${t('仅')} ${harnessLabel(item.harness)}` : t('所有 Harness'))}</span>
                <span class="ml-request-binding-target" title="${escapeHtml(modelLabel(item.model_id))}">→ ${escapeHtml(modelLabel(item.model_id))}</span>
              </div>
              <div class="ml-request-binding-actions">
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-binding-action="edit" data-index="${index}">${escapeHtml(t('编辑'))}</button>
                <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-binding-action="remove" data-index="${index}">${escapeHtml(t('移除'))}</button>
              </div>
            </div>`).join('');
        };
        const render = () => {
          renderRows();
          fillForm();
        };

        rowsEl.addEventListener('click', event => {
          const button = event.target.closest('[data-binding-action]');
          if (!button || busy) return;
          const index = Number(button.dataset.index);
          if (!Number.isInteger(index) || !draft[index]) return;
          if (button.dataset.bindingAction === 'edit') {
            editIndex = index;
            render();
            nameInput.focus({ preventScroll: true });
            return;
          }
          draft.splice(index, 1);
          if (editIndex === index) editIndex = -1;
          else if (editIndex > index) editIndex -= 1;
          render();
        });
        applyBtn.addEventListener('click', () => {
          if (busy) return;
          const name = nameInput.value.trim();
          const harness = harnessSelect.value || null;
          const modelId = targetSelect.value;
          if (!name) return showError(t('请填写请求 model 名称'));
          if (!modelId) return showError(t('请选择目标模型'));
          if (/[\u0000-\u001f\u007f]/.test(name)) return showError(t('请求名不能包含控制字符'));
          if (/^fusion(?:$|[:/])/i.test(name)) return showError(t('请求名不能与 Fusion 路由名称冲突'));
          const duplicate = draft.findIndex((item, index) => index !== editIndex
            && item.request_model_name.toLowerCase() === name.toLowerCase()
            && (item.harness || null) === harness);
          if (duplicate !== -1) return showError(t('该作用范围下已存在同名规则，请直接编辑那一条'));
          const next = { request_model_name: name, harness, model_id: modelId };
          if (editIndex >= 0) draft[editIndex] = next;
          else draft.push(next);
          editIndex = -1;
          render();
        });
        resetBtn.addEventListener('click', () => {
          editIndex = -1;
          render();
        });
        cancelBtn.addEventListener('click', () => dialog.close());
        saveBtn.addEventListener('click', async () => {
          if (busy) return;
          busy = true;
          saveBtn.disabled = true;
          try {
            const res = await fetch(`/api/user/api-keys/${keyId}/request-model-bindings`, {
              method: 'PUT',
              credentials: 'same-origin',
              headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ bindings: draft.map(item => ({ request_model_name: item.request_model_name, harness: item.harness, model_id: item.model_id })) }),
            });
            const result = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(result.error || t('保存失败'));
            const saved = Array.isArray(result.bindings) ? result.bindings : [];
            if (key) {
              key.request_model_bindings = saved.map(item => ({
                request_model_name: item.requestModelName,
                harness: item.harness || null,
                model_id: item.modelId,
                name: modelLabel(item.modelId),
              }));
            }
            this._updateLibraryBindingBar();
            this.showToast(t('请求模型名映射已保存'), 'success');
            dialog.close();
          } catch (error) {
            showError(error.message || t('保存失败'));
          } finally {
            busy = false;
            saveBtn.disabled = false;
          }
        });

        render();
      } catch (error) {
        this.showToast(error.message || t('加载映射配置失败'), 'error');
      }
    },

    async applyHarnessModelToKey(keyId, harnessId, modelId) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/harness-models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ harness: harnessId, modelId })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          console.error(t('[模型库] Harness 绑定失败:'), err);
          this.showToast(err.error || t('设置失败'), 'error');
          return;
        }
        const data = await res.json().catch(() => ({}));
        const modelInfo = await this._resolveLibraryModelInfo(modelId);
        const keyObj = this._libraryKeys.find(k => k.id === keyId);
        if (keyObj) {
          if (!Array.isArray(keyObj.harness_models)) keyObj.harness_models = [];
          const entry = {
            harness: harnessId,
            model_id: modelId,
            name: data.name || modelInfo.name || modelId,
            provider_name: data.provider_name || modelInfo.provider_name || ''
          };
          const idx = keyObj.harness_models.findIndex(h => h.harness === harnessId);
          if (idx >= 0) keyObj.harness_models[idx] = entry;
          else keyObj.harness_models.push(entry);
        }
        this._librarySelectedKeyId = keyId;
        // 保持 harness 绑定模式，方便连续调整
        this._renderLibraryKeySelector();
        this._updateLibraryBindingBar();
        this.showToast(`${t('已为')}${this._harnessLabel(harnessId)}${t('绑定：')}${data.name || modelInfo.name || modelId}`, 'success');
      } catch (error) {
        console.error(t('[模型库] Harness 绑定异常:'), error);
        this.showToast(t('设置失败'), 'error');
      }
    },

    async _resolveLibraryModelInfo(modelId) {
      let selectedModel = null;
      let providerName = '';
      if (this._libraryGlobalSearchResults?.models) {
        selectedModel = this._libraryGlobalSearchResults.models.find(
          m => String(m.model_id || m.id) === String(modelId)
        );
        if (selectedModel) providerName = selectedModel.provider_name || '';
      }
      if (!selectedModel && this._libraryData) {
        for (const team of this._libraryData.teams || []) {
          for (const provider of team.providers || []) {
            selectedModel = (provider.models || []).find(m => String(m.model_id) === String(modelId));
            if (selectedModel) {
              providerName = selectedModel.provider_name || provider.provider_name || '';
              break;
            }
          }
          if (selectedModel) break;
        }
      }
      if (!selectedModel) {
        try {
          const res = await fetch(`/api/user/models/${encodeURIComponent(modelId)}/info`);
          if (res.ok) {
            selectedModel = await res.json();
            providerName = selectedModel.provider_name || '';
          }
        } catch (e) { /* ignore */ }
      } else if (!providerName) {
        providerName = selectedModel.provider_name || '';
      }
      return selectedModel
        ? {
            id: selectedModel.model_id || selectedModel.id || modelId,
            name: selectedModel.name || modelId,
            provider_name: providerName || selectedModel.provider_name || '',
            test_ok: selectedModel.test_ok ?? null,
            test_latency_ms: selectedModel.test_latency_ms ?? null,
            test_tokens_per_second: selectedModel.test_tokens_per_second ?? null,
            test_tested_at: selectedModel.test_tested_at ?? null
          }
        : { id: modelId, name: modelId, provider_name: '' };
    },

    async _setCurrentModelLocally(modelId, options = {}) {
      const info = await this._resolveLibraryModelInfo(modelId);
      this._libraryCurrentModel = info;
      this._refreshExpandedProviderLists();
      this._updateLibraryBindingBar();
      if (options.toastLabel !== null) {
        this.showToast(`${t('已绑定：')}${info.name}`, 'success');
      }
    },

    async confirmSelectKey() {
      console.log(t('[模型库] 确认选择 Key'));
      const selected = document.querySelector('input[name="selectKeyRadio"]:checked');
      console.log(t('[模型库] 选中的 Key:'), selected);
      if (!selected) { alert(t('请选择一个 API Key')); return; }

      const keyId = parseInt(selected.value);
      const modelId = this._selectingModelId;
      console.log(t('[模型库] 准备应用模型:'), { keyId, modelId });

      await this.applyModelToKey(keyId, modelId);
      this.closeModals();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
