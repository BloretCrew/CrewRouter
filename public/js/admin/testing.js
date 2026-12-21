// public/js/admin/testing.js — 16 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    // ==================== 模型测试 ====================

    toggleTestDropdown(event) {
      event.stopPropagation();
      const menu = document.getElementById('adminTestDropdownMenu');
      if (!menu) return;
      const isVisible = menu.style.display === 'block';
      menu.style.display = isVisible ? 'none' : 'block';
      if (!isVisible) {
        const close = (e) => {
          const dropdown = document.getElementById('adminTestDropdown');
          if (dropdown && !dropdown.contains(e.target)) {
            menu.style.display = 'none';
            document.removeEventListener('click', close);
          }
        };
        setTimeout(() => document.addEventListener('click', close), 0);
      }
    },

    closeTestResultModal() {
      const modal = document.getElementById('adminTestResultModal');
      if (modal && typeof modal.close === 'function') modal.close('api');
      else if (modal) modal.removeAttribute('open');
    },

    async testModel(modelId, buttonEl) {
      if (!modelId) { alert(t('模型 ID 为空')); return; }
      if (!this._confirmTest()) return;

      // 查找本地数据验证
      let foundModel = null;
      if (this.modelsData) {
        foundModel = this.modelsData.find(m => m.id === modelId);
      }
      if (buttonEl) {
        buttonEl.disabled = true;
        setHTML(buttonEl, loadingSpinnerHtml('sm'));
      }

      try {
        const res = await fetch(`/api/admin/models/${modelId}/test`, { method: 'POST' });
        const data = await res.json();
        this._updateModelTestResult(modelId, data);
        this._showTestResult([{ modelId, ...data }]);
      } catch (e) {
        this._showTestResult([{ modelId, ok: false, error: e.message || t('请求失败') }]);
      } finally {
        if (buttonEl) {
          buttonEl.disabled = false;
          const isTableBtn = buttonEl.classList.contains('btn-icon');
          if (isTableBtn) {
            setHTML(buttonEl, '<span data-fluent-icon="question-circle-16-regular" data-fluent-size="16" aria-hidden="true"></span>');
          } else {
            buttonEl.textContent = t('测试');
          }
        }
      }
    },

    _confirmTest() {
      return confirm(t('模型测试将发送一条真实请求（"Hi"，max_tokens=16）到该模型，\n并按照正常用量扣除积分。是否继续？'));
    },

    _formatTestTooltip(testedAt) {
      if (!testedAt) return '';
      const diff = Date.now() - new Date(testedAt).getTime();
      const seconds = Math.floor(diff / 1000);
      if (seconds < 60) return t('刚刚测试');
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes}${t('分钟前测试')}`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours}${t('小时前测试')}`;
      const days = Math.floor(hours / 24);
      return `${days}${t('天前测试')}`;
    },

    _updateModelTestResult(modelId, result) {
      if (!this.modelsData) return;
      const model = this._findAdminModelById(modelId);
      if (model) {
        model.test_ok = result.ok;
        model.test_latency_ms = result.latency_ms || null;
        model.test_tokens_per_second = result.tokens_per_second || null;
        model.test_total_tokens = result.total_tokens || null;
        model.test_error = result.error || null;
        model.test_tested_at = (result.ok ? new Date().toISOString() : null);
        const providerKey = this._adminModelProviderKey(model);
        this._paintAdminProviderList(providerKey);
      }
    },

    _currentModelFilterParams(page, limit) {
      const search = (document.getElementById('modelSearchInput')?.value || '').trim();
      const provider = document.getElementById('modelProviderFilter')?.value || '';
      const status = document.getElementById('modelStatusFilter')?.value || '';
      const series = document.getElementById('modelSeriesFilter')?.value || '';
      const test = document.getElementById('modelTestFilter')?.value || '';
      const params = new URLSearchParams({ page: String(page), limit: String(limit) });
      if (search) params.set('q', search);
      if (provider) params.set('provider', provider);
      if (status === 'enabled') params.set('enabled', 'true');
      else if (status === 'disabled') params.set('enabled', 'false');
      if (series) params.set('series', series);
      if (test) params.set('test', test);
      return params;
    },

    async _fetchAllFilteredModelsWithMeta() {
      const models = [];
      let page = 1;
      let total = Infinity;
      let stats = null;
      let providers = null;
      let series = null;
      while (models.length < total) {
        const res = await fetch(`/api/admin/models?${this._currentModelFilterParams(page, 200)}`);
        if (!res.ok) throw new Error(t('加载模型列表失败'));
        const raw = await res.json();
        const normalized = this._normalizeListResponse(raw);
        const { items, total: t } = normalized;
        total = t;
        if (page === 1) {
          stats = normalized.stats;
          providers = normalized.providers;
          series = raw.series || null;
        }
        models.push(...items);
        if (!items.length) break;
        page++;
        if (page > 500) break;
      }
      return { models, total: total === Infinity ? models.length : total, stats, providers, series };
    },

    async _fetchAllFilteredModels() {
      const { models } = await this._fetchAllFilteredModelsWithMeta();
      return models;
    },

    async _fetchAllFilteredModelIds() {
      const models = await this._fetchAllFilteredModels();
      return models.map(m => m.id);
    },

    async testAllFilteredModels() {
      this._closeTestDropdown();
      try {
        const modelIds = await this._fetchAllFilteredModelIds();
        if (modelIds.length === 0) { alert(t('当前筛选结果为空')); return; }
        if (modelIds.length > 200 && !await confirm(`${t('将测试')}${modelIds.length}${t('个模型，可能较久，是否继续？')}`)) return;
        await this._runBatchTest(modelIds, `${t('正在测试')}${modelIds.length}${t('个模型...')}`);
      } catch (e) {
        alert(e.message || t('获取模型列表失败'));
      }
    },

    async testSelectedModels() {
      this._closeTestDropdown();
      const modelIds = [...this.selectedModels];
      if (modelIds.length === 0) { alert(t('请先选择要测试的模型')); return; }
      await this._runBatchTest(modelIds, `${t('正在测试')}${modelIds.length}${t('个模型...')}`);
    },

    _closeTestDropdown() {
      const menu = document.getElementById('adminTestDropdownMenu');
      if (menu) menu.style.display = 'none';
    },

    async _runBatchTest(modelIds, loadingMsg) {
      const modal = document.getElementById('adminTestResultModal');
      const body = document.getElementById('adminTestResultBody');
      if (!modal || !body) return;
      this.showModal('adminTestResultModal');
      setHTML(body, pageLoadingHtml(loadingMsg, { compact: true }));

      try {
        const res = await fetch('/api/admin/models/test-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds })
        });
        const data = await res.json();
        const results = data.results || [];
        for (const r of results) {
          if (r.modelId) this._updateModelTestResult(r.modelId, r);
        }
        this._showTestResult(results, modelIds.length);
      } catch (e) {
        setHTML(body, `${'<div class="empty-state"><p style="color:var(--destructive);">' + t('测试失败:')}${escapeHtml(e.message)}</p></div>`);
      }
    },

    toggleModelTestError(buttonEl) {
      const row = buttonEl?.closest?.('.model-test-row');
      const fullError = row?.querySelector?.('.model-test-row-error-full');
      if (!row || !fullError) return;

      const expanded = buttonEl.getAttribute('aria-expanded') === 'true';
      buttonEl.setAttribute('aria-expanded', String(!expanded));
      buttonEl.textContent = expanded ? t('展开') : t('收起');
      fullError.hidden = expanded;
      row.classList.toggle('is-error-expanded', !expanded);
    },

    _showTestResult(results, totalCount = results.length) {
      const body = document.getElementById('adminTestResultBody');
      if (!body) return;

      const total = results.length;
      const passed = results.filter(r => r.ok).length;
      const failed = total - passed;
      const completionPct = totalCount > 0 ? Math.min(100, total / totalCount * 100) : 0;

      const summaryHtml = `
        <div class="model-test-summary">
          <div class="model-test-summary-item">
            <div class="model-test-summary-value" style="color:var(--success);">${passed}</div>
            <div class="model-test-summary-label">${t('通过')}</div>
          </div>
          ${failed > 0 ? `
          <div class="model-test-summary-item">
            <div class="model-test-summary-value" style="color:var(--destructive);">${failed}</div>
            <div class="model-test-summary-label">${t('失败')}</div>
          </div>` : ''}
          <div class="model-test-summary-item">
            <div class="model-test-summary-value">${total}</div>
            <div class="model-test-summary-label">${t('总计')}</div>
          </div>
        </div>
        <blora-progress value="${completionPct}" label="${t('已完成')} ${total} / ${totalCount}"></blora-progress>
      `;

      const rowsHtml = results.map(r => {
        const modelIdentity = String(r.modelId || r.model_id || '');
        const lookupModel = modelIdentity ? (this._findAdminModelById?.(modelIdentity)
          || this.modelsData?.find?.(model => String(model.id) === modelIdentity)
          || null) : null;
        const iconModel = lookupModel || {
          id: modelIdentity,
          model_id: modelIdentity,
          name: r.model || modelIdentity,
          series: r.series || '',
          model_series: r.series || '',
          alias: r.alias || '',
          upstream_model_id: r.upstream_model_id || '',
          provider_name: r.provider_name || r.provider || '',
          provider_base_url: r.provider_base_url || r.provider_url || '',
          series_icon_url: r.series_icon_url || '',
          icon_url: r.icon_url || ''
        };
        const modelIcon = window.ModelIcon?.modelIconHtml(iconModel, {
          className: 'model-test-row-model-icon',
          escape: escapeHtml
        }) || '';
        if (r.ok) {
          const providerLabel = r.provider
            ? `${renderProviderNameTag(r.provider)}${r.provider_url ? ` <span class="model-test-provider-url">(${escapeHtml(r.provider_url)})</span>` : ''}`
            : '';
          return `
            <div class="model-test-row">
              <div class="model-test-row-icon model-test-result-pass">&#10003;</div>
              <div class="model-test-row-model">
                <span class="model-test-row-model-line">${modelIcon}<span>${escapeHtml(r.model || r.modelId || t('未知模型'))}</span></span>
                <div style="font-size:11px;color:var(--muted-foreground);margin-top:1px;">${providerLabel}</div>
              </div>
              <div class="model-test-row-stats">
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${r.latency_ms}ms</div>
                  <div class="model-test-stat-label">${t('延迟')}</div>
                </div>
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${r.tokens_per_second.toFixed(1)}</div>
                  <div class="model-test-stat-label">t/s</div>
                </div>
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${r.total_tokens}</div>
                  <div class="model-test-stat-label">tokens</div>
                </div>
              </div>
            </div>
          `;
        } else {
          const modelLabel = r.model || r.modelId || t('未知模型');
          const providerLabel = r.provider
            ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:1px;">${renderProviderNameTag(r.provider)}${r.provider_url ? ` <span class="model-test-provider-url">(${escapeHtml(r.provider_url)})</span>` : ''}</div>`
            : '';
          return `
            <div class="model-test-row">
              <div class="model-test-row-icon model-test-result-fail">&#10007;</div>
              <div class="model-test-row-model"><span class="model-test-row-model-line">${modelIcon}<span>${escapeHtml(modelLabel)}</span></span>${providerLabel}</div>
              <div class="model-test-row-error-wrap">
                <div class="model-test-row-error" title="${escapeHtml(r.error || t('失败'))}">${escapeHtml(r.error || t('失败'))}</div>
                <button type="button" class="blora-button model-test-row-error-toggle" data-variant="ghost" data-size="sm" aria-expanded="false" onclick="adminApp.toggleModelTestError(this)">${t('展开')}</button>
                <div class="model-test-row-error-full" hidden>${escapeHtml(r.error || t('失败'))}</div>
              </div>
            </div>
          `;
        }
      }).join('');

      setHTML(body, summaryHtml + rowsHtml);
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
