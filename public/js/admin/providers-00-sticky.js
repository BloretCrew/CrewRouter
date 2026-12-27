// public/js/admin/providers-00-sticky.js — extracted provider admin methods.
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
        : `<span class="model-uptime-check ${checkClass}" title="${escapeHtml(label)}"><span data-fluent-icon="checkmark-16-regular" data-fluent-size="16" aria-hidden="true"></span></span>`;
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
      this._uptimeInFlight ||= new Set();
      const missing = ids.filter(id => !this._uptimeCache[id] && !this._uptimeInFlight.has(id));
      missing.forEach(id => this._uptimeInFlight.add(id));
      if (missing.length) {
        const batchSize = 50;
        const batches = [];
        for (let i = 0; i < missing.length; i += batchSize) batches.push(missing.slice(i, i + batchSize));
        await Promise.all(batches.map(async (batch) => {
          try {
            const res = await fetch(`/api/admin/models/uptime?ids=${encodeURIComponent(batch.join(','))}&days=${this._uptimeDays}`);
            if (!res.ok) return;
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
          } finally {
            batch.forEach(id => this._uptimeInFlight?.delete(id));
          }
        }));
      }
      this._applyUptimeCacheToDom(ids);
    },

    _applyUptimeCacheToDom(modelIds) {
      if (!this._uptimeCache) return;
      const ids = modelIds || Object.keys(this._uptimeCache);
      const idSet = new Set(ids.map(String));
      if (!idSet.size) return;
      // 单次文档查询替代逐 id 全文档 querySelectorAll（模型多时避免 N 倍全树扫描）。
      document.querySelectorAll('.model-uptime[data-uptime-model]').forEach(el => {
        const id = el.getAttribute('data-uptime-model') || '';
        if (!idSet.has(id)) return;
        const summary = this._uptimeCache[id];
        if (!summary) return;
        const name = el.getAttribute('data-uptime-name') || id;
        const nextHtml = this._renderModelUptimeCompact(id, name, summary);
        if (el.__crUptimeHtml === nextHtml) return;
        const wrap = document.createElement('div');
        setHTML(wrap, nextHtml);
        const next = wrap.firstElementChild;
        if (next) {
          next.__crUptimeHtml = nextHtml;
          el.replaceWith(next);
        }
      });
    },

    async showModelUptimeDetail(modelId, modelOrName) {
      const modal = document.getElementById('modelUptimeModal');
      const title = document.getElementById('modelUptimeModalTitle');
      const body = document.getElementById('modelUptimeModalBody');
      if (!body || !modal) return;
      const model = modelOrName && typeof modelOrName === 'object'
        ? modelOrName
        : (this._findAdminModelById?.(modelId) || null);
      const modelName = typeof modelOrName === 'string'
        ? modelOrName
        : (model?.name || model?.upstream_model_id || modelId);
      const renderTitle = (resolvedModel, resolvedName) => {
        if (!title) return;
        const label = resolvedName || resolvedModel?.name || resolvedModel?.upstream_model_id || resolvedModel?.model_id || modelId;
        const icon = window.ModelIcon?.modelIconHtml?.(resolvedModel, { className: 'model-inline-icon', escape: escapeHtml }) || '';
        setHTML(title, `${icon}<span>${escapeHtml(label)}</span>${escapeHtml(t('· 调用状态（近 24 小时）'))}`);
      };
      renderTitle(model, modelName);
      setHTML(body, pageLoadingHtml(t('加载中...'), { compact: true }));
      if (modal.show) modal.show();
      else modal.setAttribute('open', '');
      try {
        const providerQuery = model?.provider ? `&provider_id=${encodeURIComponent(model.provider)}` : '';
        const res = await fetch(`/api/admin/models/${encodeURIComponent(modelId)}/uptime?days=${this._uptimeDays}${providerQuery}`);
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
        : `<span class="model-uptime-check ${checkClass}"><span data-fluent-icon="checkmark-16-regular" data-fluent-size="16" aria-hidden="true"></span></span>`;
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
      if (this._pluginQuotaModes === null) this.loadPluginQuotaModes?.();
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
            <button class="blora-button" style="margin-top:12px;" onclick="adminApp.loadProviders()" data-variant="secondary" data-size="sm">${t('重试')}</button>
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
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
