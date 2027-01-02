// public/js/app/api-keys-02-sort-model-picker.js — extracted key-tools methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
copyFullKey(key, btnEl) {
      if (!key) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(key);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = key;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then(ok => {
        if (ok) {
          const btn = btnEl || event?.target?.closest('.copy-btn');
          if (btn) {
            const origChildren = [...btn.childNodes].map(node => node.cloneNode(true));
            setHTML(btn, raw(`<span data-fluent-icon="checkmark-16-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('已复制')}</span>`));
            setTimeout(() => {
              clearChildren(btn);
              origChildren.forEach(node => btn.appendChild(node.cloneNode(true)));
            }, 2000);
          }
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {
        this.showToast(t('复制失败，请手动复制'), 'error');
      });
    },

    async showKeyModels(keyId, options = {}) {
      const autoBind = options?.autoBind === true;
      const container = setBloraState('keyModelsContent', 'loading');
      this._configureKeyModelsModal({
        title: autoBind ? t('绑定') : t('模型队列（失败按顺序回退）'),
        picker: true,
        saveVisible: !autoBind,
        saveText: t('保存队列'),
        cancelText: t('关闭')
      });
      this._editingKeyModelsId = keyId;
      this._saveKeyModelsOverride = null;
      this._keyModelPicker = null;
      setHTML(container, pageLoadingHtml(t('加载中...')));
      this.showModal('keyModelsModal');

      try {
        const [libraryRes, assignedRes, tagsRes] = await Promise.all([
          fetch('/api/user/model-library'),
          fetch(`/api/user/api-keys/${keyId}/models`),
          fetch('/api/user/provider-tags').catch(() => null)
        ]);
        if (!libraryRes.ok || !assignedRes.ok) {
          setBloraState('keyModelsContent', 'error');
          setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:32px;">' + t('加载失败') + '</p>');
          return;
        }

        const libraryData = await libraryRes.json();
        const assignedPayload = await assignedRes.json();
        const assignedModels = this._normalizeKeyModelsPayload(assignedPayload);
        const queue = this._normalizeKeyModelQueue(assignedPayload);
        const selectedModel = queue[0] || assignedModels.find(m => m.assigned);
        const tags = tagsRes && tagsRes.ok ? await tagsRes.json().catch(() => []) : [];

        const virtualModels = assignedModels.filter(m => m && (m.is_virtual_model || m.is_routing_group));
        this._keyModelPicker = {
          keyId,
          autoBind,
          data: libraryData,
          routingGroups: virtualModels,
          virtualModels,
          queue: queue.map(m => ({
            ...m,
            id: String(m.model_id || m.id),
            name: m.name || m.model_id || m.id,
            series: m.series || '',
            alias: m.alias || '',
            upstream_model_id: m.upstream_model_id || '',
            provider_base_url: m.provider_base_url || m.base_url || '',
            icon_url: m.icon_url || '',
            series_icon_url: m.series_icon_url || '',
            provider_name: m.provider_name || ''
          })),
          currentModel: selectedModel
            ? {
              ...selectedModel,
              id: selectedModel.id || selectedModel.model_id,
              name: selectedModel.name || selectedModel.id || selectedModel.model_id,
              series: selectedModel.series || '',
              alias: selectedModel.alias || '',
              upstream_model_id: selectedModel.upstream_model_id || '',
              provider_base_url: selectedModel.provider_base_url || selectedModel.base_url || '',
              icon_url: selectedModel.icon_url || '',
              series_icon_url: selectedModel.series_icon_url || '',
              provider_name: selectedModel.provider_name || ''
            }
            : null,
          assignedModelIds: new Set(queue.map(m => String(m.model_id || m.id))),
          providerTags: Array.isArray(tags) ? tags : [],
          search: '',
          providerFilter: 'all',
          seriesFilter: 'all',
          testFilter: 'all',
          providerTagFilter: 'all',
          sort: 'default',
          loadingProviders: new Set(),
          loadingPromises: new Map(),
          searchRafPending: false
        };

        this._renderKeyModelPickerShell();
        setBloraState('keyModelsContent', 'success');
        this._populateKeyModelPickerFilters();
        this.filterAndRenderKeyModelPicker();
      } catch (error) {
        console.error(t('加载密钥模型列表失败:'), error);
        setBloraState('keyModelsContent', 'error');
        setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:32px;">' + t('加载失败') + '</p>');
      }
    },

    async saveKeyModels() {
      // Fusion 配置有独立的保存逻辑
      if (this._saveKeyModelsOverride) {
        await this._saveKeyModelsOverride();
        return;
      }

      const keyId = this._editingKeyModelsId;
      if (!keyId) return;

      // 有序模型队列
      if (this._keyModelPicker?.keyId) {
        const modelIds = (this._keyModelPicker.queue || []).map(m => m.id);
        try {
          const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelIds })
          });
          if (res.ok) {
            this.closeModals();
            await this.loadApiKeys();
            this.showToast(modelIds.length ? `${t('已保存模型队列（')}${modelIds.length}${t('个）')}` : t('已清空模型绑定'), 'success');
          } else {
            const err = await res.json().catch(() => ({}));
            this.showToast(err.error || t('保存失败'), 'error');
          }
        } catch (error) {
          console.error(t('保存密钥模型队列失败:'), error);
          this.showToast(t('保存失败'), 'error');
        }
        return;
      }

      const selected = document.querySelector('input[name="keyModelRadio"]:checked');
      const modelId = selected ? selected.value : null;

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId })
        });
        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存密钥模型失败:'), error);
        alert(t('保存失败'));
      }
    },

    _normalizeKeyModelsPayload(payload) {
      if (Array.isArray(payload)) return payload;
      if (!Array.isArray(payload?.models)) return [];
      return payload.models.map(item => {
        if (item && typeof item === 'object') return item;
        return { id: item, model_id: item, name: item, assigned: true };
      });
    },

    _normalizeKeyModelQueue(payload) {
      const pickName = (item, id) => {
        const n = item?.name || item?.alias || item?.upstream_model_id || '';
        if (n && String(n).trim() && String(n) !== String(id)) return String(n).trim();
        return String(id);
      };
      if (Array.isArray(payload?.queue) && payload.queue.length) {
        return payload.queue.map((item, idx) => {
          const id = item.model_id || item.id;
          return {
            ...item,
            model_id: id,
            id,
            name: pickName(item, id),
            series: item.series || '',
            alias: item.alias || '',
            upstream_model_id: item.upstream_model_id || '',
            provider_base_url: item.provider_base_url || item.base_url || '',
            icon_url: item.icon_url || '',
            series_icon_url: item.series_icon_url || '',
            provider_name: item.provider_name || '',
            sort_order: item.sort_order != null ? item.sort_order : idx
          };
        });
      }
      // 兼容旧数组响应：用 assigned 项作为队列
      const models = this._normalizeKeyModelsPayload(payload);
      const assigned = models.filter(m => m.assigned);
      assigned.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      return assigned.map((m, idx) => {
        const id = m.model_id || m.id;
        return {
          ...m,
          model_id: id,
          id,
          name: pickName(m, id),
          series: m.series || '',
          alias: m.alias || '',
          upstream_model_id: m.upstream_model_id || '',
          provider_base_url: m.provider_base_url || m.base_url || '',
          icon_url: m.icon_url || '',
          series_icon_url: m.series_icon_url || '',
          provider_name: m.provider_name || '',
          sort_order: m.sort_order != null ? m.sort_order : idx
        };
      });
    },

    _configureKeyModelsModal({ title, picker = false, saveVisible = true, saveText = t('保存'), cancelText = t('取消') }) {
      const dialog = document.getElementById('keyModelsModal');
      const titleEl = document.getElementById('keyModelsTitle');
      const saveBtn = document.getElementById('keyModelsSaveBtn');
      const cancelBtn = document.getElementById('keyModelsCancelBtn');
      if (dialog) dialog.toggleAttribute('data-picker', picker);
      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (titleEl) titleEl.textContent = title || t('管理可用模型');
      if (saveBtn) {
        saveBtn.style.display = saveVisible ? '' : 'none';
        saveBtn.textContent = saveText;
      }
    },

    _jsString(value) {
      return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');
    },

    _renderKeyModelPickerShell() {
      const container = document.getElementById('keyModelsContent');
      if (!container) return;
      setHTML(container, `
        <div class="model-picker key-model-picker kp-stack">
          <div class="kp-filters">
            <blora-search id="keyModelPickerSearch" class="kp-filters__search" label="${escapeHtml(t('搜索模型'))}" placeholder="${escapeHtml(t('搜索模型、供应商、Team...'))}"></blora-search>
            <blora-select id="keyModelPickerProvider"><blora-option value="all">${t('全部供应商')}</blora-option></blora-select>
            <blora-select id="keyModelPickerSeries"><blora-option value="all">${t('全部系列')}</blora-option></blora-select>
            <blora-select id="keyModelPickerProviderTag"><blora-option value="all">${t('全部标签')}</blora-option></blora-select>
            <blora-select id="keyModelPickerTest" value="all">
              <blora-option value="all">${t('全部状态')}</blora-option>
              <blora-option value="pass">${t('测试通过')}</blora-option>
              <blora-option value="fail">${t('测试失败')}</blora-option>
              <blora-option value="untested">${t('未测试')}</blora-option>
            </blora-select>
            <blora-select id="keyModelPickerSort" value="default">
              <blora-option value="default">${t('默认排序')}</blora-option>
              <blora-option value="price_asc">${t('价格低→高')}</blora-option>
              <blora-option value="price_desc">${t('价格高→低')}</blora-option>
              <blora-option value="name_asc">${t('名称 A-Z')}</blora-option>
              <blora-option value="name_desc">${t('名称 Z-A')}</blora-option>
              <blora-option value="test_latency_asc">${t('测试最快')}</blora-option>
              <blora-option value="test_latency_desc">${t('测试最慢')}</blora-option>
              <blora-option value="test_tps_desc">${t('吞吐最高')}</blora-option>
            </blora-select>
          </div>
          <section class="kp-queue" aria-labelledby="kpQueueTitle">
            <div class="kp-queue__head">
              <span id="kpQueueTitle" class="kp-queue__title">${t('请求队列')}</span>
              <span class="kp-queue__hint">${t('拖拽排序 · 从左到右依次尝试，失败自动回退（最多 10 个）')}</span>
            </div>
            <div id="keyModelQueueList" class="kp-queue__list"></div>
          </section>
          <div id="keyModelPickerCount" class="kp-count" hidden></div>
          <div id="keyModelPickerContent" class="model-library-grid model-picker-scroll key-model-picker-grid kp-list"></div>
        </div>
      `);
      this._renderKeyModelQueueList();
      this._ensureKeyModelQueueDragBound();

      document.getElementById('keyModelPickerSearch')?.addEventListener('input', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.search = e.target.value;
        if (this._keyModelPicker.searchTimer) clearTimeout(this._keyModelPicker.searchTimer);
        this._keyModelPicker.searchTimer = setTimeout(() => this.filterAndRenderKeyModelPicker(), 280);
      });
      document.getElementById('keyModelPickerProvider')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.providerFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerSeries')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.seriesFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerProviderTag')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.providerTagFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerTest')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.testFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerSort')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.sort = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
    },

    _populateKeyModelPickerFilters() {
      const ctx = this._keyModelPicker;
      if (!ctx?.data?.teams) return;
      const providers = new Set();
      for (const team of ctx.data.teams || []) {
        for (const provider of team.providers || []) providers.add(provider.provider_name);
      }
      const providerSelect = document.getElementById('keyModelPickerProvider');
      if (providerSelect) {
        const groupLabel = t('虚拟模型');
        const hasGroups = Array.isArray(ctx.routingGroups) && ctx.routingGroups.length > 0;
        setHTML(providerSelect, '<blora-option value="all">' + t('全部供应商') + '</blora-option>' +
          (hasGroups ? `<blora-option value="${escapeHtml(groupLabel)}">${escapeHtml(groupLabel)}</blora-option>` : '') +
          [...providers].sort().map(p => `<blora-option value="${escapeHtml(p)}">${escapeHtml(p)}</blora-option>`).join(''));
        const valid = ctx.providerFilter === groupLabel && hasGroups
          ? groupLabel
          : (providers.has(ctx.providerFilter) ? ctx.providerFilter : 'all');
        providerSelect.value = valid;
        ctx.providerFilter = providerSelect.value;
      }

      const tagSelect = document.getElementById('keyModelPickerProviderTag');
      if (tagSelect) {
        const tags = ctx.providerTags || [];
        setHTML(tagSelect, '<blora-option value="all">' + t('全部标签') + '</blora-option>' +
          tags.map(t => `<blora-option value="tag:${t.id}">${escapeHtml(t.name)}</blora-option>`).join(''));
        const values = ['all', ...tags.map(t => `tag:${t.id}`)];
        tagSelect.value = values.includes(ctx.providerTagFilter) ? ctx.providerTagFilter : 'all';
        ctx.providerTagFilter = tagSelect.value;
      }

      this._rebuildKeyModelPickerSeriesFilter();
    },

    _rebuildKeyModelPickerSeriesFilter() {
      const ctx = this._keyModelPicker;
      const series = new Map();
      const addSeries = (item) => {
        const value = typeof item === 'string'
          ? String(item).trim()
          : String(item?.value || item?.series || item?.model_series || item?.name || item?.label || '').trim();
        if (!value) return;
        const iconUrl = typeof item === 'object' && item
          ? String(item.series_icon_url || item.icon_url || '').trim()
          : '';
        const option = typeof item === 'object' && item
          ? {
              ...item,
              value,
              label: String(item.label || item.name || value),
              name: String(item.name || value),
              series: String(item.series || item.model_series || value),
              model_series: String(item.model_series || item.series || value),
              series_icon_url: String(item.series_icon_url || iconUrl),
              icon_url: String(item.icon_url || iconUrl)
            }
          : { value, label: value, name: value, series: value, model_series: value, series_icon_url: '', icon_url: '' };
        const existing = series.get(value);
        if (!existing || (!existing.series_icon_url && iconUrl)) series.set(value, option);
      };
      for (const option of ctx?.data?.available_series_options || []) addSeries(option);
      if (ctx?.data) {
        for (const team of ctx.data.teams || []) {
          for (const provider of team.providers || []) {
            if (!provider.models_loaded) continue;
            for (const model of provider.models || []) {
              if (model.series) addSeries(model);
            }
          }
        }
      }
      for (const name of ctx?.data?.available_series || []) addSeries(name);
      const select = document.getElementById('keyModelPickerSeries');
      if (!select) return;
      const prev = ctx?.seriesFilter || 'all';
      const options = [...series.values()].sort((a, b) => a.value.localeCompare(b.value, 'zh-CN'));
      setHTML(select, '<blora-option value="all">' + t('全部系列') + '</blora-option>' +
        options.map(item => {
          const icon = window.ModelIcon?.modelIconOptionAttr?.(item, escapeHtml) || '';
          return `<blora-option value="${escapeHtml(item.value)}"${icon}>${escapeHtml(item.label || item.value)}</blora-option>`;
        }).join(''));
      select.value = prev === 'all' || series.has(prev) ? prev : 'all';
      if (ctx) ctx.seriesFilter = select.value;
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
