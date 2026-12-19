// extracted model-library methods
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
        const aiKeys = allKeys.filter(k => this._isLibraryAiKey(k));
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
          model_id: key.current_model_id,
          name: key.current_model_name || key.current_model_id,
          series: key.current_model_series || '',
          alias: key.current_model_alias || '',
          upstream_model_id: key.current_model_upstream_model_id || '',
          provider_name: key.current_model_provider_name || '',
          provider_base_url: key.current_model_provider_base_url || '',
          icon_url: key.current_model_icon_url || '',
          series_icon_url: key.current_model_series_icon_url || '',
          test_ok: key.current_model_test_ok ?? null,
          test_latency_ms: key.current_model_test_latency_ms ?? null,
          test_tokens_per_second: key.current_model_test_tokens_per_second ?? null,
          test_tested_at: key.current_model_test_tested_at ?? null
        };
      } else {
        this._libraryCurrentModel = null;
      }
    },

    _copyLibraryKeyModelFields(target, info) {
      if (!target || !info) return;
      target.current_model_id = info.id || target.current_model_id || null;
      target.current_model_name = info.name || target.current_model_name || '';
      target.current_model_series = info.series || target.current_model_series || '';
      target.current_model_alias = info.alias || target.current_model_alias || '';
      target.current_model_upstream_model_id = info.upstream_model_id || target.current_model_upstream_model_id || '';
      target.current_model_provider_name = info.provider_name || '';
      target.current_model_provider_base_url = info.provider_base_url || '';
      target.current_model_icon_url = info.icon_url || '';
      target.current_model_series_icon_url = info.series_icon_url || '';
      target.current_model_test_ok = info.test_ok ?? null;
      target.current_model_test_latency_ms = info.test_latency_ms ?? null;
      target.current_model_test_tokens_per_second = info.test_tokens_per_second ?? null;
      target.current_model_test_tested_at = info.test_tested_at ?? null;
    },

    _isLibraryAiKey(key) {
      // 早期 Key 列表可能不返回 permissions 字段，模型库沿用历史可用行为。
      return !Array.isArray(key?.permissions) || this._keyHasAiCapability(key);
    },

    _getSelectedLibraryKey() {
      if (!this._librarySelectedKeyId) return null;
      return (this._libraryKeys || []).find(k => String(k.id) === String(this._librarySelectedKeyId)) || null;
    },

    _renderLibrarySeriesIcon(model, className = 'ml-binding-model-icon') {
      const hasModelIdentity = !!(model && typeof model === 'object' && (
        model.id || model.model_id || model.name || model.current_model_id || model.current_model_name
        || model.upstream_model_id || model.series || model.provider_name
        || model.series_icon_url || model.icon_url
      ));
      const rendered = window.ModelIcon?.modelIconHtml(model, {
        className,
        fallback: hasModelIdentity,
        escape: escapeHtml
      });
      if (rendered) return rendered;
      if (window.ModelIcon) return '';
      const modelIconUrl = model?.series_icon_url ? safeHttpUrl(model.series_icon_url) : '';
      const iconUrl = modelIconUrl || safeHttpUrl(model?.icon_url);
      return iconUrl
        ? `<img class="${className}" src="${escapeHtml(iconUrl)}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">`
        : '';
    },

    _getLibraryModelIconUrl(key, modelId = '') {
      const model = this._getLibraryModelIconModel(key, modelId);
      if (!model) return '';
      return window.ModelIcon?.resolveModelIconUrl(model)
        || window.ModelIcon?.GENERIC_MODEL_ICON
        || '';
    },

    _getLibraryModelIconModel(key, modelId = '') {
      if (!key) return null;
      const resolvedModelId = String(modelId || key.current_model_id || '');
      const hasBoundModel = Boolean(key.current_model_id || key.current_model_name || resolvedModelId);
      if (!hasBoundModel) return null;
      const indexed = resolvedModelId
        ? this._getLibraryModelInfoLookup?.()?.get(resolvedModelId)?.model
        : null;
      const current = String(this._libraryCurrentModel?.id || '') === String(key.current_model_id || modelId || '')
        ? this._libraryCurrentModel
        : null;
      return {
        ...(indexed || {}),
        ...(current || {}),
        id: resolvedModelId || key.current_model_id || key.current_model_name || '',
        model_id: resolvedModelId || key.current_model_id || '',
        name: key.current_model_name || current?.name || indexed?.name || resolvedModelId,
        series: key.current_model_series || current?.series || indexed?.series || '',
        alias: key.current_model_alias || current?.alias || indexed?.alias || '',
        upstream_model_id: key.current_model_upstream_model_id || current?.upstream_model_id || indexed?.upstream_model_id || '',
        provider_name: key.current_model_provider_name || current?.provider_name || indexed?.provider_name || '',
        provider_base_url: key.current_model_provider_base_url || current?.provider_base_url || indexed?.provider_base_url || '',
        icon_url: key.current_model_icon_url || current?.icon_url || indexed?.icon_url || '',
        series_icon_url: key.current_model_series_icon_url || current?.series_icon_url || indexed?.series_icon_url || ''
      };
    },

    _renderLibraryRequestModelIcon(model) {
      const iconModel = model && typeof model === 'object' ? model : {};
      const hasModelIdentity = !!(iconModel.id || iconModel.model_id || iconModel.name
        || iconModel.current_model_id || iconModel.current_model_name
        || iconModel.upstream_model_id || iconModel.series || iconModel.provider_name
        || iconModel.series_icon_url || iconModel.icon_url);
      if (!window.ModelIcon) {
        const iconUrl = safeHttpUrl(iconModel.series_icon_url) || safeHttpUrl(iconModel.icon_url);
        return iconUrl
          ? `<img class="ml-request-model-icon" src="${escapeHtml(iconUrl)}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">`
          : '<span data-fluent-icon="box-20-regular" data-fluent-size="14" aria-hidden="true"></span>';
      }
      if (!hasModelIdentity) return '<span data-fluent-icon="box-20-regular" data-fluent-size="14" aria-hidden="true"></span>';
      return window.ModelIcon.modelIconHtml(model, {
        className: 'ml-request-model-icon',
        escape: escapeHtml
      }) || '';
    },

    _getLibraryKeyServerSyncSignature(key) {
      if (!key) return '';
      const state = {
        id: key.id,
        name: key.name || '',
        enabled: key.enabled !== false,
        is_co_key: !!key.is_co_key,
        key_group: key.key_group || '',
        current_model_id: key.current_model_id || null,
        current_model_name: key.current_model_name || null,
        current_model_provider_name: key.current_model_provider_name || null,
        current_model_icon_url: key.current_model_icon_url || null,
        current_model_series_icon_url: key.current_model_series_icon_url || null,
        current_model_test_ok: key.current_model_test_ok ?? null,
        current_model_test_latency_ms: key.current_model_test_latency_ms ?? null,
        current_model_test_tokens_per_second: key.current_model_test_tokens_per_second ?? null,
        current_model_test_tested_at: key.current_model_test_tested_at ?? null,
        last_used_at: key.last_used_at ?? null,
        harness_models: Array.isArray(key.harness_models) ? key.harness_models : [],
        request_model_bindings: Object.prototype.hasOwnProperty.call(key, 'request_model_bindings') ? key.request_model_bindings : '__missing__',
        route_parameter_settings: Object.prototype.hasOwnProperty.call(key, 'route_parameter_settings') ? key.route_parameter_settings : '__missing__'
      };
      return JSON.stringify(state);
    },

    _syncLibraryKeyFromServer(currentKey, liveKey) {
      if (!currentKey || !liveKey) return false;
      const candidate = { ...currentKey, ...liveKey };
      if (!Object.prototype.hasOwnProperty.call(liveKey, 'route_parameter_settings')) {
        if (Object.prototype.hasOwnProperty.call(currentKey, 'route_parameter_settings')) {
          candidate.route_parameter_settings = currentKey.route_parameter_settings;
        } else {
          delete candidate.route_parameter_settings;
        }
      }
      if (!Object.prototype.hasOwnProperty.call(liveKey, 'request_model_bindings')) {
        if (Object.prototype.hasOwnProperty.call(currentKey, 'request_model_bindings')) {
          candidate.request_model_bindings = currentKey.request_model_bindings;
        } else {
          delete candidate.request_model_bindings;
        }
      }
      if (this._getLibraryKeyServerSyncSignature(currentKey) === this._getLibraryKeyServerSyncSignature(candidate)) return false;
      Object.assign(currentKey, candidate);
      return true;
    },

    _canPatchLibraryBindingBar(summary) {
      return summary?._crLibraryBindingShell === 'default'
        && typeof summary.querySelector === 'function'
        && !!summary.querySelector('.binding-active[data-library-binding-stable="1"]');
    },

    _applyLibraryBindingRegion(host, marker, html, mountIcon = false) {
      if (!host) return false;
      const value = html == null ? '' : String(html);
      const signature = `${this._libraryIsDemo === true ? 'demo' : 'live'}::${value}`;
      if (host.dataset?.[marker] === signature) return false;
      if (host.dataset) host.dataset[marker] = signature;
      setHTML(host, value);
      if (mountIcon) window.FluentIcons?.mount?.(host);
      return true;
    },

    _setLibraryBindingRegionVisible(host, visible) {
      if (!host) return;
      host.hidden = !visible;
      if (host.style) host.style.display = visible ? '' : 'none';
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
      const bindTarget = this._libraryBindTarget || 'default';
      const canUseStableShell = keys.length > 0 && bindTarget === 'default'
        && typeof summary.querySelector === 'function' && typeof document.createElement === 'function';

      if (canUseStableShell) {
        if (!this._canPatchLibraryBindingBar(summary)) {
          const initialKey = this._getSelectedLibraryKey() || keys[0];
          const shellHtml = this._renderDefaultLibraryBindingShell(initialKey, keys);
          setHTML(summary, shellHtml);
          summary._crLibraryBindingHtml = '';
          summary._crLibraryBindingShell = 'default';
          const requestSummary = summary.querySelector('[data-request-model-summary]');
          if (requestSummary) requestSummary._crLibraryRequestRowsHtml = requestSummary.dataset.requestModelRowsHtml;
          window.FluentIcons?.mount?.(summary);
        }
        this._patchLibraryBindingBarStableShell(summary);
        this._renderLibraryKeySelector();
        this._renderLibraryStickyKeyBtn();
        return;
      }

      // 空态与 Harness 模式不是长期稳定外壳，继续使用整体替换。
      if (!keys.length) {
        const allClosed = !!this._libraryAllKeysClosed;
        const emptyHtml = `
          <div class="binding-empty">
            <span class="binding-empty-icon" data-fluent-icon="key-20-regular" data-fluent-size="20" aria-hidden="true"></span>
            <div class="binding-empty-title">${this._libraryNoAiKeys ? t('暂无具备 AI 功能的 API Key') : allClosed ? t('API Key 已全部关闭，启用后才能绑定模型') : t('还没有 API Key')}</div>
            <div class="binding-empty-desc">${this._libraryNoAiKeys ? t('请为密钥开放至少一个 AI 接口权限') : t('绑定模型前需要一个可用的 Key')}</div>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.navigateTo('apiKeys')">${this._libraryNoAiKeys ? t('去配置 AI 权限') : allClosed ? t('去启用 API Key') : t('去创建 API Key')}</button>
          </div>`;
        if (summary._crLibraryBindingHtml !== emptyHtml) {
          setHTML(summary, emptyHtml);
          summary._crLibraryBindingHtml = emptyHtml;
          summary._crLibraryBindingShell = '';
        }
        this._renderLibraryKeySelector();
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const key = this._getSelectedLibraryKey() || keys[0];
      const keyName = escapeHtml(key.name || 'API Key');
      const item = (label, valueHtml) => `<div class="ml-binding-item"><span class="ml-binding-item-label">${escapeHtml(label)}</span><span class="ml-binding-item-value">${valueHtml || `<span class="ml-binding-unset">${t('未选择')}</span>`}</span></div>`;
      const keyValueHtml = this._renderLibraryBindingKeyValue(key, keys);
      const keySwitchRow = `<div class="ml-binding-key-switch-row"><span id="libraryKeyChips" class="ml-key-switch"></span></div>`;
      if (bindTarget === 'default') {
        const fallbackHtml = this._renderDefaultLibraryBindingFallback(key, keys, item, keyValueHtml, keySwitchRow);
        if (summary._crLibraryBindingHtml !== fallbackHtml) {
          setHTML(summary, fallbackHtml);
          summary._crLibraryBindingHtml = fallbackHtml;
          summary._crLibraryBindingShell = '';
          const requestSummary = summary.querySelector?.('[data-request-model-summary]');
          if (requestSummary) requestSummary._crLibraryRequestRowsHtml = requestSummary.dataset.requestModelRowsHtml;
          window.FluentIcons?.mount?.(summary);
        }
        this._renderLibraryKeySelector();
        this._renderLibraryStickyKeyBtn();
        return;
      }

      const harnessMeta = this._usageRequestSourceMeta(bindTarget);
      const harnessBinding = this._getKeyHarnessBinding(key, bindTarget);
      const boundName = harnessBinding?.name || '';
      const iconHtml = this._harnessIconHtml(bindTarget, 16);
      const defaultIconHtml = boundName ? '' : (() => {
        const currentModel = (key.current_model_id || key.current_model_name) ? {
          ...this._getLibraryModelIconModel(key, key.current_model_id || '')
        } : null;
        return currentModel ? this._renderLibrarySeriesIcon(currentModel, 'ml-binding-inline-icon') : '';
      })();
      const harnessHtml = `
        <div class="binding-active binding-harness-mode">
          <div class="binding-mode-banner">
            ${iconHtml}
            <span>${t('正在为')} <strong>${escapeHtml(harnessMeta.label)}</strong> ${t('选择模型')}</span>
            <button type="button" class="blora-button binding-mode-exit" data-variant="ghost" data-size="sm" onclick="app.exitLibraryHarnessBindMode()">${t('退出')}</button>
          </div>
          <div class="binding-key-row">
            ${item(t('Key'), `<span class="binding-key-name">${keyName}</span>`)}
            <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
            ${item(t('Harness'), `<span class="blora-tag binding-harness-tag" data-variant="neutral">${this._harnessIconHtml(bindTarget, 12)}${escapeHtml(harnessMeta.label)}</span>`)}
            <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
            ${item(t('模型'), boundName
              ? `<span class="ml-binding-model-line"><span class="binding-model-name">${this._renderLibrarySeriesIcon(harnessBinding)}${escapeHtml(boundName)}</span></span>`
              : `<span class="binding-model-unset">${defaultIconHtml}<span>${t('跟随默认 · 点击下方模型单独绑定')}</span></span>`)}
          </div>
          <div class="binding-hint">${t('点击列表中的模型，仅影响')} ${escapeHtml(harnessMeta.label)}${t('；请求名映射可在当前 Key 菜单中管理。')}</div>
        </div>`;
      if (summary._crLibraryBindingHtml !== harnessHtml) {
        setHTML(summary, harnessHtml);
        summary._crLibraryBindingHtml = harnessHtml;
        summary._crLibraryBindingShell = '';
      }
      this._renderLibraryKeySelector();
      this._renderLibraryStickyKeyBtn();
    },

    _renderDefaultLibraryBindingFallback(key, keys, item, keyValueHtml, keySwitchRow) {
      const currentMatchesKey = this._libraryCurrentModel
        && String(this._libraryCurrentModel.id) === String(key.current_model_id || this._libraryCurrentModel.id);
      const modelId = key.current_model_id || '';
      const modelName = key.current_model_name
        || (currentMatchesKey ? this._libraryCurrentModel.name : '')
        || '';
      const providerName = key.current_model_provider_name
        || (currentMatchesKey ? (this._libraryCurrentModel.provider_name || '') : '')
        || '';
      const modelSeriesIconModel = this._getLibraryModelIconModel(key, modelId);
      const harnessChips = this._renderLibraryBindingHarnessChips(key);
      if (!modelName) {
        return `
          <div class="binding-active">
            <div class="binding-key-row">
              ${item(t('Key'), keyValueHtml)}
              <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
              ${item(t('供应商'), '')}
              <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
              ${item(t('模型'), '')}
            </div>
            ${keySwitchRow}
            ${harnessChips}
          <div class="binding-hint">${t('在下方列表中点击一个模型即可绑定 · 再次点击 Key 可打开工具菜单')}</div>
          </div>`;
      }
      const routeParameterSummary = this._getLibraryRouteParameterSummary(key, modelId);
      const requestModelBindings = Array.isArray(key.request_model_bindings) ? key.request_model_bindings : [];
      const requestModelRowsHtml = requestModelBindings.length
        ? this._renderLibraryRequestModelRows(key, requestModelBindings) : '';
      const requestModelSummary = requestModelRowsHtml
        ? `<div class="ml-request-model-summary" data-request-model-summary data-request-model-scope="${escapeHtml(String(key.id))}" data-request-model-rows-html="${escapeHtml(requestModelRowsHtml)}">${requestModelRowsHtml}</div>`
        : '';
      this._purgeStaleUptimeCache?.();
      const uptimeHtml = `<div class="binding-uptime">${this._renderLibraryUptime(String(modelId), modelName, this._uptimeCache?.[String(modelId)] || null)}</div>`;
      return `
        <div class="binding-active">
          <div class="binding-key-row">
            ${item(t('Key'), keyValueHtml)}
            <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
            ${item(t('供应商'), providerName ? renderProviderNameTag(providerName) : '')}
            <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
            ${item(t('模型'), `<span class="ml-binding-model-line"><span class="binding-model-name">${this._renderLibrarySeriesIcon(modelSeriesIconModel)}${escapeHtml(modelName)}</span>${routeParameterSummary ? `<span class="ml-route-parameter-summary">${escapeHtml(routeParameterSummary)}</span>` : ''}${this._renderBindingSpeedMeta(key)}</span>`)}
          </div>
          ${requestModelSummary}
          ${uptimeHtml}
          ${keySwitchRow}
          ${harnessChips}
        </div>`;
    },

    _renderDefaultLibraryBindingShell(key, keys) {
      const item = (label, valueHtml) => `<div class="ml-binding-item"><span class="ml-binding-item-label">${escapeHtml(label)}</span><span class="ml-binding-item-value">${valueHtml || `<span class="ml-binding-unset">${t('未选择')}</span>`}</span></div>`;
      const keyValueHtml = this._renderLibraryBindingKeyValue(key, keys);
      return `
        <div class="binding-active" data-library-binding-stable="1">
          <div class="binding-key-row">
            ${item(t('Key'), keyValueHtml)}
            <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
            <div class="ml-binding-item"><span class="ml-binding-item-label">${escapeHtml(t('供应商'))}</span><span class="ml-binding-item-value ml-binding-provider-value"></span></div>
            <span class="binding-arrow" aria-hidden="true"><span data-fluent-icon="arrow-right-20-regular" data-fluent-size="20" aria-hidden="true"></span></span>
            ${item(t('模型'), `<span class="ml-binding-model-line"><span class="binding-model-name"></span><span class="ml-route-parameter-slot" hidden></span><span class="ml-binding-speed-meta-slot" hidden></span></span>`)}
          </div>
          <div class="ml-request-model-summary-slot"></div>
          <div class="binding-uptime" hidden></div>
          <div class="ml-binding-key-switch-row"><span id="libraryKeyChips" class="ml-key-switch"></span></div>
          <div class="binding-harness-slot"></div>
          <div class="binding-hint" hidden></div>
        </div>`;
    },

    _patchLibraryBindingBarStableShell(summary) {
      const active = summary?.querySelector?.('.binding-active');
      const keyRow = active?.querySelector?.('.binding-key-row');
      const keyValueHost = keyRow?.querySelector?.('.ml-binding-key-value');
      const providerHost = keyRow?.querySelector?.('.ml-binding-provider-value');
      const modelLine = keyRow?.querySelector?.('.ml-binding-model-line');
      const requestSlot = active?.querySelector?.('.ml-request-model-summary-slot');
      const uptimeHost = active?.querySelector?.(':scope > .binding-uptime');
      const harnessSlot = active?.querySelector?.('.binding-harness-slot');
      const hintHost = active?.querySelector?.(':scope > .binding-hint');
      if (!active || !keyRow || !keyValueHost || !providerHost || !modelLine
        || !requestSlot || !uptimeHost || !harnessSlot || !hintHost) return false;

      const keys = this._libraryKeys || [];
      const key = this._getSelectedLibraryKey() || keys[0];
      if (!key) return false;
      this._applyLibraryBindingRegion(keyValueHost, 'mlBindingKeyValue', this._renderLibraryBindingKeyValue(key, keys), true);
      const currentMatchesKey = this._libraryCurrentModel
        && String(this._libraryCurrentModel.id) === String(key.current_model_id || this._libraryCurrentModel.id);
      const modelId = key.current_model_id || '';
      const modelName = key.current_model_name
        || (currentMatchesKey ? this._libraryCurrentModel.name : '')
        || '';
      const providerName = key.current_model_provider_name
        || (currentMatchesKey ? (this._libraryCurrentModel.provider_name || '') : '')
        || '';
      const modelSeriesIconModel = this._getLibraryModelIconModel(key, modelId);

      this._applyLibraryBindingRegion(providerHost, 'mlBindingProvider', providerName ? renderProviderNameTag(providerName) : '');

      const modelNameEl = modelLine.querySelector('.binding-model-name');
      if (modelNameEl) {
        const iconHtml = this._renderLibrarySeriesIcon(modelSeriesIconModel);
        const nextHtml = `${iconHtml}${escapeHtml(modelName || '')}`;
        if (modelNameEl._crModelNameHtml !== nextHtml) {
          setHTML(modelNameEl, nextHtml);
          modelNameEl._crModelNameHtml = nextHtml;
        }
      }
      modelNameEl?.classList.toggle('is-unbound', !modelName);
      const routeParameterSummary = modelId ? this._getLibraryRouteParameterSummary(key, modelId) : '';
      const routeSlot = modelLine.querySelector('.ml-route-parameter-slot');
      if (routeSlot) {
        this._setLibraryBindingRegionVisible(routeSlot, !!routeParameterSummary);
        this._applyLibraryBindingRegion(routeSlot, 'mlBindingRouteParameters', routeParameterSummary
          ? `<span class="ml-route-parameter-summary">${escapeHtml(routeParameterSummary)}</span>`
          : '');
      }
      const speedMeta = this._renderBindingSpeedMeta(key);
      const speedSlot = modelLine.querySelector('.ml-binding-speed-meta-slot');
      if (speedSlot) {
        this._setLibraryBindingRegionVisible(speedSlot, !!speedMeta);
        this._applyLibraryBindingRegion(speedSlot, 'mlBindingSpeed', speedMeta);
      }

      this._applyLibraryBindingRequestSummary(requestSlot, key, modelName);
      this._setLibraryBindingRegionVisible(requestSlot, !!requestSlot.querySelector('[data-request-model-summary]'));
      this._updateLibraryBindingUptime(uptimeHost, key, modelId, modelName);
      this._applyLibraryBindingRegion(harnessSlot, 'mlBindingHarness', this._renderLibraryBindingHarnessChips(key), true);
      this._setLibraryBindingRegionVisible(harnessSlot, !!harnessSlot.firstElementChild);
      const hintText = modelName ? '' : t('在下方列表中点击一个模型即可绑定 · 再次点击 Key 可打开工具菜单');
      this._applyLibraryBindingRegion(hintHost, 'mlBindingHint', hintText);
      this._setLibraryBindingRegionVisible(hintHost, !!hintText);

      if (modelId) this._loadLibraryRouteParameterSummary(key, modelId);
      if (modelId && modelName) this._loadModelUptimeForIds([String(modelId)]);
      if (this.currentPage === 'modelLibrary' && !document.hidden && key.request_model_bindings === undefined) {
        this.refreshLibraryRequestModelState?.().catch(() => {});
      }
      return true;
    },

    _renderLibraryBindingKeyValue(key, keys) {
      const keyName = escapeHtml(key.name || 'API Key');
      const keyBtn = `<button type="button" class="blora-button binding-key-button" data-variant="secondary" data-size="sm"
                data-key-id="${escapeHtml(String(key.id))}"
                  onclick="app.selectLibraryKey(${escapeHtml(String(key.id))}, event)"
                title="${t('再次点击打开菜单')}">${keyName}</button>`;
      const switchBtn = keys.length > 1
        ? `<button type="button" class="blora-button ml-mobile-key-switch-btn" data-variant="ghost" data-size="sm"
                onclick="event.stopPropagation();app.openMobileLibraryKeyPicker()"
                aria-label="${escapeHtml(t('切换 Key'))}">${escapeHtml(t('切换'))} (${keys.length})</button>`
        : '';
      return `<span class="ml-binding-key-value">${keyBtn}${switchBtn}</span>`;
    },

    _renderLibraryBindingHarnessChips(key) {
      const harnessList = Array.isArray(key.harness_models) ? key.harness_models : [];
      if (!harnessList.length) return '';
      return `<div class="binding-harness-chips">${harnessList.map(h => {
        const meta = this._usageRequestSourceMeta(h.harness);
        return `<button type="button" class="binding-harness-chip" style="--h-color:${meta.color};"
          title="${escapeHtml(meta.label)} → ${escapeHtml(h.name || h.model_id || '')}"
          onclick="event.stopPropagation();app.enterLibraryHarnessBindMode('${this._jsString(h.harness)}')">
          ${this._harnessIconHtml(h.harness, 12)}
          <span class="binding-harness-chip-label">${escapeHtml(meta.label)}</span>
          <span class="binding-harness-chip-model">${this._renderLibrarySeriesIcon(h, 'ml-binding-inline-icon')}${escapeHtml(h.name || h.model_id || '')}</span>
        </button>`;
      }).join('')}</div>`;
    },

    _applyLibraryBindingRequestSummary(requestSlot, key, modelName) {
      const bindings = Array.isArray(key.request_model_bindings) ? key.request_model_bindings : [];
      const rowsHtml = bindings.length && modelName
        ? this._renderLibraryRequestModelRows(key, bindings) : '';
      const existingHost = requestSlot.querySelector('[data-request-model-summary]');
      const scopeMatches = existingHost && String(existingHost.dataset.requestModelScope || '') === String(key.id);
      if (existingHost && !scopeMatches) existingHost.remove();
      let host = scopeMatches ? existingHost : null;
      const currentHtml = host
        ? (host._crLibraryRequestRowsHtml ?? host.dataset.requestModelRowsHtml ?? '')
        : null;
      if (host && currentHtml === rowsHtml) {
        requestSlot.dataset.mlRequestModelHtml = rowsHtml;
        this._setLibraryBindingRegionVisible(requestSlot, !!rowsHtml);
        return;
      }
      if (!rowsHtml && !host && requestSlot.dataset.mlRequestModelHtml === '') return;

      if (!rowsHtml) {
        if (host) host.remove();
        requestSlot.dataset.mlRequestModelHtml = '';
        this._setLibraryBindingRegionVisible(requestSlot, false);
        return;
      }
      if (!host) {
        if (typeof requestSlot.replaceChildren === 'function') requestSlot.replaceChildren();
        else setHTML(requestSlot, '');
        host = document.createElement('div');
        host.className = 'ml-request-model-summary';
        host.dataset.requestModelSummary = '';
        host.dataset.requestModelScope = String(key.id);
        host.dataset.requestModelRowsHtml = rowsHtml;
        host._crLibraryRequestRowsHtml = rowsHtml;
        setHTML(host, rowsHtml);
        requestSlot.appendChild(host);
        requestSlot.dataset.mlRequestModelHtml = rowsHtml;
        this._setLibraryBindingRegionVisible(requestSlot, true);
        window.FluentIcons?.mount?.(host);
        return;
      }
      if (String(host.dataset.requestModelScope || '') !== String(key.id)) {
        host.dataset.requestModelScope = String(key.id);
        host._crLibraryRequestRowsHtml = '';
      }
      if (typeof host._crLibraryRequestRowsHtml === 'string' && host._crLibraryRequestRowsHtml !== rowsHtml) {
        host._crLibraryRequestRowsHtml = '';
      }
      if (typeof this._applyLibraryRequestModelRows === 'function') {
        this._applyLibraryRequestModelRows(host, rowsHtml);
      } else if (host._crLibraryRequestRowsHtml !== rowsHtml) {
        host._crLibraryRequestRowsHtml = rowsHtml;
        host.dataset.requestModelRowsHtml = rowsHtml;
        setHTML(host, rowsHtml);
        window.FluentIcons?.mount?.(host);
      }
      requestSlot.dataset.mlRequestModelHtml = rowsHtml;
      this._setLibraryBindingRegionVisible(requestSlot, true);
    },

    _updateLibraryBindingUptime(host, key, modelId, modelName) {
      if (!host) return;
      if (!modelId || !modelName) {
        this._setLibraryBindingRegionVisible(host, false);
        host.dataset.mlBindingUptime = '';
        setHTML(host, '');
        return;
      }
      this._purgeStaleUptimeCache?.();
      const cached = this._uptimeCache?.[String(modelId)] || null;
      const signature = `demo:${this._libraryIsDemo === true ? 1 : 0}|${this._uptimeSlotCount || 96}|${String(modelId)}|${JSON.stringify(cached)}`;
      this._setLibraryBindingRegionVisible(host, true);
      if (host.dataset.mlBindingUptime === signature) return;
      host.dataset.mlBindingUptime = signature;
      setHTML(host, this._renderLibraryUptime(String(modelId), modelName, cached));
    },

    _libraryRequestBindingKey(binding) {
      return `${binding?.harness || ''}:${String(binding?.request_model_name || '').toLowerCase()}`;
    },

    _sortLibraryRequestModelBindings(bindings) {
      const timestamp = value => {
        const parsed = value ? new Date(value).getTime() : 0;
        return Number.isFinite(parsed) ? parsed : 0;
      };
      return [...(bindings || [])].sort((a, b) => {
        const usedDiff = timestamp(b?.last_used_at) - timestamp(a?.last_used_at);
        if (usedDiff !== 0) return usedDiff;
        const createdDiff = timestamp(b?.created_at) - timestamp(a?.created_at);
        if (createdDiff !== 0) return createdDiff;
        return String(a.request_model_name || '').localeCompare(String(b.request_model_name || ''));
      });
    },

    _isLibraryRequestBindingRecent(binding, now = Date.now()) {
      const usedAt = binding?.last_used_at ? new Date(binding.last_used_at).getTime() : 0;
      if (!Number.isFinite(usedAt) || usedAt <= 0) return false;
      const age = now - usedAt;
      return age >= 0 && age <= 5 * 60 * 1000;
    },

    _renderLibraryRequestBindingStatus(binding) {
      const recent = this._isLibraryRequestBindingRecent(binding);
      const label = recent ? t('最近 5 分钟内有请求') : t('最近 5 分钟内无请求');
      const hitTime = binding?.last_used_at ? CRTime.formatTime(binding.last_used_at) : '';
      const title = hitTime ? `${t('最近命中')} ${hitTime}` : label;
      return `<span class="ml-request-binding-status${recent ? ' is-recent' : ''}" data-request-binding-recent="${recent}" role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(title)}"><span data-fluent-icon="${recent ? 'checkmark-circle-16-regular' : 'clock-16-regular'}" data-fluent-size="14" aria-hidden="true"></span></span>`;
    },

    _renderLibraryRequestModelRows(key, bindings, options = {}) {
      if (!bindings.length) return '';
      const expanded = options.expanded ?? !!this._libraryRequestMappingsExpanded;
      const orderedBindings = this._sortLibraryRequestModelBindings(bindings);
      const visible = expanded ? orderedBindings : orderedBindings.slice(0, 5);
      const hiddenCount = orderedBindings.length - visible.length;
      const harnessLabel = id => {
        if (!id) return t('所有 Harness');
        return this._usageRequestSourceMeta(id)?.label || String(id);
      };
      const modelLabel = item => item.name || item.model_id || '';
      const rows = visible.map(binding => {
        const recent = this._isLibraryRequestBindingRecent(binding);
        const bindingKey = escapeHtml(this._libraryRequestBindingKey(binding));
        const scope = escapeHtml(harnessLabel(binding.harness));
        const name = escapeHtml(binding.request_model_name || '');
        const target = escapeHtml(modelLabel(binding));
        const indexedTarget = this._getLibraryModelInfoLookup?.()?.get(String(binding.model_id || ''))?.model;
        const targetModel = (indexedTarget || binding.model_id || binding.series_icon_url || binding.icon_url) ? {
          ...(indexedTarget || {}),
          id: binding.model_id || indexedTarget?.id || '',
          model_id: binding.model_id || indexedTarget?.model_id || '',
          name: binding.name || indexedTarget?.name || '',
          series: binding.series || indexedTarget?.series || '',
          alias: binding.alias || indexedTarget?.alias || '',
          upstream_model_id: binding.upstream_model_id || indexedTarget?.upstream_model_id || '',
          provider_name: binding.provider_name || indexedTarget?.provider_name || '',
          provider_base_url: binding.provider_base_url || indexedTarget?.provider_base_url || '',
          series_icon_url: binding.series_icon_url || indexedTarget?.series_icon_url || '',
          icon_url: binding.icon_url || indexedTarget?.icon_url || ''
        } : null;
        const targetIcon = this._renderLibraryRequestModelIcon(targetModel);
        const title = escapeHtml(binding.last_used_at ? `${harnessLabel(binding.harness)} → ${binding.request_model_name} → ${modelLabel(binding)} · ${t('最近命中')} ${CRTime.formatTime(binding.last_used_at)}` : `${harnessLabel(binding.harness)} → ${binding.request_model_name} → ${modelLabel(binding)}`);
        return `<div class="ml-request-model-row${recent ? ' is-recent' : ''}" data-request-model-row="${bindingKey}" data-request-model-recent="${recent}" title="${title}">
          ${this._renderLibraryRequestBindingStatus(binding)}
          <span class="ml-request-model-arrow"><span data-fluent-icon="branch-16-regular" data-fluent-size="14" aria-hidden="true"></span><span>${scope}</span><span data-fluent-icon="arrow-right-16-regular" data-fluent-size="14" aria-hidden="true"></span><span data-fluent-icon="code-20-regular" data-fluent-size="14" aria-hidden="true"></span><span>${name}</span><span data-fluent-icon="arrow-right-16-regular" data-fluent-size="14" aria-hidden="true"></span>${targetIcon}<span>${target}</span></span>
        </div>`;
      }).join('');
      const toggle = orderedBindings.length > 5
        ? `<button type="button" class="blora-button ml-request-model-toggle" data-variant="ghost" data-size="sm" data-request-model-toggle aria-expanded="${expanded}" onclick="app.toggleLibraryRequestModelMappings()">${escapeHtml(expanded ? t('收起') : t('展开其余 {count} 条（共 {total} 条）', { count: hiddenCount || orderedBindings.length - 5, total: orderedBindings.length }))}</button>`
        : '';
      return `${rows}${toggle}`;
    },

    toggleLibraryRequestModelMappings() {
      this._libraryRequestMappingsExpanded = !this._libraryRequestMappingsExpanded;
      this._updateLibraryBindingBar();
    },

    _getLibraryRouteParameterSummary(key, modelId) {
      const settings = key?.route_parameter_settings?.[String(modelId)] || {};
      const entries = [
        ['effort', t('推理强度')],
        ['fast', t('加速模式')],
      ];
      return entries.flatMap(([field, label]) => {
        const setting = settings[field];
        if (!setting || setting.mode === 'inherit') return [];
        const value = setting.mode === 'passthrough'
          ? t('透传')
          : setting.value === 'high' ? t('高')
            : setting.value === 'medium' ? t('中')
              : setting.value === 'low' ? t('低')
                : setting.value === 'fast' ? t('快速')
                  : setting.value === 'standard' ? t('标准') : setting.value;
        return value ? [`${label}：${value}`] : [];
      }).join(' · ');
    },

    async _loadLibraryRouteParameterSummary(key, modelId) {
      if (!key || !modelId) return;
      const keyId = String(key.id);
      const targetModelId = String(modelId);
      const url = `/api/user/api-keys/${key.id}/route-parameters`;
      if (key.route_parameter_settings?.[targetModelId]) return;
      const cacheKey = `${keyId}::${targetModelId}`;
      this._libraryRouteParameterFailedAt ||= {};
      this._libraryRouteParameterInFlight ||= new Set();
      const failedAt = this._libraryRouteParameterFailedAt[cacheKey] || 0;
      if (failedAt && Date.now() - failedAt < 60 * 1000) return;
      if (this._libraryRouteParameterInFlight.has(cacheKey)) return;
      this._libraryRouteParameterInFlight.add(cacheKey);
      try {
        const response = await fetch(url, { credentials: 'same-origin' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || t('加载失败'));
        if (String(this._getSelectedLibraryKey()?.id) !== keyId
          || String(this._getSelectedLibraryKey()?.current_model_id || '') !== targetModelId) return;
        const model = (data.models || []).find(item => String(item.id) === targetModelId);
        key.route_parameter_settings ||= {};
        key.route_parameter_settings[targetModelId] = model?.settings || {};
        delete this._libraryRouteParameterFailedAt[cacheKey];
        this._updateLibraryBindingBar();
      } catch (error) {
        this._libraryRouteParameterFailedAt[cacheKey] = Date.now();
        console.warn(t('[模型库] 加载路由参数摘要失败:'), error);
      } finally {
        this._libraryRouteParameterInFlight.delete(cacheKey);
      }
    },

    async openLibraryRouteParametersDialog() {
      const key = this._getSelectedLibraryKey();
      if (!key) return;
      const url = `/api/user/api-keys/${key.id}/route-parameters`;
      try {
        const response = await fetch(url, { credentials: 'same-origin' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || t('加载失败'));
        if (String(this._getSelectedLibraryKey()?.id) !== String(key.id)) return;
        const models = data.models;
        if (!models.length) {
          this.showToast(t('请先为当前 API Key 绑定模型'), 'info');
          return;
        }
        const fields = [
          { id: 'effort', label: t('推理强度'), icon: 'brain-20-regular' },
          { id: 'fast', label: t('加速模式'), icon: 'flash-20-regular' },
        ];
        const modeLabels = [t('沿用现有行为'), t('透传'), t('指定值')];
        const modeIcons = ['arrow-reset-20-regular', 'arrow-sync-20-regular', 'options-20-regular'];
        const valueLabel = value => value === 'standard' ? t('标准')
          : value === 'fast' ? t('快速')
            : value === 'low' ? t('低')
              : value === 'medium' ? t('中')
                : value === 'high' ? t('高') : t(value);
        const modelOptions = models.map(model => {
          const icon = window.ModelIcon?.modelIconOptionAttr(model, escapeHtml)
            || (safeHttpUrl(model.series_icon_url) ? ` data-icon="${escapeHtml(safeHttpUrl(model.series_icon_url))}"` : '');
          const label = model.provider_name ? `${model.name || model.id} · ${model.provider_name}` : model.name || model.id;
          return `<blora-option value="${escapeHtml(String(model.id))}"${icon}>${escapeHtml(label)}</blora-option>`;
        }).join('');
        const dialog = Dialog.showModal({
          title: escapeHtml(`${t('路由参数')} · ${key.name || 'API Key'}`),
          width: 'min(560px, 96vw)',
          content: `<div class="ml-route-parameters-form">
            <label class="ml-route-model-label"><span data-fluent-icon="box-20-regular" data-fluent-size="20" aria-hidden="true"></span>${escapeHtml(t('模型'))}<blora-select class="blora-input" data-route-model>${modelOptions}</blora-select></label>
            ${fields.map(({ id, label, icon }) => `<section class="ml-route-parameter-card" data-route-card="${id}">
              <header class="ml-route-parameter-heading"><span data-fluent-icon="${icon}" data-fluent-size="20" aria-hidden="true"></span><span>${escapeHtml(label)}</span><strong data-route-current="${id}"></strong></header>
              <input class="blora-slider__input ml-route-mode-slider" type="range" min="0" max="2" step="1" value="0" data-route-mode="${id}" aria-label="${escapeHtml(label)} · ${escapeHtml(t('模式'))}">
              <div class="ml-route-mode-labels">${modeLabels.map((text, index) => `<span data-route-mode-label="${id}" data-mode-index="${index}"><span data-fluent-icon="${modeIcons[index]}" data-fluent-size="16" aria-hidden="true"></span>${escapeHtml(text)}</span>`).join('')}</div>
              <div class="ml-route-value-row" data-route-value-row="${id}" hidden>
                <div class="ml-route-value-heading"><span data-fluent-icon="settings-20-regular" data-fluent-size="18" aria-hidden="true"></span><span>${escapeHtml(t('指定值'))}</span><strong data-route-value-label="${id}"></strong></div>
                <input class="blora-slider__input ml-route-value-slider" type="range" min="0" max="0" step="1" value="0" data-route-value="${id}" aria-label="${escapeHtml(label)} · ${escapeHtml(t('指定值'))}">
                <div class="ml-route-value-labels" data-route-value-labels="${id}"></div>
              </div>
            </section>`).join('')}
            <p class="ml-request-binding-error" role="alert" hidden></p>
          </div>`,
          footer: `<button type="button" class="blora-button" data-variant="outline" data-route-close>${escapeHtml(t('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" data-route-save>${escapeHtml(t('保存'))}</button>`,
        });
        const root = dialog.element;
        const modelSelect = root.querySelector('[data-route-model]');
        const save = root.querySelector('[data-route-save]');
        const close = root.querySelector('[data-route-close]');
        const error = root.querySelector('[role="alert"]');
        const modes = ['inherit', 'passthrough', 'fixed'];
        const editors = fields.map(({ id: field }) => ({
          field,
          mode: root.querySelector(`[data-route-mode="${field}"]`),
          current: root.querySelector(`[data-route-current="${field}"]`),
          modeLabels: [...root.querySelectorAll(`[data-route-mode-label="${field}"]`)],
          value: root.querySelector(`[data-route-value="${field}"]`),
          valueRow: root.querySelector(`[data-route-value-row="${field}"]`),
          valueLabel: root.querySelector(`[data-route-value-label="${field}"]`),
          valueLabels: root.querySelector(`[data-route-value-labels="${field}"]`),
        }));
        const fillSlider = slider => {
          const max = Math.max(Number(slider.max), 1);
          slider.style.setProperty('--blora-slider-fill', `${Number(slider.value) / max * 100}%`);
        };
        const selectedModel = () => models.find(model => String(model.id) === String(modelSelect.value));
        const showError = message => {
          error.textContent = message;
          error.hidden = !message;
        };
        const updateValue = editor => {
          const modeIndex = Number(editor.mode.value);
          const mode = modes[modeIndex] || 'inherit';
          editor.current.textContent = modeLabels[modeIndex] || modeLabels[0];
          editor.current.setAttribute('data-mode', mode);
          const hasValues = editor.valueLabels.children.length > 0;
          editor.modeLabels.forEach((label, index) => {
            label.classList.toggle('is-active', index === modeIndex);
            label.classList.toggle('is-disabled', index === 2 && !hasValues);
          });
          editor.valueRow.hidden = mode !== 'fixed';
          fillSlider(editor.mode);
          if (mode === 'fixed') {
            const values = [...editor.valueLabels.querySelectorAll('[data-value-index]')];
            const valueIndex = Number(editor.value.value);
            const active = values[valueIndex];
            editor.valueLabel.textContent = active?.textContent || '';
            values.forEach((label, index) => label.classList.toggle('is-active', index === valueIndex));
            fillSlider(editor.value);
          }
        };
        const renderModel = () => {
          const model = selectedModel();
          for (const editor of editors) {
            const values = model.options[editor.field];
            const setting = model.settings[editor.field];
            const canKeepFixed = setting?.mode === 'fixed' && values.includes(setting.value);
            const mode = setting?.mode === 'fixed' && !canKeepFixed ? 'inherit' : setting?.mode || 'inherit';
            editor.mode.max = '2';
            editor.mode.value = String(modes.indexOf(mode));
            if (!values.length && setting?.mode === 'fixed') editor.mode.value = '0';
            editor.value.max = String(Math.max(values.length - 1, 0));
            editor.value.disabled = values.length < 2;
            setHTML(editor.valueLabels, values.map((value, index) => `<span data-value-index="${index}">${escapeHtml(valueLabel(value))}</span>`).join(''));
            editor.valueLabels.style.setProperty('--route-value-count', String(Math.max(values.length, 1)));
            editor.value.value = String(Math.max(values.indexOf(canKeepFixed ? setting.value : values[0]), 0));
            updateValue(editor);
          }
          showError('');
        };
        modelSelect.addEventListener('change', renderModel);
        for (const editor of editors) {
          editor.mode.addEventListener('input', () => updateValue(editor));
          editor.value.addEventListener('input', () => updateValue(editor));
        }
        close.addEventListener('click', () => dialog.close());
        save.addEventListener('click', async () => {
          const model = selectedModel();
          const settings = Object.fromEntries(editors.map(({ field, mode, value }) => {
            const selectedMode = modes[Number(mode.value)] || 'inherit';
            const selectedModel = model.options[field];
            const selectedValue = selectedModel[Number(value.value)];
            return [field, selectedMode === 'fixed'
              ? { mode: 'fixed', value: selectedValue }
              : { mode: selectedMode }];
          }));
          save.disabled = true;
          modelSelect.toggleAttribute('disabled', true);
          showError('');
          try {
            const result = await fetch(url, {
              method: 'PUT', credentials: 'same-origin',
              headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ modelId: model.id, settings }),
            });
            const saved = await result.json();
            if (!result.ok) throw new Error(saved.error || t('保存失败'));
            key.route_parameter_settings ||= {};
            key.route_parameter_settings[String(model.id)] = saved.settings || {};
            dialog.close();
            this._updateLibraryBindingBar();
            this.showToast(t('路由参数已保存'), 'success');
          } catch (err) {
            showError(err.message || t('保存失败'));
          } finally {
            save.disabled = false;
            modelSelect.toggleAttribute('disabled', false);
          }
        });
        modelSelect.value = String(models[0]?.id || '');
        renderModel();
      } catch (error) {
        this.showToast(error.message || t('加载失败'), 'error');
      }
    },

    _renderLibraryKeySelector() {
      const container = document.getElementById('modelLibraryKeySelector');
      // 优先取绑定卡内的切换控件宿主（侧栏已不再放 #libraryKeyChips）
      const querySelector = typeof document.querySelector === 'function' ? document.querySelector.bind(document) : null;
      const chipsContainer = (querySelector ? querySelector('#modelLibraryBindingSummary #libraryKeyChips') : null)
        || document.getElementById('libraryKeyChips');
      // page2-step2b：侧栏「切换 Key」列废弃，控件并入绑定卡 Key 值
      if (container) container.style.display = 'none';
      if (!chipsContainer) return;

      if (this._libraryKeys.length === 0) {
        // Key 被全部关闭等场景下要清掉旧芯片，避免残留已不可用的 Key
        this._libraryKeysExpanded = false;
        setHTML(chipsContainer, '');
        chipsContainer._crLibraryKeySelectorHtml = '';
        chipsContainer._crLibraryKeySelectorSignature = '';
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
      const buildHtml = (withState) => `<div class="ml-key-choices" role="group" aria-label="${escapeHtml(t('切换 Key'))}">
        ${groupEntries.map(([groupName, groupKeys], index) => `<div class="ml-key-choice-group"><span class="ml-key-choice-group-title">${escapeHtml(groupName)}</span>${groupKeys.map(key => {
          const keyName = key.name || 'API Key';
          const modelName = key.current_model_name || key.current_model_id || t('未绑定');
          const accessedAt = key.last_used_at ? new Date(key.last_used_at).getTime() : 0;
          const isRecentlyActive = accessedAt > 0 && Date.now() - accessedAt <= 5 * 60 * 1000;
          const selected = withState && String(key.id) === selectedId;
          const modelIconModel = this._getLibraryModelIconModel(key, key.current_model_id || '');
          return `<button type="button" class="ml-key-choice${selected ? ' is-selected' : ''}" data-key-id="${escapeHtml(String(key.id))}" aria-pressed="${selected}" title="${escapeHtml(`${keyName} → ${modelName}`)}" onclick="app.selectLibraryKey('${escapeHtml(String(key.id))}', event)">${isRecentlyActive ? `<span class="ml-key-choice-activity" role="img" aria-label="${t('最近 5 分钟内有请求')}"></span>` : ''}<span class="ml-key-choice-name">${escapeHtml(keyName)}</span><span class="ml-key-choice-model${!key.current_model_id && !key.current_model_name ? ' is-unbound' : ''}">${this._renderLibrarySeriesIcon(modelIconModel, 'ml-binding-inline-icon')}${escapeHtml(String(modelName))}</span></button>`;
        }).join('')}${index === groupEntries.length - 1 ? expandButton : ''}</div>`).join('')}
      </div>`;
      const signature = buildHtml(false);
      const html = buildHtml(true);
      if (chipsContainer._crLibraryKeySelectorSignature !== signature) {
        setHTML(chipsContainer, html);
        chipsContainer._crLibraryKeySelectorHtml = html;
        chipsContainer._crLibraryKeySelectorSignature = signature;
      } else {
        this._patchLibraryKeyChipsState(chipsContainer, keys, selectedId);
      }
      if (!this._librarySkipKeySelectorStickyRender) this._renderLibraryStickyKeyBtn();
    },

    _patchLibraryKeyChipsState(chipsContainer, keys, selectedId) {
      const keyMap = new Map(keys.map(key => [String(key.id), key]));
      const chips = chipsContainer.querySelectorAll('.ml-key-choice[data-key-id]');
      chips.forEach(button => {
        const keyId = String(button.dataset.keyId || '');
        const key = keyMap.get(keyId);
        if (!key) return;
        const selected = keyId === selectedId;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', String(selected));
        const keyName = key.name || 'API Key';
        const modelName = key.current_model_name || key.current_model_id || t('未绑定');
        const title = `${keyName} → ${modelName}`;
        if (button.title !== title) button.title = title;
        const modelEl = button.querySelector('.ml-key-choice-model');
        if (modelEl) {
          const modelText = String(modelName);
          const modelIconModel = this._getLibraryModelIconModel(key, key.current_model_id || '');
          const nextHtml = `${this._renderLibrarySeriesIcon(modelIconModel, 'ml-binding-inline-icon')}${escapeHtml(modelText)}`;
          if (modelEl._crModelChipHtml !== nextHtml) {
            setHTML(modelEl, nextHtml);
            modelEl._crModelChipHtml = nextHtml;
          }
          modelEl.classList.toggle('is-unbound', !key.current_model_id && !key.current_model_name);
        }
      });
    },

    _syncLibraryKeyChipsSelection(keyId) {
      const root = document.querySelector('#modelLibraryBindingSummary #libraryKeyChips') || document.getElementById('libraryKeyChips');
      if (!root) return;
      const selectedId = String(keyId ?? '');
      root.querySelectorAll('.ml-key-choice.is-selected').forEach(button => {
        if (String(button.dataset.keyId || '') === selectedId) return;
        button.classList.remove('is-selected');
        button.setAttribute('aria-pressed', 'false');
      });
      const target = root.querySelector(`.ml-key-choice[data-key-id="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(selectedId) : selectedId.replace(/["\\]/g, '\\$&')}"]`);
      if (!target) return;
      target.classList.add('is-selected');
      target.setAttribute('aria-pressed', 'true');
    },

    toggleLibraryKeysExpand() {
      this._libraryKeysExpanded = !this._libraryKeysExpanded;
      this._renderLibraryKeySelector();
    },

    openMobileLibraryKeyPicker() {
      const keys = [...(this._libraryKeys || [])].sort((a, b) => {
        const aTime = a.last_used_at ? new Date(a.last_used_at).getTime() : 0;
        const bTime = b.last_used_at ? new Date(b.last_used_at).getTime() : 0;
        return bTime - aTime;
      });
      if (!keys.length || typeof Dialog === 'undefined') return;
      const selectedId = String(this._librarySelectedKeyId ?? keys[0]?.id ?? '');
      const buildListHtml = (query = '') => {
        const q = query.trim().toLowerCase();
        const filtered = q
          ? keys.filter(k => {
              const name = (k.name || 'API Key').toLowerCase();
              const model = (k.current_model_name || k.current_model_id || '').toLowerCase();
              const group = (k.is_co_key ? t('Co-Key') : (k.key_group || '')).toLowerCase();
              return name.includes(q) || model.includes(q) || group.includes(q);
            })
          : keys;
        if (!filtered.length) {
          return `<div class="m-key-picker__empty">${escapeHtml(t('没有匹配的 API Key'))}</div>`;
        }
        const groups = new Map();
        for (const key of filtered) {
          const groupName = key.is_co_key ? t('Co-Key') : (String(key.key_group || '').trim() || t('未分组'));
          if (!groups.has(groupName)) groups.set(groupName, []);
          groups.get(groupName).push(key);
        }
        return [...groups.entries()].map(([groupName, groupKeys]) => `
          <div class="m-key-picker__group">
            <div class="m-key-picker__group-title">${escapeHtml(groupName)}</div>
            <div class="m-key-picker__card">
              ${groupKeys.map(key => {
                const isSelected = String(key.id) === selectedId;
                const keyName = key.name || 'API Key';
                const modelName = key.current_model_name || key.current_model_id || '';
                const accessedAt = key.last_used_at ? new Date(key.last_used_at).getTime() : 0;
                const isActive = accessedAt > 0 && Date.now() - accessedAt <= 5 * 60 * 1000;
                return `<button type="button" class="m-key-picker__row${isSelected ? ' is-selected' : ''}" data-pick-key-id="${escapeHtml(String(key.id))}">
                  <span class="m-key-picker__main">
                    <span class="m-key-picker__name-row">
                      ${isActive ? '<span class="ml-key-choice-activity" aria-hidden="true"></span>' : ''}
                      <span class="m-key-picker__name">${escapeHtml(keyName)}</span>
                    </span>
                    <span class="m-key-picker__model${modelName ? '' : ' is-unbound'}">${this._renderLibrarySeriesIcon(this._getLibraryModelIconModel(key, key.current_model_id || ''), 'ml-binding-inline-icon')}${escapeHtml(modelName || t('未绑定'))}</span>
                  </span>
                  ${isSelected ? '<span class="m-key-picker__check" aria-hidden="true">✓</span>' : ''}
                </button>`;
              }).join('')}
            </div>
          </div>
        `).join('');
      };

      const searchHtml = keys.length > 5
        ? `<div class="m-key-picker__search-wrap"><input type="search" class="blora-input m-key-picker__search" placeholder="${escapeHtml(t('搜索 API Key 或模型...'))}" aria-label="${escapeHtml(t('搜索 API Key'))}"></div>`
        : '';
      const dialog = Dialog.showModal({
        title: `${escapeHtml(t('选择 API Key'))} (${keys.length})`,
        width: 'min(480px, 96vw)',
        content: `<div class="m-key-picker">${searchHtml}<div class="m-key-picker__list">${buildListHtml()}</div></div>`
      });
      const root = dialog.element;
      const listEl = root.querySelector('.m-key-picker__list');
      const searchEl = root.querySelector('.m-key-picker__search');
      if (searchEl && listEl) {
        searchEl.addEventListener('input', () => setHTML(listEl, buildListHtml(searchEl.value)));
      }
      listEl?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-pick-key-id]');
        if (!btn) return;
        this.selectLibraryKey(btn.dataset.pickKeyId, null, { forceSelect: true });
        dialog.close();
      });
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
      this._libraryKeysSelectionGeneration = id;
      this._libraryBindTarget = 'default';
      this.closeLibraryStickyKeyMenu();
      this._syncLibraryKeyChipsSelection(id);

      // 同步高亮：用该 Key 默认绑定的模型作为「当前模型」展示
      const key = this._getSelectedLibraryKey();
      this._applyLibraryKeyCurrentModel(key);
      const renderSelection = () => {
        this._refreshExpandedProviderLists('selection');
        this._syncLibraryKeyChipsSelection(id);
        this._librarySkipKeySelectorStickyRender = true;
        try {
          this._updateLibraryBindingBar();
        } finally {
          this._librarySkipKeySelectorStickyRender = false;
        }
        window.CrewRouterStatsBento?.renderUserModelLibraryPills(this);
      };
      renderSelection();
      if (key?.current_model_id && this._libraryRequestModelRefreshTimer && this.currentPage === 'modelLibrary') {
        const pending = this._refreshSelectedLibraryKeyFromServer?.(id, renderSelection).catch(() => {});
        if (pending) this._librarySelectedKeyRefreshPromise = pending;
      }
    },

    async _refreshSelectedLibraryKeyFromServer(keyId, renderSelection) {
      try {
        const res = await fetch('/api/user/api-keys', { credentials: 'same-origin' });
        if (!res.ok) return;
        const allKeys = await res.json();
        if (!Array.isArray(allKeys) || String(this._librarySelectedKeyId) !== String(keyId)) return;
        const aiKeys = allKeys.filter(key => this._isLibraryAiKey(key));
        const keys = aiKeys.filter(key => key.enabled !== false);
        const liveKey = keys.find(key => String(key.id) === String(keyId));
        if (!liveKey) return;
        if (this._libraryKeysSelectionGeneration !== undefined
          && String(this._libraryKeysSelectionGeneration) !== String(keyId)) return;
        const currentKey = this._getSelectedLibraryKey();
        if (!this._syncLibraryKeyFromServer(currentKey, liveKey)) return;
        this._applyLibraryKeyCurrentModel(liveKey);
        renderSelection();
      } catch (_) { /* 保留已选 Key 的本地状态 */ }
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
        ['models', t('模型队列')], ['route-parameters', t('路由参数')], ['options', t('密钥选项')],
        ...(key.is_owner !== false ? [['permissions', t('权限管理')], ['group', t('设置分组')]] : []),
        ['usage', t('用量详情')], ['manage', t('管理此 Key')]
      ].map(([action, label]) => `<button type="button" class="library-key-bubble-item" role="menuitem" onclick="app.onLibraryKeyBubbleManage('${action}')"><span class="library-key-bubble-item-main">${escapeHtml(t(label))}</span></button>`).join('');
      const bindTarget = this._libraryBindTarget || 'default';
      const hasBinding = bindTarget === 'default'
        ? !!(key.current_model_id || key.current_model_name)
        : !!this._getKeyHarnessBinding(key, bindTarget);
      const switchKeyItem = (this._libraryKeys || []).length > 1
        ? `<button type="button" class="library-key-bubble-item m-only-bubble-item" role="menuitem"
                onclick="app.closeLibraryKeyBubble();app.openMobileLibraryKeyPicker()">
          <span class="library-key-bubble-item-main">${escapeHtml(t('切换 API Key'))}</span>
          <span class="library-key-bubble-item-meta">${(this._libraryKeys || []).length}</span>
        </button>
        <div class="expand-dropdown-divider m-only-bubble-item"></div>`
        : '';
      setHTML(menu, submenu ? `
        <button type="button" class="library-key-bubble-item" role="menuitem" onclick="app.toggleLibraryKeyHarnessSubmenu(false)">
          <span class="library-key-bubble-item-main">← ${escapeHtml(t('返回 Key 菜单'))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <div class="library-key-bubble-section-label">${escapeHtml(t('按 Harness 工具绑定'))}</div>
        ${harnessItems}
      ` : `
        ${switchKeyItem}
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleLocate()">
          <span class="library-key-bubble-item-main">${t('跳转到绑定模型')}</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(defaultModel)}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item ${this._libraryBindTarget === 'default' ? 'active' : ''}" role="menuitem"
                onclick="app.onLibraryKeyBubbleDefault()">
          <span class="library-key-bubble-item-main">${t('默认绑定')}</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(defaultModel)}</span>
        </button>
        <div class="library-key-bubble-section-label">${t('按请求名映射')}</div>
        <button type="button" class="library-key-bubble-item" role="menuitem"
                onclick="app.onLibraryKeyBubbleRequestModelBindings()">
          <span class="library-key-bubble-item-main">${escapeHtml(t('配置请求模型名'))}</span>
          <span class="library-key-bubble-item-meta">${escapeHtml(t('{count} 条规则', { count: requestMappingCount }))}</span>
        </button>
        <div class="expand-dropdown-divider"></div>
        <button type="button" class="library-key-bubble-item" role="menuitem" aria-haspopup="menu" aria-expanded="false"
                onclick="app.toggleLibraryKeyHarnessSubmenu(true)">
          <span class="library-key-bubble-item-main">${escapeHtml(t('按 Harness 工具绑定'))}</span>
          <span data-fluent-icon="chevron-right-16-regular" data-fluent-size="16" aria-hidden="true"></span>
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
          <span class="library-key-bubble-item-main">${t('导出客户端配置')}</span>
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
      if (action === 'route-parameters') return this.openLibraryRouteParametersDialog();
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
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
