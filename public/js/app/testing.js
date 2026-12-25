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
        const total = models.length;
        let tested = 0, success = 0, failed = 0;
        let latSum = 0, latCount = 0, tpsSum = 0, tpsCount = 0;
        let latestMs = -Infinity, latestTestedAt = null;
        for (let i = 0; i < total; i++) {
          const m = models[i];
          if (!m) continue;
          if (m.test_ok === true || m.test_ok === false) {
            tested++;
            if (m.test_ok === true) success++; else failed++;
          }
          if (m.test_ok === true) {
            const lat = Number(m.test_latency_ms);
            if (Number.isFinite(lat)) { latSum += lat; latCount++; }
            const tps = Number(m.test_tokens_per_second);
            if (Number.isFinite(tps)) { tpsSum += tps; tpsCount++; }
          }
          if (m.test_tested_at) {
            const ts = Date.parse(m.test_tested_at);
            if (Number.isFinite(ts) && ts > latestMs) { latestMs = ts; latestTestedAt = m.test_tested_at; }
          }
        }
        const avgLatency = latCount ? latSum / latCount : null;
        const avgTps = tpsCount ? tpsSum / tpsCount : null;
        const summary = {
          total,
          tested,
          success,
          failed,
          untested: Math.max(total - tested, 0),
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

    _renderLibraryTestSummaryTag(provider) {
      const formatted = this._formatProviderTestSummary(this._computeProviderTestSummary(provider));
      return `<span class="blora-tag ml-provider-test-summary" data-variant="${this._libraryTestSummaryVariant(formatted.className)}" title="${escapeHtml(formatted.title)}">${escapeHtml(formatted.text)}</span>`;
    },

    _normalizeModelTestTimestamp(value) {
      if (value == null || value === '') return '';
      const time = new Date(value).getTime();
      return Number.isFinite(time) ? new Date(time).toISOString() : '';
    },

    _modelTestTimestampMs(value) {
      if (value == null || value === '') return -Infinity;
      const time = new Date(value).getTime();
      return Number.isFinite(time) ? time : -Infinity;
    },

    _applyModelTestFields(target, result, testedAt) {
      if (!target) return;
      target.test_ok = result.ok;
      target.test_latency_ms = result.latency_ms ?? null;
      target.test_tokens_per_second = result.tokens_per_second ?? null;
      target.test_total_tokens = result.total_tokens ?? null;
      target.test_error = result.error || null;
      target.test_tested_at = testedAt;
    },

    _refreshProviderTestSummary(team, provider, precomputedSummary = null) {
      if (!team || !provider) return;
      const summary = precomputedSummary || this._computeProviderTestSummary(provider);
      const formatted = this._formatProviderTestSummary(summary);
      const escape = value => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        ? CSS.escape(String(value))
        : String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`);
      const selector = `.model-library-provider[data-team-id="${escape(team.team_id)}"][data-provider-id="${escape(provider.provider_id)}"]`;
      for (const providerEl of document.querySelectorAll(selector)) {
        const summaryEl = providerEl.querySelector('.ml-provider-test-summary');
        if (summaryEl) {
          summaryEl.className = 'blora-tag ml-provider-test-summary';
          summaryEl.dataset.variant = this._libraryTestSummaryVariant(formatted.className);
          summaryEl.title = formatted.title;
          summaryEl.textContent = formatted.text;
        }
      }
    },

    _updateModelTestResult(modelId, result, options = {}) {
      const unchanged = { changed: false, affectedProviders: [], bindingChanged: false, latestResult: null };
      if (!result || (result.ok !== true && result.ok !== false)) return unchanged;
      const testedAt = this._normalizeModelTestTimestamp(result.tested_at);
      if (!testedAt) return unchanged;
      const testedAtMs = Date.parse(testedAt);
      const targetId = String(modelId ?? '');
      if (!targetId) return unchanged;
      const refreshLists = options.refreshLists !== false;
      const deferProviderRefresh = options.deferProviderRefresh === true;
      const isNewer = target => testedAtMs > this._modelTestTimestampMs(target?.test_tested_at);
      let changed = false;
      let bindingChanged = false;
      const affectedProviders = new Map();
      let latestResult = null;
      const rememberResult = model => {
        if (!model || (model.test_ok !== true && model.test_ok !== false) || !model.test_tested_at) return;
        const modelTestedAtMs = this._modelTestTimestampMs(model.test_tested_at);
        if (!Number.isFinite(modelTestedAtMs)) return;
        if (latestResult && latestResult.testedAtMs >= modelTestedAtMs) return;
        latestResult = {
          testedAtMs: modelTestedAtMs,
          result: {
            ok: model.test_ok,
            latency_ms: model.test_latency_ms ?? null,
            tokens_per_second: model.test_tokens_per_second ?? null,
            total_tokens: model.test_total_tokens ?? null,
            tested_at: model.test_tested_at,
          }
        };
      };

      for (const entry of this._getLibraryModelTestLookup().get(targetId) || []) {
        const { model, kind, team, provider } = entry;
        if (isNewer(model)) {
          this._applyModelTestFields(model, result, testedAt);
          changed = true;
          if (kind === 'team' && provider.models_loaded) {
            affectedProviders.set(provider, { team, provider });
          }
        }
        rememberResult(model);
      }

      const currentModel = this._libraryCurrentModel;
      if (currentModel
        && String(currentModel.id ?? currentModel.model_id ?? '') === targetId) {
        if (testedAtMs > this._modelTestTimestampMs(currentModel.test_tested_at)) {
          this._applyModelTestFields(currentModel, result, testedAt);
          changed = true;
          bindingChanged = true;
        }
        rememberResult(currentModel);
      }

      for (const key of this._libraryKeys || []) {
        if (String(key?.current_model_id ?? '') !== targetId) continue;
        if (testedAtMs <= this._modelTestTimestampMs(key.current_model_test_tested_at)) continue;
        key.current_model_test_ok = result.ok;
        key.current_model_test_latency_ms = result.latency_ms ?? null;
        key.current_model_test_tokens_per_second = result.tokens_per_second ?? null;
        key.current_model_test_tested_at = testedAt;
        changed = true;
        bindingChanged = true;
      }

      for (const { team, provider } of affectedProviders.values()) {
        provider.test_summary = this._computeProviderTestSummary(provider);
        if (!deferProviderRefresh) this._refreshProviderTestSummary(team, provider);
      }

      if (bindingChanged) this._updateLibraryBindingBar?.();

      if (refreshLists && affectedProviders.size > 0) {
        // 仅刷新已展开的 DOM，避免触发整库重渲染/重载
        this._refreshExpandedProviderLists();
      }

      return {
        changed,
        affectedProviders: [...affectedProviders.values()],
        bindingChanged,
        latestResult: latestResult?.result || null
      };
    },

    _getLibraryModelTestLookup() {
      const data = this._libraryData;
      const starred = data?.starred_models || [];
      const searchModels = this._libraryGlobalSearchResults?.models || [];
      const providerEntryRefs = [];
      for (const team of data?.teams || []) {
        for (const provider of team.providers || []) {
          providerEntryRefs.push([provider.models, provider.models?.length || 0]);
        }
      }
      const cached = this._libraryModelTestLookup;
      if (cached
        && cached.data === data
        && cached.starred === starred
        && cached.searchModels === searchModels
        && cached.providerEntryRefs.length === providerEntryRefs.length
        && providerEntryRefs.every(([models, length], index) => {
          const previous = cached.providerEntryRefs[index];
          return previous[0] === models && previous[1] === length;
        })) {
        return cached.index;
      }

      const index = new Map();
      const addModel = (model, kind, team = null, provider = null) => {
        const id = model?.model_id ?? model?.id;
        if (id == null) return;
        const key = String(id);
        let entries = index.get(key);
        if (!entries) {
          entries = [];
          index.set(key, entries);
        }
        entries.push({ model, kind, team, provider });
      };
      for (const team of data?.teams || []) {
        for (const provider of team.providers || []) {
          for (const model of provider.models || []) addModel(model, 'team', team, provider);
        }
      }
      for (const model of starred) addModel(model, 'starred');
      for (const model of searchModels) addModel(model, 'search');
      this._libraryModelTestLookup = { data, starred, searchModels, providerEntryRefs, index };
      return index;
    },

    _findLibraryModel(modelId) {
      const targetId = String(modelId ?? '');
      if (!this._libraryData || !targetId) return null;
      const entries = this._getLibraryModelTestLookup().get(targetId);
      return entries?.[0]?.model || null;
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
              this._expandLibrarySection(providerEl, 'provider');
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
          this._expandLibrarySection(providerEl, 'provider');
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
            <div class="model-test-summary-label">${t('测试通过')}</div>
          </div>
          ${failed > 0 ? `
          <div class="model-test-summary-item">
            <div class="model-test-summary-value" style="color:var(--destructive);">${failed}</div>
            <div class="model-test-summary-label">${t('测试失败')}</div>
          </div>` : ''}
          <div class="model-test-summary-item">
            <div class="model-test-summary-value">${total}</div>
            <div class="model-test-summary-label">/ ${totalCount}</div>
          </div>
        </div>
        <blora-progress value="${completionPct}" label="${t('已完成')} ${total} / ${totalCount}"></blora-progress>
      `;

      const rowsHtml = results.map(r => {
        const modelIdentity = String(r.modelId || r.model_id || '');
        const lookupModel = modelIdentity ? (this._findLibraryModel?.(modelIdentity)
          || this._getLibraryModelTestLookup?.()?.get(modelIdentity)?.[0]?.model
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
          const modelLabel = r.model || r.modelId || t('未知模型');
          const providerLabel = r.provider
            ? `${renderProviderNameTag(r.provider, { tag: false })}${r.provider_url ? ` <span class="model-test-provider-url">(${escapeHtml(r.provider_url)})</span>` : ''}`
            : '';
          const latency = Number(r.latency_ms);
          const latencyText = Number.isFinite(latency) ? `${latency}ms` : '-';
          const tpsText = this._formatTestTps(r.tokens_per_second);
          return `
            <div class="model-test-row">
              <div class="model-test-row-icon model-test-result-pass">&#10003;</div>
              <div class="model-test-row-model">
                <span class="model-test-row-model-line">${modelIcon}<span>${escapeHtml(modelLabel)}</span></span>
                <div style="font-size:11px;color:var(--muted-foreground);margin-top:1px;">${providerLabel}</div>
              </div>
              <div class="model-test-row-stats">
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${latencyText}</div>
                  <div class="model-test-stat-label">${t('延迟')}</div>
                </div>
                <div class="model-test-stat">
                  <div class="model-test-stat-value">${tpsText || '-'}</div>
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
              <div class="model-test-row-model"><span class="model-test-row-model-line">${modelIcon}<span>${escapeHtml(modelLabel)}</span></span>${providerLabel}</div>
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
