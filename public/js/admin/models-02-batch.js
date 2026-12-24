// public/js/admin/models-02-batch.js — extracted model admin methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    editModel(model) {
      document.getElementById('modelId').value = model.id;
      document.getElementById('upstreamModelId').value = model.upstream_model_id || '';
      document.getElementById('upstreamModelId').disabled = false;
      document.getElementById('modelAlias').value = model.alias || '';
      document.getElementById('modelSeries').value = model.series || '';
      document.getElementById('modelDescription').value = model.description || '';
      const benchmarkEl = document.getElementById('modelBenchmarkRankings');
      if (benchmarkEl) {
        const source = Array.isArray(model.manual_benchmark_rankings) ? model.manual_benchmark_rankings : model.benchmark_rankings;
        const rankings = Array.isArray(source) ? source : [];
        benchmarkEl.value = rankings.length ? JSON.stringify(rankings, null, 2) : '';
      }
      document.getElementById('modelRateLimitRpm').value = model.rate_limit_rpm || 0;
      document.getElementById('modelRateLimitTpm').value = model.rate_limit_tpm || 0;
      document.getElementById('modelMultiplier').value = model.model_multiplier != null && model.model_multiplier !== '' ? model.model_multiplier : 1.0;
      document.getElementById('modelCacheMultiplier').value = model.cache_multiplier != null && model.cache_multiplier !== '' ? model.cache_multiplier : 1;
      document.getElementById('modelEnabled').value = model.enabled.toString();
      const freEl = document.getElementById('modelForwardReasoningEffort');
      if (freEl) freEl.value = (model.forward_reasoning_effort === true).toString();
      const testUaEl = document.getElementById('modelTestUserAgent');
      if (testUaEl) testUaEl.value = model.provider_test_user_agent || '';

      this.loadProviderOptions().then(() => {
        document.getElementById('modelProvider').value = model.provider;
        const cachedUa = this._getProviderTestUserAgent(model.provider);
        if (testUaEl && (cachedUa || !testUaEl.value)) testUaEl.value = cachedUa;
        this.loadModelOptions().then(() => {
          document.getElementById('modelThinkingModel').value = model.thinking_model_id || '';
          document.getElementById('modelNonThinkingModel').value = model.non_thinking_model_id || '';
          this.showModal('addModelModal');
        });
      });
    },

    async loadModelOptions() {
      try {
        const response = await fetch('/api/admin/models');
        if (!response.ok) return;
        const models = await response.json();
        const options = models.map(m => {
          const label = m.name || m.upstream_model_id || m.id;
          const extra = m.alias && m.alias !== m.name ? ` (${m.alias})` : '';
          const icon = window.ModelIcon?.modelIconOptionAttr(m, escapeHtml) || '';
          return `<blora-option value="${escapeHtml(String(m.id))}"${icon}>${escapeHtml(label)}${escapeHtml(extra)}</blora-option>`;
        }).join('');
        setHTML(document.getElementById('modelThinkingModel'), '<blora-option value="">' + t('不设置（使用自身）') + '</blora-option>' + options);
        setHTML(document.getElementById('modelNonThinkingModel'), '<blora-option value="">' + t('不设置（使用自身）') + '</blora-option>' + options);
      } catch (error) {
        console.error(t('加载模型选项失败:'), error);
      }
    },

    async loadProviderOptions() {
      try {
        const response = await fetch('/api/admin/providers');
        if (!response.ok) return;
        const providers = await response.json();
        this._providerOptionsCache = Array.isArray(providers) ? providers : [];
        const select = document.getElementById('modelProvider');
        setHTML(select, this._providerOptionsCache.map(p =>
          `<blora-option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</blora-option>`
        ).join(''));
      } catch (error) {
        console.error(t('加载供应商选项失败:'), error);
      }
    },

    _getProviderTestUserAgent(providerId) {
      if (!providerId) return '';
      const p = (this._providerOptionsCache || []).find(x => String(x.id) === String(providerId));
      return (p && p.test_user_agent) || '';
    },

    onModelProviderChange() {
      const providerId = document.getElementById('modelProvider')?.value || '';
      const el = document.getElementById('modelTestUserAgent');
      if (el) el.value = this._getProviderTestUserAgent(providerId);
    },

    applyTestUserAgentPreset(inputId, value) {
      const el = document.getElementById(inputId);
      if (el) {
        el.value = value || '';
        el.focus();
      }
    },

    async saveModel() {
      const id = document.getElementById('modelId').value;
      const upstream_model_id = document.getElementById('upstreamModelId').value.trim();
      const alias = document.getElementById('modelAlias').value;
      const provider = document.getElementById('modelProvider').value;
      const series = document.getElementById('modelSeries').value;
      const description = document.getElementById('modelDescription').value;
      let benchmark_rankings = [];
      const benchmarkText = (document.getElementById('modelBenchmarkRankings')?.value || '').trim();
      if (benchmarkText) {
        if (!window.BenchmarkRankings) {
          alert(t('榜单脚本未加载'));
          return;
        }
        try {
          benchmark_rankings = window.BenchmarkRankings.parse(benchmarkText);
        } catch (error) {
          alert(error.message || t('榜单数据格式无效'));
          return;
        }
      }
      const rate_limit_rpm = parseInt(document.getElementById('modelRateLimitRpm').value);
      const rate_limit_tpm = parseInt(document.getElementById('modelRateLimitTpm').value);
      const multiplierInput = parseFloat(document.getElementById('modelMultiplier').value);
      const model_multiplier = Number.isFinite(multiplierInput) ? multiplierInput : 1.0;
      const cacheMultiplierInput = parseFloat(document.getElementById('modelCacheMultiplier').value);
      const cache_multiplier = Number.isFinite(cacheMultiplierInput) ? cacheMultiplierInput : 1;
      const enabled = document.getElementById('modelEnabled').value === 'true';
      const thinking_model_id = document.getElementById('modelThinkingModel').value;
      const non_thinking_model_id = document.getElementById('modelNonThinkingModel').value;
      const forward_reasoning_effort = document.getElementById('modelForwardReasoningEffort')?.value === 'true';
      const test_user_agent = document.getElementById('modelTestUserAgent')?.value || '';

      if (!upstream_model_id || !provider) {
        alert(t('请填写上游模型ID和提供商'));
        return;
      }

      try {
        const response = await fetch('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, upstream_model_id, alias, provider, series, description, benchmark_rankings, input_price_per_1k_tokens: 1.0, output_price_per_1k_tokens: 1.0, rate_limit_rpm, rate_limit_tpm, enabled, model_multiplier, cache_multiplier, thinking_model_id, non_thinking_model_id, forward_reasoning_effort, test_user_agent })
        });

        const result = await response.json().catch(() => ({}));
        if (response.ok) {
          const cached = (this._providerOptionsCache || []).find(p => String(p.id) === String(provider));
          if (cached) cached.test_user_agent = test_user_agent;
          this.closeModals();
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          this.loadModels();
          if (!id && result.id) {
            await this.notifyNewModelPricing(result.id, upstream_model_id);
          }
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存模型失败:'), error);
        alert(t('保存失败'));
      }
    },

    async notifyNewModelPricing(modelId, upstreamModelId) {
      try {
        const response = await fetch('/api/admin/billing-rates/model-suggestion?model_id=' + encodeURIComponent(modelId), { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json();
        if (data.has_quote) return;
        const suggestion = data.suggestion || null;
        const candidates = Array.isArray(data.candidates) ? data.candidates : [];
        const fallbackCandidate = !suggestion && candidates.length ? { ...candidates[0], match: 'similar' } : null;
        const applyTarget = suggestion || fallbackCandidate;
        this._modelPriceNotice = { modelId, applyTarget };
        const text = document.getElementById('modelPriceNoticeText');
        const box = document.getElementById('modelPriceNoticeCandidates');
        const applyBtn = document.getElementById('modelPriceApplySuggestionBtn');
        const targetName = upstreamModelId || data.model_name || modelId;
        const describe = item => (item.currency || 'USD') + ' ' + item.input + ' / ' + item.output + ' 每百万 token'
          + (item.cached_input == null ? '' : '（缓存 ' + item.cached_input + '）');
        if (text) {
          text.textContent = suggestion
            ? `模型「${targetName}」当前没有精确报价，已找到参考价：${describe(suggestion)}（来源 ${suggestion.source} / ${suggestion.provider_id || 'unknown'}）。当前按倍率 1 处理，是否采用该参考价？`
            : `模型「${targetName}」当前没有公开报价，已尽量查找相近模型。当前按倍率 1 处理，你可以在自动倍率页面手工设置价格映射。`;
        }
        if (box) {
          box.innerHTML = '';
          if (suggestion) {
            const line = document.createElement('div');
            line.textContent = '建议参考价：' + describe(suggestion) + (suggestion.confidence ? '（置信度：' + suggestion.confidence + '）' : '');
            box.append(line);
          } else if (candidates.length) {
            const title = document.createElement('div');
            title.textContent = '相近候选（仅作参考，不会自动写入）：';
            box.append(title);
            candidates.slice(0, 5).forEach(candidate => {
              const line = document.createElement('div');
              line.style.fontSize = '12px';
              line.style.marginTop = '4px';
              line.textContent = `${candidate.provider_id} / ${candidate.model_id}：${describe(candidate)}（${candidate.match === 'family' ? '同系列' : '前缀相近'}）`;
              box.append(line);
            });
          }
        }
        if (applyBtn) {
          applyBtn.hidden = !applyTarget;
          applyBtn.textContent = suggestion ? '采用建议参考价' : '采用第一个相近参考价';
        }
        this.showModal('modelPriceNoticeModal');
      } catch (error) {
        console.warn('查询新模型参考价失败:', error);
      }
    },

    async resolveModelPriceNotice(action) {
      const notice = this._modelPriceNotice;
      this._modelPriceNotice = null;
      if (action === 'apply' && notice?.applyTarget) {
        const target = notice.applyTarget;
        const body = {
          model_id: notice.modelId,
          mode: 'fixed',
          pricing_mode: 'token',
          currency: target.currency || 'USD',
          unit: 'per_million_tokens',
          input_price: target.input,
          output_price: target.output,
          cached_input_price: target.cached_input,
          note: target.match ? '新增模型时管理员采用的相近参考价' : '新增模型时管理员采用的建议参考价',
        };
        try {
          const response = await fetch('/api/admin/billing-rates/aliases', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            alert(data.error || t('保存参考价失败'));
            return;
          }
          this.showToast?.('已保存价格映射，下次自动倍率预览或同步后生效', 'success');
        } catch (error) {
          alert(t('保存参考价失败'));
          return;
        }
      }
      this.closeModals();
    },

    async syncModelBenchmarks(button = null) {
      if (button) button.disabled = true;
      try {
        const csrfResponse = await fetch('/api/csrf-token', { credentials: 'same-origin' });
        const csrf = csrfResponse.ok ? await csrfResponse.json().catch(() => ({})) : {};
        const headers = { 'Content-Type': 'application/json' };
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
        const response = await fetch('/api/admin/model-benchmarks/sync', {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ sources: ['artificial_analysis', 'arena'] })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          const detail = Array.isArray(result.results) ? result.results.map(item => `${item.source}: ${item.error}`).join('；') : '';
          throw new Error(detail || result.error || t('榜单同步失败'));
        }
        const results = Array.isArray(result.results) ? result.results : [];
        const succeeded = results.filter(item => item.ok);
        const failed = results.filter(item => !item.ok);
        const summary = succeeded.map(item => `${item.source}: ${item.synced}`).join('；');
        const failureSummary = failed.map(item => `${item.source}: ${item.error || t('未知错误')}`).join('；');
        const message = `${t('榜单同步完成')} ${summary}${failureSummary ? `；${t('同步失败')} ${failureSummary}` : ''}`.trim();
        this.showToast?.(message, failed.length ? 'warning' : 'success');
        this._invalidateAdminProviderModelsCache();
        this.loadModels();
      } catch (error) {
        this.showToast?.(error.message || t('榜单同步失败'), 'error');
      } finally {
        if (button) button.disabled = false;
      }
    },

    showModelBenchmarkImport() {
      const modal = document.getElementById('modelBenchmarkImportModal');
      if (!modal) return;
      const input = document.getElementById('modelBenchmarkImportJson');
      if (input) input.value = '';
      this.showModal('modelBenchmarkImportModal');
    },

    async importModelBenchmarks() {
      const input = document.getElementById('modelBenchmarkImportJson');
      const raw = (input?.value || '').trim();
      if (!raw) {
        this.showToast?.(t('请粘贴榜单 JSON'), 'error');
        return;
      }
      let rankings;
      try {
        rankings = JSON.parse(raw);
        if (!Array.isArray(rankings)) throw new Error(t('榜单数据必须是数组'));
      } catch (error) {
        this.showToast?.(error.message || t('榜单数据格式无效'), 'error');
        return;
      }
      try {
        const csrfResponse = await fetch('/api/csrf-token', { credentials: 'same-origin' });
        const csrf = csrfResponse.ok ? await csrfResponse.json().catch(() => ({})) : {};
        const headers = { 'Content-Type': 'application/json' };
        if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
        const response = await fetch('/api/admin/model-benchmarks/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ rankings })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || t('榜单导入失败'));
        this.closeModals();
        this.showToast?.(`${t('榜单导入完成')} ${result.imported || 0}`, 'success');
        this._invalidateAdminProviderModelsCache();
        this.loadModels();
      } catch (error) {
        this.showToast?.(error.message || t('榜单导入失败'), 'error');
      }
    },

    async deleteModel(id) {
      if (!await confirm(t('确定要删除此模型吗？'))) return;

      try {
        const response = await fetch(`/api/admin/models/${encodeURIComponent(id)}`, {
          method: 'DELETE'
        });

        if (response.ok) {
          this.selectedModels.delete(id);
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels({ clearSelection: false });
          this.showToast?.(t('模型已删除'), 'success');
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('删除失败'));
        }
      } catch (error) {
        console.error(t('删除模型失败:'), error);
        alert(t('删除失败'));
      }
    },

    async pingProvider(providerId) {
      const display = document.getElementById(`ping-display-${providerId}`);
      const cardDisplay = document.getElementById(`ping-display-card-${providerId}`);
      const btn = document.getElementById(`ping-btn-${providerId}`);
      const cardBtn = document.getElementById(`ping-btn-card-${providerId}`);
      const pingHtml = inlineLoadingHtml(t('检测中...'), 'sm');
      if (display) setHTML(display, pingHtml);
      if (cardDisplay) setHTML(cardDisplay, pingHtml);
      if (btn) btn.disabled = true;
      if (cardBtn) cardBtn.disabled = true;

      try {
        const resp = await fetch(`/api/admin/providers/${providerId}/ping`);
        const data = await resp.json();
        const resultHtml = data.ok
          ? `<span style="color:${data.latency_ms <= 300 ? 'var(--success)' : data.latency_ms <= 1000 ? 'var(--warning)' : 'var(--destructive)'};font-weight:500;">${data.latency_ms}ms</span>`
          : `<span style="color:var(--destructive);" title="${escapeHtml(data.error || '')}">${t('失败')}</span>`;
        if (display) setHTML(display, resultHtml);
        if (cardDisplay) setHTML(cardDisplay, resultHtml);
      } catch (e) {
        const errHtml = '<span style="color:var(--destructive);">' + t('错误') + '</span>';
        if (display) setHTML(display, errHtml);
        if (cardDisplay) setHTML(cardDisplay, errHtml);
      } finally {
        if (btn) btn.disabled = false;
        if (cardBtn) cardBtn.disabled = false;
      }
    },

    async pingAllProviders() {
      const btn = document.getElementById('pingAllProvidersBtn');
      if (btn) {
        btn.disabled = true;
        setHTML(btn, inlineLoadingHtml(t('检测中...'), 'sm'));
      }

      // 收集所有供应商 ID（兼容表格和卡片视图）
      const pingBtns = document.querySelectorAll('#adminProvidersList [id^="ping-btn-"]');
      const providerIds = [...new Set(Array.from(pingBtns).map(btn => {
        // ping-btn-{id} 或 ping-btn-card-{id}
        return btn.id.replace('ping-btn-card-', '').replace('ping-btn-', '');
      }))];

      // 并发检测所有供应商
      await Promise.allSettled(providerIds.map(id => this.pingProvider(id)));

      if (btn) {
        btn.disabled = false;
        setHTML(btn, `<span data-fluent-icon="checkmark-circle-16-regular" data-fluent-size="16" style="margin-right:4px;" aria-hidden="true"></span> ${t('检测本页连通性')}`);
      }
    },

    // 批量设置固定价格

    showBatchSetPricesModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchSetPricesCount').textContent = count;
      document.getElementById('batchSetInputPrice').value = '0.01';
      document.getElementById('batchSetOutputPrice').value = '0.01';
      document.getElementById('batchSetCachedOutputPrice').value = '0';
      this.showModal('batchSetPricesModal');
    },

    async executeBatchSetPrices() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const input_price = parseFloat(document.getElementById('batchSetInputPrice').value);
      const output_price = parseFloat(document.getElementById('batchSetOutputPrice').value);

      if (isNaN(input_price) || isNaN(output_price)) {
        alert(t('请输入有效的价格'));
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-update-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            mode: 'set',
            input_price_per_1k_tokens: input_price,
            output_price_per_1k_tokens: output_price
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadModels();
          alert(t('价格设置成功'));
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('设置失败'));
        }
      } catch (error) {
        console.error(t('批量设置价格失败:'), error);
        alert(t('设置失败'));
      }
    },

    // JSON 批量定价

    showBatchJsonPricesModal() {
      document.getElementById('batchJsonPricesInput').value = '';
      document.getElementById('batchJsonPricesResult').style.display = 'none';
      this.showModal('batchJsonPricesModal');
    },

    async exportModelsCsv() {
      let data = [];
      try {
        if (this.selectedModels && this.selectedModels.size > 0) {
          // 导出选中项：从当前页 + 必要时全量筛选列表中匹配
          const selected = this.selectedModels;
          const fromPage = (this.modelsData || []).filter(m => selected.has(m.id));
          if (fromPage.length === selected.size) {
            data = fromPage;
          } else {
            // 选中跨页：拉取筛选全集再过滤
            data = await this._fetchAllFilteredModels();
            data = data.filter(m => selected.has(m.id));
          }
        } else {
          data = await this._fetchAllFilteredModels();
        }
      } catch (e) {
        alert(e.message || t('导出失败'));
        return;
      }

      if (!data || data.length === 0) {
        alert(t('暂无模型数据'));
        return;
      }

      const headers = [t('上游模型ID'), t('名称'), t('别名'), t('供应商'), t('系列'), t('描述'), t('输入价/千Token'), t('输出价/千Token'), t('速率限制RPM'), t('速率限制TPM'), t('状态')];
      const rows = data.map(m => [
        m.upstream_model_id || '',
        m.name || '',
        m.alias || '',
        m.provider_name || m.provider || '',
        m.series || '',
        (m.description || '').replace(/"/g, '""'),
        m.input_price_per_1k_tokens || 0,
        m.output_price_per_1k_tokens || 0,
        m.rate_limit_rpm || 0,
        m.rate_limit_tpm || 0,
        m.enabled ? t('启用') : t('禁用')
      ]);

      const csvContent = '\uFEFF' + [headers, ...rows].map(row =>
        row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')
      ).join('\n');

      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `models_${new Date().toISOString().split('T')[0]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    },

    async exportProvidersCsv() {
      // 按当前筛选条件分页拉取全量后导出（不加载到界面）
      let providers = [];
      try {
        this.showToast(t('正在导出…'), 'info');
        const pageSize = 200;
        let page = 1;
        let total = Infinity;
        while ((page - 1) * pageSize < total) {
          const params = this._buildProviderListParams(page - 1);
          params.set('page', String(page));
          params.set('limit', String(pageSize));
          const res = await fetch(`/api/admin/providers?${params}`);
          if (!res.ok) throw new Error(t('导出失败'));
          const raw = await res.json();
          const { items, total: t } = this._normalizeListResponse(raw);
          total = t;
          providers = providers.concat(items);
          if (!items.length) break;
          page++;
          if (page > 500) break;
        }
      } catch (e) {
        this.showToast(e.message || t('导出失败'), 'error');
        return;
      }

      if (!providers.length) {
        this.showToast(t('暂无供应商数据可导出'), 'info');
        return;
      }

      const headers = [t('名称'), 'Base URL', t('格式'), t('密钥模式'), t('备注'), t('分组'),
                       t('模型同步地址'), t('额度查询'), t('代理'), t('状态'), t('创建者'), t('创建时间')];
      const rows = providers.map(p => {
        const isScriptKey = (p.key_mode || 'fixed') === 'script';
        let proxyEnabled = t('关闭');
        if (p.proxy_enabled) {
          if ((p.proxy_mode || 'pool') === 'single') {
            proxyEnabled = p.proxy_use_system ? t('系统代理') : (p.proxy_url ? t('单代理') : t('未配置'));
          } else {
            proxyEnabled = t('代理池');
          }
        }
        // 列表接口已脱敏，仅展示是否已配置 / 多 Key 数量 / 脚本模式
        const keyCount = p.api_key_count || 0;
        const keyDisplay = isScriptKey
          ? t('脚本刷新')
          : (keyCount > 1
            ? `${t('已配置')}${keyCount}${t('个')}${p.api_key_select_mode === 'weight' ? t('·权重') : t('·顺序')}`
            : (p.has_api_key || p.api_key || keyCount > 0 ? t('已配置') : t('未配置')));
        return [
          p.name || '',
          p.base_url || '',
          p.format || 'openai',
          keyDisplay,
          (p.notes || '').replace(/"/g, '""'),
          p.grp || '',
          p.models_url || '',
          p.quota_enabled ? t('启用') : t('关闭'),
          proxyEnabled,
          p.enabled ? t('启用') : t('禁用'),
          p.username || (p.created_by ? t('用户') : t('系统')) || '',
          p.created_at ? CRTime.formatTime(p.created_at) : ''
        ];
      });

      const csvContent = '\uFEFF' + [headers, ...rows].map(row =>
        row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')
      ).join('\n');

      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `providers_${new Date().toISOString().split('T')[0]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      this.showToast(`${t('已导出')}${providers.length}${t('条')}`, 'success');
    },

    async executeBatchJsonPrices() {
      const input = document.getElementById('batchJsonPricesInput').value.trim();
      const resultEl = document.getElementById('batchJsonPricesResult');

      if (!input) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请输入 JSON 数据');
        return;
      }

      let prices;
      try {
        prices = JSON.parse(input);
      } catch (e) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式错误: ') + e.message;
        return;
      }

      if (typeof prices !== 'object' || Array.isArray(prices) || Object.keys(prices).length === 0) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式不正确，需要是 { "model-id": {"in": 价格, "out": 价格} } 的对象');
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-set-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prices })
        });

        const data = await response.json();
        if (response.ok) {
          let msg = `${t('已更新')}${data.updated}${t('个模型的价格')}`;
          if (data.notFound && data.notFound.length > 0) {
            msg += `${t('；未找到的模型: ')}${data.notFound.join(', ')}`;
          }
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--success)';
          resultEl.textContent = msg;
          this.loadModels();
          setTimeout(() => this.closeModals(), 1500);
        } else {
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--destructive)';
          resultEl.textContent = data.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('JSON 批量定价失败:'), error);
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请求失败: ') + error.message;
      }
    },

    // JSON 批量定参考价

    showBatchJsonRefPricesModal() {
      document.getElementById('batchJsonRefPricesInput').value = '';
      document.getElementById('batchJsonRefPricesResult').style.display = 'none';
      this.showModal('batchJsonRefPricesModal');
    },

    async executeBatchJsonRefPrices() {
      const input = document.getElementById('batchJsonRefPricesInput').value.trim();
      const resultEl = document.getElementById('batchJsonRefPricesResult');

      if (!input) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请输入 JSON 数据');
        return;
      }

      let prices;
      try {
        prices = JSON.parse(input);
      } catch (e) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式错误: ') + e.message;
        return;
      }

      if (typeof prices !== 'object' || Array.isArray(prices) || Object.keys(prices).length === 0) {
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('JSON 格式不正确，需要是 { "model-id": {"in": 价格, "out": 价格} } 的对象');
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-set-reference-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prices })
        });

        const data = await response.json();
        if (response.ok) {
          let msg = `${t('已更新')}${data.updated}${t('个模型的参考价')}`;
          if (data.notFound && data.notFound.length > 0) {
            msg += `${t('；未找到的模型: ')}${data.notFound.join(', ')}`;
          }
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--success)';
          resultEl.textContent = msg;
          this.loadModels();
          setTimeout(() => this.closeModals(), 1500);
        } else {
          resultEl.style.display = 'block';
          resultEl.style.color = 'var(--destructive)';
          resultEl.textContent = data.error || t('设置失败');
        }
      } catch (error) {
        console.error(t('JSON 批量定参考价失败:'), error);
        resultEl.style.display = 'block';
        resultEl.style.color = 'var(--destructive)';
        resultEl.textContent = t('请求失败: ') + error.message;
      }
    },

    // 批量按比例调整价格

    showBatchAdjustPricesModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchAdjustPricesCount').textContent = count;
      document.getElementById('batchAdjustPercentage').value = '10';
      this.showModal('batchAdjustPricesModal');
    },

    async executeBatchAdjustPrices() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const percentage = parseFloat(document.getElementById('batchAdjustPercentage').value);
      if (isNaN(percentage)) {
        alert(t('请输入有效的百分比'));
        return;
      }

      if (!await confirm(`${t('确定要将选中')}${ids.length}${t('个模型的价格')}${percentage >= 0 ? t('上涨') : t('下降')} ${Math.abs(percentage)}${t('% 吗？')}`)) {
        return;
      }

      try {
        const response = await fetch('/api/admin/models/batch-update-prices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            mode: 'multiply',
            percentage
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadModels();
          alert(t('价格调整成功'));
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('调整失败'));
        }
      } catch (error) {
        console.error(t('批量调整价格失败:'), error);
        alert(t('调整失败'));
      }
    },

    // 批量设置速率限制

    showBatchSetRateLimitModal() {
      const count = this.selectedModels.size;
      if (count === 0) return;
      document.getElementById('batchSetRateLimitCount').textContent = count;
      document.getElementById('batchRateLimitRpm').value = '0';
      document.getElementById('batchRateLimitTpm').value = '0';
      this.showModal('batchSetRateLimitModal');
    },

    async executeBatchSetRateLimit() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const rate_limit_rpm = parseInt(document.getElementById('batchRateLimitRpm').value) || 0;
      const rate_limit_tpm = parseInt(document.getElementById('batchRateLimitTpm').value) || 0;

      try {
        const response = await fetch('/api/admin/models/batch-update-ratelimit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            rate_limit_rpm,
            rate_limit_tpm
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadModels();
          alert(t('速率限制设置成功'));
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('设置失败'));
        }
      } catch (error) {
        console.error(t('批量设置速率限制失败:'), error);
        alert(t('设置失败'));
      }
    },

    // ========== 批量修改模型说明 ==========

    showBatchEditDescModal() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      document.getElementById('batchEditDescCount').textContent = ids.length;

      // 显示选中的模型列表
      const listEl = document.getElementById('batchEditDescModelsList');
      const selectedModels = this.modelsData.filter(m => ids.includes(m.id));
      setHTML(listEl, selectedModels.map(m => {
        const seriesIconHtml = window.ModelIcon?.modelIconHtml(m, {
          className: 'ml-batch-series-icon',
          escape: escapeHtml
        }) || '';
        return `
        <div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">
          <span class="ml-batch-model-name">${seriesIconHtml}<span>${escapeHtml(m.upstream_model_id || m.name || m.id)}</span></span>
          <span style="color:var(--muted-foreground);max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.description || '-')}</span>
        </div>
      `;
      }).join(''));

      document.getElementById('batchDescMode').value = 'replace';
      document.getElementById('batchDescValue').value = '';
      document.getElementById('batchEditDescStatus').style.display = 'none';
      document.getElementById('batchDescValue').placeholder = t('输入新的模型说明...');

      this.showModal('batchEditDescModal');
    },

    toggleBatchDescMode() {
      const mode = document.getElementById('batchDescMode').value;
      const textarea = document.getElementById('batchDescValue');

      switch (mode) {
        case 'replace':
          textarea.placeholder = t('输入新的模型说明...');
          break;
        case 'append':
          textarea.placeholder = t('输入要追加的内容...');
          break;
        case 'prepend':
          textarea.placeholder = t('输入要前置的内容...');
          break;
      }
    },

    async executeBatchEditDesc() {
      const ids = [...this.selectedModels];
      if (ids.length === 0) return;

      const mode = document.getElementById('batchDescMode').value;
      const value = document.getElementById('batchDescValue').value.trim();
      const statusEl = document.getElementById('batchEditDescStatus');

      if (!value) {
        statusEl.style.display = 'block';
        statusEl.style.background = 'rgba(239,68,68,0.1)';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('请输入说明内容');
        return;
      }

      // 根据模式构建更新数据
      const updates = {};
      if (mode === 'replace') {
        updates.description = value;
      } else {
        // 对于追加/前置模式，需要获取现有说明
        updates.description = value;
        updates._mode = mode;
      }

      try {
        const response = await fetch('/api/admin/models/batch-update-description', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids,
            description: value,
            mode
          })
        });

        if (response.ok) {
          const result = await response.json();
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(34,197,94,0.1)';
          statusEl.style.color = 'var(--success)';
          statusEl.textContent = `${t('成功更新')}${result.updated || ids.length}${t('个模型的说明')}`;
          setTimeout(() => {
            this.closeModals();
            this.loadModels();
          }, 1500);
        } else {
          const err = await response.json().catch(() => ({}));
          statusEl.style.display = 'block';
          statusEl.style.background = 'rgba(239,68,68,0.1)';
          statusEl.style.color = 'var(--destructive)';
          statusEl.textContent = err.error || t('更新失败');
        }
      } catch (error) {
        console.error(t('批量修改说明失败:'), error);
        statusEl.style.display = 'block';
        statusEl.style.background = 'rgba(239,68,68,0.1)';
        statusEl.style.color = 'var(--destructive)';
        statusEl.textContent = t('网络错误: ') + error.message;
      }
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
