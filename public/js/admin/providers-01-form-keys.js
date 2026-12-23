// public/js/admin/providers-01-form-keys.js — extracted provider admin methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
          <span data-fluent-icon="briefcase-32-regular" data-fluent-size="32" aria-hidden="true"></span>
          <p class="provider-empty-title">${t('还没有供应商')}</p>
          <p class="provider-empty-desc">${t('连接上游 API，导入模型后即可在模型管理中启用。')}</p>
          <ol class="provider-empty-steps">
            <li>${t('选择或自定义供应商')}</li>
            <li>${t('填写 API Key')}</li>
            <li>${t('同步模型列表')}</li>
          </ol>
          <div class="provider-empty-actions">
            <button class="blora-button" onclick="adminApp.showAddProviderWizard()" data-variant="primary">${t('添加供应商')}</button>
            <button class="blora-button" onclick="document.getElementById('importOpenCodeBtn')?.click()" data-variant="secondary">${t('导入配置')}</button>
          </div>
        </div>`;
    },

    _providerNoMatchHtml() {
      return `
        <div class="admin-empty-state">
          <p>${t('未找到匹配的供应商')}</p>
          <button class="blora-button" style="margin-top:12px;" onclick="adminApp.clearProviderFilters()" data-variant="secondary" data-size="sm">${t('清除筛选')}</button>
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
              <span data-fluent-icon="pulse-20-regular" data-fluent-size="20" aria-hidden="true"></span>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${globalCount}</span>
              <span class="admin-stat-card-label">${t('全局供应商')}</span>
            </div>
          </div>
          <div class="admin-stat-card admin-stat-card-clickable ${scopeVal === 'user' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('user')" title="${t('筛选用户供应商')}">
            <div class="admin-stat-card-icon purple">
              <span data-fluent-icon="people-20-regular" data-fluent-size="20" aria-hidden="true"></span>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${userCount}</span>
              <span class="admin-stat-card-label">${t('用户供应商')}</span>
            </div>
          </div>
          <div class="admin-stat-card admin-stat-card-clickable ${statusVal === 'enabled' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('enabled')" title="${t('筛选已启用')}">
            <div class="admin-stat-card-icon green">
              <span data-fluent-icon="checkmark-circle-20-regular" data-fluent-size="20" aria-hidden="true"></span>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${enabledCount}</span>
              <span class="admin-stat-card-label">${t('已启用')}</span>
            </div>
          </div>
          <div class="admin-stat-card admin-stat-card-clickable ${keyModeVal === 'script' ? 'active' : ''}" onclick="adminApp.applyProviderStatFilter('script')" title="${t('筛选脚本模式')}">
            <div class="admin-stat-card-icon amber">
              <span data-fluent-icon="code-20-regular" data-fluent-size="20" aria-hidden="true"></span>
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${scriptCount}</span>
              <span class="admin-stat-card-label">${t('脚本模式')}</span>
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
          <span class="provider-select-all-hint">${t('勾选后可批量同步模型')}</span>
        </div>`;

      if (this.providerViewMode === 'card') {
        this._renderProviderCards(container, globalPage, userPage, paginationHtml, selectAllBar);
      } else {
        setHTML(container, `
          ${selectAllBar}
          ${globalProviders.length > 0 ? `
            <div style="margin-bottom:24px;">
              <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${this._unifiedProviders ? t('供应商') : t('全局供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">${t('(本页')} ${globalProviders.length})</span></h3>
              ${this._renderProviderTable(globalProviders)}
            </div>
          ` : ''}
          ${userProviders.length > 0 ? `
            <div>
              <h3 style="font-size:15px;font-weight:600;margin-bottom:12px;">${t('用户供应商')} <span style="font-weight:400;color:var(--muted-foreground);font-size:13px;">${t('(本页')} ${userProviders.length})</span></h3>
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
      const isDynamicKey = typeof this._isDynamicKeyMode === 'function' ? this._isDynamicKeyMode(provider.key_mode || 'fixed') : isScriptKey;
      const pingBtnId = isCard ? `ping-btn-card-${pid}` : `ping-btn-${pid}`;
      const gatewayLocked = !!provider.gateway_id;
      const syncAction = gatewayLocked
        ? `adminApp.syncGateway('${String(provider.gateway_id).replace(/'/g, "\\'")}')`
        : `adminApp.fetchProviderModels('${pid}')`;
      return `
        <div class="provider-row-actions">
          <blora-switch aria-label="${provider.enabled ? t('禁用供应商') : t('启用供应商')}" ${provider.enabled ? 'checked' : ''} onchange="adminApp.toggleProviderEnabled('${pid}', this.checked)"></blora-switch>
          <button class="blora-button" title="${gatewayLocked ? t('由网关同步') : t('同步模型')}" onclick="${syncAction}" data-variant="secondary" data-size="sm">${gatewayLocked ? t('由网关同步') : t('同步模型')}</button>
          <button class="blora-button" title="${t('编辑')}" onclick="adminApp.editProviderById('${pid}')" data-variant="secondary" data-size="sm">${t('编辑')}</button>
          <div class="provider-row-more-wrap">
            <button type="button" class="blora-button" data-row-menu-btn="${pid}" title="${t('更多操作')}" onclick="adminApp.toggleProviderRowMenu('${pid}', event)" data-variant="secondary" data-size="sm">${t('更多')} <span data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
            <div class="provider-row-dropdown" id="provider-row-menu-${pid}" style="display:none;" role="menu">
              <button type="button" class="provider-more-item" data-trace-provider="${pid}" role="menuitem">${t('模型归因')}</button>
              <button type="button" class="provider-more-item" id="${pingBtnId}" onclick="adminApp.pingProvider('${pid}');adminApp.toggleProviderRowMenu('${pid}', event);" role="menuitem">${t('检测连通性')}</button>
              ${isDynamicKey ? `<button type="button" class="provider-more-item" style="color:var(--warning);" onclick="adminApp.refreshProviderKey('${pid}');adminApp.toggleProviderRowMenu('${pid}\', event);" role="menuitem">${t('刷新密钥')}</button>` : ''}
              <div class="provider-more-item provider-more-item-toggle" role="menuitem">
                <span>${t('额度查询')}</span>
                <blora-switch aria-label="${t('额度查询')}" ${quotaEnabled ? 'checked' : ''} onclick="event.stopPropagation()" onchange="adminApp.toggleProviderQuota('${pid}', this.checked)"></blora-switch>
              </div>
              <button type="button" class="provider-more-item" id="quota-btn-${pid}" onclick="adminApp.checkProviderQuota('${pid}');adminApp.toggleProviderRowMenu('${pid}', event);" ${!quotaEnabled ? 'disabled style="opacity:0.45;"' : ''} role="menuitem">${t('查询额度')}</button>
              <button type="button" class="provider-more-item provider-more-item-danger" ${gatewayLocked ? 'disabled title="' + t('由网关统一管理，请到网关中删除') + '"' : ''} onclick="${gatewayLocked ? 'adminApp.showToast(\'' + t('由网关统一管理，请到网关中删除') + '\', \'info\')' : `adminApp.deleteProvider('${pid}')`};adminApp.toggleProviderRowMenu('${pid}', event);" role="menuitem">${t('删除')}</button>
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
              <th>${t('名称')}</th>
              ${showOwner ? '<th>' + t('创建者') + '</th>' : ''}
              <th>${t('标签')}</th>
              <th>${t('密钥')}</th>
              <th>${t('代理')}</th>
              <th>${t('额度')}</th>
              <th>${t('模型同步')}</th>
              <th>${t('延迟')}</th>
              <th>${t('格式')}</th>
              <th>${t('状态')}</th>
              <th>${t('操作')}</th>
            </tr>
          </thead>
          <tbody>
            ${providerList.map(provider => {
              const pid = provider.id;
              const selected = this.selectedProviders.has(pid);
              const quotaEnabled = provider.quota_enabled;
              const isScriptKey = (provider.key_mode || 'fixed') === 'script';
              const isDynamicKey = typeof this._isDynamicKeyMode === 'function' ? this._isDynamicKeyMode(provider.key_mode || 'fixed') : isScriptKey;
              const gatewayLocked = !!provider.gateway_id;
              const lastError = provider.key_last_error;
              const hasError = isDynamicKey && lastError && lastError.trim();
              const errorIcon = hasError
                ? ` <span style="color:var(--destructive);cursor:pointer;font-size:11px;" title="${escapeHtml(lastError).replace(/"/g, '&quot;')}" data-fluent-icon="warning-16-regular" data-fluent-size="16" aria-hidden="true"></span>`
                : '';
              const keyCount = provider.api_key_count || 0;
              const keyModeDisplay = isDynamicKey
                ? `<span style="color:var(--warning);font-size:12px;" title="${escapeHtml(this._providerKeyModeLabel?.(provider.key_mode) || '')}${hasError ? t(' · 上次错误: ') + escapeHtml(lastError) : ''}"><span data-fluent-icon="flash-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${escapeHtml(isScriptKey ? t('脚本') : (this._providerKeyModeLabel?.(provider.key_mode) || provider.key_mode))}${errorIcon}</span>`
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
                  <div class="provider-row-name">${escapeHtml(provider.name)}${gatewayLocked ? ` <span class="blora-badge" data-variant="info" title="${escapeHtml(provider.gateway_name || t('来自网关'))}">${t('来自网关')}</span>` : ''}</div>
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
                <td>${this._formatProviderModelSyncStatus(provider)}</td>
                <td>
                  <div id="ping-display-${provider.id}" style="min-width:80px;font-size:12px;color:var(--muted-foreground);">-</div>
                </td>                <td>${escapeHtml(formatDisplayName(provider.format))}</td>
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
      const dynamic = typeof this._isDynamicKeyMode === 'function' ? this._isDynamicKeyMode(mode) : mode === 'script';
      const section = document.getElementById('providerFixedKeysSection');
      if (section) {
        // 动态密钥模式仍保留 Key 作为初始缓存；顺序/权重选择仅对固定模式生效
        section.style.opacity = dynamic ? '0.65' : '1';
      }
      const selectMode = document.getElementById('providerKeySelectModeWrap');
      if (selectMode) selectMode.style.display = dynamic ? 'none' : 'flex';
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
               onclick="adminApp.setProviderPrimaryKey(${index})" title="${t('设为主 Key')}">${t('设为主')}</button>`;
        const disableBtn = `<button type="button" class="provider-api-key-disable ${enabled ? '' : 'is-on'}" data-key-index="${index}"
               onclick="adminApp.toggleProviderApiKeyEnabled(${index})" title="${enabled ? t('禁用此 Key') : t('启用此 Key')}">
               ${enabled ? t('禁用') : t('已禁用')}</button>`;
        return `
          <div class="provider-api-key-row${enabled ? '' : ' is-disabled'}" data-key-index="${index}" draggable="${multi && enabled ? 'true' : 'false'}">
            <span class="provider-api-key-drag" title="${multi ? t('拖动排序') : t('仅 1 个 Key 时无需排序')}" aria-hidden="true">⋮⋮</span>
            <div class="provider-api-key-label-wrap">
              <label>${t('名称')}</label>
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
                <span class="provider-api-key-eye-show" data-fluent-icon="eye-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span class="provider-api-key-eye-hide" data-fluent-icon="eye-off-16-regular" data-fluent-size="16" style="display:none;" aria-hidden="true"></span>
              </button>
            </div>
            <div class="provider-api-key-main-badge-wrap">${mainBadge}</div>
            <div class="provider-api-key-weight-wrap">
              <label>${t('权重')}</label>
              <input type="number" class="input" min="1" step="1" value="${Number(item.weight) > 0 ? Number(item.weight) : 1}"
                oninput="adminApp.onProviderApiKeyWeightInput(${index}, this.value)">
            </div>
            ${disableBtn}
            <button type="button" class="blora-button provider-api-key-remove"
              style="${multi ? '' : 'visibility:hidden;'}"
              onclick="adminApp.removeProviderApiKeyRow(${index})" title="${t('删除')}" data-variant="secondary" data-size="sm">${t('删除')}</button>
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
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(dragIndex));
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('provider-key-dragging');
          list.querySelectorAll('.provider-key-drag-over').forEach(el => el.classList.remove('provider-key-drag-over'));
          dragIndex = null;
        });
        row.addEventListener('dragover', (e) => {
          e.preventDefault();
          row.classList.add('provider-key-drag-over');
          e.dataTransfer.dropEffect = 'move';
        });
        row.addEventListener('dragleave', () => row.classList.remove('provider-key-drag-over'));
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          row.classList.remove('provider-key-drag-over');
          const to = parseInt(row.dataset.keyIndex, 10);
          let from = dragIndex;
          const d = e.dataTransfer.getData('text/plain');
          if (d !== '') from = parseInt(d, 10);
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
      const supported = typeof this._pluginFormatValues === 'function'
        ? this._pluginFormatValues()
        : ['openai', 'anthropic', 'responses', 'gemini'];
      const items = (Array.isArray(extras) ? extras : [])
        .map((e, i) => {
          const raw = String(e?.format || '').toLowerCase();
          return {
            url: String(e?.url || '').trim(),
            format: supported.includes(raw) || /^[a-z][a-z0-9_-]{1,31}$/.test(raw) ? raw : 'openai',
            enabled: e?.enabled !== false,
            label: String(e?.label || '').trim() || this._defaultEndpointLabel(i),
          };
        });
      this._providerEndpointEditorItems = items;
      this._providerEndpointsTouched = false;
      this._providerEndpointsBaseline = JSON.stringify(items.map(this._endpointSignature));
      this._renderProviderEndpointRows();
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
