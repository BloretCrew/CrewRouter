// public/js/admin/models-01-editor.js — extracted model admin methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async testAdminProviderModels(providerKey) {
      const key = String(providerKey);
      // 拉取该供应商在当前筛选下的全部模型 ID（分页遍历）
      const ids = await this._fetchAllAdminProviderModelIds(key);
      if (!ids.length) { alert(t('该供应商下暂无模型')); return; }
      if (ids.length > 100 && !await confirm(`${t('将测试')}${ids.length}${t('个模型，可能较久，是否继续？')}`)) return;
      await this._runBatchTest(ids, `${t('正在测试')}${ids.length}${t('个模型...')}`);
    },

    async _fetchAllAdminProviderModelIds(providerKey) {
      const key = String(providerKey);
      const limit = 200;
      let page = 1;
      let total = Infinity;
      const ids = [];
      while ((page - 1) * limit < total) {
        const params = this._buildAdminModelsFilterParams({ page, limit, provider: key });
        const res = await fetch(`/api/admin/models?${params}`);
        if (!res.ok) break;
        const data = await res.json();
        const items = data.items || [];
        total = data.total ?? items.length;
        items.forEach(m => ids.push(m.id));
        if (!items.length) break;
        page++;
        if (page > 100) break;
      }
      return ids;
    },

    _renderPagination(prefix, currentPage, totalPages, totalItems) {
      const btnStyle = 'padding:4px 10px;border:1px solid var(--border);background:var(--background);color:var(--foreground);border-radius:4px;cursor:pointer;font-size:12px;';
      const activeStyle = btnStyle + 'background:var(--primary);color:var(--primary-foreground);font-weight:600;';
      const disabledStyle = btnStyle + 'opacity:0.4;cursor:not-allowed;';

      let pages = [];
      const maxVisible = 7;
      let startPage = Math.max(0, currentPage - 3);
      let endPage = Math.min(totalPages - 1, startPage + maxVisible - 1);
      if (endPage - startPage < maxVisible - 1) startPage = Math.max(0, endPage - maxVisible + 1);

      if (startPage > 0) {
        pages.push(`<button style="${btnStyle}" onclick="adminApp.${prefix}PageGo(0)">1</button>`);
        if (startPage > 1) pages.push(`<span style="color:var(--muted-foreground);font-size:12px;">…</span>`);
      }
      for (let i = startPage; i <= endPage; i++) {
        pages.push(`<button style="${i === currentPage ? activeStyle : btnStyle}" onclick="adminApp.${prefix}PageGo(${i})">${i + 1}</button>`);
      }
      if (endPage < totalPages - 1) {
        if (endPage < totalPages - 2) pages.push(`<span style="color:var(--muted-foreground);font-size:12px;">…</span>`);
        pages.push(`<button style="${btnStyle}" onclick="adminApp.${prefix}PageGo(${totalPages - 1})">${totalPages}</button>`);
      }

      return `
        <div style="display:flex;align-items:center;justify-content:center;gap:4px;margin-top:16px;padding:12px 0;">
          <button style="${currentPage === 0 ? disabledStyle : btnStyle}" onclick="adminApp.${prefix}PageGo(${currentPage - 1})" ${currentPage === 0 ? 'disabled' : ''}>${t('上一页')}</button>
          ${pages.join('')}
          <button style="${currentPage >= totalPages - 1 ? disabledStyle : btnStyle}" onclick="adminApp.${prefix}PageGo(${currentPage + 1})" ${currentPage >= totalPages - 1 ? 'disabled' : ''}>${t('下一页')}</button>
          <span style="margin-left:12px;color:var(--muted-foreground);font-size:12px;">${t('共')} ${totalItems} ${t('项，')}${totalPages} ${t('页')}</span>
        </div>
      `;
    },

    modelPageGo(page) {
      this.modelPage = page;
      this.loadModels();
    },

    editModelById(modelId) {
      const model = this._findAdminModelById(modelId);
      if (!model) { alert(t('模型不存在，请先展开所属供应商后再试')); return; }
      this.editModel(model);
    },

    _renderModelCards(container, models) {
      const list = models || this.modelsData || [];
      const total = this.modelsTotal ?? list.length;
      const modelNameMap = {};
      for (const m of list) {
        modelNameMap[m.id] = m.name || m.upstream_model_id || m.id;
      }

      if (list.length === 0) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无匹配的模型') + '</p>');
        return;
      }

      const totalPages = Math.max(1, Math.ceil(total / this.modelPageSize));
      if (this.modelPage >= totalPages) this.modelPage = Math.max(0, totalPages - 1);
      const pageModels = list;

      setHTML(container, `<div class="admin-card-grid">${pageModels.map(model => {
        const inputPrice = parseFloat(model.input_price_per_1k_tokens || 0);
        const outputPrice = parseFloat(model.output_price_per_1k_tokens || 0);
        const multiplier = window.ModelMultiplier.format(model.model_multiplier);
        const rpm = parseInt(model.rate_limit_rpm) || 0;
        const tpm = parseInt(model.rate_limit_tpm) || 0;
        const thinkingName = model.thinking_model_id ? (modelNameMap[model.thinking_model_id] || t('(未知)')) : null;
        const nonThinkingName = model.non_thinking_model_id ? (modelNameMap[model.non_thinking_model_id] || t('(未知)')) : null;
        const rawSeriesIconUrl = String(model.series_icon_url || '').trim();
        const seriesIconUrl = /^(?:https:\/\/[^\s]+|http:\/\/[^\s]+|\/icons\/[a-z0-9_./-]+)$/i.test(rawSeriesIconUrl)
          && !rawSeriesIconUrl.includes('\\')
          && !/[?#]/.test(rawSeriesIconUrl)
          && !rawSeriesIconUrl.split('/').some(segment => segment === '.' || segment === '..')
          ? rawSeriesIconUrl : '';

        return `
          <div class="admin-card">
            <div class="admin-card-header">
              <div style="flex:1;min-width:0;">
                <div class="admin-card-title" title="${escapeHtml(model.upstream_model_id || model.name || '')}">${seriesIconUrl ? `<img class="ml-model-series-icon" src="${escapeHtml(seriesIconUrl)}" alt="" onerror="this.remove()">` : ''}${escapeHtml(model.upstream_model_id || model.name || model.id)}</div>
                ${model.name && model.name !== model.upstream_model_id ? `<div class="admin-card-subtitle">${escapeHtml(model.name)}</div>` : ''}
              </div>
              <span class="blora-badge" data-variant="${model.enabled ? 'success' : 'danger'}">${model.enabled ? t('启用') : t('禁用')}</span>
            </div>
            <div class="admin-card-body">
              <div class="admin-card-row">
                <span class="admin-card-row-label">${t('供应商')}</span>
                <span class="admin-card-row-value">${renderProviderNameTag(model.provider_name || model.provider) || '<span class="model-provider-missing">-</span>'}</span>
              </div>
              ${model.alias ? `${'<div class="admin-card-row"><span class="admin-card-row-label">' + t('别名')}</span><span class="admin-card-row-value">${escapeHtml(model.alias)}</span></div>` : ''}
              ${model.series ? `${'<div class="admin-card-row"><span class="admin-card-row-label">' + t('系列')}</span><span class="admin-card-row-value"><span class="series-badge">${escapeHtml(model.series)}</span></span></div>` : ''}
              ${model.description ? `<div style="font-size:12px;color:var(--muted-foreground);margin-top:6px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;" title="${escapeHtml(model.description)}">${escapeHtml(model.description)}</div>` : ''}
              ${window.BenchmarkRankings?.render ? window.BenchmarkRankings.render(model, { t, locale: document.documentElement.lang || undefined }) : ''}
              <div style="margin-top:8px;display:flex;gap:12px;">
                <div>
                  <div style="font-size:11px;color:var(--muted-foreground);">${t('输入价')}</div>
                  <div style="font-size:13px;font-weight:500;color:var(--brand-blue);">¥${inputPrice.toFixed(6)}</div>
                </div>
                <div>
                  <div style="font-size:11px;color:var(--muted-foreground);">${t('输出价')}</div>
                  <div style="font-size:13px;font-weight:500;color:var(--brand-blue);">¥${outputPrice.toFixed(6)}</div>
                </div>
                <div>
                  <div style="font-size:11px;color:var(--muted-foreground);">${t('倍率')}</div>
                  <div style="font-size:13px;font-weight:500;">${multiplier}</div>
                </div>
              </div>
              ${(thinkingName || nonThinkingName) ? `
                <div style="margin-top:6px;font-size:12px;color:var(--muted-foreground);">
                  ${thinkingName ? `<span title="${model.thinking_model_id}">${t('思考:')}${escapeHtml(thinkingName)}</span>` : ''}
                  ${thinkingName && nonThinkingName ? ' / ' : ''}
                  ${nonThinkingName ? `<span title="${model.non_thinking_model_id}">${t('非思考:')}${escapeHtml(nonThinkingName)}</span>` : ''}
                </div>
              ` : ''}
              ${(rpm > 0 || tpm > 0) ? `
                <div style="margin-top:4px;font-size:12px;color:var(--muted-foreground);">
                  ${t('速率:')} ${rpm > 0 ? rpm + ' RPM' : ''}${rpm > 0 && tpm > 0 ? ' / ' : ''}${tpm > 0 ? tpm.toLocaleString() + ' TPM' : ''}
                </div>
              ` : ''}
              ${model.test_ok === true ? `
                <div style="margin-top:4px;font-size:12px;">
                  <span class="model-test-indicator pass" title="${escapeHtml(this._formatTestTooltip(model.test_tested_at))}">${model.test_latency_ms}ms${model.test_tokens_per_second ? ' · ' + model.test_tokens_per_second + ' t/s' : ''}</span>
                </div>
              ` : model.test_ok === false ? `
                <div style="margin-top:4px;font-size:12px;">
                  <span class="model-test-indicator fail" title="${escapeHtml((model.test_error || t('失败')) + ' · ' + this._formatTestTooltip(model.test_tested_at))}">${t('失败')}</span>
                </div>
              ` : ''}
            </div>
            <div class="admin-card-footer">
              <button type="button" class="blora-button admin-model-action" data-variant="outline" data-size="sm" data-admin-model-action="trace" data-model-id="${escapeHtml(model.id)}">${t('模型归因')}</button>
              <button type="button" class="blora-button admin-model-action" data-variant="outline" data-size="sm" data-admin-model-action="test" data-model-id="${escapeHtml(model.id)}">${t('测试')}</button>
              <button type="button" class="blora-button admin-model-action" data-variant="outline" data-size="sm" data-admin-model-action="edit" data-model-id="${escapeHtml(model.id)}">${t('编辑')}</button>
              <button type="button" class="blora-button admin-model-action" data-variant="danger" data-size="sm" data-admin-model-action="delete" data-model-id="${escapeHtml(model.id)}">${t('删除')}</button>
            </div>
          </div>
        `;
      }).join('')}</div>
        ${totalPages > 1 ? this._renderPagination('model', this.modelPage, totalPages, total) : ''}
      `);
    },

    formatRateLimit(rpm, tpm) {
      rpm = parseInt(rpm) || 0;
      tpm = parseInt(tpm) || 0;
      if (rpm === 0 && tpm === 0) return '<span style="color:var(--muted-foreground)">' + t('不限制') + '</span>';
      const parts = [];
      if (rpm > 0) parts.push(`${rpm} RPM`);
      if (tpm > 0) parts.push(`${tpm.toLocaleString()} TPM`);
      return parts.join('<br>');
    },

    toggleSelectAll(checked) {
      // 库视图：对已加载（已展开）的模型当前页全选/取消
      const list = this.modelsData || [];
      if (list.length) {
        list.forEach(m => {
          if (checked) this.selectedModels.add(m.id);
          else this.selectedModels.delete(m.id);
        });
        this.renderModels();
      } else {
        document.querySelectorAll('#adminModelsList tbody input[type="checkbox"]').forEach(cb => {
          cb.checked = checked;
          if (checked) this.selectedModels.add(cb.value);
          else this.selectedModels.delete(cb.value);
        });
      }
      this.updateBatchButtons();
    },

    toggleModelSelection(id, checked) {
      if (checked) this.selectedModels.add(id);
      else this.selectedModels.delete(id);
      this._syncAdminModelCardSelection(id);
      this.updateBatchButtons();
    },

    updateBatchButtons() {
      const count = this.selectedModels.size;
      const group = document.getElementById('batchActionsGroup');
      if (group) {
        group.style.display = count > 0 ? 'inline-block' : 'none';
      }
    },

    toggleBatchDropdown(event) {
      event.stopPropagation();
      const group = document.getElementById('batchActionsGroup');
      if (group) group.classList.toggle('open');
    },

    async batchDeleteModels() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;
      if (!await confirm(`${t('确定要删除选中的')}${ids.length}${t('个模型吗？此操作不可撤销。')}`)) return;

      try {
        const response = await fetch('/api/admin/models/batch-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids })
        });
        if (response.ok) {
          this.selectedModels.clear();
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels({ clearSelection: true });
          this.showToast?.(t('已删除选中模型'), 'success');
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('批量删除失败'));
        }
      } catch (error) {
        console.error(t('批量删除模型失败:'), error);
        alert(t('批量删除失败'));
      }
    },

    async batchUpdateModels(enabled) {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;
      const action = enabled ? t('启用') : t('禁用');
      if (!await confirm(`${t('确定要')}${action}${t('选中的')}${ids.length}${t('个模型吗？')}`)) return;

      try {
        const response = await fetch('/api/admin/models/batch-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, enabled })
        });
        if (response.ok) {
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels();
          this.showToast?.(`${t('已')}${action}${t('选中模型')}`, 'success');
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || `${t('批量')}${action}${t('失败')}`);
        }
      } catch (error) {
        console.error(`${t('批量')}${action}${t('模型失败:')}`, error);
        alert(`${t('批量')}${action}${t('失败')}`);
      }
    },

    showAddModelModal() {
      document.getElementById('modelId').value = '';
      document.getElementById('upstreamModelId').value = '';
      document.getElementById('upstreamModelId').disabled = false;
      document.getElementById('modelAlias').value = '';
      document.getElementById('modelSeries').value = '';
      document.getElementById('modelDescription').value = '';
      const benchmarkEl = document.getElementById('modelBenchmarkRankings');
      if (benchmarkEl) benchmarkEl.value = '';
      document.getElementById('modelRateLimitRpm').value = '0';
      document.getElementById('modelRateLimitTpm').value = '0';
      document.getElementById('modelMultiplier').value = '1.0';
      document.getElementById('modelCacheMultiplier').value = '1';
      document.getElementById('modelEnabled').value = 'true';
      const freEl = document.getElementById('modelForwardReasoningEffort');
      if (freEl) freEl.value = 'false';
      const testUaEl = document.getElementById('modelTestUserAgent');
      if (testUaEl) testUaEl.value = '';

      const resetModelSelectors = () => {
        const thinkingEl = document.getElementById('modelThinkingModel');
        const nonThinkingEl = document.getElementById('modelNonThinkingModel');
        if (thinkingEl) thinkingEl.value = '';
        if (nonThinkingEl) nonThinkingEl.value = '';
      };
      const open = () => {
        document.getElementById('modelProvider').value = '';
        this.onModelProviderChange();
        this.showModal('addModelModal');
      };
      Promise.resolve(this.loadProviderOptions())
        .then(() => Promise.resolve(this.loadModelOptions()))
        .then(() => {
          resetModelSelectors();
          open();
        })
        .catch(() => {
          resetModelSelectors();
          open();
        });
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
