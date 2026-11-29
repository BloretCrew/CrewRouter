// public/js/admin/providers.js — 153 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _formatUptimeSlotLabel(dateStr, granularity) {
      if (!dateStr) return '';
      try {
        const d = new Date(dateStr);
        if (Number.isNaN(d.getTime())) return String(dateStr);
        if (granularity === '15m' || granularity === 'hour') {
          return CRTime.formatTime(d);
        }
        return CRTime.formatDate(d);
      } catch (_) {
        return String(dateStr);
      }
    },

    _isUptimeTimeGranularity(granularity, slotLen) {
      return granularity === '15m' || granularity === 'hour' || (slotLen != null && slotLen > 31);
    },

    _purgeStaleUptimeCache() {
      if (!this._uptimeCacheFetchedAt) return;
      if (Date.now() - this._uptimeCacheFetchedAt > this._uptimeCacheTtlMs) {
        this._uptimeCache = {};
        this._uptimeCacheFetchedAt = 0;
      }
    },

    _renderModelUptimeSlot(modelId, modelName) {
      this._purgeStaleUptimeCache();
      const cached = this._uptimeCache && this._uptimeCache[modelId];
      if (cached) return this._renderModelUptimeCompact(modelId, modelName, cached);
      const idAttr = escapeHtml(modelId || '');
      const nameAttr = escapeHtml(modelName || modelId || '');
      const n = this._uptimeSlotCount || 96;
      // 名称可能含引号/中文特殊字符：只写 data-*，点击时从元素读取，避免 inline JS 语法错误
      return `<div class="model-uptime" data-uptime-model="${idAttr}" data-uptime-name="${nameAttr}" title="${t('加载调用状态...')}" role="button" tabindex="0">
        <div class="model-uptime-spark">${Array(n).fill('<span class="model-uptime-bar none"></span>').join('')}</div>
        <span class="model-uptime-pct">—</span>
      </div>`;
    },

    _renderModelUptimeCompact(modelId, modelName, summary) {
      const spark = Array.isArray(summary?.spark) ? summary.spark : [];
      // 近 24 小时：固定 96 根柱（每 15 分钟）
      const n = this._uptimeSlotCount || 96;
      const bars = spark.length ? spark.slice(-n) : Array(n).fill('none');
      const barHtml = bars
        .map(s => `<span class="model-uptime-bar ${escapeHtml(s || 'none')}"></span>`)
        .join('');
      const pct = summary?.uptime_pct == null ? '—' : `${Number(summary.uptime_pct).toFixed(2)}%`;
      const label = summary?.label || 'No data';
      let checkClass = 'muted';
      if (label === 'Normal') checkClass = '';
      else if (label === 'Degraded') checkClass = 'warn';
      else if (label === 'Outage') checkClass = 'bad';
      const checkSvg = label === 'No data'
        ? ''
        : `<span class="model-uptime-check ${checkClass}" title="${escapeHtml(label)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg></span>`;
      return `<div class="model-uptime" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" role="button" tabindex="0">
        <div class="model-uptime-spark">${barHtml}</div>
        <span class="model-uptime-pct">${escapeHtml(pct)}</span>
        ${checkSvg}
      </div>`;
    },

    showModelUptimeDetailFromEl(el) {
      if (!el) return;
      const modelId = el.getAttribute('data-uptime-model') || '';
      const modelName = el.getAttribute('data-uptime-name') || modelId;
      return this.showModelUptimeDetail(modelId, modelName);
    },

    async _loadModelUptimeForIds(modelIds) {
      const ids = [...new Set((modelIds || []).filter(Boolean).map(String))];
      if (!ids.length) return;
      this._purgeStaleUptimeCache();
      if (!this._uptimeCache) this._uptimeCache = {};
      const missing = ids.filter(id => !this._uptimeCache[id]);
      if (!missing.length) {
        this._applyUptimeCacheToDom(ids);
        return;
      }
      const batchSize = 50;
      for (let i = 0; i < missing.length; i += batchSize) {
        const batch = missing.slice(i, i + batchSize);
        try {
          const res = await fetch(`/api/admin/models/uptime?ids=${encodeURIComponent(batch.join(','))}&days=${this._uptimeDays}`);
          if (!res.ok) continue;
          const data = await res.json();
          const items = data.items || {};
          for (const id of batch) {
            this._uptimeCache[id] = items[id] || {
              uptime_pct: null, label: 'No data', total_success: 0, total_fail: 0, spark: []
            };
          }
          this._uptimeCacheFetchedAt = Date.now();
        } catch (e) {
          console.warn(t('[uptime] 批量加载失败'), e);
        }
      }
      this._applyUptimeCacheToDom(ids);
    },

    _applyUptimeCacheToDom(modelIds) {
      if (!this._uptimeCache) return;
      const ids = modelIds || Object.keys(this._uptimeCache);
      for (const id of ids) {
        const summary = this._uptimeCache[id];
        if (!summary) continue;
        document.querySelectorAll(`.model-uptime[data-uptime-model="${CSS.escape(String(id))}"]`).forEach(el => {
          const name = el.getAttribute('data-uptime-name') || id;
          const wrap = document.createElement('div');
          setHTML(wrap, this._renderModelUptimeCompact(id, name, summary));
          const next = wrap.firstElementChild;
          if (next) el.replaceWith(next);
        });
      }
    },

    async showModelUptimeDetail(modelId, modelName) {
      const modal = document.getElementById('modelUptimeModal');
      const title = document.getElementById('modelUptimeModalTitle');
      const body = document.getElementById('modelUptimeModalBody');
      if (!body || !modal) return;
      if (title) title.textContent = `${modelName || modelId}${t('· 调用状态（近 24 小时）')}`;
      setHTML(body, pageLoadingHtml(t('加载中...'), { compact: true }));
      if (modal.show) modal.show();
      else modal.setAttribute('open', '');
      try {
        const res = await fetch(`/api/admin/models/${encodeURIComponent(modelId)}/uptime?days=${this._uptimeDays}`);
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
        : `<span class="model-uptime-check ${checkClass}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg></span>`;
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

    toggleProviderMoreMenu(e) {
      if (e) e.stopPropagation();
      const dropdown = document.getElementById('providerMoreDropdown');
      const btn = document.getElementById('providerMoreMenuBtn');
      if (!dropdown) return;
      const open = dropdown.style.display !== 'none';
      if (open) {
        this.hideProviderMoreMenu();
      } else {
        dropdown.style.display = 'block';
        if (btn) btn.setAttribute('aria-expanded', 'true');
        this._providerMoreMenuOpen = true;
        setTimeout(() => {
          const handler = (ev) => {
            if (!document.getElementById('providerMoreMenu')?.contains(ev.target)) {
              this.hideProviderMoreMenu();
              document.removeEventListener('click', handler);
            }
          };
          document.addEventListener('click', handler);
        }, 0);
      }
    },

    hideProviderMoreMenu() {
      const dropdown = document.getElementById('providerMoreDropdown');
      const btn = document.getElementById('providerMoreMenuBtn');
      if (dropdown) dropdown.style.display = 'none';
      if (btn) btn.setAttribute('aria-expanded', 'false');
      this._providerMoreMenuOpen = false;
    },

    toggleProviderRowMenu(providerId, e) {
      if (e) e.stopPropagation();
      const menuId = `provider-row-menu-${providerId}`;
      const menu = document.getElementById(menuId);
      if (!menu) return;
      const wasOpen = menu.style.display === 'block';
      document.querySelectorAll('.provider-row-dropdown').forEach(el => {
        el.style.display = 'none';
        el.closest('.admin-card')?.classList.remove('has-open-provider-menu');
      });
      this._openProviderRowMenuId = null;
      if (!wasOpen) {
        menu.style.display = 'block';
        menu.closest('.admin-card')?.classList.add('has-open-provider-menu');
        this._openProviderRowMenuId = providerId;
        setTimeout(() => {
          const handler = (ev) => {
            if (!menu.contains(ev.target) && !ev.target.closest(`[data-row-menu-btn="${providerId}"]`)) {
              menu.style.display = 'none';
              menu.closest('.admin-card')?.classList.remove('has-open-provider-menu');
              this._openProviderRowMenuId = null;
              document.removeEventListener('click', handler);
            }
          };
          document.addEventListener('click', handler);
        }, 0);
      }
    },

    _buildProviderListParams(pageOverride) {
      const page = pageOverride != null ? pageOverride : this.providerPage;
      const params = new URLSearchParams({
        page: String(page + 1),
        limit: String(this.providerPageSize)
      });
      const q = (document.getElementById('providerSearchInput')?.value || '').trim();
      const status = document.getElementById('providerStatusFilter')?.value || '';
      const scope = document.getElementById('providerScopeFilter')?.value || '';
      const keyMode = document.getElementById('providerKeyModeFilter')?.value || '';
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      if (scope) params.set('scope', scope);
      if (keyMode) params.set('key_mode', keyMode);
      if (this.activeProviderTagId != null) params.set('tag_id', String(this.activeProviderTagId));
      return params;
    },

    async loadProviders(options = {}) {
      const seq = this._adminProvidersLoadSeq = (this._adminProvidersLoadSeq || 0) + 1;
      try {
        if (options.resetPage) {
          this.providerPage = 0;
          this.globalProviderPage = 0;
          this.userProviderPage = 0;
        }
        const listEl = document.getElementById('adminProvidersList');
        if (listEl) setHTML(listEl, pageLoadingHtml(t('加载供应商...')));
        await this.loadProviderTags();

        const params = this._buildProviderListParams();
        const response = await fetch(`/api/admin/providers?${params}`);
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || t('加载失败'));
        }
        const raw = await response.json();
        if (seq !== this._adminProvidersLoadSeq) return;
        const { items, total, stats, serverPaged } = this._normalizeListResponse(raw);
        this.providersData = items;
        this.providersTotal = total;
        this.providersStats = stats || null;
        this._providersServerPaged = serverPaged !== false;

        // 页码越界时回退到最后一页
        const totalPages = Math.max(1, Math.ceil((this.providersTotal || 0) / this.providerPageSize));
        if (this.providerPage >= totalPages && totalPages > 0) {
          this.providerPage = Math.max(0, totalPages - 1);
          if (this.providersTotal > 0 && items.length === 0) {
            return this.loadProviders();
          }
        }

        this.renderProviders();
      } catch (error) {
        if (seq !== this._adminProvidersLoadSeq) return;
        console.error(t('加载供应商列表失败:'), error);
        setHTML(document.getElementById('adminProvidersList'), `
          <div class="admin-empty-state">
            <p style="color:var(--destructive);">${escapeHtml(error.message || t('加载供应商列表失败'))}</p>
            <button class="blora-button" style="margin-top:12px;" onclick="adminApp.loadProviders()" data-variant="secondary" data-size="sm">重试</button>
          </div>`);
      }
    },

    filterProviders() {
      this._debounceSearch('_providerFilterTimer', () => {
        this.loadProviders({ resetPage: true });
      });
    },

    onAdminProviderFilterInput(field, value, source) {
      const pairs = {
        search: ['providerSearchInput', 'adminProvidersStickySearch'],
        status: ['providerStatusFilter', 'adminProvidersStickyStatus'],
        scope: ['providerScopeFilter', 'adminProvidersStickyScope'],
        keyMode: ['providerKeyModeFilter', 'adminProvidersStickyKeyMode']
      };
      const [mainId, stickyId] = pairs[field] || [];
      if (mainId) this._syncPairedControl(mainId, stickyId, value, source);
      this._updateAdminProvidersStickyMoreBtn();
      this.filterProviders();
    },

    _hasActiveProviderFilters() {
      const q = this._searchQ('providerSearchInput');
      const status = document.getElementById('providerStatusFilter')?.value || '';
      const scope = document.getElementById('providerScopeFilter')?.value || '';
      const keyMode = document.getElementById('providerKeyModeFilter')?.value || '';
      return !!(q || status || scope || keyMode || this.activeProviderTagId);
    },

    clearProviderFilters() {
      const ids = [
        'providerSearchInput', 'adminProvidersStickySearch',
        'providerStatusFilter', 'adminProvidersStickyStatus',
        'providerScopeFilter', 'adminProvidersStickyScope',
        'providerKeyModeFilter', 'adminProvidersStickyKeyMode'
      ];
      ids.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this.activeProviderTagId = null;
      this._updateAdminProvidersStickyMoreBtn();
      this.renderProviderTagBar();
      this.loadProviders({ resetPage: true });
    },

    // ===== 供应商管理悬浮顶栏 =====

    _initAdminProvidersStickyBar() {
      const sentinel = document.getElementById('adminProvidersStickySentinel');
      if (!sentinel) return;

      if (this._adminProvidersStickyObserver) {
        this._adminProvidersStickyObserver.disconnect();
        this._adminProvidersStickyObserver = null;
      }

      this._adminProvidersStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const show = this._isStickySentinelPastTop(entry) && this.currentPage === 'adminProviders';
        this._syncAdminProvidersStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._adminProvidersStickyObserver.observe(sentinel);
      this._syncAdminProvidersStickyVisibility(
        this._isStickySentinelPastTop(sentinel) && this.currentPage === 'adminProviders'
      );
      this._syncAdminProvidersStickyControlsFromMain();
    },

    _syncAdminProvidersStickyVisibility(visible) {
      const bar = document.getElementById('adminProvidersStickyBar');
      if (!bar) return;
      const shouldShow = !!visible && this.currentPage === 'adminProviders';
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
      if (!shouldShow) this._setAdminProvidersStickyMoreOpen(false);
    },

    _syncAdminProvidersStickyControlsFromMain() {
      const pairs = [
        ['providerSearchInput', 'adminProvidersStickySearch'],
        ['providerStatusFilter', 'adminProvidersStickyStatus'],
        ['providerScopeFilter', 'adminProvidersStickyScope'],
        ['providerKeyModeFilter', 'adminProvidersStickyKeyMode']
      ];
      for (const [mainId, stickyId] of pairs) {
        const mainEl = document.getElementById(mainId);
        const stickyEl = document.getElementById(stickyId);
        if (mainEl && stickyEl && stickyEl.value !== mainEl.value) stickyEl.value = mainEl.value;
      }
      const count = document.getElementById('providerCount')?.textContent || '';
      const stickyCount = document.getElementById('adminProvidersStickyCount');
      if (stickyCount) stickyCount.textContent = count;
      const hasFilter = this._hasActiveProviderFilters();
      const clearMain = document.getElementById('clearProviderFiltersBtn');
      const clearSticky = document.getElementById('adminProvidersStickyClearBtn');
      if (clearMain) clearMain.style.display = hasFilter ? '' : 'none';
      if (clearSticky) clearSticky.style.display = hasFilter ? '' : 'none';
      this._updateAdminProvidersStickyMoreBtn();
    },

    toggleAdminProvidersStickyMore() {
      this._setAdminProvidersStickyMoreOpen(!this._adminProvidersStickyMoreOpen);
    },

    _setAdminProvidersStickyMoreOpen(open) {
      this._adminProvidersStickyMoreOpen = !!open;
      const panel = document.getElementById('adminProvidersStickyAdvanced');
      if (panel) {
        panel.style.display = open ? 'flex' : 'none';
        panel.classList.toggle('is-open', open);
        panel.setAttribute('aria-hidden', open ? 'false' : 'true');
      }
      this._updateAdminProvidersStickyMoreBtn();
    },

    _updateAdminProvidersStickyMoreBtn() {
      const btn = document.getElementById('adminProvidersStickyMoreBtn');
      if (!btn) return;
      // 标签已常驻顶栏，高级区仅密钥模式等
      const hasAdvanced = !!document.getElementById('providerKeyModeFilter')?.value;
      const open = !!this._adminProvidersStickyMoreOpen;
      btn.classList.toggle('library-more-filters-active', open || hasAdvanced);
      btn.textContent = open ? t('收起筛选') : t('更多筛选');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    },

    applyProviderStatFilter(type) {
      const status = document.getElementById('providerStatusFilter');
      const scope = document.getElementById('providerScopeFilter');
      const keyMode = document.getElementById('providerKeyModeFilter');
      // 先重置再应用
      if (status) status.value = '';
      if (scope) scope.value = '';
      if (keyMode) keyMode.value = '';
      this.activeProviderTagId = null;
      if (type === 'global' && scope) scope.value = 'global';
      else if (type === 'user' && scope) scope.value = 'user';
      else if (type === 'enabled' && status) status.value = 'enabled';
      else if (type === 'script' && keyMode) keyMode.value = 'script';
      this._syncAdminProvidersStickyControlsFromMain();
      this.renderProviderTagBar();
      this.loadProviders({ resetPage: true });
    },

    filterProvidersByTag(tagId) {
      const id = tagId == null ? null : Number(tagId);
      this.activeProviderTagId = (this.activeProviderTagId === id) ? null : id;
      this._updateAdminProvidersStickyMoreBtn();
      this.renderProviderTagBar();
      this.loadProviders({ resetPage: true });
    },

    _getFilteredProviders() {
      return this.providersData || [];
    },

    _providerEmptyStateHtml() {
      return `
        <div class="admin-empty-state provider-empty-state">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>
          </svg>
          <p class="provider-empty-title">还没有供应商</p>
          <p class="provider-empty-desc">连接上游 API，导入模型后即可在模型管理中启用。</p>
          <ol class="provider-empty-steps">
            <li>选择或自定义供应商</li>
            <li>填写 API Key</li>
            <li>同步模型列表</li>
          </ol>
          <div class="provider-empty-actions">
            <button class="blora-button" onclick="adminApp.showAddProviderWizard()" data-variant="primary">添加供应商</button>
            <button class="blora-button" onclick="document.getElementById('importOpenCodeBtn')?.click()" data-variant="secondary">导入配置</button>
          </div>
        </div>`;
    },

    _providerNoMatchHtml() {
      return `
        <div class="admin-empty-state">
          <p>未找到匹配的供应商</p>
          <button class="blora-button" style="margin-top:12px;" onclick="adminApp.clearProviderFilters()" data-variant="secondary" data-size="sm">清除筛选</button>
        </div>`;
    },

    renderProviders() {
      const providers = this.providersData || [];
      const total = this.providersTotal || 0;
      const stats = this.providersStats || {};
      const container = document.getElementById('adminProvidersList');
      if (!container) return;

      const hasFilter = this._hasActiveProviderFilters();
      const totalPages = Math.max(1, Math.ceil(total / this.providerPageSize));
      if (this.providerPage >= totalPages) this.providerPage = Math.max(0, totalPages - 1);

      const countText = !hasFilter
        ? `${t('共')}${total}${t('个')}`
        : `${t('匹配')}${total}${t('个 · 本页')}${providers.length}`;
      const countEl = document.getElementById('providerCount');
      if (countEl) countEl.textContent = countText;
      const stickyCount = document.getElementById('adminProvidersStickyCount');
      if (stickyCount) stickyCount.textContent = countText;
      const clearBtn = document.getElementById('clearProviderFiltersBtn');
      if (clearBtn) clearBtn.style.display = hasFilter ? '' : 'none';
      const stickyClear = document.getElementById('adminProvidersStickyClearBtn');
      if (stickyClear) stickyClear.style.display = hasFilter ? '' : 'none';
      this._updateAdminProvidersStickyMoreBtn();

      // 统计卡片基于全库（服务端 stats），避免分页导致数字失真
      const globalCount = stats.globalCount ?? 0;
      const userCount = stats.userCount ?? 0;
      const enabledCount = stats.enabledCount ?? 0;
      const scriptCount = stats.scriptCount ?? 0;
      const allTotal = stats.total ?? total;
      const scopeVal = document.getElementById('providerScopeFilter')?.value || '';
      const statusVal = document.getElementById('providerStatusFilter')?.value || '';
      const keyModeVal = document.getElementById('providerKeyModeFilter')?.value || '';

      const statsContainer = document.getElementById('providerStatsCards');
      if (statsContainer) {
        setHTML(statsContainer, `
          <div class="admin-stat-card admin-stat-card-clickable ${scopeVal === 'global' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('global')" title="${t('筛选全局供应商')}">
            <div class="admin-stat-card-icon blue">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${globalCount}</span>
              <span class="admin-stat-card-label">全局供应商</span>
            </div>
          </div>
          <div class="admin-stat-card admin-stat-card-clickable ${scopeVal === 'user' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('user')" title="${t('筛选用户供应商')}">
            <div class="admin-stat-card-icon purple">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${userCount}</span>
              <span class="admin-stat-card-label">用户供应商</span>
            </div>
          </div>
          <div class="admin-stat-card admin-stat-card-clickable ${statusVal === 'enabled' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('enabled')" title="${t('筛选已启用')}">
            <div class="admin-stat-card-icon green">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${enabledCount}</span>
              <span class="admin-stat-card-label">已启用</span>
            </div>
          </div>
          <div class="admin-stat-card admin-stat-card-clickable ${keyModeVal === 'script' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('script')" title="${t('筛选脚本模式')}">
            <div class="admin-stat-card-icon amber">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${scriptCount}</span>
              <span class="admin-stat-card-label">脚本模式</span>
            </div>
          </div>
        `);
      }

      // 全库为空
      if (allTotal === 0 && !hasFilter) {
        setHTML(container, this._providerEmptyStateHtml());
        return;
      }

      // 筛选后无结果
      if (providers.length === 0) {
        setHTML(container, this._providerNoMatchHtml());
        return;
      }

      // 当前页内按全局/用户分组展示（数据已是本页）
      const globalProviders = this._unifiedProviders ? providers : providers.filter(p => !p.created_by);
      const userProviders = this._unifiedProviders ? [] : providers.filter(p => p.created_by);
      const globalPage = {
        items: globalProviders,
        total: globalProviders.length,
        page: 0,
        totalPages: 1
      };
      const userPage = {
        items: userProviders,
        total: userProviders.length,
        page: 0,
        totalPages: 1
      };

      const tableBtn = document.getElementById('providerViewTableBtn');
      const cardBtn = document.getElementById('providerViewCardBtn');
      if (tableBtn) tableBtn.className = this.providerViewMode === 'table' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';
      if (cardBtn) cardBtn.className = this.providerViewMode === 'card' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';

      const paginationHtml = totalPages > 1
        ? this._renderPagination('provider', this.providerPage, totalPages, total)
        : '';

      const pageIds = providers.map(p => p.id);
      const allPageSelected = pageIds.length > 0 && pageIds.every(id => this.selectedProviders.has(id));
      const selectAllBar = `
        <div class="provider-select-all-bar">
            <blora-checkbox id="providerSelectAllPage" label="全选本页" ${allPageSelected ? 'checked' : ''}
              onchange="adminApp.toggleSelectAllProvidersOnPage(this.checked)"></blora-checkbox>
          <span class="provider-select-all-hint">勾选后可批量同步模型</span>
        </div>`;

      if (this.providerViewMode === 'card') {
        this._renderProviderCards(container, globalPage, userPage, paginationHtml, selectAllBar);
      } else {
        setHTML(container, `
          ${selectAllBar}
          ${globalProviders.length > 0 ? `
            <div style="margin-bottom:24px;">
              <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${this._unifiedProviders ? t('供应商') : t('全局供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">(本页 ${globalProviders.length})</span></h3>
              ${this._renderProviderTable(globalProviders)}
            </div>
          ` : ''}
          ${userProviders.length > 0 ? `
            <div>
              <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${t('用户供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">(本页 ${userProviders.length})</span></h3>
              ${this._renderProviderTable(userProviders, true)}
            </div>
          ` : ''}
          ${paginationHtml}
        `);
      }
      if (this._unifiedProviders && statsContainer) {
        const cards = statsContainer.querySelectorAll('.admin-stat-card');
        if (cards[0]) { cards[0].onclick = () => this.clearProviderFilters(); cards[0].querySelector('.admin-stat-card-value').textContent = allTotal; cards[0].querySelector('.admin-stat-card-label').textContent = t('供应商'); }
        if (cards[1]) cards[1].hidden = true;
      }
      this.updateProviderBatchBar();
      // 额度改为按需查询（更多菜单 / 手动刷新），打开页不自动外呼
    },

    async refreshPageQuotas() {
      const visible = (this.providersData || []).filter(p => p.quota_enabled);
      if (visible.length === 0) {
        this.showToast(t('当前页没有启用额度查询的供应商'), 'info');
        return;
      }
      this.showToast(`${t('正在查询')}${visible.length}${t('个供应商额度…')}`, 'info');
      await Promise.all(visible.map(p => this.loadProviderQuotaInline(p.id)));
    },

    _renderProviderRowActions(provider, { isCard = false } = {}) {
      const pid = provider.id;
      const quotaEnabled = !!provider.quota_enabled;
      const isScriptKey = (provider.key_mode || 'fixed') === 'script';
      const pingBtnId = isCard ? `ping-btn-card-${pid}` : `ping-btn-${pid}`;
      return `
        <div class="provider-row-actions">
          <blora-switch aria-label="${provider.enabled ? t('禁用供应商') : t('启用供应商')}" ${provider.enabled ? 'checked' : ''} onchange="adminApp.toggleProviderEnabled('${pid}', this.checked)"></blora-switch>
          <button class="blora-button" title="${t('同步模型')}" onclick="adminApp.fetchProviderModels('${pid}')" data-variant="secondary" data-size="sm">同步模型</button>
          <button class="blora-button" title="${t('编辑')}" onclick="adminApp.editProviderById('${pid}')" data-variant="secondary" data-size="sm">编辑</button>
          <div class="provider-row-more-wrap">
            <button type="button" class="blora-button" data-row-menu-btn="${pid}" title="${t('更多操作')}" onclick="adminApp.toggleProviderRowMenu('${pid}', event)" data-variant="secondary" data-size="sm">更多 ▾</button>
            <div class="provider-row-dropdown" id="provider-row-menu-${pid}" style="display:none;" role="menu">
              <button type="button" class="provider-more-item" data-trace-provider="${pid}" role="menuitem">${t('模型归因')}</button>
              <button type="button" class="provider-more-item" id="${pingBtnId}" onclick="adminApp.pingProvider('${pid}');adminApp.toggleProviderRowMenu('${pid}', event);" role="menuitem">检测连通性</button>
              ${isScriptKey ? `<button type="button" class="provider-more-item" style="color:var(--warning);" onclick="adminApp.refreshProviderKey('${pid}');adminApp.toggleProviderRowMenu('${pid}\', event);" role="menuitem">${t('刷新密钥')}</button>` : ''}
              <div class="provider-more-item provider-more-item-toggle" role="menuitem">
                <span>额度查询</span>
                <blora-switch aria-label="额度查询" ${quotaEnabled ? 'checked' : ''} onclick="event.stopPropagation()" onchange="adminApp.toggleProviderQuota('${pid}', this.checked)"></blora-switch>
              </div>
              <button type="button" class="provider-more-item" id="quota-btn-${pid}" onclick="adminApp.checkProviderQuota('${pid}');adminApp.toggleProviderRowMenu('${pid}', event);" ${!quotaEnabled ? 'disabled style="opacity:0.45;"' : ''} role="menuitem">查询额度</button>
              <button type="button" class="provider-more-item provider-more-item-danger" onclick="adminApp.deleteProvider('${pid}');adminApp.toggleProviderRowMenu('${pid}', event);" role="menuitem">删除</button>
            </div>
          </div>
        </div>`;
    },

    _renderProviderTable(providerList, showOwner = false) {
      if (providerList.length === 0) return '<p style="text-align:center;color:var(--muted-foreground);padding:12px;font-size:13px;">' + t('暂无') + '</p>';

      return `
        <table>
          <thead>
            <tr>
              <th class="provider-select-cell"></th>
              <th>名称</th>
              ${showOwner ? '<th>' + t('创建者') + '</th>' : ''}
              <th>标签</th>
              <th>密钥</th>
              <th>代理</th>
              <th>额度</th>
              <th>延迟</th>
              <th>格式</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${providerList.map(provider => {
              const pid = provider.id;
              const selected = this.selectedProviders.has(pid);
              const quotaEnabled = provider.quota_enabled;
              const isScriptKey = (provider.key_mode || 'fixed') === 'script';
              const lastError = provider.key_last_error;
              const hasError = isScriptKey && lastError && lastError.trim();
              const errorIcon = hasError
                ? ` <span style="color:var(--destructive);cursor:pointer;font-size:11px;" title="${escapeHtml(lastError).replace(/"/g, '&quot;')}">⚠️</span>`
                : '';
              const keyCount = provider.api_key_count || 0;
              const keyModeDisplay = isScriptKey
                ? `<span style="color:var(--warning);font-size:12px;" title="${t('脚本刷新模式')}${hasError ? '\n上次错误: ' + escapeHtml(lastError) : ''}">⚡ ${t('脚本')}${errorIcon}</span>`
                : (keyCount > 1
                  ? `<span style="font-size:12px;" title="${provider.api_key_select_mode === 'weight' ? t('权重模式') : t('顺序模式')}">${t('固定 ·')}${keyCount} Key${provider.api_key_select_mode === 'weight' ? t(' · 权重') : ''}</span>`
                  : '<span style="color:var(--muted-foreground);font-size:12px;">' + t('固定') + '</span>');
              let proxyDisplay = this._formatProviderProxyDisplay(provider);
              const statusPill = provider.enabled
                ? '<span class="status-pill status-pill-on">' + t('启用') + '</span>'
                : '<span class="status-pill status-pill-off">' + t('禁用') + '</span>';
              const safePid = String(pid).replace(/'/g, "\\'");
              return `
              <tr class="provider-drop-target"
                  data-provider-id="${escapeHtml(pid)}"
                  ondragover="adminApp.handleProviderDragOver(event)"
                  ondragleave="adminApp.handleProviderDragLeave(event)"
                  ondrop="adminApp.handleProviderDrop(event, '${safePid}')">
                <td class="provider-select-cell">
                  <blora-checkbox class="provider-select-cb" aria-label="选择供应商" data-provider-id="${escapeHtml(pid)}"
                    ${selected ? 'checked' : ''}
                    onchange="adminApp.toggleProviderSelection('${safePid}', this.checked)"></blora-checkbox>
                </td>
                <td>
                  <div class="provider-row-name">${escapeHtml(provider.name)}</div>
                  <div class="provider-row-url" title="${escapeHtml(provider.base_url || '')}">${escapeHtml(provider.base_url || '')}</div>
                </td>
                ${showOwner ? `<td style="font-size:12px;color:var(--muted-foreground);">${escapeHtml(provider.username || t('未知'))}</td>` : ''}
                <td class="provider-tags-cell">${this._renderProviderTagChips(provider.tags, pid)}</td>
                <td>${keyModeDisplay}</td>
                <td>${proxyDisplay}</td>
                <td>
                  <div id="quota-display-${provider.id}" style="min-width:100px;">
                    ${quotaEnabled
                      ? '<span style="color:var(--muted-foreground);font-size:12px;" title="' + t('在「更多」中查询或使用顶部「刷新本页额度」') + '">' + t('已启用') + '</span>'
                      : '<span style="color:var(--muted-foreground);font-size:12px;">' + t('未启用') + '</span>'}
                  </div>
                </td>
                <td>
                  <div id="ping-display-${provider.id}" style="min-width:80px;font-size:12px;color:var(--muted-foreground);">-</div>
                </td>
                <td>${escapeHtml(formatDisplayName(provider.format))}</td>
                <td>${statusPill}</td>
                <td>${this._renderProviderRowActions(provider)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      `;
    },

    providerPageGo(page) {
      this.providerPage = Math.max(0, page);
      this.loadProviders();
    },

    // 兼容旧分页回调
    globalProviderPageGo(page) {
      this.providerPageGo(page);
    },

    userProviderPageGo(page) {
      this.providerPageGo(page);
    },

    async editProviderById(providerId, source = 'panel') {
      try {
        const res = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}`);
        if (res.ok) {
          const provider = await res.json();
          this.editProvider(provider, source);
          return;
        }
      } catch (e) {
        console.warn(t('加载供应商详情失败，回退列表数据'), e);
      }
      const provider = (this.providersData || []).find(p => String(p.id) === String(providerId));
      if (!provider) { this.showToast(t('供应商不存在，请刷新后重试'), 'error'); return; }
      this.editProvider(provider, source);
    },

    // ========== 供应商多 API Key 编辑 ==========
    _getProviderKeySelectMode() {
      const checked = document.querySelector('input[name="providerKeySelectMode"]:checked');
      return checked?.value === 'weight' ? 'weight' : 'order';
    },

    _setProviderKeySelectMode(mode) {
      const m = mode === 'weight' ? 'weight' : 'order';
      document.querySelectorAll('input[name="providerKeySelectMode"]').forEach(el => {
        el.checked = el.value === m;
      });
      this.onProviderKeySelectModeChange();
    },

    onProviderKeySelectModeChange() {
      const list = document.getElementById('providerApiKeysList');
      if (!list) return;
      const weight = this._getProviderKeySelectMode() === 'weight';
      list.classList.toggle('is-weight-mode', weight);
    },

    _syncProviderFixedKeysVisibility() {
      const mode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const section = document.getElementById('providerFixedKeysSection');
      if (section) {
        // 脚本模式仍保留 Key 作为初始缓存；顺序/权重选择仅对固定模式生效
        section.style.opacity = mode === 'script' ? '0.65' : '1';
      }
      const selectMode = document.getElementById('providerKeySelectModeWrap');
      if (selectMode) selectMode.style.display = mode === 'script' ? 'none' : 'flex';
    },

    renderProviderApiKeysEditor(entries) {
      const list = document.getElementById('providerApiKeysList');
      if (!list) return;
      let items = Array.isArray(entries) ? entries.map((e, i) => ({
        key: e?.key || e?.api_key || '',
        weight: e?.weight > 0 ? e.weight : 1,
        enabled: e?.enabled !== false,
        label: typeof e?.label === 'string' ? e.label : `Key ${i + 1}`
      })) : [];
      if (items.length === 0) items = [{ key: '', weight: 1, enabled: true, label: 'Key 1' }];
      this._providerApiKeyEditorItems = items;
      this._renderProviderApiKeyRows();
    },

    _defaultKeyLabel(index) {
      return `Key ${index + 1}`;
    },

    _renderProviderApiKeyRows() {
      const list = document.getElementById('providerApiKeysList');
      if (!list) return;
      const items = this._providerApiKeyEditorItems || [{ key: '', weight: 1 }];
      const multi = items.length > 1;
      list.classList.toggle('is-weight-mode', this._getProviderKeySelectMode() === 'weight');

      const primaryIdx = items.findIndex((i) => i.enabled !== false);
      const hasEnabled = primaryIdx >= 0;

      setHTML(list, items.map((item, index) => {
        const enabled = item.enabled !== false;
        const isPrimary = hasEnabled && index === primaryIdx;
        const mainBadge = isPrimary
          ? `<span class="provider-api-key-main-badge" title="${t('主 Key：获取模型列表 / 连通性 / 额度')}">${t('主 Key')}</span>`
          : `<button type="button" class="provider-api-key-make-primary" data-key-index="${index}"
               onclick="adminApp.setProviderPrimaryKey(${index})" title="${t('设为主 Key')}">设为主</button>`;
        const disableBtn = `<button type="button" class="provider-api-key-disable ${enabled ? '' : 'is-on'}" data-key-index="${index}"
               onclick="adminApp.toggleProviderApiKeyEnabled(${index})" title="${enabled ? t('禁用此 Key') : t('启用此 Key')}">
               ${enabled ? t('禁用') : t('已禁用')}</button>`;
        return `
          <div class="provider-api-key-row${enabled ? '' : ' is-disabled'}" data-key-index="${index}" draggable="${multi && enabled ? 'true' : 'false'}">
            <span class="provider-api-key-drag" title="${multi ? t('拖动排序') : t('仅 1 个 Key 时无需排序')}" aria-hidden="true">⋮⋮</span>
            <div class="provider-api-key-label-wrap">
              <label>名称</label>
              <input type="text" class="input provider-api-key-label" data-key-index="${index}"
                value="${escapeHtml(item.label || this._defaultKeyLabel(index))}"
                placeholder="${escapeHtml(this._defaultKeyLabel(index))}"
                maxlength="50" autocomplete="off" spellcheck="false"
                oninput="adminApp.onProviderApiKeyLabelInput(${index}, this.value)">
            </div>
            <div class="provider-api-key-input-wrap">
              <input type="password" class="input provider-api-key-input" data-key-index="${index}"
                value="${escapeHtml(item.key || '')}"
                placeholder="${item.key ? (enabled ? t('已配置，可修改') : t('已禁用')) : 'API Key'}"
                autocomplete="off" spellcheck="false"
                oninput="adminApp.onProviderApiKeyInput(${index}, this.value)">
              <button type="button" class="provider-api-key-toggle" data-key-index="${index}"
                onclick="adminApp.toggleProviderApiKeyVisibility(${index}, this)"
                title="${t('显示 Key')}" aria-label="${t('显示 Key')}">
                <svg class="provider-api-key-eye-show" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                <svg class="provider-api-key-eye-hide" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" style="display:none;"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
              </button>
            </div>
            <div class="provider-api-key-main-badge-wrap">${mainBadge}</div>
            <div class="provider-api-key-weight-wrap">
              <label>权重</label>
              <input type="number" class="input" min="1" step="1" value="${Number(item.weight) > 0 ? Number(item.weight) : 1}"
                oninput="adminApp.onProviderApiKeyWeightInput(${index}, this.value)">
            </div>
            ${disableBtn}
            <button type="button" class="blora-button provider-api-key-remove"
              style="${multi ? '' : 'visibility:hidden;'}"
              onclick="adminApp.removeProviderApiKeyRow(${index})" title="${t('删除')}" data-variant="secondary" data-size="sm">删除</button>
          </div>`;
      }).join(''));

      this._bindProviderApiKeyDrag(list);
      // 同步隐藏兼容字段
      const hidden = document.getElementById('providerApiKey');
      if (hidden) hidden.value = items.find((i) => i.enabled !== false)?.key || items[0]?.key || '';
    },

    onProviderApiKeyInput(index, value) {
      if (!this._providerApiKeyEditorItems) this._providerApiKeyEditorItems = [];
      if (!this._providerApiKeyEditorItems[index]) this._providerApiKeyEditorItems[index] = { key: '', weight: 1 };
      this._providerApiKeyEditorItems[index].key = value;
      const hidden = document.getElementById('providerApiKey');
      if (hidden && index === 0) hidden.value = value;
    },

    onProviderApiKeyLabelInput(index, value) {
      if (!this._providerApiKeyEditorItems) this._providerApiKeyEditorItems = [];
      if (!this._providerApiKeyEditorItems[index]) this._providerApiKeyEditorItems[index] = { key: '', weight: 1 };
      this._providerApiKeyEditorItems[index].label = value;
    },

    toggleProviderApiKeyVisibility(index, btn) {
      const list = document.getElementById('providerApiKeysList');
      const input = list?.querySelector(`.provider-api-key-input[data-key-index="${index}"]`);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      if (btn) {
        btn.title = show ? t('隐藏 Key') : t('显示 Key');
        btn.setAttribute('aria-label', show ? t('隐藏 Key') : t('显示 Key'));
        btn.classList.toggle('is-visible', show);
        const eyeShow = btn.querySelector('.provider-api-key-eye-show');
        const eyeHide = btn.querySelector('.provider-api-key-eye-hide');
        if (eyeShow) eyeShow.style.display = show ? 'none' : '';
        if (eyeHide) eyeHide.style.display = show ? '' : 'none';
      }
    },

    onProviderApiKeyWeightInput(index, value) {
      if (!this._providerApiKeyEditorItems) this._providerApiKeyEditorItems = [];
      if (!this._providerApiKeyEditorItems[index]) this._providerApiKeyEditorItems[index] = { key: '', weight: 1 };
      const n = parseFloat(value);
      this._providerApiKeyEditorItems[index].weight = Number.isFinite(n) && n > 0 ? n : 1;
    },

    addProviderApiKeyRow() {
      if (!this._providerApiKeyEditorItems) this._providerApiKeyEditorItems = [{ key: '', weight: 1, enabled: true, label: this._defaultKeyLabel(0) }];
      this._providerApiKeyEditorItems.push({ key: '', weight: 1, enabled: true, label: this._defaultKeyLabel(this._providerApiKeyEditorItems.length) });
      this._renderProviderApiKeyRows();
    },

    removeProviderApiKeyRow(index) {
      if (!this._providerApiKeyEditorItems || this._providerApiKeyEditorItems.length <= 1) return;
      this._providerApiKeyEditorItems.splice(index, 1);
      this._renderProviderApiKeyRows();
    },

    setProviderPrimaryKey(index) {
      const items = this._providerApiKeyEditorItems;
      if (!items || index < 0 || index >= items.length) return;
      const [moved] = items.splice(index, 1);
      items.unshift(moved);
      this._providerApiKeyEditorItems = items;
      this._renderProviderApiKeyRows();
    },

    toggleProviderApiKeyEnabled(index) {
      const items = this._providerApiKeyEditorItems;
      if (!items || index < 0 || index >= items.length) return;
      const it = items[index];
      if (!it) return;
      it.enabled = it.enabled === false;
      this._renderProviderApiKeyRows();
    },

    _bindProviderApiKeyDrag(list) {
      let dragIndex = null;
      list.querySelectorAll('.provider-api-key-row').forEach(row => {
        row.addEventListener('dragstart', (e) => {
          if ((this._providerApiKeyEditorItems || []).length <= 1) {
            e.preventDefault();
            return;
          }
          dragIndex = parseInt(row.dataset.keyIndex, 10);
          row.classList.add('provider-key-dragging');
          try {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(dragIndex));
          } catch (_) {}
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('provider-key-dragging');
          list.querySelectorAll('.provider-key-drag-over').forEach(el => el.classList.remove('provider-key-drag-over'));
          dragIndex = null;
        });
        row.addEventListener('dragover', (e) => {
          e.preventDefault();
          row.classList.add('provider-key-drag-over');
          try { e.dataTransfer.dropEffect = 'move'; } catch (_) {}
        });
        row.addEventListener('dragleave', () => row.classList.remove('provider-key-drag-over'));
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          row.classList.remove('provider-key-drag-over');
          const to = parseInt(row.dataset.keyIndex, 10);
          let from = dragIndex;
          try {
            const d = e.dataTransfer.getData('text/plain');
            if (d !== '') from = parseInt(d, 10);
          } catch (_) {}
          if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return;
          const items = this._providerApiKeyEditorItems || [];
          if (from < 0 || from >= items.length || to < 0 || to >= items.length) return;
          const [moved] = items.splice(from, 1);
          items.splice(to, 0, moved);
          this._providerApiKeyEditorItems = items;
          this._renderProviderApiKeyRows();
        });
      });
    },

    _collectProviderApiKeysFromForm() {
      // 从 DOM 再读一遍，防止输入未同步
      const rows = document.querySelectorAll('#providerApiKeysList .provider-api-key-row');
      const items = [];
      rows.forEach((row, index) => {
        const keyInput = row.querySelector('.provider-api-key-input');
        const weightInput = row.querySelector('.provider-api-key-weight-wrap input');
        const labelInput = row.querySelector('.provider-api-key-label');
        const key = (keyInput?.value || '').trim();
        const weight = parseFloat(weightInput?.value);
        if (!key) return;
        items.push({
          key,
          label: (labelInput?.value || '').trim() || this._defaultKeyLabel(index),
          weight: Number.isFinite(weight) && weight > 0 ? weight : 1,
          enabled: !row.classList.contains('is-disabled')
        });
      });
      // 若 DOM 为空但内存有值
      if (items.length === 0 && Array.isArray(this._providerApiKeyEditorItems)) {
        for (let i = 0; i < this._providerApiKeyEditorItems.length; i++) {
          const e = this._providerApiKeyEditorItems[i];
          const key = String(e?.key || '').trim();
          if (!key) continue;
          items.push({
            key,
            label: String(e?.label || '').trim() || this._defaultKeyLabel(i),
            weight: e.weight > 0 ? e.weight : 1,
            enabled: e.enabled !== false
          });
        }
      }
      return items;
    },

    // ---------- 附加端点编辑器（镜像多 Key 行编辑器） ----------

    _defaultEndpointLabel(index) {
      return `Endpoint ${index + 1}`;
    },

    renderProviderEndpointsEditor(extras = []) {
      const items = (Array.isArray(extras) ? extras : [])
        .map((e, i) => ({
          url: String(e?.url || '').trim(),
          format: ['openai', 'anthropic', 'responses', 'gemini'].includes(e?.format) ? e.format : 'openai',
          enabled: e?.enabled !== false,
          label: String(e?.label || '').trim() || this._defaultEndpointLabel(i),
        }));
      this._providerEndpointEditorItems = items;
      this._providerEndpointsTouched = false;
      this._providerEndpointsBaseline = JSON.stringify(items.map(this._endpointSignature));
      this._renderProviderEndpointRows();
    },

    _endpointSignature(e) {
      return JSON.stringify([String(e?.url || '').trim().replace(/\/+$/, ''), e?.format || 'openai', e?.enabled !== false, String(e?.label || '').trim()]);
    },

    _syncProviderEndpointPrimaryRow() {
      const row = document.querySelector('#providerEndpointsList .provider-endpoint-primary');
      if (!row) return;
      const urlEl = row.querySelector('.provider-endpoint-primary-url');
      const fmtEl = row.querySelector('.provider-endpoint-primary-format');
      if (urlEl) urlEl.textContent = document.getElementById('providerBaseUrl')?.value.trim() || t('未填写 Base URL');
      if (fmtEl) fmtEl.textContent = document.getElementById('providerFormat')?.value || 'openai';
    },

    _renderProviderEndpointRows() {
      const list = document.getElementById('providerEndpointsList');
      if (!list) return;
      const items = Array.isArray(this._providerEndpointEditorItems) ? this._providerEndpointEditorItems : [];
      const multi = items.length > 1;
      const primaryUrl = document.getElementById('providerBaseUrl')?.value.trim() || t('未填写 Base URL');
      const primaryFormat = document.getElementById('providerFormat')?.value || 'openai';
      const formatOptions = (selected) => ['openai', 'anthropic', 'responses', 'gemini'].map(f =>
        `<option value="${f}"${f === selected ? ' selected' : ''}>${f}</option>`).join('');

      const primaryRow = `
        <div class="provider-api-key-row provider-endpoint-primary is-disabled">
          <span class="provider-api-key-drag" aria-hidden="true">—</span>
          <div class="provider-api-key-label-wrap">
            <label>${t('名称')}</label>
            <div class="input provider-endpoint-primary-label" style="display:flex;align-items:center;">${t('主端点')}</div>
          </div>
          <div class="provider-api-key-input-wrap">
            <div class="input provider-endpoint-primary-url" style="display:flex;align-items:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(primaryUrl)}</div>
          </div>
          <div class="provider-api-key-main-badge-wrap"><span class="provider-api-key-main-badge">${t('主端点')}</span></div>
          <div class="provider-api-key-weight-wrap">
            <label>${t('格式')}</label>
            <div class="input provider-endpoint-primary-format" style="display:flex;align-items:center;">${escapeHtml(primaryFormat)}</div>
          </div>
        </div>`;

      const rows = items.map((item, index) => {
        const enabled = item.enabled !== false;
        return `
          <div class="provider-api-key-row${enabled ? '' : ' is-disabled'}" data-endpoint-index="${index}" draggable="${multi && enabled ? 'true' : 'false'}">
            <span class="provider-api-key-drag" title="${multi ? t('拖动排序') : t('仅 1 个端点时无需排序')}" aria-hidden="true">⋮⋮</span>
            <div class="provider-api-key-label-wrap">
              <label>${t('名称')}</label>
              <input type="text" class="input provider-endpoint-label" data-endpoint-index="${index}"
                value="${escapeHtml(item.label)}" placeholder="${escapeHtml(this._defaultEndpointLabel(index))}"
                maxlength="50" autocomplete="off" spellcheck="false"
                oninput="adminApp.onProviderEndpointLabelInput(${index}, this.value)">
            </div>
            <div class="provider-api-key-input-wrap">
              <input type="text" class="input provider-endpoint-url" id="providerEndpointUrl-${index}" data-endpoint-index="${index}"
                value="${escapeHtml(item.url)}" placeholder="https://api.example.com/v1"
                autocomplete="off" spellcheck="false"
                oninput="adminApp.onProviderEndpointUrlInput(${index}, this.value)">
            </div>
            <div class="provider-api-key-weight-wrap">
              <label>${t('格式')}</label>
              <select class="input provider-endpoint-format" data-endpoint-index="${index}" onchange="adminApp.onProviderEndpointFormatChange(${index}, this.value)">
                ${formatOptions(item.format)}
              </select>
            </div>
            <button type="button" class="provider-api-key-disable ${enabled ? '' : 'is-on'}" data-endpoint-index="${index}"
              onclick="adminApp.toggleProviderEndpointEnabled(${index})" title="${enabled ? t('禁用此端点') : t('启用此端点')}">
              ${enabled ? t('禁用') : t('已禁用')}</button>
            <button type="button" class="provider-api-key-delete" data-endpoint-index="${index}"
              onclick="adminApp.removeProviderEndpointRow(${index})" title="${t('删除端点')}">&times;</button>
          </div>`;
      }).join('');

      setHTML(list, primaryRow + rows);
      this._bindProviderEndpointDrag();
      this._syncProviderEndpointPrimaryRow();
    },

    onProviderEndpointUrlInput(index, value) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.url = value;
      this._markProviderEndpointsTouched();
    },

    onProviderEndpointLabelInput(index, value) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.label = value;
      this._markProviderEndpointsTouched();
    },

    onProviderEndpointFormatChange(index, value) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.format = value;
      this._markProviderEndpointsTouched();
    },

    toggleProviderEndpointEnabled(index) {
      const item = this._providerEndpointEditorItems?.[index];
      if (!item) return;
      item.enabled = item.enabled === false;
      this._markProviderEndpointsTouched();
      this._renderProviderEndpointRows();
    },

    addProviderEndpointRow() {
      if (!Array.isArray(this._providerEndpointEditorItems)) this._providerEndpointEditorItems = [];
      if (this._providerEndpointEditorItems.length >= 16) {
        this.showToast?.(t('最多配置 16 个附加端点'), 'error');
        return;
      }
      const index = this._providerEndpointEditorItems.length;
      this._providerEndpointEditorItems.push({
        url: '',
        format: 'openai',
        enabled: true,
        label: this._defaultEndpointLabel(index),
      });
      this._markProviderEndpointsTouched();
      this._renderProviderEndpointRows();
      const inputs = document.querySelectorAll('#providerEndpointsList .provider-endpoint-url');
      inputs[inputs.length - 1]?.focus();
    },

    removeProviderEndpointRow(index) {
      if (!Array.isArray(this._providerEndpointEditorItems)) return;
      this._providerEndpointEditorItems.splice(index, 1);
      this._markProviderEndpointsTouched();
      this._renderProviderEndpointRows();
    },

    _markProviderEndpointsTouched() {
      this._providerEndpointsTouched = true;
    },

    _bindProviderEndpointDrag() {
      const rows = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
      rows.forEach(row => {
        if (row.dataset.dragBound === 'true') return;
        row.dataset.dragBound = 'true';
        row.addEventListener('dragstart', event => {
          if (row.getAttribute('draggable') !== 'true') { event.preventDefault(); return; }
          row.classList.add('provider-key-dragging');
          event.dataTransfer.effectAllowed = 'move';
          try { event.dataTransfer.setData('text/plain', row.dataset.endpointIndex); } catch (_) { /* ignore */ }
        });
        row.addEventListener('dragover', event => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          rows.forEach(r => { if (r !== row) r.classList.remove('provider-key-drag-over'); });
          row.classList.add('provider-key-drag-over');
        });
        row.addEventListener('dragleave', () => row.classList.remove('provider-key-drag-over'));
        row.addEventListener('drop', event => {
          event.preventDefault();
          row.classList.remove('provider-key-drag-over');
          const list = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
          const source = list.findIndex(r => r.classList.contains('provider-key-dragging'));
          const target = Number(row.dataset.endpointIndex);
          list.forEach(r => r.classList.remove('provider-key-dragging'));
          const items = this._providerEndpointEditorItems;
          if (!Array.isArray(items) || source < 0 || !Number.isInteger(target)) return;
          const [moved] = items.splice(source, 1);
          items.splice(target, 0, moved);
          this._markProviderEndpointsTouched();
          this._renderProviderEndpointRows();
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('provider-key-dragging');
          rows.forEach(r => r.classList.remove('provider-key-drag-over'));
        });
      });
    },

    _collectProviderEndpointsFromForm() {
      const rows = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
      const items = [];
      for (const row of rows) {
        const url = (row.querySelector('.provider-endpoint-url')?.value || '').trim();
        if (!url) continue;
        const format = row.querySelector('.provider-endpoint-format')?.value || 'openai';
        const label = (row.querySelector('.provider-endpoint-label')?.value || '').trim();
        items.push({ url, format, label, enabled: !row.classList.contains('is-disabled') });
      }
      return items;
    },

    setProviderView(mode) {
      this.providerViewMode = mode;
      document.getElementById('providerViewTableBtn').className = mode === 'table' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';
      document.getElementById('providerViewCardBtn').className = mode === 'card' ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-secondary';
      this.renderProviders();
    },

    _renderProviderCards(container, globalPage, userPage, paginationHtml = '', selectAllBar = '') {
      const renderCardList = (providers) => {
        if (providers.length === 0) return '<p style="text-align:center;color:var(--muted-foreground);padding:12px;font-size:13px;">' + t('暂无') + '</p>';
        return `<div class="admin-card-grid">${providers.map(provider => {
          const pid = provider.id;
          const selected = this.selectedProviders.has(pid);
          const isScriptKey = (provider.key_mode || 'fixed') === 'script';
          const lastError = provider.key_last_error;
          const hasError = isScriptKey && lastError && lastError.trim();
          const safePid = String(pid).replace(/'/g, "\\'");

          const hasTags = Array.isArray(provider.tags) && provider.tags.length > 0;
          return `
            <div class="admin-card has-provider-select provider-drop-target"
                 data-provider-id="${escapeHtml(pid)}"
                 ondragover="adminApp.handleProviderDragOver(event)"
                 ondragleave="adminApp.handleProviderDragLeave(event)"
                 ondrop="adminApp.handleProviderDrop(event, '${safePid}')">
              <label class="provider-card-select" title="${t('选择')}" onclick="event.stopPropagation()">
                <blora-checkbox class="provider-select-cb" aria-label="选择供应商" data-provider-id="${escapeHtml(pid)}"
                  ${selected ? 'checked' : ''}
                  onchange="adminApp.toggleProviderSelection('${safePid}', this.checked)"></blora-checkbox>
              </label>
              <div class="admin-card-header">
                <div style="flex:1;min-width:0;">
                  <div class="admin-card-title-row">
                    <div class="admin-card-title">${escapeHtml(provider.name)}</div>
                    <span class="blora-badge" data-variant="${provider.enabled ? 'success' : 'danger'}">${provider.enabled ? t('启用') : t('禁用')}</span>
                  </div>
                  <div class="admin-card-subtitle" title="${escapeHtml(provider.base_url || '')}">${escapeHtml(provider.base_url || '-')}</div>
                  <div class="admin-card-header-tags ${hasTags ? 'has-tags' : ''}" title="${t('拖拽标签到卡片可分配')}">
                    ${this._renderProviderTagChips(provider.tags, pid)}
                  </div>
                </div>
              </div>
              <div class="admin-card-body">
                <div class="admin-card-row">
                  <span class="admin-card-row-label">密钥模式</span>
                  <span class="admin-card-row-value">
                    ${isScriptKey
                      ? `${'<span style="color:var(--warning);">' + t('⚡ 脚本')}${hasError ? ` <span style="color:var(--destructive);cursor:pointer;font-size:11px;" title="${escapeHtml(lastError).replace(/"/g, '&quot;')}">⚠️</span>` : ''}</span>`
                      : ((provider.api_key_count || 0) > 1
                        ? `${'<span>' + t('固定 ·')}${provider.api_key_count} Key${provider.api_key_select_mode === 'weight' ? t(' · 权重') : ''}</span>`
                        : '<span style="color:var(--muted-foreground);">' + t('固定') + '</span>')}
                  </span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">代理</span>
                  <span class="admin-card-row-value">${this._formatProviderProxyDisplay(provider)}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">额度查询</span>
                  <span class="admin-card-row-value" id="quota-display-card-${provider.id}">${provider.quota_enabled ? '<span style="color:var(--success);">' + t('已启用') + '</span>' : '<span style="color:var(--muted-foreground);">' + t('未启用') + '</span>'}</span>
                </div>
                <div class="admin-card-row">
                  <span class="admin-card-row-label">格式</span>
                  <span class="admin-card-row-value">${escapeHtml(formatDisplayName(provider.format))}</span>
                </div>
                <div id="ping-display-card-${provider.id}" class="admin-card-ping" style="margin-top:6px;font-size:12px;color:var(--muted-foreground);">延迟: -</div>
              </div>
              <div class="admin-card-footer">
                ${this._renderProviderRowActions(provider, { isCard: true })}
              </div>
            </div>
          `;
        }).join('')}</div>`;
      };

      setHTML(container, `
        ${selectAllBar || ''}
        ${globalPage.total > 0 ? `
          <div style="margin-bottom:24px;">
            <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${this._unifiedProviders ? t('供应商') : t('全局供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">(本页 ${globalPage.total})</span></h3>
            ${renderCardList(globalPage.items)}
          </div>
        ` : ''}
        ${userPage.total > 0 ? `
          <div>
            <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${t('用户供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">(本页 ${userPage.total})</span></h3>
            ${renderCardList(userPage.items)}
          </div>
        ` : ''}
        ${paginationHtml || ''}
      `);
    },

    // ========== 供应商多选 / 批量同步模型 ==========

    toggleProviderSelection(providerId, checked) {
      const id = String(providerId);
      if (!this._selectedProviderNames) this._selectedProviderNames = new Map();
      if (checked) {
        this.selectedProviders.add(id);
        const p = (this.providersData || []).find(x => String(x.id) === id);
        if (p) this._selectedProviderNames.set(id, p.name || id);
      } else {
        this.selectedProviders.delete(id);
        this._selectedProviderNames.delete(id);
      }
      this.updateProviderBatchBar();
      // 同步全选本页复选框
      const pageIds = (this.providersData || []).map(p => String(p.id));
      const allPageSelected = pageIds.length > 0 && pageIds.every(pid => this.selectedProviders.has(pid));
      const selectAll = document.getElementById('providerSelectAllPage');
      if (selectAll) selectAll.checked = allPageSelected;
    },

    toggleSelectAllProvidersOnPage(checked) {
      if (!this._selectedProviderNames) this._selectedProviderNames = new Map();
      const pageIds = (this.providersData || []).map(p => String(p.id));
      for (const p of (this.providersData || [])) {
        const id = String(p.id);
        if (checked) {
          this.selectedProviders.add(id);
          this._selectedProviderNames.set(id, p.name || id);
        } else {
          this.selectedProviders.delete(id);
          this._selectedProviderNames.delete(id);
        }
      }
      document.querySelectorAll('.provider-select-cb').forEach(cb => {
        cb.checked = !!checked;
      });
      this.updateProviderBatchBar();
    },

    clearProviderSelection() {
      this.selectedProviders.clear();
      if (this._selectedProviderNames) this._selectedProviderNames.clear();
      document.querySelectorAll('.provider-select-cb').forEach(cb => { cb.checked = false; });
      const selectAll = document.getElementById('providerSelectAllPage');
      if (selectAll) selectAll.checked = false;
      this.updateProviderBatchBar();
    },

    updateProviderBatchBar() {
      const bar = document.getElementById('providerBatchBar');
      const countEl = document.getElementById('providerSelectedCount');
      const n = this.selectedProviders.size;
      if (countEl) countEl.textContent = `${t('已选')}${n}${t('个')}`;
      if (bar) bar.style.display = n > 0 ? 'inline-flex' : 'none';
    },

    _computeBatchSyncEnabledIds(data, options = {}) {
      const enableNew = options.enableNew !== false;
      const disableStale = options.disableStale === true;
      const models = data.models || [];
      const existingById = data.existingById || {};
      const existingModels = data.existingModels || [];
      const upstreamIds = new Set(models.map(m => m.id));
      const enabled = new Set();

      for (const m of models) {
        const ex = existingById[m.id];
        if (ex?.enabled) {
          enabled.add(m.id);
        } else if (!ex && enableNew) {
          // 上游新模型 → 默认启用
          enabled.add(m.id);
        }
        // 本地已禁用的保持禁用（不加入）
      }

      // 上游已下架但仍启用的：默认保留启用，避免批量误伤
      if (!disableStale) {
        for (const em of existingModels) {
          if (em.enabled && !upstreamIds.has(em.id)) {
            enabled.add(em.id);
          }
        }
      }

      return [...enabled];
    },

    batchSyncPageProviders() {
      const ids = (this.providersData || []).map(p => String(p.id));
      if (!ids.length) {
        this.showToast(t('当前页没有供应商'), 'info');
        return;
      }
      this._startBatchSyncProviders(ids, t('本页'));
    },

    batchSyncSelectedProviders() {
      const ids = [...this.selectedProviders];
      if (!ids.length) {
        // 无选中时退化为同步本页
        this.batchSyncPageProviders();
        return;
      }
      this._startBatchSyncProviders(ids, t('选中'));
    },

    async _startBatchSyncProviders(providerIds, scopeLabel = t('选中')) {
      if (this._providerBatchSyncing) {
        this.showToast(t('已有批量同步任务进行中'), 'info');
        return;
      }
      if (!providerIds.length) return;

      const providersById = new Map((this.providersData || []).map(p => [String(p.id), p]));
      const nameCache = this._selectedProviderNames || new Map();
      // 选中的可能跨页：当前页名 → 选择时缓存名 → id
      const items = providerIds.map(id => ({
        id,
        name: providersById.get(id)?.name || nameCache.get(id) || id
      }));

      const content = `
        <p style="margin:0 0 8px;font-size:13px;color:var(--muted-foreground);">
          将依次从上游拉取模型列表并同步到本地，共 <strong>${items.length}</strong> 个${scopeLabel}供应商。
        </p>
        <div class="batch-sync-options">
          <label>
            <input type="checkbox" id="batchSyncEnableNew" class="checkbox" checked>
            <span>新增上游模型默认<strong>启用</strong></span>
          </label>
          <label>
            <input type="checkbox" id="batchSyncDisableStale" class="checkbox">
            <span>上游已下架的模型自动<strong>禁用</strong>（默认保留）</span>
          </label>
        </div>
        <div id="batchSyncProgressMeta" style="font-size:13px;color:var(--muted-foreground);margin-top:4px;">准备就绪，点击开始</div>
        <div style="margin-top:8px;height:6px;background:var(--muted);border-radius:3px;overflow:hidden;">
          <div id="batchSyncProgressBar" style="height:100%;width:0%;background:var(--brand-blue);transition:width .25s;"></div>
        </div>
        <div class="batch-sync-progress-list" id="batchSyncProgressList">
          ${items.map((it, i) => `
            <div class="batch-sync-row" data-batch-sync-id="${escapeHtml(it.id)}">
              <span style="color:var(--muted-foreground);width:28px;">${i + 1}.</span>
              <span class="batch-sync-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
              <span class="batch-sync-status" data-status>等待</span>
            </div>
          `).join('')}
        </div>
      `;

      const footer = `
        <button type="button" class="dialog-btn dialog-btn-cancel" id="batchSyncCancelBtn">关闭</button>
        <button type="button" class="dialog-btn dialog-btn-primary" id="batchSyncStartBtn">开始同步</button>
      `;

      const modal = Dialog.showModal({
        title: t('批量同步模型'),
        content,
        footer,
        width: 520
      });

      const startBtn = document.getElementById('batchSyncStartBtn');
      const cancelBtn = document.getElementById('batchSyncCancelBtn');
      cancelBtn?.addEventListener('click', () => {
        if (this._providerBatchSyncing) {
          this._providerBatchSyncAbort = true;
          if (cancelBtn) cancelBtn.textContent = t('正在停止…');
        } else {
          modal?.close?.();
        }
      });

      startBtn?.addEventListener('click', async () => {
        if (this._providerBatchSyncing) return;
        const enableNew = !!document.getElementById('batchSyncEnableNew')?.checked;
        const disableStale = !!document.getElementById('batchSyncDisableStale')?.checked;
        // 锁定选项
        ['batchSyncEnableNew', 'batchSyncDisableStale'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.disabled = true;
        });
        if (startBtn) {
          startBtn.disabled = true;
          setHTML(startBtn, inlineLoadingHtml(t('同步中...'), 'sm'));
        }
        await this._runBatchSyncProviders(items, { enableNew, disableStale });
        if (startBtn) {
          startBtn.disabled = false;
          startBtn.textContent = t('再次同步');
        }
        if (cancelBtn) cancelBtn.textContent = t('关闭');
      });
    },

    async _runBatchSyncProviders(items, options = {}) {
      this._providerBatchSyncing = true;
      this._providerBatchSyncAbort = false;
      const meta = document.getElementById('batchSyncProgressMeta');
      const bar = document.getElementById('batchSyncProgressBar');
      let ok = 0;
      let fail = 0;
      let totalAdded = 0;
      let totalEnabled = 0;
      let totalDisabled = 0;

      const setRow = (id, text, cls) => {
        const row = document.querySelector(`.batch-sync-row[data-batch-sync-id="${CSS.escape(id)}"] [data-status]`);
        if (!row) return;
        row.textContent = text;
        row.className = `batch-sync-status ${cls || ''}`;
      };

      for (let i = 0; i < items.length; i++) {
        if (this._providerBatchSyncAbort) {
          if (meta) meta.textContent = `${t('已停止 · 成功')}${ok}${t('· 失败')}${fail}${t('· 剩余未处理')}${items.length - i}`;
          break;
        }
        const it = items[i];
        setRow(it.id, t('同步中…'), 'run');
        if (meta) meta.textContent = `${t('正在同步')}${i + 1}/${items.length}：${it.name}`;
        if (bar) bar.style.width = `${Math.round((i / items.length) * 100)}%`;

        try {
          const result = await this._syncOneProviderModels(it.id, options);
          totalAdded += result.added || 0;
          totalEnabled += result.enabled || 0;
          totalDisabled += result.disabled || 0;
          const parts = [];
          if (result.added) parts.push(`+${result.added}`);
          if (result.enabled) parts.push(`${t('启')}${result.enabled}`);
          if (result.disabled) parts.push(`${t('禁')}${result.disabled}`);
          if (result.upstreamCount != null) parts.push(`${t('上游')}${result.upstreamCount}`);
          setRow(it.id, parts.length ? parts.join(' · ') : t('无变化'), 'ok');
          ok++;
        } catch (e) {
          console.error(t('[批量同步] 失败'), it.id, e);
          setRow(it.id, e.message || t('失败'), 'fail');
          fail++;
        }

        if (bar) bar.style.width = `${Math.round(((i + 1) / items.length) * 100)}%`;
      }

      this._providerBatchSyncing = false;
      const summary = `${t('完成 · 成功')}${ok}${t('· 失败')}${fail}${t('· 新增')}${totalAdded}${t('· 启用')}${totalEnabled}${t('· 禁用')}${totalDisabled}`;
      if (meta) meta.textContent = summary;
      this.showToast(summary, fail ? 'info' : 'success');
      // 刷新模型列表缓存（若已打开过）
      if (typeof this.loadModels === 'function' && ok > 0) {
        this.loadModels({ resetPage: false }).catch(() => {});
      }
    },

    async _syncOneProviderModels(providerId, options = {}) {
      const fetchRes = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/fetch-models`);
      const fetchData = await fetchRes.json().catch(() => ({}));
      if (!fetchRes.ok) {
        throw new Error(fetchData.error || `${t('获取模型失败 (')}${fetchRes.status})`);
      }
      const models = fetchData.models || [];
      if (!models.length) {
        // 上游无模型：若勾选下架禁用，则把全部现有启用模型禁用
        if (options.disableStale) {
          const syncRes = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/sync-models`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabledModelIds: [] })
          });
          const syncData = await syncRes.json().catch(() => ({}));
          if (!syncRes.ok) throw new Error(syncData.error || t('同步失败'));
          return { ...syncData, upstreamCount: 0 };
        }
        return { added: 0, enabled: 0, disabled: 0, upstreamCount: 0 };
      }

      const enabledModelIds = this._computeBatchSyncEnabledIds(fetchData, options);
      const syncRes = await fetch(`/api/admin/providers/${encodeURIComponent(providerId)}/sync-models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledModelIds })
      });
      const syncData = await syncRes.json().catch(() => ({}));
      if (!syncRes.ok) throw new Error(syncData.error || `${t('同步失败 (')}${syncRes.status})`);
      return { ...syncData, upstreamCount: models.length };
    },

    setModelView(mode) {
      // 已统一为模型库风格，保留方法避免旧调用报错
      this.modelViewMode = mode || 'library';
      this.renderModels();
    },

    async showAddProviderWizard(source = 'panel') {
      const self = this;
      this._providerWizardSource = source || 'panel';
      if (source === 'library' && !(self.providersData || []).length) {
        try { await self.loadProviders({ resetPage: true }); } catch (_) { /* 索引仍可单独加载 */ }
      }
      // Step 1: 显示供应商选择列表
      const modal = Dialog.showModal({
        title: t('添加供应商'),
        content: `
          <p style="color:var(--muted-foreground);font-size:13px;margin:0 0 8px;">从常用列表选择，或自定义添加。完成后可立即同步模型。</p>
          <input type="text" class="wizard-search" id="wizardSearch" placeholder="${t('搜索供应商名称或 Base URL...')}">
          <div class="wizard-provider-list" id="wizardProviderList">
            <div class="wizard-empty"><div class="page-loading page-loading-compact" style="min-height:100px;padding:20px 12px;"><div class="loading-spinner md" role="status" aria-label="${t('加载中')}"></div><div class="page-loading-text">正在加载供应商列表...</div></div></div>
          </div>
        `,
        width: 480
      });

      const searchInput = document.getElementById('wizardSearch');
      const listContainer = document.getElementById('wizardProviderList');

      let allProviders = [];
      let loadError = null;
      // 按名称 / Base URL 判断是否已添加（DB 多为 UUID，无法与 models.dev id 直接比对）
      const existingNames = new Set((self.providersData || []).map(p => (p.name || '').trim().toLowerCase()).filter(Boolean));
      const existingUrls = new Set((self.providersData || []).map(p => (p.base_url || '').replace(/\/+$/, '').toLowerCase()).filter(Boolean));

      function isAlreadyAdded(p) {
        const name = (p.name || '').trim().toLowerCase();
        const url = (p.base_url || '').replace(/\/+$/, '').toLowerCase();
        return (name && existingNames.has(name)) || (url && existingUrls.has(url));
      }

      async function loadIndex() {
        loadError = null;
        setHTML(listContainer, '<div class="wizard-empty">' + pageLoadingHtml(t('正在加载供应商列表...'), { size: 'md', compact: true }) + '</div>');
        try {
          const resp = await fetch('/api/admin/providers/lookup-index');
          if (resp.ok) {
            const data = await resp.json();
            allProviders = data.providers || [];
          } else {
            loadError = t('加载失败');
          }
        } catch (e) {
          console.error(t('加载供应商索引失败:'), e);
          loadError = e.message || t('网络错误');
        }
        renderList(searchInput?.value?.trim() || '');
      }

      function renderList(filter = '') {
        if (loadError) {
          setHTML(listContainer, `
            <div class="wizard-empty">
              <p style="color:var(--destructive);margin-bottom:8px;">${escapeHtml(loadError)}</p>
              <button type="button" class="blora-button" id="wizardRetryBtn" data-variant="secondary" data-size="sm">重试</button>
              <button type="button" class="blora-button" id="wizardManualFallback" data-variant="primary" data-size="sm">${t('手动添加')}</button>
            </div>`);
          document.getElementById('wizardRetryBtn')?.addEventListener('click', () => loadIndex());
          document.getElementById('wizardManualFallback')?.addEventListener('click', () => { modal.close(); self.showAddProviderModal(source); });
          return;
        }

        const kw = filter.toLowerCase();
        const filtered = kw
          ? allProviders.filter(p =>
              (p.id || '').toLowerCase().includes(kw) ||
              (p.name || '').toLowerCase().includes(kw) ||
              (p.base_url || '').toLowerCase().includes(kw))
          : allProviders;

        let html = `
          <div class="wizard-provider-item not-in-list" data-action="manual">
            <div class="wizard-provider-icon">+</div>
            <div class="wizard-provider-info">
              <div class="wizard-provider-name">自定义添加（列表中没有）</div>
              <div class="wizard-provider-id">手动填写名称、Base URL 和密钥</div>
            </div>
          </div>
        `;

        if (filtered.length === 0 && kw) {
          html += '<div class="wizard-empty">' + t('未找到匹配的供应商') + '</div>';
        } else {
          for (const p of filtered) {
            const initial = (p.name || '?').charAt(0).toUpperCase();
            const already = isAlreadyAdded(p);
            html += `
              <div class="wizard-provider-item" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}" data-url="${escapeHtml(p.base_url || '')}" data-format="${escapeHtml(p.format || 'openai')}">
                <div class="wizard-provider-icon">${escapeHtml(initial)}</div>
                <div class="wizard-provider-info">
                  <div class="wizard-provider-name">${escapeHtml(p.name)}</div>
                  <div class="wizard-provider-id">${escapeHtml(p.base_url || '')}</div>
                </div>
                ${already ? '<span class="wizard-provider-badge">' + t('已添加') + '</span>' : ''}
              </div>
            `;
          }
        }
        setHTML(listContainer, html);

        listContainer.querySelectorAll('.wizard-provider-item').forEach(item => {
          item.addEventListener('click', () => {
            const action = item.dataset.action;
            if (action === 'manual') {
              modal.close();
              self.showAddProviderModal(source);
              return;
            }
            const provider = {
              id: item.dataset.id,
              name: item.dataset.name,
              base_url: item.dataset.url,
              format: item.dataset.format
            };
            modal.close();
            self.showWizardStep2(provider);
          });
        });
      }

      await loadIndex();

      searchInput.addEventListener('input', () => {
        renderList(searchInput.value.trim());
      });
      setTimeout(() => searchInput.focus(), 100);
    },

    showWizardStep2(provider) {
      const self = this;
      const modal = Dialog.showModal({
        title: `${t('配置')}${provider.name}`,
        content: `
          <p style="color:var(--muted-foreground);font-size:13px;margin-bottom:12px;">
            供应商: <strong>${escapeHtml(provider.name)}</strong><br>
            API 地址: ${escapeHtml(provider.base_url || '')}
          </p>
          <label style="font-size:13px;font-weight:500;display:block;margin-bottom:6px;">API Key <span style="font-weight:400;color:var(--muted-foreground);">（可稍后填写）</span></label>
          <input type="password" class="wizard-apikey-input" id="wizardApiKey" placeholder="${t('输入 API Key，可留空稍后编辑补全')}">
        `,
        footer: `
          <button class="wizard-back-btn" id="wizardBackBtn">← 返回</button>
          <div style="flex:1"></div>
          <button class="dialog-btn dialog-btn-primary" id="wizardSaveBtn">添加</button>
        `,
        width: 420
      });

      const apiKeyInput = document.getElementById('wizardApiKey');
      setTimeout(() => apiKeyInput.focus(), 100);

      document.getElementById('wizardBackBtn').addEventListener('click', () => {
        modal.close();
        self.showAddProviderWizard();
      });

      document.getElementById('wizardSaveBtn').addEventListener('click', async () => {
        const saveBtn = document.getElementById('wizardSaveBtn');
        setButtonLoading(saveBtn, t('添加中...'));

        try {
          const body = {
            name: provider.name,
            base_url: provider.base_url,
            format: provider.format,
            enabled: true
          };
          const apiKey = apiKeyInput.value.trim();
          if (apiKey) body.api_key = apiKey;

          const resp = await fetch('/api/admin/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          });

          if (resp.ok) {
            const data = await resp.json().catch(() => ({}));
            const newId = data.id || data.provider?.id;
            modal.close();
            if (!apiKey) {
              self.showToast(t('已添加（未填 API Key，可稍后在编辑中补全）'), 'info');
            }
            if (self._providerWizardSource === 'library') {
              self.modelLibrary?.catalogChanged({ teams: true });
            } else {
              await self.loadProviders();
            }
            self._providerWizardSource = 'panel';
            self.showProviderAddedSuccess(newId, provider.name);
          } else {
            const err = await resp.json().catch(() => ({}));
            clearButtonLoading(saveBtn, t('添加'));
            self.showToast(err.error || t('添加失败'), 'error');
          }
        } catch (e) {
          clearButtonLoading(saveBtn, t('添加'));
          self.showToast(t('添加失败: ') + e.message, 'error');
        }
      });

      apiKeyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          document.getElementById('wizardSaveBtn').click();
        }
      });
    },

    showProviderAddedSuccess(providerId, providerName) {
      const self = this;
      const name = providerName || t('供应商');
      const modal = Dialog.showModal({
        title: t('供应商已添加'),
        content: `
          <p style="font-size:14px;margin:0 0 8px;"><strong>${escapeHtml(name)}</strong> 已创建成功。</p>
          <p style="color:var(--muted-foreground);font-size:13px;margin:0;">建议下一步同步模型列表，导入后即可在模型管理中启用。</p>
        `,
        footer: `
          <button class="dialog-btn dialog-btn-cancel" id="providerSuccessLater">稍后再说</button>
          <button class="dialog-btn dialog-btn-cancel" id="providerSuccessPing" ${providerId ? '' : 'disabled'}>检测连通性</button>
          <button class="dialog-btn dialog-btn-primary" id="providerSuccessSync" ${providerId ? '' : 'disabled'}>同步模型</button>
        `,
        width: 440
      });

      document.getElementById('providerSuccessLater')?.addEventListener('click', () => modal.close());
      document.getElementById('providerSuccessPing')?.addEventListener('click', () => {
        modal.close();
        if (providerId) self.pingProvider(providerId);
      });
      document.getElementById('providerSuccessSync')?.addEventListener('click', () => {
        modal.close();
        if (providerId) self.fetchProviderModels(providerId);
      });
    },

    setProviderEditorPage(page = 0) {
      const root = document.getElementById('addProviderModal');
      if (!root) return;
      const sections = [root.querySelector('.provider-form-basics'), ...['KeyMode', 'ModelsQuota', 'Proxy', 'Test', 'Headers', 'Tags', 'Endpoints'].map(name => document.getElementById('providerSection' + name))];
      this._providerEditorPage = Math.max(0, Math.min(sections.length - 1, page));
      sections.forEach((section, index) => {
        if (!section) return;
        section.hidden = index !== this._providerEditorPage;
        if (section.tagName === 'DETAILS') section.open = true;
      });
      root.querySelectorAll('[data-provider-page]').forEach(button => {
        const active = Number(button.dataset.providerPage) === this._providerEditorPage;
        button.setAttribute('aria-current', active ? 'page' : 'false');
        button.dataset.variant = active ? 'primary' : 'ghost';
      });
      document.getElementById('providerEditorPrevious').disabled = this._providerEditorPage === 0;
      document.getElementById('providerEditorNext').disabled = this._providerEditorPage === sections.length - 1;
      document.getElementById('providerEditorPageStatus').textContent = `${this._providerEditorPage + 1} / ${sections.length}`;
      const body = root.querySelector('.provider-editor-body') || root.querySelector('.modal-body');
      if (body) body.scrollTop = 0;
    },

    _setProviderFormSectionsOpen({ keyMode = false, modelsQuota = false, proxy = false, headers = false, tags = false, test = false, endpoints = false } = {}) {
      const map = {
        providerSectionKeyMode: keyMode,
        providerSectionModelsQuota: modelsQuota,
        providerSectionProxy: proxy,
        providerSectionHeaders: headers,
        providerSectionTags: tags,
        providerSectionTest: test,
        providerSectionEndpoints: endpoints
      };
      Object.entries(map).forEach(([id, open]) => {
        const el = document.getElementById(id);
        if (el) el.open = !!open;
      });
      const pageIds = ['providerSectionKeyMode', 'providerSectionModelsQuota', 'providerSectionProxy', 'providerSectionTest', 'providerSectionHeaders', 'providerSectionTags', 'providerSectionEndpoints'];
      const selected = pageIds.findIndex(id => map[id]);
      if (selected >= 0 && document.getElementById('addProviderModal')?.hasAttribute('open')) this.setProviderEditorPage(selected + 1);
      const doc = document.getElementById('keyScriptDocDetails');
      if (doc) doc.open = false;
    },

    _bindProviderEditorEvents() {
      const dialog = document.getElementById('addProviderModal');
      if (!dialog || dialog.dataset.editorBound === 'true') return;
      dialog.dataset.editorBound = 'true';
      dialog.addEventListener('blora-before-close', event => {
        if (this._allowProviderClose || this._providerEditorSaving || !this._providerEditorDirty) return;
        event.preventDefault();
        this._confirmDiscardProviderChanges();
      });
      dialog.addEventListener('blora-close', () => {
        this._providerEditorDirty = false;
        this._updateProviderEditorDirty(false);
        this._providerEditorSource = null;
      });
      const markFormChange = event => {
        const target = event.target;
        if (!target?.closest?.('#addProviderModal')) return;
        // 自定义组件（blora-select / blora-switch 等）也会向上冒泡 input/change，
        // 但只处理真正的表单控件，避免查询/导航等按钮动作误标记为未保存。
        if (!target.matches?.('input, textarea, select, blora-select, blora-switch, blora-checkbox')) return;
        this._markProviderEditorDirty();
        this._clearProviderFieldError(target);
        this._updateProviderEditorSummary();
      };
      dialog.addEventListener('input', markFormChange);
      dialog.addEventListener('change', markFormChange);
      dialog.querySelector('.provider-editor-header .modal-close')?.addEventListener('click', () => this.requestCloseProviderEditor());
      document.getElementById('providerEditorCancel')?.addEventListener('click', () => this.requestCloseProviderEditor());
    },

    _initProviderEditorSession(source = 'panel') {
      this._providerEditorSource = source || 'panel';
      this._providerEditorDirty = false;
      this._providerEditorSaving = false;
      this._allowProviderClose = false;
      this._providerEditorErrors = [];
      this._providerDiscardPrompt = false;
      this._providerEditorPage = 0;
      this._clearProviderEditorErrors();
      this._updateProviderEditorDirty(false);
    },

    _markProviderEditorDirty() {
      if (this._providerEditorSaving) return;
      this._updateProviderEditorDirty(true);
    },

    _updateProviderEditorDirty(dirty) {
      this._providerEditorDirty = !!dirty;
      const indicator = document.getElementById('providerEditorDirty');
      if (indicator) indicator.hidden = !this._providerEditorDirty;
    },

    _updateProviderEditorSummary() {
      const host = document.getElementById('providerEditorSummary');
      if (!host) return;
      const name = document.getElementById('providerName')?.value.trim() || '';
      const format = document.getElementById('providerFormat')?.value || 'openai';
      const enabled = document.getElementById('providerEnabled')?.value !== 'false';
      const keyMode = document.getElementById('providerKeyMode')?.value || 'fixed';
      host.innerHTML = `${name ? `<strong>${escapeHtml(name)}</strong>` : `<span>${t('新供应商')}</span>`}<span class="blora-badge" data-variant="${enabled ? 'success' : 'danger'}">${t(enabled ? '启用' : '禁用')}</span><span>${escapeHtml(formatDisplayName(format))}</span><span>${keyMode === 'script' ? t('脚本刷新（动态密钥）') : t('固定密钥（传统模式）')}</span>`;
    },

    _focusProviderEditorFirstField() {
      requestAnimationFrame(() => document.getElementById('providerName')?.focus());
    },

    requestCloseProviderEditor() {
      if (this._providerEditorSaving) return;
      if (this._providerEditorDirty) {
        this._confirmDiscardProviderChanges();
        return;
      }
      this._closeProviderEditor();
    },

    _closeProviderEditor() {
      const dialog = document.getElementById('addProviderModal');
      this._allowProviderClose = true;
      try {
        if (typeof dialog?.close === 'function') dialog.close('api');
        else dialog?.removeAttribute('open');
      } finally {
        this._allowProviderClose = false;
      }
    },

    _confirmDiscardProviderChanges() {
      if (this._providerDiscardPrompt) return;
      this._providerDiscardPrompt = true;
      Dialog.confirm(
        t('放弃未保存的修改？'),
        t('当前供应商配置尚未保存，关闭后修改会丢失。'),
        { confirmText: t('放弃修改'), cancelText: t('继续编辑'), danger: true }
      ).then(ok => {
        this._providerDiscardPrompt = false;
        if (!ok) return;
        this._providerEditorDirty = false;
        this._updateProviderEditorDirty(false);
        this._closeProviderEditor();
      });
    },

    _renderProviderEditorAlert() {
      const alert = document.getElementById('providerEditorAlert');
      if (!alert) return;
      if (!this._providerEditorErrors.length) {
        alert.hidden = true;
        alert.innerHTML = '';
        return;
      }
      alert.hidden = false;
      alert.innerHTML = `<strong>${escapeHtml(t('请检查以下配置'))}</strong><ul>${this._providerEditorErrors.map(error => `<li>${escapeHtml(error.message)}</li>`).join('')}</ul>`;
    },

    _showProviderEditorErrors(errors) {
      document.querySelectorAll('#addProviderModal .is-invalid').forEach(field => {
        field.classList.remove('is-invalid');
        field.removeAttribute('aria-invalid');
      });
      this._providerEditorErrors = Array.isArray(errors) ? errors : [];
      for (const error of this._providerEditorErrors) {
        const field = document.getElementById(error.field);
        if (field) {
          field.classList.add('is-invalid');
          field.setAttribute('aria-invalid', 'true');
        }
      }
      this._renderProviderEditorAlert();
      const first = this._providerEditorErrors[0];
      if (!first) return;
      this.setProviderEditorPage(first.page || 0);
      const target = document.getElementById(first.field);
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      this.showToast(first.message, 'error');
    },

    _clearProviderEditorErrors() {
      this._providerEditorErrors = [];
      this._renderProviderEditorAlert();
      document.querySelectorAll('#addProviderModal .is-invalid').forEach(field => {
        field.classList.remove('is-invalid');
        field.removeAttribute('aria-invalid');
      });
    },

    _clearProviderFieldError(target) {
      const id = target?.id;
      if (!id || !this._providerEditorErrors.length) return;
      const remaining = this._providerEditorErrors.filter(error => error.field !== id);
      if (remaining.length === this._providerEditorErrors.length) return;
      this._providerEditorErrors = remaining;
      target.classList.remove('is-invalid');
      target.removeAttribute('aria-invalid');
      this._renderProviderEditorAlert();
    },

    _showProviderSaveError(message) {
      this._providerEditorErrors = [];
      const alert = document.getElementById('providerEditorAlert');
      if (alert) {
        alert.hidden = false;
        alert.innerHTML = `<strong>${escapeHtml(t('保存失败'))}</strong><p>${escapeHtml(message || t('请稍后重试'))}</p>`;
        const body = document.querySelector('#addProviderModal .provider-editor-body');
        if (body) body.scrollTop = 0;
      }
      this.showToast(message || t('保存失败'), 'error');
    },

    _isHttpUrl(value) {
      try {
        const url = new URL(String(value || ''));
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch (_) { return false; }
    },

    _isProxyUrl(value) {
      try {
        const url = new URL(String(value || ''));
        return ['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol);
      } catch (_) { return false; }
    },

    _validateProviderForm({ isCreate = false } = {}) {
      const errors = [];
      const add = (field, page, message) => errors.push({ field, page, message });
      const name = document.getElementById('providerName')?.value.trim() || '';
      const baseUrl = document.getElementById('providerBaseUrl')?.value.trim() || '';
      const modelsUrl = document.getElementById('providerModelsUrl')?.value.trim() || '';
      if (!name) add('providerName', 0, t('请填写供应商名称'));
      if (!baseUrl) add('providerBaseUrl', 0, t('请填写 Base URL'));
      else if (!this._isHttpUrl(baseUrl)) add('providerBaseUrl', 0, t('Base URL 需以 http:// 或 https:// 开头'));
      if (modelsUrl && !modelsUrl.startsWith('/') && !this._isHttpUrl(modelsUrl)) add('providerModelsUrl', 2, t('模型列表 URL 需为完整地址或以 / 开头'));

      // 附加端点校验
      const primaryFormat = document.getElementById('providerFormat')?.value || 'openai';
      const seenEndpointKeys = new Set();
      if (baseUrl) seenEndpointKeys.add(`${baseUrl.replace(/\/+$/, '').toLowerCase()}\u0000${primaryFormat}`);
      const endpointRows = [...document.querySelectorAll('#providerEndpointsList .provider-api-key-row[data-endpoint-index]')];
      for (const row of endpointRows) {
        const index = Number(row.dataset.endpointIndex);
        const url = (row.querySelector('.provider-endpoint-url')?.value || '').trim();
        if (!url) {
          add(`providerEndpointUrl-${index}`, 7, t('请填写端点 URL'));
          continue;
        }
        if (!this._isHttpUrl(url)) {
          add(`providerEndpointUrl-${index}`, 7, t('端点 URL 需以 http:// 或 https:// 开头'));
          continue;
        }
        const fmt = row.querySelector('.provider-endpoint-format')?.value || 'openai';
        const key = `${url.replace(/\/+$/, '').toLowerCase()}\u0000${fmt}`;
        if (seenEndpointKeys.has(key)) {
          add(`providerEndpointUrl-${index}`, 7, t('端点与主端点或其他端点重复'));
          continue;
        }
        seenEndpointKeys.add(key);
      }

      const keyMode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const keyScript = document.getElementById('providerKeyScript')?.value || '';
      const keyInterval = parseInt(document.getElementById('providerKeyRefreshInterval')?.value, 10);
      if (keyMode === 'script' && !keyScript.trim()) add('providerKeyScript', 1, t('脚本模式下必须填写密钥刷新脚本'));
      if (keyMode === 'script' && (!Number.isFinite(keyInterval) || keyInterval < 60)) add('providerKeyRefreshInterval', 1, t('刷新间隔不能少于 60 秒'));

      const quotaEnabled = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const quotaMode = document.getElementById('providerQuotaMode')?.value || 'script';
      if (quotaEnabled && quotaMode === 'cpa') {
        const managementUrl = document.getElementById('providerCpaManagementUrl')?.value.trim() || '';
        const managementKey = document.getElementById('providerCpaManagementKey')?.value.trim() || '';
        const authIndex = document.getElementById('providerCpaAuthIndex')?.value.trim() || '';
        const pluginId = document.getElementById('providerCpaPluginId')?.value.trim() || '';
        if (!managementUrl) add('providerCpaManagementUrl', 2, t('请填写 CPA 管理地址'));
        else if (!this._isHttpUrl(managementUrl)) add('providerCpaManagementUrl', 2, t('CPA 管理地址需以 http:// 或 https:// 开头'));
        if (!managementKey && !this._hasCpaManagementKey) add('providerCpaManagementKey', 2, t('请填写 CPA 管理密钥'));
        if (!authIndex) add('providerCpaAuthIndex', 2, t('请选择 CPA 账号'));
        if (['.', '..'].includes(pluginId)) add('providerCpaPluginId', 2, t('CPA 插件 ID 无效'));
      }
      if (quotaEnabled && (quotaMode === 'ark_inference' || quotaMode === 'ark_afp')) {
        const accessKey = document.getElementById('providerArkAccessKey')?.value.trim() || '';
        const secretKey = document.getElementById('providerArkSecretKey')?.value.trim() || '';
        const region = document.getElementById('providerArkRegion')?.value.trim() || '';
        const service = document.getElementById('providerArkService')?.value.trim() || '';
        const action = document.getElementById('providerArkAction')?.value.trim() || '';
        const params = document.getElementById('providerArkParams')?.value.trim() || '{}';
        if (!accessKey) add('providerArkAccessKey', 2, t('请填写火山方舟 Access Key'));
        if (isCreate && !secretKey) add('providerArkSecretKey', 2, t('请填写火山方舟 Secret Key'));
        if (!region) add('providerArkRegion', 2, t('请填写火山方舟 Region'));
        if (!service) add('providerArkService', 2, t('请填写火山方舟 Service'));
        if (!action) add('providerArkAction', 2, t('请填写火山方舟 Action'));
        try { JSON.parse(params || '{}'); } catch (_) { add('providerArkParams', 2, t('火山方舟请求参数需为有效 JSON')); }
      }

      const proxy = this._collectProviderProxyFromForm();
      if (proxy.proxy_enabled && proxy.proxy_mode === 'single' && !proxy.proxy_use_system) {
        if (!proxy.proxy_url) add('providerProxyUrl', 3, t('请填写自定义代理地址'));
        else if (!this._isProxyUrl(proxy.proxy_url)) add('providerProxyUrl', 3, t('代理地址格式无效'));
      }

      return errors.sort((a, b) => a.page - b.page);
    },

    showAddProviderModal(source = 'panel') {
      this._initProviderEditorSession(source);
      document.getElementById('providerModalTitle').textContent = t('添加供应商');
      document.getElementById('providerId').value = '';
      document.getElementById('providerName').value = '';
      document.getElementById('providerBaseUrl').value = '';
      document.getElementById('providerApiKey').value = '';
      document.getElementById('providerModelsUrl').value = '';
      document.getElementById('providerFormat').value = 'openai';
      document.getElementById('providerEnabled').value = 'true';
      const quotaEl = document.getElementById('providerQuotaEnabled');
      if (quotaEl) quotaEl.value = 'false';
      const quotaModeEl = document.getElementById('providerQuotaMode');
      if (quotaModeEl) quotaModeEl.value = 'script';
      document.getElementById('providerCpaManagementUrl').value = '';
      document.getElementById('providerCpaManagementKey').value = '';
      document.getElementById('providerCpaKeyStatus').textContent = '';
      this._hasCpaManagementKey = false;
      document.getElementById('providerCpaPluginId').value = '';
      this._resetCpaAccounts('');
      const scheduleEl = document.getElementById('providerQuotaScheduleEnabled');
      if (scheduleEl) scheduleEl.value = 'false';
      const scheduleIntervalEl = document.getElementById('providerQuotaScheduleInterval');
      if (scheduleIntervalEl) scheduleIntervalEl.value = '3600';
      this._setProviderQuotaScheduleMeta(null);
      this.toggleQuotaScheduleFields();
      this.toggleArkQuotaConfig();
      const arkAccessEl = document.getElementById('providerArkAccessKey');
      if (arkAccessEl) arkAccessEl.value = '';
      const arkSecretEl = document.getElementById('providerArkSecretKey');
      if (arkSecretEl) arkSecretEl.value = '';
      const arkRegionEl = document.getElementById('providerArkRegion');
      if (arkRegionEl) arkRegionEl.value = 'cn-north-1';
      const arkServiceEl = document.getElementById('providerArkService');
      if (arkServiceEl) arkServiceEl.value = 'ark';
      const arkActionEl = document.getElementById('providerArkAction');
      if (arkActionEl) arkActionEl.value = 'GetInferenceUsage';
      const arkParamsEl = document.getElementById('providerArkParams');
      if (arkParamsEl) arkParamsEl.value = '{}';
      const codexConfigText = document.getElementById('providerCodexConfigText');
      if (codexConfigText) codexConfigText.value = '';
      const codexConfigFile = document.getElementById('providerCodexConfigFile');
      if (codexConfigFile) codexConfigFile.value = '';
      const codexImportSection = document.getElementById('codexQuotaImportSection');
      if (codexImportSection) codexImportSection.style.display = 'none';
      const notesEl = document.getElementById('providerNotes');
      if (notesEl) notesEl.value = '';
      const keyModeEl = document.getElementById('providerKeyMode');
      if (keyModeEl) keyModeEl.value = 'fixed';
      const keyScriptEl = document.getElementById('providerKeyScript');
      if (keyScriptEl) keyScriptEl.value = '';
      const keyIntervalEl = document.getElementById('providerKeyRefreshInterval');
      if (keyIntervalEl) keyIntervalEl.value = '3600';
      this._setProviderKeySelectMode('order');
      this.renderProviderApiKeysEditor([{ key: '', weight: 1, label: this._defaultKeyLabel(0) }]);
      this.renderProviderEndpointsEditor([]);
      this.toggleKeyMode();

      this._setProviderProxyForm({
        proxy_enabled: false,
        proxy_mode: 'single',
        proxy_url: '',
        proxy_use_system: false
      });

      const ctModeEl = document.getElementById('providerContentTypeMode');
      if (ctModeEl) ctModeEl.value = 'hardcoded';
      const fwdHeadersEl = document.getElementById('providerForwardHeaders');
      if (fwdHeadersEl) fwdHeadersEl.value = 'true';
      const testUaEl = document.getElementById('providerTestUserAgent');
      if (testUaEl) testUaEl.value = '';

      this.toggleCodexQuotaImport();

      // 新建时初始化标签分配，避免脏状态
      this.renderProviderTagAssignment([]);
      this._setProviderFormSectionsOpen({});

      this.setProviderEditorPage(0);
      this.showModal('addProviderModal');
      this._updateProviderEditorSummary();
      this._focusProviderEditorFirstField();
    },

    async lookupProviderInfo() {
      const providerName = document.getElementById('providerName').value.trim();
      if (!providerName) {
        this.showToast(t('请先输入供应商名称，再点击查询'), 'error');
        return;
      }

      try {
        const response = await fetch(`/api/admin/providers/lookup/${encodeURIComponent(providerName)}`);
        if (response.ok) {
          const info = await response.json();
          document.getElementById('providerName').value = info.name || providerName;
          if (info.base_url) document.getElementById('providerBaseUrl').value = info.base_url;
          document.getElementById('providerFormat').value = info.format || 'openai';
          this.showToast(t('已填充供应商信息'), 'success');
        } else {
          this.showToast(t('未在 models.dev 中找到该供应商，可手动填写'), 'info');
        }
      } catch (error) {
        console.error(t('查询供应商信息失败:'), error);
        this.showToast(t('查询失败'), 'error');
      }
    },

    editProvider(provider, source = 'panel') {
      this._initProviderEditorSession(source);
      document.getElementById('providerModalTitle').textContent = t('编辑供应商');
      document.getElementById('providerId').value = provider.id;
      document.getElementById('providerName').value = provider.name;
      document.getElementById('providerBaseUrl').value = provider.base_url;
      document.getElementById('providerApiKey').value = '';
      document.getElementById('providerModelsUrl').value = provider.models_url || '';
      document.getElementById('providerFormat').value = provider.format;
      document.getElementById('providerEnabled').value = provider.enabled.toString();
      const quotaEl = document.getElementById('providerQuotaEnabled');
      if (quotaEl) quotaEl.value = (provider.quota_enabled || false).toString();
      const quotaModeEl = document.getElementById('providerQuotaMode');
      if (quotaModeEl) quotaModeEl.value = provider.quota_mode || 'script';
      document.getElementById('providerCpaManagementUrl').value = provider.cpa_management_url || '';
      document.getElementById('providerCpaManagementKey').value = '';
      this._hasCpaManagementKey = !!provider.has_cpa_management_key;
      document.getElementById('providerCpaKeyStatus').textContent = this._hasCpaManagementKey ? t('已配置，留空保留原值') : t('尚未配置');
      let cpaConfig = {};
      if (provider.quota_mode === 'cpa') {
        try { cpaConfig = JSON.parse(provider.quota_script || '{}') || {}; } catch (_) { /* 保存时校验配置。 */ }
      }
      document.getElementById('providerCpaPluginId').value = typeof cpaConfig.plugin_id === 'string' ? cpaConfig.plugin_id : '';
      this._resetCpaAccounts(typeof cpaConfig.auth_index === 'string' ? cpaConfig.auth_index : '');
      const scheduleEl = document.getElementById('providerQuotaScheduleEnabled');
      if (scheduleEl) scheduleEl.value = (provider.quota_schedule_enabled || false).toString();
      const scheduleIntervalEl = document.getElementById('providerQuotaScheduleInterval');
      if (scheduleIntervalEl) scheduleIntervalEl.value = String(provider.quota_schedule_interval || 3600);
      this._setProviderQuotaScheduleMeta(provider);
      this.toggleQuotaScheduleFields();
      const arkAccessEl = document.getElementById('providerArkAccessKey');
      if (arkAccessEl) arkAccessEl.value = provider.ark_access_key || '';
      const arkSecretEl = document.getElementById('providerArkSecretKey');
      if (arkSecretEl) arkSecretEl.value = '';
      const arkRegionEl = document.getElementById('providerArkRegion');
      if (arkRegionEl) arkRegionEl.value = provider.ark_region || 'cn-north-1';
      const arkServiceEl = document.getElementById('providerArkService');
      if (arkServiceEl) arkServiceEl.value = provider.ark_service || 'ark';
      const arkActionEl = document.getElementById('providerArkAction');
      if (arkActionEl) arkActionEl.value = provider.ark_usage_action || (provider.quota_mode === 'ark_afp' ? 'GetAFPUsage' : 'GetInferenceUsage');
      const arkParamsEl = document.getElementById('providerArkParams');
      if (arkParamsEl) arkParamsEl.value = typeof provider.ark_usage_params === 'string' ? provider.ark_usage_params : JSON.stringify(provider.ark_usage_params || {}, null, 2);
      this.toggleArkQuotaConfig();
      this.toggleCodexQuotaImport();
      const notesEl = document.getElementById('providerNotes');
      if (notesEl) notesEl.value = provider.notes || '';

      const keyModeEl = document.getElementById('providerKeyMode');
      if (keyModeEl) keyModeEl.value = provider.key_mode || 'fixed';
      const keyScriptEl = document.getElementById('providerKeyScript');
      if (keyScriptEl) keyScriptEl.value = provider.key_script || '';
      const keyIntervalEl = document.getElementById('providerKeyRefreshInterval');
      if (keyIntervalEl) keyIntervalEl.value = provider.key_refresh_interval || 3600;

      // 多 Key：详情接口返回完整列表；列表回退时只有 has_api_key
      this._setProviderKeySelectMode(provider.api_key_select_mode || 'order');
      let keyEntries = Array.isArray(provider.api_keys) ? provider.api_keys : null;
      if (!keyEntries || keyEntries.length === 0) {
        if (provider.api_key) {
          keyEntries = [{ key: provider.api_key, weight: 1, label: 'Key 1' }];
        } else if (provider.has_api_key) {
          // 无明文时放空占位，保存时若不填则后端保留原值
          keyEntries = [{ key: '', weight: 1, label: 'Key 1' }];
        } else {
          keyEntries = [{ key: '', weight: 1, label: 'Key 1' }];
        }
      }
      this.renderProviderApiKeysEditor(keyEntries);
      this.renderProviderEndpointsEditor(Array.isArray(provider.endpoints) ? provider.endpoints : []);
      this.toggleKeyMode();

      this._setProviderProxyForm(provider);

      const ctModeEl = document.getElementById('providerContentTypeMode');
      if (ctModeEl) ctModeEl.value = provider.content_type_mode || 'hardcoded';
      const fwdHeadersEl = document.getElementById('providerForwardHeaders');
      if (fwdHeadersEl) fwdHeadersEl.value = (provider.forward_headers !== false).toString();
      const testUaEl = document.getElementById('providerTestUserAgent');
      if (testUaEl) testUaEl.value = provider.test_user_agent || '';

      this.renderProviderTagAssignment(provider.tags || []);
      this._setProviderFormSectionsOpen({});

      this.setProviderEditorPage(0);
      this.showModal('addProviderModal');
      this._updateProviderEditorSummary();
      this._focusProviderEditorFirstField();
    },

    async saveProvider() {
      const idField = document.getElementById('providerId');
      const id = idField.value.trim();
      const name = document.getElementById('providerName').value;
      const base_url = document.getElementById('providerBaseUrl').value;
      const models_url = document.getElementById('providerModelsUrl').value;
      const format = document.getElementById('providerFormat').value;
      const enabled = document.getElementById('providerEnabled').value === 'true';
      const quota_enabled = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const quota_mode = document.getElementById('providerQuotaMode')?.value || 'script';
      const cpaManagementUrl = document.getElementById('providerCpaManagementUrl').value.trim();
      const cpaManagementKey = document.getElementById('providerCpaManagementKey').value.trim();
      const cpaConfig = quota_mode === 'cpa' ? {
        plugin_id: document.getElementById('providerCpaPluginId').value.trim(),
        auth_index: document.getElementById('providerCpaAuthIndex').value.trim()
      } : null;
      const quota_schedule_enabled = document.getElementById('providerQuotaScheduleEnabled')?.value === 'true';
      const quota_schedule_interval = parseInt(document.getElementById('providerQuotaScheduleInterval')?.value, 10) || 3600;
      const notes = document.getElementById('providerNotes')?.value || '';
      const key_mode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const key_script = document.getElementById('providerKeyScript')?.value || '';
      const key_refresh_interval = parseInt(document.getElementById('providerKeyRefreshInterval')?.value) || 3600;
      const proxyFields = this._collectProviderProxyFromForm();
      const content_type_mode = document.getElementById('providerContentTypeMode')?.value || 'hardcoded';
      const forward_headers = document.getElementById('providerForwardHeaders')?.value !== 'false';
      const test_user_agent = document.getElementById('providerTestUserAgent')?.value || '';
      const api_key_select_mode = this._getProviderKeySelectMode();
      const collectedKeys = this._collectProviderApiKeysFromForm();
      const isCreate = !id;

      const validationErrors = this._validateProviderForm({ isCreate });
      if (validationErrors.length) {
        this._showProviderEditorErrors(validationErrors);
        return;
      }

      const source = this._providerEditorSource || 'panel';
      const saveButton = document.getElementById('saveProviderBtn');
      this._providerEditorSaving = true;
      if (saveButton) {
        saveButton.disabled = true;
        setButtonLoading(saveButton, t('保存中...'));
      }

      try {
        const body = {
          name, base_url, format, enabled, quota_enabled, quota_mode, notes, key_mode, key_script,
          key_refresh_interval, content_type_mode, forward_headers, test_user_agent,
          quota_schedule_enabled, quota_schedule_interval,
          api_key_select_mode,
          ark_access_key: document.getElementById('providerArkAccessKey')?.value.trim() || '',
          ark_secret_key: document.getElementById('providerArkSecretKey')?.value || '',
          ark_region: document.getElementById('providerArkRegion')?.value.trim() || 'cn-north-1',
          ark_service: document.getElementById('providerArkService')?.value.trim() || 'ark',
          ark_usage_action: document.getElementById('providerArkAction')?.value.trim() || (quota_mode === 'ark_afp' ? 'GetAFPUsage' : 'GetInferenceUsage'),
          ark_usage_params: document.getElementById('providerArkParams')?.value.trim() || '{}',
          ...proxyFields
        };
        if (cpaConfig) {
          body.quota_script = JSON.stringify(cpaConfig);
          body.cpa_management_url = cpaManagementUrl;
          if (cpaManagementKey) body.cpa_management_key = cpaManagementKey;
        }
        if (id) body.id = id;
        body.models_url = models_url || '';

        // 端点：只有实际改动过才提交，避免覆盖其他会话的并发修改；显式 [] 表示清空附加端点
        const collectedEndpoints = this._collectProviderEndpointsFromForm();
        const endpointsSignature = JSON.stringify(collectedEndpoints.map(this._endpointSignature));
        if (this._providerEndpointsTouched || endpointsSignature !== this._providerEndpointsBaseline) {
          body.endpoints = collectedEndpoints;
        }

        if (collectedKeys.length > 0) {
          body.api_keys = collectedKeys;
          body.api_key = collectedKeys[0].key;
        }
        // 编辑时若全部 Key 留空：不传 api_keys，后端保留原密钥

        const response = await fetch('/api/admin/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        if (response.ok) {
          const data = await response.json().catch(() => ({}));
          const providerId = id || data.id;
          if (providerId) {
            const tagIds = this._getSelectedProviderTagIds();
            try { await fetch(`/api/admin/providers/${providerId}/tags`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tagIds }) }); } catch (_) {}
          }
          const cached = (this._providerOptionsCache || []).find(p => String(p.id) === String(providerId));
          if (cached) cached.test_user_agent = test_user_agent;
          this._providerEditorDirty = false;
          this._updateProviderEditorDirty(false);
          this._providerEditorSaving = false;
          if (saveButton) {
            saveButton.disabled = false;
            clearButtonLoading(saveButton, t('保存'));
          }
          this._allowProviderClose = true;
          this.closeModals();
          this._allowProviderClose = false;
          if (source === 'library') {
            this.modelLibrary?.catalogChanged({ teams: true });
          } else {
            await this.loadProviders();
          }
          if (isCreate) {
            this.showProviderAddedSuccess(providerId, name);
          } else {
            this.showToast(t('供应商已保存'), 'success');
          }
        } else {
          const err = await response.json().catch(() => ({}));
          this._showProviderSaveError(err.error || t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存供应商失败:'), error);
        this._showProviderSaveError(error.message || t('保存失败'));
      } finally {
        this._providerEditorSaving = false;
        if (saveButton) {
          saveButton.disabled = false;
          clearButtonLoading(saveButton, t('保存'));
        }
      }
    },

    // 切换密钥模式显示/隐藏
    toggleKeyMode() {
      const mode = document.getElementById('providerKeyMode')?.value || 'fixed';
      const section = document.getElementById('keyScriptSection');
      if (section) {
        section.style.display = mode === 'script' ? 'block' : 'none';
      }
      this._syncProviderFixedKeysVisibility();
    },

    // 供应商代理表单：填充
    _setProviderProxyForm(provider = {}) {
      const enabled = !!(provider.proxy_enabled);
      // 历史数据仅有 proxy_enabled 时默认 pool；新建默认 single
      const mode = (provider.proxy_mode || (provider.proxy_enabled ? 'pool' : 'single')).toLowerCase() === 'pool'
        ? 'pool' : 'single';
      const useSystem = !!(provider.proxy_use_system);
      const url = provider.proxy_url || '';

      const proxyEnabledEl = document.getElementById('providerProxyEnabled');
      if (proxyEnabledEl) proxyEnabledEl.checked = enabled;

      document.querySelectorAll('input[name="providerProxyMode"]').forEach(r => {
        r.checked = r.value === mode;
      });

      const useSystemEl = document.getElementById('providerProxyUseSystem');
      if (useSystemEl) useSystemEl.checked = useSystem;

      const urlEl = document.getElementById('providerProxyUrl');
      if (urlEl) urlEl.value = url;

      this.toggleProviderProxyOptions();
    },

    // 供应商代理表单：收集
    _collectProviderProxyFromForm() {
      const proxy_enabled = document.getElementById('providerProxyEnabled')?.checked || false;
      const modeRadio = document.querySelector('input[name="providerProxyMode"]:checked');
      const proxy_mode = modeRadio?.value === 'pool' ? 'pool' : 'single';
      const proxy_use_system = document.getElementById('providerProxyUseSystem')?.checked || false;
      const proxy_url = document.getElementById('providerProxyUrl')?.value?.trim() || '';
      return { proxy_enabled, proxy_mode, proxy_use_system, proxy_url };
    },

    toggleProviderProxyOptions() {
      const enabled = document.getElementById('providerProxyEnabled')?.checked || false;
      const opts = document.getElementById('providerProxyOptions');
      if (opts) opts.style.display = enabled ? 'block' : 'none';
      if (enabled) this.toggleProviderProxyMode();
    },

    toggleProviderProxyMode() {
      const modeRadio = document.querySelector('input[name="providerProxyMode"]:checked');
      const mode = modeRadio?.value === 'pool' ? 'pool' : 'single';
      const single = document.getElementById('providerProxySingleOptions');
      const poolHint = document.getElementById('providerProxyPoolHint');
      if (single) single.style.display = mode === 'single' ? 'block' : 'none';
      if (poolHint) poolHint.style.display = mode === 'pool' ? 'block' : 'none';
      if (mode === 'single') this.toggleProviderProxyUseSystem();
    },

    toggleProviderProxyUseSystem() {
      const useSystem = document.getElementById('providerProxyUseSystem')?.checked || false;
      const urlGroup = document.getElementById('providerProxyUrlGroup');
      if (urlGroup) urlGroup.style.display = useSystem ? 'none' : 'block';
    },

    // 主端点行随顶部 Base URL / 格式同步
    onProviderPrimaryEndpointFieldChange() {
      this._syncProviderEndpointPrimaryRow();
    },

    // 列表/卡片：代理状态展示
    _formatProviderProxyDisplay(provider) {
      if (!provider.proxy_enabled) {
        return '<span style="color:var(--muted-foreground);font-size:12px;">' + t('关闭') + '</span>';
      }
      const mode = (provider.proxy_mode || 'pool').toLowerCase();
      if (mode === 'single') {
        if (provider.proxy_use_system) {
          return '<span style="font-size:12px;color:var(--purple);" title="' + t('使用系统设置中的代理') + '">' + t('🌐 系统代理') + '</span>';
        }
        const url = (provider.proxy_url || '').trim();
        if (!url) {
          return '<span style="color:var(--muted-foreground);font-size:12px;">' + t('未配置') + '</span>';
        }
        const short = url.length > 28 ? url.slice(0, 25) + '…' : url;
        return `<span style="font-size:12px;" title="${escapeHtml(url)}">🔗 ${escapeHtml(short)}</span>`;
      }
      // 代理池
      const proxyPool = this.parseProxyPool(provider.proxy_pool);
      const hasSubscription = !!(provider.proxy_subscription_url || '').trim();
      if (proxyPool.length === 0 && !hasSubscription) {
        return '<span style="font-size:12px;color:var(--info);" title="' + t('使用系统全局代理池') + '">' + t('🔄 全局池') + '</span>';
      }
      const tags = [];
      if (proxyPool.length > 0) {
        const healthyCount = proxyPool.filter(p => p.healthy !== false).length;
        tags.push(`${'<span title="' + t('手动添加的代理') + '">' + t('🔄')}${healthyCount}/${proxyPool.length}</span>`);
      }
      if (hasSubscription) {
        tags.push(`<span style="color:var(--info);" title="${escapeHtml(provider.proxy_subscription_url)}">${t('📡 订阅')}</span>`);
      }
      return `<span style="font-size:12px;">${tags.join(' ')}</span>`;
    },

    // 解析代理池 JSON
    parseProxyPool(proxyPool) {
      try {
        if (Array.isArray(proxyPool)) return proxyPool;
        if (typeof proxyPool === 'string') return JSON.parse(proxyPool);
        return [];
      } catch {
        return [];
      }
    },

    // ========== 系统代理 / 全局代理池管理 ==========

    async saveSystemProxy(e) {
      e.preventDefault();
      const applyAll = document.getElementById('systemProxyEnabled')?.checked || false;
      const url = document.getElementById('systemProxyUrl')?.value?.trim() || '';
      if (applyAll && !url) {
        alert(t('开启「为所有连接使用代理」时请填写代理地址'));
        return;
      }
      if (url && !/^(https?|socks4|socks5h?):\/\//i.test(url)) {
        alert(t('代理地址需以 http://、https://、socks4://、socks5:// 或 socks5h:// 开头'));
        return;
      }
      try {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            // 语义：为所有连接使用代理（非「是否允许使用系统代理地址」）
            system_proxy_enabled: applyAll,
            system_proxy_url: url
          })
        });
        if (res.ok) {
          alert(t('代理设置已保存'));
        } else {
          alert(t('保存失败'));
        }
      } catch (err) {
        console.error(t('保存系统代理失败:'), err);
        alert(t('保存失败'));
      }
    },

    // 加载全局代理池设置
    async loadGlobalProxyPool() {
      try {
        const res = await fetch('/api/admin/settings');
        if (!res.ok) return;
        const settings = await res.json();

        const subUrl = settings['proxy_pool_subscription_url'] || '';
        const manualProxies = settings['proxy_pool_manual_proxies'] || [];

        document.getElementById('globalProxySubUrl').value = subUrl;
        this._globalProxyPool = manualProxies;
        this.renderGlobalProxyPoolList();
        this.checkGlobalProxyPoolStatus();

        // 系统单代理
        const sysEnabledEl = document.getElementById('systemProxyEnabled');
        if (sysEnabledEl) sysEnabledEl.checked = !!settings['system_proxy_enabled'];
        const sysUrlEl = document.getElementById('systemProxyUrl');
        if (sysUrlEl) sysUrlEl.value = settings['system_proxy_url'] || '';
      } catch (e) {
        console.error(t('加载全局代理池设置失败:'), e);
      }
    },

    // 保存全局代理池设置
    async saveGlobalProxyPool(e) {
      e.preventDefault();
      const subUrl = document.getElementById('globalProxySubUrl')?.value?.trim() || '';
      const manualProxies = this._globalProxyPool || [];

      try {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            'proxy_pool_subscription_url': subUrl,
            'proxy_pool_manual_proxies': manualProxies
          })
        });
        if (res.ok) {
          alert(t('代理池设置已保存'));
          this.checkGlobalProxyPoolStatus();
        } else {
          alert(t('保存失败'));
        }
      } catch (e) {
        console.error(t('保存全局代理池设置失败:'), e);
        alert(t('保存失败'));
      }
    },

    // 渲染全局手动代理列表
    renderGlobalProxyPoolList() {
      const container = document.getElementById('globalProxyPoolList');
      if (!container) return;

      const proxies = this._globalProxyPool || [];
      if (proxies.length === 0) {
        setHTML(container, '<div style="color:var(--muted-foreground);font-size:13px;padding:8px 0;">' + t('暂无手动代理') + '</div>');
        return;
      }

      const VISIBLE_LIMIT = 200;
      const visible = proxies.slice(0, VISIBLE_LIMIT);
      const hiddenCount = proxies.length - visible.length;

      const fragment = document.createDocumentFragment();
      for (const p of visible) {
        const div = document.createElement('div');
        div.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--card);border:1px solid var(--border);border-radius:6px;margin-bottom:4px;font-size:13px;';
        setHTML(div, `
          <code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${p.url.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>
          <button type="button" class="blora-button" title="${t('删除')}" style="font-size:14px;color:var(--destructive);" data-variant="secondary" data-size="icon">🗑️</button>`);
        div.querySelector('button').onclick = () => this.removeGlobalProxy(p.id);
        fragment.appendChild(div);
      }

      clearChildren(container);
      container.appendChild(fragment);

      if (hiddenCount > 0) {
        const hint = document.createElement('div');
        hint.style.cssText = 'color:var(--muted-foreground);font-size:12px;padding:4px 0;';
        hint.textContent = `${t('还有')}${hiddenCount}${t('个代理未显示（共')}${proxies.length}${t('个）')}`;
        container.appendChild(hint);
      }
    },

    // 添加全局代理
    addGlobalProxy() {
      const input = document.getElementById('globalNewProxyUrl');
      const url = input?.value?.trim();
      if (!url) { alert(t('请输入代理 URL')); return; }
      if (!url.match(/^(https?|socks[45]?h?):\/\//i)) {
        alert(t('代理 URL 格式不正确，支持 http://, https://, socks4://, socks5://'));
        return;
      }
      if (!this._globalProxyPool) this._globalProxyPool = [];
      if (this._globalProxyPool.some(p => p.url === url)) {
        alert(t('该代理已存在'));
        return;
      }
      this._globalProxyPool.push({ id: crypto.randomUUID(), url, enabled: true });
      input.value = '';
      this.renderGlobalProxyPoolList();
    },

    // 从 URL 导入全局代理
    async importGlobalProxies() {
      const urlInput = document.getElementById('globalImportProxyUrl');
      const url = urlInput?.value?.trim();
      if (!url) { alert(t('请输入代理列表 URL')); return; }

      try {
        const res = await fetch('/api/admin/fetch-proxies-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url })
        });
        const data = await res.json();
        if (!res.ok) { alert(t('获取失败: ') + (data.error || t('未知错误'))); return; }
        if (data.count === 0) { alert(t('代理列表为空')); return; }

        if (!this._globalProxyPool) this._globalProxyPool = [];
        const existingUrls = new Set(this._globalProxyPool.map(p => p.url));
        let added = 0;
        for (const proxyUrl of data.proxies) {
          if (!existingUrls.has(proxyUrl)) {
            this._globalProxyPool.push({ id: crypto.randomUUID(), url: proxyUrl, enabled: true });
            existingUrls.add(proxyUrl);
            added++;
          }
        }
        urlInput.value = '';
        this.renderGlobalProxyPoolList();
        alert(`${t('✅ 成功导入')}${added}${t('个代理')}`);
      } catch (err) {
        alert(t('导入失败: ') + err.message);
      }
    },

    // 批量添加全局代理
    batchAddGlobalProxies() {
      const input = document.getElementById('globalBatchProxyInput');
      const text = input?.value?.trim();
      if (!text) { alert(t('请输入代理地址')); return; }

      const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
      if (!this._globalProxyPool) this._globalProxyPool = [];
      const existingUrls = new Set(this._globalProxyPool.map(p => p.url));
      let added = 0;
      for (const proxyUrl of lines) {
        if (proxyUrl.match(/^(https?|socks[45]?h?):\/\//i) && !existingUrls.has(proxyUrl)) {
          this._globalProxyPool.push({ id: crypto.randomUUID(), url: proxyUrl, enabled: true });
          existingUrls.add(proxyUrl);
          added++;
        }
      }
      input.value = '';
      this.renderGlobalProxyPoolList();
      alert(`${t('✅ 成功添加')}${added}${t('个代理')}`);
    },

    // 删除全局代理
    removeGlobalProxy(proxyId) {
      if (!this._globalProxyPool) return;
      this._globalProxyPool = this._globalProxyPool.filter(p => p.id !== proxyId);
      this.renderGlobalProxyPoolList();
    },

    // 检测全局代理池状态
    async checkGlobalProxyPoolStatus() {
      const statusPanel = document.getElementById('globalProxyPoolStatus');
      const statusContent = document.getElementById('globalProxyPoolStatusContent');
      if (!statusPanel || !statusContent) return;

      const subUrl = document.getElementById('globalProxySubUrl')?.value?.trim() || '';
      const manualCount = (this._globalProxyPool || []).length;

      statusPanel.style.display = 'block';
      const lines = [];

      if (manualCount > 0) {
        lines.push(`<span style="color:var(--success);">✓</span> ${t('手动代理:')} <b>${manualCount}${'</b>' + t('个')}`);
      } else {
        lines.push(`${'<span style="color:var(--muted-foreground);">' + '-' + '</span>' + t('手动代理: 0 个')}`);
      }

      if (subUrl) {
        lines.push(inlineLoadingHtml(t('订阅地址: 检测中...'), 'sm'));
        setHTML(statusContent, lines.join('<br>'));

        try {
          const res = await fetch('/api/admin/fetch-proxies-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: subUrl })
          });
          const data = await res.json();
          lines.pop();
          if (res.ok && data.count > 0) {
            lines.push(`<span style="color:var(--success);">✓</span> ${t('订阅地址:')} <b>${data.count}${'</b>' + t('个代理可用')}`);
          } else if (res.ok && data.count === 0) {
            lines.push(`${'<span style="color:var(--warning);">' + '⚠' + '</span>' + t('订阅地址: 返回内容中未找到有效代理')}`);
          } else {
            lines.push(`${'<span style="color:var(--destructive);">' + '✗' + '</span>' + t('订阅地址:')}${data.error || t('请求失败')}`);
          }
        } catch (e) {
          lines.pop();
          lines.push(`${'<span style="color:var(--destructive);">' + '✗' + '</span>' + t('订阅地址:')}${e.message}`);
        }
      } else {
        lines.push(`${'<span style="color:var(--muted-foreground);">' + '-' + '</span>' + t('订阅地址: 未配置')}`);
      }

      setHTML(statusContent, lines.join('<br>'));
    },

    // 手动刷新供应商密钥
    async refreshProviderKey(providerId) {
      try {
        const res = await fetch(`/api/admin/providers/${providerId}/refresh-key`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          alert(t('✅ 密钥刷新成功') + (data.expiresAt ? '\n' + t('过期时间: ') + CRTime.formatTime(data.expiresAt) : ''));
          this.loadProviders();
        } else {
          const errMsg = data.error || t('未知错误');
          console.error(t('[密钥刷新失败]'), providerId, errMsg);
          this._showScriptErrorDialog(providerId, errMsg);
        }
      } catch (error) {
        alert(t('❌ 请求失败: ') + error.message);
        console.error(t('[密钥刷新请求失败]'), providerId, error);
      }
    },

    // 切换供应商额度查询开关
    async toggleProviderQuota(providerId, enabled) {
      try {
        const res = await fetch(`/api/admin/providers/${providerId}/toggle-quota`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('操作失败'), 'error');
          this.loadProviders();
          return;
        }
        const p = (this.providersData || []).find(x => x.id === providerId);
        if (p) p.quota_enabled = enabled;
        this.showToast(enabled ? t('已开启额度查询') : t('已关闭额度查询'), 'success');
        if (enabled) {
          this.loadProviderQuotaInline(providerId);
        } else {
          const empty = '<span style="color:var(--muted-foreground);font-size:12px;">' + t('未启用') + '</span>';
          const el = document.getElementById(`quota-display-${providerId}`);
          const cardEl = document.getElementById(`quota-display-card-${providerId}`);
          if (el) setHTML(el, empty);
          if (cardEl) setHTML(cardEl, empty);
        }
        this.loadProviders();
      } catch (e) {
        this.showToast(t('操作失败: ') + e.message, 'error');
      }
    },

    async toggleProviderEnabled(providerId, enabled) {
      try {
        const res = await fetch(`/api/admin/providers/${providerId}/toggle-enabled`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('操作失败'), 'error');
        } else {
          this.showToast(enabled ? t('已启用') : t('已禁用'), 'success');
          const p = (this.providersData || []).find(x => x.id === providerId);
          if (p) p.enabled = enabled;
          // 供应商启停影响 Team 模型权限里的「供应商禁用」标记
          this._notifyModelsCatalogChanged();
        }
        this.loadProviders();
      } catch (e) {
        this.showToast(t('操作失败: ') + e.message, 'error');
      }
    },

    // 内联加载供应商额度（表格 / 卡片）
    async loadProviderQuotaInline(providerId) {
      const els = [
        document.getElementById(`quota-display-${providerId}`),
        document.getElementById(`quota-display-card-${providerId}`)
      ].filter(Boolean);
      if (!els.length) return;

      const loading = inlineLoadingHtml(t('查询中...'), 'sm');
      els.forEach(el => setHTML(el, loading));
      const quotaButton = document.getElementById(`quota-btn-${providerId}`);
      if (quotaButton) {
        quotaButton.disabled = true;
        setHTML(quotaButton, loading);
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/check-quota`);
        const data = await res.json();

        if (!res.ok || !data.success) {
          const errHtml = `<span style="color:var(--destructive);font-size:12px;" title="${escapeHtml(data.error || '查询失败')}">${t('查询失败')}</span>`;
          els.forEach(el => setHTML(el, errHtml));
          return;
        }

        if (data.history?.recorded === false) { error.style.display = 'block'; error.textContent = t('额度历史记录失败，本次查询未保存'); }
        const q = data.quota || {};
        const agg = data.aggregated || null;
        const keys = Array.isArray(data.keys) ? data.keys : [];
        const shown = agg || q;
        const total = parseFloat(shown.total) || 0;
        const pct = total > 0 ? Math.round((parseFloat(shown.used) || 0) / total * 100) : 0;

        let barColor = 'var(--brand-blue)';
        if (pct >= 90) barColor = 'var(--destructive)';
        else if (pct >= 70) barColor = 'var(--warning)';

        const keysInline = keys.length > 1 ? `<div style="font-size:10px;color:var(--muted-foreground);margin-top:2px;" title="${escapeHtml(keys.map(k => `${k.masked_key || ('#' + (k.index + 1))}: ${k.ok ? t('成功') : (k.error || t('失败'))}`).join('\n'))}">${keys.filter(k => k.ok).length}/${keys.length} ${t('个 Key 可用')}</div>` : '';

        const html = `
          <div style="font-size:13px;font-weight:600;">${escapeHtml(String(shown.remaining ?? ''))}</div>
          <div style="height:3px;background:var(--border);border-radius:2px;margin:3px 0;width:80px;">
            <div style="height:100%;width:${Math.min(pct, 100)}%;background:${barColor};border-radius:2px;"></div>
          </div>
          <div style="font-size:10px;color:var(--muted-foreground);">${escapeHtml(shown.extra || shown.planName || '')}</div>
          ${keysInline}
        `;
        els.forEach(el => setHTML(el, html));
      } catch (e) {
        els.forEach(el => setHTML(el, `<span style="color:var(--destructive);font-size:12px;">${t('网络错误')}</span>`));
      } finally {
        if (quotaButton) {
          quotaButton.disabled = false;
          setHTML(quotaButton, t('查询额度'));
        }
      }
    },

    async deleteProvider(id) {
      const ok = await Dialog.confirm(
        t('删除供应商'),
         t('确定要删除此供应商吗？') + '<br><br><strong style="color:var(--destructive);">' + t('将同时删除该供应商下的全部模型') + '</strong>' + t('，并清理 Team 绑定、API Key 模型绑定等关联数据。此操作不可撤销。'),
        { confirmText: t('确认删除'), danger: true }
      );
      if (!ok) return;

      try {
        const response = await fetch(`/api/admin/providers/${id}`, {
          method: 'DELETE'
        });

        if (response.ok) {
          const result = await response.json().catch(() => ({}));
          const n = result.deletedModels || 0;
          this.showToast(n > 0 ? `${t('供应商已删除，并清理了')}${n}${t('个关联模型')}` : t('供应商已删除'), 'success');
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          this.loadProviders();
          if (typeof this.loadModels === 'function') this.loadModels();
        } else {
          const err = await response.json().catch(() => ({}));
          this.showToast(err.error || t('删除失败'), 'error');
        }
      } catch (error) {
        console.error(t('删除供应商失败:'), error);
        this.showToast(t('删除失败'), 'error');
      }
    },

    // 两个入口共用模型列表，后台保留完整同步与目录缓存更新。
    async fetchProviderModels(providerId) {
      this.currentFetchProviderId = providerId;
      return ProviderModelPicker.open({
        providerId,
        showToast: (message, type) => this.showToast(message, type),
        onChanged: async () => {
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels();
          if (this.currentPage === 'adminProviders') await this.loadProviders({ resetPage: false });
        }
      });
    },

    async cleanupAllStaleModels() {
      if (this._cleanupAllStaleRunning) {
        this.showToast(t('清理任务进行中，请稍候'), 'info');
        return;
      }

      const ok = await Dialog.confirm(
        t('清理所有已下架模型'),
         t('将依次从') + '<strong>' + t('每个供应商') + '</strong>' + t('拉取上游模型列表，对比后') + '<strong style="color:var(--destructive);">' + t('永久删除') + '</strong>' + t('本地已下架的模型记录（含 Team / API Key 绑定等关联数据）。') +
          '<br><br>' + t('拉取失败的供应商会') + '<strong>' + t('跳过') + '</strong>' + t('（不会误删）。此操作可能耗时较长，且不可撤销。') + ',',
        { confirmText: t('开始清理'), danger: true }
      );
      if (!ok) return;

      this._cleanupAllStaleRunning = true;
      const toolbarBtn = document.getElementById('cleanupAllStaleModelsBtn');
      if (toolbarBtn) {
        toolbarBtn.disabled = true;
        setButtonLoading(toolbarBtn, t('清理中...'));
      }

      try {
        const response = await fetch('/api/admin/providers/cleanup-stale-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          this.showToast(result.error || t('清理失败'), 'error');
          return;
        }

        const deleted = result.deleted || 0;
        const skipped = result.skippedProviders || 0;
        const successN = result.successProviders || 0;
        const parts = [
          `${t('删除')}${deleted}${t('个已下架模型')}`,
          `${t('成功对比')}${successN}${t('个供应商')}`
        ];
        if (skipped > 0) parts.push(`${t('跳过')}${skipped}${t('个（拉取失败）')}`);
        this.showToast(parts.join(' · '), deleted > 0 || skipped === 0 ? 'success' : 'info');

        if (this.currentFetchProviderId) await ProviderModelPicker.reload(this.currentFetchProviderId);
        this._invalidateAdminProviderModelsCache?.();
        this._notifyModelsCatalogChanged();
        if (typeof this.loadModels === 'function') {
          this.loadModels({ resetPage: false }).catch(() => {});
        }
        if (typeof this.loadProviders === 'function') {
          this.loadProviders({ resetPage: false }).catch(() => {});
        }
      } catch (error) {
        console.error(t('清理全部已下架模型失败:'), error);
        this.showToast(t('清理失败: ') + error.message, 'error');
      } finally {
        this._cleanupAllStaleRunning = false;
        if (toolbarBtn) {
          clearButtonLoading(toolbarBtn, t('清理所有已下架模型'));
          toolbarBtn.disabled = false;
        }
      }
    },

    // 查询供应商额度
    _formatQuotaDate(value) {
      if (!value) return '';
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? String(value) : CRTime.formatTime(date);
    },

    async checkProviderQuota(providerId) {
      this._quotaProviderId = providerId;
      window.CrewRouterQuotaStats?.detail(document.getElementById('quotaLatestObservation'), 'admin', providerId);
      this._quotaScriptMode = null;
      const quotaButton = document.getElementById(`quota-btn-${providerId}`);
      const previousQuotaButtonHtml = quotaButton?.innerHTML;
      if (quotaButton) {
        quotaButton.disabled = true;
        setHTML(quotaButton, inlineLoadingHtml(t('查询中...'), 'sm'));
      }
      const modal = document.getElementById('providerQuotaModal');
      const loading = document.getElementById('quotaLoading');
      const error = document.getElementById('quotaError');
      const content = document.getElementById('quotaContent');
      const editor = document.getElementById('quotaScriptEditor');

      loading.style.display = 'block';
      document.getElementById('quotaLoadingText').textContent = t('正在查询供应商额度，请稍候...');
      error.style.display = 'none';
      content.style.display = 'none';
      editor.style.display = 'none';
      if (modal.show) modal.show();
      else modal.setAttribute('open', '');

      // 切换按钮：显示结果模式
      const quotaEditBtn = document.getElementById('quotaEditBtn');
      const provider = (this.providersData || []).find(p => String(p.id) === String(providerId));
      quotaEditBtn.textContent = provider?.quota_mode === 'cpa' ? t('编辑配置') : t('编辑脚本');
      quotaEditBtn.style.display = provider?.quota_mode === 'cpa' ? 'none' : '';
      document.getElementById('quotaSaveBtn').style.display = 'none';
      document.getElementById('quotaCancelEditBtn').style.display = 'none';

      try {
        const response = await fetch(`/api/admin/providers/${providerId}/check-quota`);
        const data = await response.json();

        loading.style.display = 'none';

        if (!response.ok) {
          error.style.display = 'block';
          error.textContent = data.error || t('查询失败');
          error.style.whiteSpace = 'pre-wrap';
          return;
        }

        // 显示结果
        const q = data.quota || {};
        const keys = Array.isArray(data.keys) ? data.keys : [];
        const agg = data.aggregated || null;
        const isGrok = q.providerType === 'grok' || q.planName?.toLowerCase().includes('grok');
        const currentPercent = Number((agg || q).currentPercent ?? (agg || q).periods?.find(period => period.key === 'current_period')?.percent);
        const hasCurrentPercent = isGrok && Number.isFinite(currentPercent);
        const total = parseFloat((agg || q).total) || 0;
        const used = parseFloat((agg || q).used) || 0;
        const remaining = parseFloat((agg || q).remaining) || 0;
        const pct = hasCurrentPercent
          ? Math.round(currentPercent)
          : (total > 0 ? Math.round(used / total * 100) : 0);

        document.getElementById('quotaProviderName').textContent = data.provider.name;
        document.getElementById('quotaPlanName').textContent = q.planName || data.provider.name;
        const periods = Array.isArray((agg || q).periods) ? (agg || q).periods : [];
        const credits = q.credits || {};
        const resetCredits = q.rateLimitResetCredits?.available_count;
        document.getElementById('quotaExtra').textContent = periods.length ? '' : ((agg || q).extra || '');

        this.renderGrokQuotaDetails(q, isGrok);
        this.renderPerKeyQuotaDetails(keys);

        document.getElementById('quotaTotal').textContent = (agg || q).total;
        document.getElementById('quotaUsed').textContent = (agg || q).used;
        document.getElementById('quotaRemaining').textContent = (agg || q).remaining;

        const bar = document.getElementById('quotaBar');
        bar.style.width = `${Math.min(pct, 100)}%`;

        // 根据使用率设置颜色
        if (pct >= 90) {
          bar.style.background = 'var(--destructive, var(--danger))';
        } else if (pct >= 70) {
          bar.style.background = 'var(--warning)';
        } else {
          bar.style.background = 'var(--brand-blue)';
        }

        document.getElementById('quotaPct').textContent = `${pct}%`;
        const periodDetails = document.getElementById('quotaPeriodDetails');
        if (periodDetails) {
          setHTML(periodDetails, periods.map(period => `
            <div style="padding:10px 12px;background:var(--muted);border-radius:8px;">
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;">
                <span>${escapeHtml(period.label || period.key)}</span><span>${escapeHtml(String(period.percent))}%</span>
              </div>
              ${period.startsAt ? `${'<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">' + t('周期：')}${escapeHtml(this._formatQuotaDate(period.startsAt))}${t('至')}${escapeHtml(this._formatQuotaDate(period.resetsAt) || t('未知'))}</div>` : (period.resetsAt ? `${'<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">' + t('重置于')}${escapeHtml(this._formatQuotaDate(period.resetsAt))}</div>` : '')}
              ${period.resetAfterSeconds > 0 ? `${'<div style="margin-top:2px;font-size:11px;color:var(--muted-foreground);">' + t('约')}${escapeHtml(String(Math.ceil(period.resetAfterSeconds / 3600)))}${t('小时后重置')}</div>` : ''}
            </div>`).join(''));
        }
        const creditsDetails = document.getElementById('quotaCreditsDetails');
        if (creditsDetails) {
          const resetCount = q.rateLimitResetCredits?.available_count;
          creditsDetails.style.display = credits.hasCredits || credits.unlimited || credits.balance !== undefined || resetCount !== undefined ? '' : 'none';
          setHTML(creditsDetails, `<div>Credits：${escapeHtml(credits.unlimited ? t('无限') : String(credits.balance ?? '0'))}</div>${resetCount !== undefined ? `<div>${t('可手动重置：')}${escapeHtml(String(resetCount))} ${t('次')}</div>` : ''}`);
        }
        content.style.display = 'block';
      } catch (err) {
        loading.style.display = 'none';
        error.style.display = 'block';
        error.textContent = t('网络错误: ') + err.message;
      } finally {
        if (String(this._quotaProviderId) === String(providerId)) window.CrewRouterQuotaStats?.detail(document.getElementById('quotaLatestObservation'), 'admin', providerId);
        window.CrewRouterQuotaStats?.refresh('admin');
        if (quotaButton) {
          quotaButton.disabled = false;
          setHTML(quotaButton, previousQuotaButtonHtml || t('查询额度'));
        }
      }
    },

    renderPerKeyQuotaDetails(keys) {
      const container = document.getElementById('quotaKeysDetails');
      if (!container) return;
      if (!Array.isArray(keys) || keys.length <= 1) {
        container.style.display = 'none';
        setHTML(container, '');
        return;
      }
      const rows = keys.map(key => {
        const keyLabel = key.label || key.masked_key || `#${key.index + 1}`;
        if (!key.ok) {
          return `
            <div style="padding:10px 12px;background:var(--muted);border-radius:8px;">
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;">
                <code style="font-size:12px;">${escapeHtml(keyLabel)}</code>
                <span style="color:var(--destructive);font-size:12px;" title="${escapeHtml(key.error || '')}">${t('查询失败')}</span>
              </div>
              ${key.error ? `<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);word-break:break-all;">${escapeHtml(key.error)}</div>` : ''}
            </div>`;
        }
        const kq = key.quota || {};
        const kTotal = parseFloat(kq.total) || 0;
        const kUsed = parseFloat(kq.used) || 0;
        const kPct = kTotal > 0 ? Math.min(100, Math.round(kUsed / kTotal * 100)) : 0;
        const kCurrent = Number(kq.currentPercent ?? kPct);
        const shownPct = Math.max(0, Math.min(100, Number.isFinite(kCurrent) ? Math.round(kCurrent) : kPct));
        const barColor = shownPct >= 90 ? 'var(--destructive)' : shownPct >= 70 ? 'var(--warning)' : 'var(--brand-blue)';
        return `
          <div style="padding:10px 12px;background:var(--muted);border-radius:8px;">
            <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;">
              <code style="font-size:12px;">${escapeHtml(keyLabel)}</code>
              <span>${shownPct}%</span>
            </div>
            <div style="height:5px;background:var(--border);border-radius:4px;overflow:hidden;margin-top:8px;">
              <div style="height:100%;width:${shownPct}%;background:${barColor};border-radius:4px;"></div>
            </div>
            ${kTotal > 0 ? `<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">${t('剩余')} ${escapeHtml(String(kq.remaining ?? 0))} / ${escapeHtml(String(kTotal))}${kq.extra ? ` · ${escapeHtml(kq.extra)}` : ''}</div>` : (kq.extra ? `<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">${escapeHtml(kq.extra)}</div>` : '')}
          </div>`;
      }).join('');
      container.style.display = 'block';
      setHTML(container, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('逐 Key 额度')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;">${rows}</div>`);
    },

    renderGrokQuotaDetails(q, isGrok) {
      const billing = document.getElementById('quotaBillingDetails');
      const products = document.getElementById('quotaProductDetails');
      const history = document.getElementById('quotaHistoryDetails');
      [billing, products, history].forEach(el => { if (el) { el.style.display = 'none'; setHTML(el, ''); } });
      if (!isGrok) return;

      const card = (label, value, hint = '') => `<div style="padding:12px;background:var(--muted);border-radius:10px;min-width:140px;flex:1;"><div style="font-size:11px;color:var(--muted-foreground);margin-bottom:5px;">${escapeHtml(label)}</div><div style="font-size:16px;font-weight:600;">${escapeHtml(String(value))}</div>${hint ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:4px;">${escapeHtml(hint)}</div>` : ''}</div>`;
      const formatNumber = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '-';
      const current = q.currentPeriod || {};
      if (billing) {
        billing.style.display = 'block';
        setHTML(billing, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('SuperGrok 计费信息')}</div><div style="display:flex;gap:8px;flex-wrap:wrap;">${card(t('当前周期'), current.label || current.type || t('当前周期'), current.startsAt && current.resetsAt ? `${current.startsAt} ${t('至')} ${current.resetsAt}` : '')}${card(t('按需额度上限'), formatNumber(q.onDemandCap), 'onDemandCap')}${card(t('按需已使用'), formatNumber(q.onDemandUsed), `剩余 ${formatNumber(q.onDemandRemaining)}`)}${card('Prepaid Credits', formatNumber(q.prepaidBalance), q.isUnifiedBillingUser ? t('统一周池计费') : t('额外购买余额'))}${q.monthlyLimit ? card(t('旧版月额度'), formatNumber(q.monthlyLimit), `已使用 ${formatNumber(q.monthlyUsed)} 美分`) : ''}</div>`);
      }

      const productPeriods = (q.periods || []).filter(period => !period.historical && period.key !== 'current_period');
      if (products && productPeriods.length) {
        products.style.display = 'block';
        setHTML(products, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('按产品用量')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;">${productPeriods.map(period => `<div style="padding:10px 12px;background:var(--muted);border-radius:8px;"><div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;"><span>${escapeHtml(period.label || period.key)}</span><span>${escapeHtml(String(period.percent))}%</span></div><div style="height:5px;background:var(--border);border-radius:4px;overflow:hidden;margin-top:8px;"><div style="height:100%;width:${Math.min(100, Math.max(0, Number(period.percent) || 0))}%;background:var(--brand-blue);border-radius:4px;"></div></div></div>`).join('')}</div>`);
      }

      const historyPeriods = (q.periods || []).filter(period => period.historical);
      if (history && historyPeriods.length) {
        const formatCents = cents => Number.isFinite(Number(cents)) ? `$${(Number(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '-';
        history.style.display = 'block';
        setHTML(history, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('历史周期')}</div><div style="overflow-x:auto;overflow-y:hidden;"><table style="width:100%;font-size:12px;"><thead><tr><th style="text-align:left;padding:6px 8px;">周期</th><th style="text-align:right;padding:6px 8px;">使用率</th><th style="text-align:right;padding:6px 8px;">用量</th><th style="text-align:right;padding:6px 8px;">时间</th></tr></thead><tbody>${historyPeriods.map(period => { const percent = Number.isFinite(Number(period.percent)) ? `${Number(period.percent)}%` : '-'; const amount = period.amountCents ? formatCents(period.amountCents.total) : '-'; return `<tr><td style="padding:6px 8px;">${escapeHtml(period.label || period.key)}</td><td style="padding:6px 8px;text-align:right;">${escapeHtml(percent)}</td><td style="padding:6px 8px;text-align:right;">${escapeHtml(amount)}</td><td style="padding:6px 8px;text-align:right;color:var(--muted-foreground);">${escapeHtml([period.startsAt, period.resetsAt].filter(Boolean).join(t(' 至 ')) || '-')}</td></tr>`; }).join('')}</tbody></table></div>`);
      }
    },

    _resetCpaAccounts(selected) {
      this._cpaAccountsRequest = (this._cpaAccountsRequest || 0) + 1;
      const select = document.getElementById('providerCpaAuthIndex');
      setHTML(select, `<blora-option value="">${escapeHtml(t('请先加载 CPA 账号'))}</blora-option>${selected ? `<blora-option value="${escapeHtml(selected)}">${escapeHtml(t('已保存账号'))} · ${escapeHtml(selected)}</blora-option>` : ''}`);
      select.value = selected;
      document.getElementById('providerCpaAccountsStatus').textContent = '';
      document.getElementById('providerCpaLoadAccounts').disabled = false;
    },

    async loadCpaAccounts() {
      const button = document.getElementById('providerCpaLoadAccounts');
      if (button.disabled) return;
      const url = document.getElementById('providerCpaManagementUrl').value.trim();
      const key = document.getElementById('providerCpaManagementKey').value.trim();
      const id = document.getElementById('providerId').value;
      const status = document.getElementById('providerCpaAccountsStatus');
      if (!url || (!key && !this._hasCpaManagementKey)) {
        status.textContent = t('请填写 CPA 管理地址和管理密钥');
        return;
      }
      const requestId = ++this._cpaAccountsRequest;
      button.disabled = true;
      status.textContent = t('正在加载 CPA 账号...');
      try {
        const response = await fetch('/api/admin/providers/cpa/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, cpa_management_url: url, ...(key ? { cpa_management_key: key } : {}) }) });
        const data = await response.json();
        if (requestId !== this._cpaAccountsRequest || url !== document.getElementById('providerCpaManagementUrl').value.trim()
            || key !== document.getElementById('providerCpaManagementKey').value.trim()) return;
        if (!response.ok) throw new Error(data.error || t('加载 CPA 账号失败'));
        const accounts = Array.isArray(data.accounts) ? data.accounts : [];
        const select = document.getElementById('providerCpaAuthIndex');
        const selected = select.value;
        setHTML(select, `<blora-option value="">${escapeHtml(t('请选择 CPA 账号'))}</blora-option>` + accounts.map(account =>
          `<blora-option value="${escapeHtml(account.auth_index)}" ${account.disabled ? 'disabled' : ''}>${escapeHtml([account.provider, account.label, account.auth_index, account.disabled ? t('已禁用') : ''].filter(Boolean).join(' · '))}</blora-option>`).join(''));
        select.value = accounts.some(account => account.auth_index === selected && !account.disabled) ? selected : '';
        status.textContent = accounts.length ? t('请选择要查询额度的 CPA 账号') : t('CPA 中暂无已登录账号');
      } catch (error) {
        if (requestId === this._cpaAccountsRequest) status.textContent = error.message;
      } finally {
        if (requestId === this._cpaAccountsRequest) button.disabled = false;
      }
    },

    _cpaQuotaConfigHint() {
      return t('plugin_id 可选：填写已加载的额度插件 ID 时使用插件模式；留空时自动读取账号类型，Codex/Claude 支持主动查询，其他账号仅读取被动额度，有数据才展示。auth_index 必填，为目标账号凭据索引。在供应商编辑窗口填写管理地址和密钥，点击加载 CPA 账号并选择目标账号，然后保存。管理密钥加密存储，编辑时留空保留原值。');
    },

    // 打开脚本编辑器
    async editQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId) return;

      const content = document.getElementById('quotaContent');
      const editor = document.getElementById('quotaScriptEditor');
      const textarea = document.getElementById('quotaScriptText');
      const saveBtn = document.getElementById('quotaSaveBtn');

      content.style.display = 'none';
      editor.style.display = 'block';
      textarea.value = t('加载中...');
      textarea.disabled = true;
      this._quotaScriptMode = null;

      // 切换按钮：显示编辑模式
      document.getElementById('quotaEditBtn').style.display = 'none';
      saveBtn.style.display = '';
      saveBtn.disabled = true;
      document.getElementById('quotaCancelEditBtn').style.display = '';

      try {
        const providerRes = await fetch(`/api/admin/providers/${providerId}`);
        const provider = await providerRes.json();
        if (!providerRes.ok) throw new Error(provider.error || t('加载供应商详情失败，回退列表数据'));
        const mode = provider.quota_mode || 'script';
        let script = provider.quota_script;
        if (!script || !script.trim()) {
          if (mode === 'cpa') {
            script = '{"plugin_id":"","auth_index":""}';
          } else {
            const res = await fetch(`/api/admin/providers/${providerId}/default-quota-script`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || t('查询失败'));
            script = data.script || '';
          }
        }
        if (this._quotaProviderId !== providerId || editor.style.display === 'none') return;
        this._quotaScriptMode = mode;
        const isCpa = mode === 'cpa';
        document.getElementById('quotaScriptLabel').textContent = isCpa ? t('CPA 额度配置（JSON）') : t('查询脚本');
        document.getElementById('quotaScriptHint').style.display = isCpa ? 'none' : '';
        const cpaHint = document.getElementById('quotaCpaHint');
        cpaHint.style.display = isCpa ? 'block' : 'none';
        cpaHint.textContent = this._cpaQuotaConfigHint();
        document.getElementById('quotaEditBtn').textContent = isCpa ? t('编辑配置') : t('编辑脚本');
        textarea.value = script;
        textarea.disabled = false;
        saveBtn.disabled = false;
      } catch (e) {
        if (this._quotaProviderId !== providerId || editor.style.display === 'none') return;
        textarea.value = '';
        this.showToast(t('加载额度配置失败: ') + e.message, 'error');
      }
    },

    // 保存自定义脚本
    async saveQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId || !this._quotaScriptMode) return;

      const textarea = document.getElementById('quotaScriptText');
      const script = textarea.value.trim();
      if (this._quotaScriptMode === 'cpa') {
        try {
          const config = JSON.parse(script);
          if (!config || Array.isArray(config) || typeof config !== 'object'
            || (config.plugin_id !== undefined && (typeof config.plugin_id !== 'string'
              || ['.', '..'].includes(config.plugin_id.trim())))
            || typeof config.auth_index !== 'string' || !config.auth_index.trim()) {
            throw new Error(t('auth_index 必须为非空字符串；plugin_id 可省略或为空字符串，填写时必须为有效的插件 ID'));
          }
        } catch (e) {
          alert(t('CPA 配置无效: ') + e.message);
          return;
        }
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/quota-script`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ script })
        });
        const data = await res.json();

        if (!res.ok) {
          alert(data.error || t('保存失败'));
          return;
        }

        // 保存成功，重新查询
        this.checkProviderQuota(providerId);
      } catch (e) {
        alert(t('保存失败: ') + e.message);
      }
    },

    // 重置为默认脚本
    async resetQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId || !this._quotaScriptMode) return;
      if (this._quotaScriptMode === 'cpa') {
        document.getElementById('quotaScriptText').value = '{"plugin_id":"","auth_index":""}';
        return;
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/quota-script`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ script: '' })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('重置失败: '));
        // 重新加载默认脚本
        this.editQuotaScript();
      } catch (e) {
        alert(t('重置失败: ') + e.message);
      }
    },

    toggleArkQuotaConfig() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const section = document.getElementById('arkQuotaConfigSection');
      if (section) section.style.display = quotaOn && (mode === 'ark_inference' || mode === 'ark_afp') ? 'block' : 'none';
    },

    toggleCodexQuotaImport() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const cpaSection = document.getElementById('cpaQuotaConfigSection');
      if (cpaSection) cpaSection.style.display = quotaOn && mode === 'cpa' ? 'block' : 'none';
      const section = document.getElementById('codexQuotaImportSection');
      const hint = document.getElementById('providerQuotaModeHint');
      const label = document.getElementById('providerQuotaAuthLabel');
      const authHint = document.getElementById('providerQuotaAuthHint');
      const textarea = document.getElementById('providerCodexConfigText');
      const isCodex = mode === 'codex_wham';
      const isGrok = mode === 'grok_billing';
      if (section) section.style.display = quotaOn && (isCodex || isGrok) ? 'block' : 'none';
      if (hint) {
        const hints = {
          cpa: this._cpaQuotaConfigHint(),
          grok_billing: t('SuperGrok 使用 ~/.grok/auth.json 查询订阅周池、按需额度和 prepaid credits，接口为非公开接口，字段可能变化'),
          commandcode: t('Command Code 使用供应商 API Key 调用 /alpha/* 接口查询 5 小时、每周与月度额度，Base URL 只取域名（官方为 https://api.commandcode.ai）；Go 套餐不含 API 权限，四个端点全部 404'),
          newapi: t('new-api / one-api 系站点使用令牌 Key 调用 /dashboard/billing/subscription 与 /usage 合并计算总额度与已用，Base URL 只取域名'),
          deepseek: t('DeepSeek 开放平台使用供应商 API Key 调用 /user/balance 查询账户余额，Base URL 只取域名（官方为 https://api.deepseek.com）。接口只返回当前余额，不返回历史用量'),
          openrouter: t('OpenRouter 先查账户 Credits（需要 Management Key），失败后回退 /api/v1/key 普通推理 Key；Base URL 只取域名（官方为 https://openrouter.ai）'),
          moonshot: t('Moonshot / Kimi 使用供应商 API Key 调用 /v1/users/me/balance 查询可用余额；国内站 api.moonshot.cn 为 CNY，国际站 api.moonshot.ai 为 USD'),
          siliconflow: t('SiliconFlow 使用供应商 API Key 调用 /v1/user/info 查询 totalBalance（充值 + 赠送）；国内站 api.siliconflow.cn 为 CNY，国际站 api.siliconflow.com 为 USD'),
          cursor: t('Cursor Pro 使用 User API Key（crsr_）兑换 accessToken，再查 api2.cursor.sh 的 GetCurrentPeriodUsage。套餐字段缺失时改用按模型花费汇总。接口非公开，与聊天 Base URL 无关'),
        };
        hint.textContent = hints[mode] || t('Codex WHAM 使用导入的 OAuth Token 查询 ChatGPT Codex 的 5 小时与 7 天窗口，接口为非公开接口，字段可能变化');
      }
      if (label) label.textContent = isGrok ? 'SuperGrok auth.json' : 'Codex auth.json';
      if (authHint) authHint.innerHTML = isGrok
        ? t('文件通常位于') + ' <code>~/.grok/auth.json</code>' + t('，即 Linux/macOS 下的') + '<code>' + t('/home/你的用户名/.grok/auth.json') + '</code>' + t('。Token 会保存到当前供应商，请勿上传给第三方。')
        : t('文件通常位于') + ' <code>~/.codex/auth.json</code>' + t('，即 Linux/macOS 下的') + '<code>' + t('/home/你的用户名/.codex/auth.json') + '</code>' + t('。Token 会保存到当前供应商，请勿上传给第三方。');
      if (textarea) textarea.placeholder = isGrok ? '{"access_token":"...","user_id":"..."}' : '{"tokens":{"access_token":"...","refresh_token":"..."}}';
    },

    toggleQuotaScheduleFields() {
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const scheduleOn = document.getElementById('providerQuotaScheduleEnabled')?.value === 'true';
      const scheduleGroup = document.getElementById('providerQuotaScheduleGroup');
      const intervalGroup = document.getElementById('providerQuotaScheduleIntervalGroup');
      const modeGroup = document.getElementById('providerQuotaModeGroup');
      const meta = document.getElementById('providerQuotaScheduleMeta');
      if (scheduleGroup) scheduleGroup.style.display = quotaOn ? 'block' : 'none';
      if (intervalGroup) intervalGroup.style.display = quotaOn && scheduleOn ? 'block' : 'none';
      if (modeGroup) modeGroup.hidden = !quotaOn;
      if (meta) meta.style.display = quotaOn && meta.dataset.hasMeta === '1' ? 'block' : 'none';
    },

    _setProviderQuotaScheduleMeta(provider) {
      const meta = document.getElementById('providerQuotaScheduleMeta');
      if (!meta) return;
      if (!provider || !provider.quota_last_checked_at) {
        meta.textContent = '';
        meta.dataset.hasMeta = '';
        meta.style.display = 'none';
        return;
      }
      const checkedAt = new Date(provider.quota_last_checked_at);
      const timeText = Number.isNaN(checkedAt.getTime())
        ? String(provider.quota_last_checked_at)
        : CRTime.formatTime(checkedAt);
      if (provider.quota_last_ok) {
        const remaining = provider.quota_last_result?.remaining;
        meta.textContent = remaining != null
          ? `${t('上次定时查询：')}${timeText}${t('，剩余')}${remaining}`
          : `${t('上次定时查询：')}${timeText}${t('，成功')}`;
      } else {
        meta.textContent = `${t('上次定时查询：')}${timeText}${t('，失败')}${provider.quota_last_error ? ' — ' + provider.quota_last_error : ''}`;
      }
      meta.dataset.hasMeta = '1';
    },

    handleProviderCodexConfigFileUpload(event) {
      const file = event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => { document.getElementById('providerCodexConfigText').value = e.target.result; };
      reader.readAsText(file);
    },

    async bindCodexQuotaToProvider() {
      const providerId = document.getElementById('providerId')?.value.trim();
      const text = document.getElementById('providerCodexConfigText')?.value.trim();
      const mode = document.getElementById('providerQuotaMode')?.value;
      const isGrok = mode === 'grok_billing';
      if (!providerId) { alert(`${t('请先保存供应商，再绑定')}${isGrok ? 'SuperGrok' : 'Codex'} OAuth`); return; }
      if (!text) { alert(t('请输入或上传 auth.json')); return; }
      let config;
      try { config = JSON.parse(text); } catch (error) { alert(t('JSON 格式错误: ') + error.message); return; }
      try {
        const response = await fetch(isGrok ? '/api/admin/import-grok' : '/api/admin/import-codex', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, config })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) { alert(result.error || t('绑定失败')); return; }
        alert(`${isGrok ? 'SuperGrok' : 'Codex'}${t('OAuth 已绑定到当前供应商')}`);
        document.getElementById('providerCodexConfigText').value = '';
        document.getElementById('providerCodexConfigFile').value = '';
      } catch (error) { alert(t('绑定失败: ') + error.message); }
    },

    // OpenCode 配置导入
    showImportOpenCodeModal() {
      document.getElementById('openCodeConfigText').value = '';
      document.getElementById('openCodeConfigFile').value = '';
      document.getElementById('importPreview').style.display = 'none';
      clearChildren(document.getElementById('importPreviewContent'));

      this.showModal('importOpenCodeModal');
    },

    handleConfigFileUpload(event) {
      const file = event.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (e) => {
        const content = e.target.result;
        document.getElementById('openCodeConfigText').value = content;
        this.previewConfig(content);
      };
      reader.readAsText(file);
    },

    previewConfig(content) {
      try {
        const config = JSON.parse(content);
        const preview = document.getElementById('importPreview');
        const previewContent = document.getElementById('importPreviewContent');

        let html = '';

        // Claude Code 格式（有 env 字段）
        if (config.env && typeof config.env === 'object') {
          const env = config.env;
          const key = env.ANTHROPIC_AUTH_TOKEN;
          const baseUrl = env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';

          html += `<p style="color: var(--foreground); margin-bottom: 8px;"><strong>${t('Claude Code 配置')}</strong></p>`;
          html += `<div style="margin-left: 12px; margin-bottom: 4px;">
            <span style="color: var(--success);">anthropic</span>
            <span style="color: var(--muted-foreground);"> — ${baseUrl}</span>
            ${key ? `<span style="color: var(--success);"> (${key.substring(0, 8)}****)</span>` : '<span style="color: var(--destructive);">' + t('(无 Key)') + '</span>'}
          </div>`;

          // 显示模型
          const modelKeys = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'];
          const modelNames = [t('默认'), 'Haiku', 'Sonnet', 'Opus'];
          for (let i = 0; i < modelKeys.length; i++) {
            const modelId = env[modelKeys[i]];
            if (modelId) {
              html += `<div style="margin-left: 24px; color: var(--muted-foreground); font-size: 12px;">→ ${modelId} (${modelNames[i]})</div>`;
            }
          }
        } else {
          // OpenCode auth.json 格式
          html += '<p style="color: var(--foreground); margin-bottom: 8px;"><strong>OpenCode auth.json</strong></p>';
          let count = 0;
          for (const [id, entry] of Object.entries(config)) {
            if (entry && entry.key) {
              const masked = entry.key.substring(0, 8) + '****';
              html += `<div style="margin-left: 12px; margin-bottom: 4px;">
                <span style="color: var(--success);">${id}</span>
                <span style="color: var(--muted-foreground);"> — ${masked}</span>
              </div>`;
              count++;
            }
          }
          if (count === 0) {
            html += '<p style="color: var(--muted-foreground); margin-left: 12px;">' + t('未找到有效的 API Key') + '</p>';
          }
        }

        setHTML(previewContent, html);
        preview.style.display = 'block';
      } catch (error) {
        document.getElementById('importPreview').style.display = 'none';
      }
    },

    async importOpenCodeConfig() {
      const providerName = document.getElementById('importProviderName').value.trim();
      const text = document.getElementById('openCodeConfigText').value.trim();

      if (!providerName) { alert(t('请输入供应商名称')); return; }
      if (!text) { alert(t('请输入或上传配置内容')); return; }

      let config;
      try {
        config = JSON.parse(text);
      } catch (error) {
        alert(t('JSON 格式错误: ') + error.message);
        return;
      }

      // 验证格式
      const isClaudeCode = config.env && typeof config.env === 'object';
      const isOpenCode = Object.values(config).some(e => e && e.key);

      if (!isClaudeCode && !isOpenCode) {
        alert(t('未识别的配置格式'));
        return;
      }

      try {
        const response = await fetch('/api/admin/import-opencode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerName, config })
        });

        if (response.ok) {
          const result = await response.json();
          const { created, updated, models } = result.imported;
          let msg = `${t('导入成功!')}`;
          if (created > 0) msg += `${t('\\n新增:')}${created}${t('个供应商')}`;
          if (updated > 0) msg += `${t('\\n更新:')}${updated}${t('个供应商')}`;
          if (models > 0) msg += `${t('\\n模型:')}${models}${t('个')}`;
          alert(msg);
          this.closeModals();
          this.loadProviders();
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('导入失败'));
        }
      } catch (error) {
        console.error(t('导入 OpenCode 配置失败:'), error);
        alert(t('导入失败'));
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
