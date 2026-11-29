// public/js/app/testing.js — 29 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    // ==================== 模型测试 ====================

    toggleTestDropdown(event) {
      event.stopPropagation();
      const menu = document.getElementById('modelTestDropdownMenu');
      if (!menu) return;
      const isVisible = menu.style.display === 'block';
      menu.style.display = isVisible ? 'none' : 'block';
      if (!isVisible) {
        const close = (e) => {
          const dropdown = document.getElementById('modelTestDropdown');
          if (dropdown && !dropdown.contains(e.target)) {
            menu.style.display = 'none';
            document.removeEventListener('click', close);
          }
        };
        setTimeout(() => document.addEventListener('click', close), 0);
      }
    },

    closeModelTestModal() {
      const modal = document.getElementById('modelTestModal');
      if (modal?.close) modal.close('api');
    },

    openModelTrace(modelId) {
      window.ModelTrace?.open(modelId);
    },

    async testModel(modelId, buttonEl) {
      if (!modelId) { alert(t('模型 ID 为空，请刷新重试')); return; }

      if (!await this._confirmTest()) return;

      if (buttonEl) {
        buttonEl.disabled = true;
        setHTML(buttonEl, loadingSpinnerHtml('sm'));
      }

      try {
        const res = await fetch(`/api/user/models/${modelId}/test`, { method: 'POST' });
        const data = await res.json();
        this._updateModelTestResult(modelId, data);
        this._showModelTestResult(modelId, data);
      } catch (e) {
        this._showModelTestResult(modelId, { ok: false, error: e.message || t('请求失败') });
      } finally {
        if (buttonEl) {
          buttonEl.disabled = false;
          setHTML(buttonEl, '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg> 测试');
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

    _formatTestTps(value) {
      if (value == null || value === '') return null;
      const num = Number(value);
      if (!Number.isFinite(num)) return null;
      const rounded = Math.round(num * 10) / 10;
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    },

    _renderBindingSpeedMeta(model) {
      if (!model) return '';
      const testOk = model.current_model_test_ok;
      const latency = model.current_model_test_latency_ms;
      const tps = model.current_model_test_tokens_per_second;
      const testedAt = model.current_model_test_tested_at;
      if (testOk === true) {
        const tpsText = this._formatTestTps(tps);
        const parts = [];
        if (latency != null) parts.push(`${latency}ms`);
        if (tpsText) parts.push(`${tpsText} t/s`);
        if (!parts.length) return '';
        const title = testedAt ? this._formatTestTooltip(testedAt) : '';
        return `<span class="ml-binding-speed-meta"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(parts.join(' · '))}</span>`;
      }
      if (testOk === false) {
        const title = testedAt ? this._formatTestTooltip(testedAt) : '';
        return `<span class="ml-binding-speed-meta is-fail"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(t('测试失败'))}</span>`;
      }
      return '';
    },

    _renderTestCapsule(model) {
      if (!model) return '';
      const testOk = model.current_model_test_ok;
      const latency = model.current_model_test_latency_ms;
      const tps = model.current_model_test_tokens_per_second;
      const testedAt = model.current_model_test_tested_at;
      if (testOk === true) {
        const tpsText = this._formatTestTps(tps);
        const title = testedAt ? this._formatTestTooltip(testedAt) : '';
        return `<span class="test-capsule pass"${title ? ` title="${escapeHtml(title)}"` : ''}>${latency != null ? latency + 'ms' : ''}${tpsText ? ` · ${tpsText} t/s` : ''}</span>`;
      }
      if (testOk === false) {
        const title = testedAt ? this._formatTestTooltip(testedAt) : '';
        return `<span class="test-capsule fail"${title ? ` title="${escapeHtml(title)}"` : ''}>${t('测试失败')}</span>`;
      }
      return '';
    },

    _averageMetric(values) {
      const nums = values.map(v => Number(v)).filter(v => Number.isFinite(v));
      if (nums.length === 0) return null;
      return nums.reduce((sum, v) => sum + v, 0) / nums.length;
    },

    _computeProviderTestSummary(provider) {
      if (!provider) return { total: 0, tested: 0, success: 0, failed: 0, untested: 0, avg_latency_ms: null, avg_tokens_per_second: null, latest_tested_at: null };

      if (provider.models_loaded && Array.isArray(provider.models)) {
        const models = provider.models;
        const testedModels = models.filter(m => m.test_ok === true || m.test_ok === false);
        const successModels = testedModels.filter(m => m.test_ok === true);
        const failedModels = testedModels.filter(m => m.test_ok === false);
        const latestTestedAt = testedModels
          .map(m => m.test_tested_at)
          .filter(Boolean)
          .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] || null;
        const avgLatency = this._averageMetric(successModels.map(m => m.test_latency_ms));
        const avgTps = this._averageMetric(successModels.map(m => m.test_tokens_per_second));
        const summary = {
          total: models.length,
          tested: testedModels.length,
          success: successModels.length,
          failed: failedModels.length,
          untested: Math.max(models.length - testedModels.length, 0),
          avg_latency_ms: avgLatency == null ? null : Math.round(avgLatency),
          avg_tokens_per_second: avgTps == null ? null : Math.round(avgTps * 10) / 10,
          latest_tested_at: latestTestedAt
        };
        provider.test_summary = summary;
        return summary;
      }

      const summary = provider.test_summary || {};
      const total = Number(summary.total ?? provider.model_count ?? 0) || 0;
      const tested = Number(summary.tested ?? 0) || 0;
      const success = Number(summary.success ?? 0) || 0;
      const failed = Number(summary.failed ?? 0) || 0;
      return {
        total,
        tested,
        success,
        failed,
        untested: Number(summary.untested ?? Math.max(total - tested, 0)) || 0,
        avg_latency_ms: summary.avg_latency_ms == null ? null : Number(summary.avg_latency_ms),
        avg_tokens_per_second: summary.avg_tokens_per_second == null ? null : Number(summary.avg_tokens_per_second),
        latest_tested_at: summary.latest_tested_at || null
      };
    },

    _formatProviderTestSummary(summary) {
      const total = Number(summary?.total || 0);
      const tested = Number(summary?.tested || 0);
      const success = Number(summary?.success || 0);
      const failed = Number(summary?.failed || 0);
      const untested = Math.max(Number(summary?.untested ?? (total - tested)) || 0, 0);

      if (tested === 0) {
        return {
          text: t('未测试'),
          className: 'untested',
          title: total > 0 ? `${t('共')}${total}${t('个模型，暂无测试结果')}` : t('暂无模型')
        };
      }

      let text;
      let className = 'mixed';
      if (success > 0 && failed === 0 && untested === 0) {
        text = t('全部成功');
        className = 'pass';
      } else if (success === 0 && failed > 0 && untested === 0) {
        text = t('全部失败');
        className = 'fail';
      } else {
        const parts = [];
        if (success > 0) parts.push(`${success}${t('个成功')}`);
        if (failed > 0) parts.push(`${failed}${t('个失败')}`);
        if (untested > 0) parts.push(`${untested}${t('个未测试')}`);
        text = parts.join('，') || t('未测试');
        className = success > 0 ? 'mixed' : 'fail';
      }

      const metricParts = [];
      if (success > 0 && Number.isFinite(Number(summary.avg_latency_ms))) {
        metricParts.push(`${t('平均')}${Math.round(Number(summary.avg_latency_ms))}ms`);
      }
      const tpsText = success > 0 ? this._formatTestTps(summary.avg_tokens_per_second) : null;
      if (tpsText) metricParts.push(`${tpsText} t/s`);
      if (metricParts.length > 0) text += ` - ${metricParts.join(' - ')}`;

      const titleParts = [`${t('共')}${total}${t('个模型')}`, `${t('已测试')}${tested}${t('个')}`, `${t('成功')}${success}${t('个')}`, `${t('失败')}${failed}${t('个')}`];
      if (untested > 0) titleParts.push(`${t('未测试')}${untested}${t('个')}`);
      const testedAtText = this._formatTestTooltip(summary.latest_tested_at);
      if (testedAtText) titleParts.push(testedAtText);
      return { text, className, title: titleParts.join('，') };
    },

    _renderProviderTestSummary(provider) {
      const summary = this._computeProviderTestSummary(provider);
      const formatted = this._formatProviderTestSummary(summary);
      return `<span class="provider-test-summary ${formatted.className}" title="${escapeHtml(formatted.title)}">${escapeHtml(formatted.text)}</span>`;
    },

    // 全部成功 success，有失败 warning，未测试 neutral
    _libraryTestSummaryVariant(className) {
      return { pass: 'success', fail: 'warning', mixed: 'warning' }[className] || 'neutral';
    },

    _providerHasFailures(provider) {
      const summary = this._computeProviderTestSummary(provider);
      return Number(summary?.failed) > 0;
    },

    _renderLibraryTestSummaryTag(provider) {
      const formatted = this._formatProviderTestSummary(this._computeProviderTestSummary(provider));
      return `<span class="blora-tag ml-provider-test-summary" data-variant="${this._libraryTestSummaryVariant(formatted.className)}" title="${escapeHtml(formatted.title)}">${escapeHtml(formatted.text)}</span>`;
    },

    _refreshProviderTestSummary(team, provider) {
      if (!team || !provider) return;
      const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
      const summaryEl = providerEl?.querySelector('.ml-provider-test-summary');
      if (!summaryEl) return;
      const summary = this._computeProviderTestSummary(provider);
      const formatted = this._formatProviderTestSummary(summary);
      summaryEl.className = 'blora-tag ml-provider-test-summary';
      summaryEl.dataset.variant = this._libraryTestSummaryVariant(formatted.className);
      summaryEl.title = formatted.title;
      summaryEl.textContent = formatted.text;
    },

    _updateModelTestResult(modelId, result, options = {}) {
      if (!this._libraryData) return;
      const refreshLists = options.refreshLists !== false;
      const affectedProviders = [];
      for (const team of this._libraryData.teams || []) {
        for (const provider of team.providers || []) {
          const model = (provider.models || []).find(m => m.model_id === modelId);
          if (model) {
            model.test_ok = result.ok;
            model.test_latency_ms = result.latency_ms ?? null;
            model.test_tokens_per_second = result.tokens_per_second ?? null;
            model.test_total_tokens = result.total_tokens ?? null;
            model.test_error = result.error || null;
            model.test_tested_at = new Date().toISOString();
            affectedProviders.push({ team, provider });
          }
        }
      }

      for (const { team, provider } of affectedProviders) {
        provider.test_summary = this._computeProviderTestSummary(provider);
        this._refreshProviderTestSummary(team, provider);
      }

      if (refreshLists && affectedProviders.length > 0) {
        // 仅刷新已展开的 DOM，避免触发整库重渲染/重载
        this._refreshExpandedProviderLists();
      }
    },

    async testAllModels() {
      this._closeTestDropdown();
      // 测试全部需要先加载所有供应商的模型明细
      await this._ensureAllProviderModelsLoaded();
      const modelIds = [];
      if (this._libraryData) {
        for (const team of this._libraryData.teams || []) {
          for (const provider of team.providers || []) {
            for (const model of provider.models || []) {
              if (model.model_id) modelIds.push(model.model_id);
            }
          }
        }
      }
      if (modelIds.length === 0) { alert(t('暂无可测试的模型')); return; }
      await this._runBatchTest(modelIds, `${t('正在测试全部')}${modelIds.length}${t('个模型...')}`);
    },

    async testAllCurrentTeamModels() {
      this._closeTestDropdown();
      if (!this._libraryData || !this._libraryData.teams || this._libraryData.teams.length === 0) return;
      const firstTeam = this._libraryData.teams[0];
      // 先加载该 Team 下所有供应商的模型明细
      await this._ensureTeamProviderModelsLoaded(firstTeam);
      const modelIds = [];
      for (const provider of firstTeam.providers || []) {
        for (const model of provider.models || []) {
          if (model.model_id) modelIds.push(model.model_id);
        }
      }
      if (modelIds.length === 0) { alert(t('当前 Team 无可测试的模型')); return; }
      await this._runBatchTest(modelIds, `${t('正在测试当前 Team')}${modelIds.length}${t('个模型...')}`);
    },

    async testAllCurrentProviderModels() {
      this._closeTestDropdown();
      const providerFilter = document.getElementById('libraryProviderFilter');
      const selectedProvider = providerFilter ? providerFilter.value : 'all';
      // 若选定具体供应商但模型明细未加载，先加载
      if (selectedProvider !== 'all') {
        await this._ensureProviderModelsLoadedByNameAndAwait(selectedProvider);
      }
      const modelIds = [];
      if (this._libraryData) {
        for (const team of this._libraryData.teams || []) {
          for (const provider of team.providers || []) {
            if (selectedProvider !== 'all' && provider.provider_id != selectedProvider) continue;
            for (const model of provider.models || []) {
              if (model.model_id) modelIds.push(model.model_id);
            }
          }
        }
      }
      if (modelIds.length === 0) { alert(t('当前供应商无可测试的模型')); return; }
      await this._runBatchTest(modelIds, `${t('正在测试')}${modelIds.length}${t('个模型...')}`);
    },

    // 按供应商名称查找并确保其模型明细已加载完成（await 版本，用于批量测试前置）
    async _ensureProviderModelsLoadedByNameAndAwait(providerName) {
      if (!this._libraryData) return;
      const tasks = [];
      for (const team of this._libraryData.teams || []) {
        for (const p of team.providers || []) {
          if (p.provider_name === providerName && !p.models_loaded) {
            const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(p.provider_id))}"]`);
            if (providerEl) {
              providerEl.classList.remove('collapsed');
              tasks.push(this._loadProviderModels(team, p, providerEl));
            }
          }
        }
      }
      if (tasks.length) await Promise.all(tasks);
    },

    async testTeamModels(teamId) {
      const team = (this._libraryData?.teams || []).find(t => t.team_id == teamId);
      if (!team) return;
      const modelIds = [];
      for (const provider of team.providers || []) {
        for (const model of provider.models || []) {
          if (model.model_id) modelIds.push(model.model_id);
        }
      }
      if (modelIds.length === 0) { alert(t('此 Team 下没有可测试的模型')); return; }
      await this._runBatchTest(modelIds, `${t('正在测试 Team「')}${escapeHtml(team.team_name)}」${modelIds.length}${t('个模型...')}`);
    },

    async testProviderModels(teamId, providerId) {
      const team = (this._libraryData?.teams || []).find(t => t.team_id == teamId);
      const provider = team?.providers?.find(p => p.provider_id == providerId);
      if (!provider) return;
      // 若该供应商模型明细尚未加载，先按需加载再测试
      if (!provider.models_loaded) {
        const providerEl = document.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`);
        if (providerEl) {
          providerEl.classList.remove('collapsed');
          await this._loadProviderModels(team, provider, providerEl);
        }
      }
      const modelIds = [];
      for (const model of provider.models || []) {
        if (model.model_id) modelIds.push(model.model_id);
      }
      if (modelIds.length === 0) { alert(t('此供应商下没有可测试的模型')); return; }
      await this._runBatchTest(modelIds, `${t('正在测试供应商「')}${escapeHtml(provider.provider_name)}」${modelIds.length}${t('个模型...')}`);
    },

    _closeTestDropdown() {
      const menu = document.getElementById('modelTestDropdownMenu');
      if (menu) menu.style.display = 'none';
    },

    async _runBatchTest(modelIds, loadingMsg) {
      const modal = document.getElementById('modelTestModal');
      const body = document.getElementById('modelTestModalBody');
      this.showModal('modelTestModal');
      setHTML(body, `
        <div style="text-align:center;padding:40px 20px;">
          <div style="display:inline-block;width:36px;height:36px;border:3px solid #222;border-top-color:transparent;border-radius:50%;animation:spin 0.8s linear infinite;margin-bottom:20px;"></div>
          <p style="font-size:15px;color:var(--foreground);margin:0 0 8px;font-weight:500;">${loadingMsg}</p>
          <p style="font-size:13px;color:var(--muted-foreground);margin:0;" id="modelTestProgressCount">正在测试中...</p>
        </div>
        <style>@keyframes spin { to { transform: rotate(360deg); } }</style>
      `);

      const countEl = document.getElementById('modelTestProgressCount');

      try {
        const res = await fetch('/api/user/models/test-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelIds })
        });
        const data = await res.json();
        const results = data.results || [];

        for (const r of results) {
          if (r.modelId) this._updateModelTestResult(r.modelId, r, { refreshLists: false });
        }
        this._refreshExpandedProviderLists();
        this._renderTestResults(results, modelIds.length);
      } catch (e) {
        cancelAnimationFrame(animId);
        setHTML(body, `${'<div class="empty-state"><p style="color:var(--destructive);">' + t('测试失败:')}${escapeHtml(e.message)}</p></div>`);
      }
    },

    _showModelTestResult(modelId, result) {
      const modal = document.getElementById('modelTestModal');
      const body = document.getElementById('modelTestModalBody');
      const title = modal?.querySelector('.modal-header h3');
      if (title) title.textContent = `${t('测试结果 [')}${result.model || t('模型测试')}]`;
      if (modal.show) modal.show();
      else modal.setAttribute('open', '');
      this._renderTestResults([{ modelId, ...result }]);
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

    _renderTestResults(results, totalCount) {
      const body = document.getElementById('modelTestModalBody');
      if (!body) return;

      totalCount = totalCount || results.length;
      const total = results.length;
      const passed = results.filter(r => r.ok).length;
      const failed = total - passed;
      const completionPct = totalCount > 0 ? Math.min(100, total / totalCount * 100) : 0;

      const summaryHtml = `
        <div class="model-test-summary">
          <div class="model-test-summary-item">
            <div class="model-test-summary-value" style="color:var(--success);">${passed}</div>
            <div class="model-test-summary-label">通过</div>
          </div>
          ${failed > 0 ? `
          <div class="model-test-summary-item">
            <div class="model-test-summary-value" style="color:var(--destructive);">${failed}</div>
            <div class="model-test-summary-label">失败</div>
          </div>` : ''}
          <div class="model-test-summary-item">
            <div class="model-test-summary-value">${total}</div>
            <div class="model-test-summary-label">/ ${totalCount}</div>
          </div>
        </div>
        <blora-progress value="${completionPct}" label="${t('已完成')} ${total} / ${totalCount}"></blora-progress>
      `;

      const rowsHtml = results.map(r => {
        if (r.ok) {
          const providerLabel = r.provider
            ? `${renderProviderNameTag(r.provider, { tag: false })}${r.provider_url ? ` <span class="model-test-provider-url">(${escapeHtml(r.provider_url)})</span>` : ''}`
            : '';
          return `
            <div class="model-test-row">
              <div class="model-test-row-icon model-test-result-pass">&#10003;</div>
              <div class="model-test-row-model">
                ${escapeHtml(r.model)}
                <div style="font-size:11px;color:var(--muted-foreground);margin-top:1px;">${providerLabel}</div>
              </div>
              <div class="model-test-row-stats">
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${r.latency_ms}ms</div>
                  <div class="model-test-stat-label">延迟</div>
                </div>
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${r.tokens_per_second.toFixed(1)}</div>
                  <div class="model-test-stat-label">t/s</div>
                </div>
                <div class="model-test-stat">
                  <div class="model-test-stat-value" title="${Number(r.total_tokens || 0).toLocaleString()}">${this._formatBigNumber(Number(r.total_tokens || 0))}</div>
                  <div class="model-test-stat-label">tokens</div>
                </div>
              </div>
            </div>
          `;
        } else {
          const modelLabel = r.model || r.modelId || t('未知模型');
          const providerLabel = r.provider
            ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:1px;">${renderProviderNameTag(r.provider, { tag: false })}${r.provider_url ? ` <span class="model-test-provider-url">(${escapeHtml(r.provider_url)})</span>` : ''}</div>`
            : '';
          const errorText = r.error || t('失败');
          return `
            <div class="model-test-row">
              <div class="model-test-row-icon model-test-result-fail">&#10007;</div>
              <div class="model-test-row-model">${escapeHtml(modelLabel)}${providerLabel}</div>
              <div class="model-test-row-error-wrap">
                <div class="model-test-row-error" title="${escapeHtml(errorText)}">${escapeHtml(errorText)}</div>
                <button type="button" class="blora-button model-test-row-error-toggle" data-variant="ghost" data-size="sm" aria-expanded="false" onclick="app.toggleModelTestError(this)">${t('展开')}</button>
                <div class="model-test-row-error-full" hidden>${escapeHtml(errorText)}</div>
              </div>
            </div>
          `;
        }
      }).join('');

      setHTML(body, summaryHtml + rowsHtml);
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
