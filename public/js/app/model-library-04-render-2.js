// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
async _expandLibraryProvidersInitial(container) {
      if (!container) return;
      const providerEls = Array.from(container.querySelectorAll('.model-library-provider:not(.collapsed)'));
      await Promise.all(providerEls.map(async (providerEl) => {
        const teamId = providerEl.getAttribute('data-team-id');
        const providerId = providerEl.getAttribute('data-provider-id');
        const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
        if (!team || !provider) return;
        if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
          await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        } else {
          this._renderProviderModelsInto(providerEl, provider, team);
        }
      }));
    },

    // 渲染单个模型库条目（供 renderModelLibrary 与按需加载复用）
    // Key 选择器沿用原 Blora 样式；控制台模型库走下面的原生版本

    _renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isKeyPicker = options.mode === 'keyPicker';
      let queueIndex = -1;
      let inQueue = false;
      if (isKeyPicker && this._keyModelPicker) {
        const assigned = this._keyModelPicker.assignedModelIds;
        if (assigned && typeof assigned.has === 'function') {
          inQueue = assigned.has(String(modelId));
        }
        if (Array.isArray(this._keyModelPicker.queue)) {
          queueIndex = this._keyModelPicker.queue.findIndex(m => String(m?.id) === String(modelId));
          if (queueIndex >= 0) inQueue = true;
        }
      }
      const isCurrent = (currentModel && String(currentModel.id) === String(modelId)) || inQueue;
      const modelMult = window.ModelMultiplier.format(
        window.ModelMultiplier.expected(model.expected_multiplier, model.model_multiplier));
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = options.onClick || `app.selectModel('${this._jsString(modelId)}')`;
      const providerTagHtml = options.showProvider === false
        ? ''
        : renderProviderNameTag(model.provider_name || model.provider, { tag: true });
      const subtitleHtml = options.subtitle || '';

      const testOk = model.test_ok;
      const testLatency = model.test_latency_ms;
      const testTps = model.test_tokens_per_second;
      const testTestedAt = model.test_tested_at;

      const testTpsText = this._formatTestTps(testTps);

      let testBadgeHtml = '';
      if (testOk === true) {
        const tpsText = testTpsText ? ` · ${testTpsText} t/s` : '';
        testBadgeHtml = `<span class="blora-badge model-test-badge pass" data-variant="success" data-tested-at="${escapeHtml(testTestedAt || '')}">${testLatency}ms${tpsText}</span>`;
      } else if (testOk === false) {
        testBadgeHtml = `<span class="blora-badge model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(testTestedAt || '')}">${t('失败')}</span>`;
      }

      const modelMoreItems = isKeyPicker ? [] : [
        { label: t('模型归因'), icon: 'test', onClick: `app.openModelTrace('${this._jsString(modelId)}')` },
        {
          label: t('测试'),
          icon: 'test',
          onClick: `app.testModel('${this._jsString(modelId)}')`
        },
        {
          label: isStarred ? t('取消星标') : t('星标此模型'),
          icon: isStarred ? 'star' : 'star-off',
          onClick: `app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})`
        },
        {
          label: isModelHidden ? t('取消隐藏') : t('隐藏此模型'),
          icon: isModelHidden ? 'eye' : 'eye-off',
          onClick: `app.hideLibraryModel('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isModelHidden ? 'false' : 'true'})`
        },
        ...(isOwner ? [
          { type: 'divider' },
          {
            label: t('编辑'),
            onClick: `app.showEditModelModal('${this._jsString(modelId)}')`
          },
          {
            label: t('发布'),
            onClick: `app.publishModel('${this._jsString(modelId)}')`
          },
          {
            label: t('删除'),
            className: 'danger',
            onClick: `app.deleteUserModel('${this._jsString(modelId)}')`
          }
        ] : [])
      ];

      return `
      <div class="model-library-item ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-variant="hover" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            ${isKeyPicker ? '' : `<button type="button" class="blora-button model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})">${this._libIcon(isStarred ? 'star.fill' : 'star', 14)}</button>`}
            ${safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="this.remove()">` : ''}
            <span>${escapeHtml(model.name)}</span>
            <div class="model-item-badges">
              ${testBadgeHtml}
              ${providerTagHtml}
              ${subtitleHtml}
              ${model.series ? `<span class="blora-badge" data-variant="neutral">${escapeHtml(model.series)}</span>` : ''}
              ${isOwner ? '<span class="blora-badge" data-variant="info">' + t('我的') + '</span>' : ''}
              ${isModelHidden ? '<span class="blora-badge" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
            </div>
          </div>
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          <div class="model-library-item-price">
            <span class="model-price-item">
              <span class="model-price-label">${t('预期倍率')}</span>
              ${this._renderModelMultiplierTip(model, modelMult)}
            </span>
          </div>
          ${isKeyPicker ? '' : `<div class="trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>`}
          ${this._renderModelUptimeSlot(modelId, model.name)}
        </div>
        <div class="model-library-item-actions">
          ${isKeyPicker ? '' : this._renderLibraryMoveControls('model', team.team_id, providerId)}
          ${isProviderDisabled
            ? '<button type="button" class="blora-button model-action-disabled" data-variant="secondary" data-size="sm" disabled>' + t('供应商已禁用') + '</button>'
            : isKeyPicker
              ? (queueIndex >= 0
                ? `<span class="blora-tag model-action-bound" data-variant="primary" title="${t('再次点击可移出队列')}">${t('队列 #')}${queueIndex + 1}</span>`
                : '<button type="button" class="blora-button model-action-primary" data-variant="secondary" data-size="sm">' + t('加入队列') + '</button>')
            : `
              ${isOwner
                ? ''
                : isCurrent
                  ? '<button type="button" class="blora-button model-action-bound" data-variant="secondary" data-size="sm" disabled>' + t('已绑定') + '</button>'
                  : '<button type="button" class="blora-button model-action-primary" data-variant="primary" data-size="sm">' + t('绑定') + '</button>'}
            `}
          ${isKeyPicker ? '' : this._renderLibraryMoreMenu(modelMoreItems)}
        </div>
      </div>
      `;
    },

    _renderModelLibraryItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (options.mode === 'keyPicker') return this._renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options);
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isCurrent = currentModel && String(currentModel.id) === String(modelId);
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = options.onClick || `app.selectModel('${this._jsString(modelId)}')`;
      const providerTagHtml = options.showProvider === false
        ? ''
        : this._mlClass(renderProviderNameTag(model.provider_name || model.provider, { tag: true }));
      const subtitleHtml = options.subtitle || '';
      const series = model.series && model.series !== (model.provider_name || model.provider) ? model.series : '';
      const testBadgeHtml = model.test_ok === false
        ? `<span class="blora-tag ml-model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(model.test_tested_at || '')}">${escapeHtml(t('测试失败'))}</span>` : '';
      const metric = (label, value, unit) => `<div><dt>${escapeHtml(t(label))}</dt><dd>${value == null ? '—' : `${escapeHtml(value)}<span class="ml-card-metric-unit"> ${unit}</span>`}</dd></div>`;
      const hasTestMetric = value => model.test_ok === true && value != null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
      const hasLatency = hasTestMetric(model.test_latency_ms);
      const latency = hasLatency ? Number(model.test_latency_ms) : null;
      const tps = hasTestMetric(model.test_tokens_per_second) ? this._formatTestTps(model.test_tokens_per_second) : null;
      const testHint = this._formatTestTooltip(model.test_tested_at) || (model.test_ok == null ? t('未测试') : '');
      // 计费：文本输入/输出共用 倍率；缓存命中的输入按 倍率×cache_multiplier（每模型配置，默认 0.1）计费。
      // Legacy price columns are not billable rates. 预期倍率仅用于展示。
      const multiplier = window.ModelMultiplier.number(model.model_multiplier);
      const cacheMultiplier = model.cache_multiplier == null || model.cache_multiplier === ''
        ? 0.1
        : window.ModelMultiplier.number(model.cache_multiplier);
      const price = new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumSignificantDigits: 8 });
      const priceItem = (label, value) => `<div><dt>${escapeHtml(t(label))}</dt><dd>${escapeHtml(price.format(value))}</dd></div>`;

      const modelMoreItems = [
        ...(isProviderDisabled ? [] : [isCurrent ? { label: t('已绑定'), disabled: true } : { label: t('绑定到当前 Key'), onClick }]),
        { label: t('模型归因'), icon: 'test', onClick: `app.openModelTrace('${this._jsString(modelId)}')` },
        {
          label: t('测试'),
          icon: 'test',
          onClick: `app.testModel('${this._jsString(modelId)}')`
        },
        {
          label: isStarred ? t('取消星标') : t('星标此模型'),
          icon: isStarred ? 'star' : 'star-off',
          onClick: `app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})`
        },
        {
          label: isModelHidden ? t('取消隐藏') : t('隐藏此模型'),
          icon: isModelHidden ? 'eye' : 'eye-off',
          onClick: `app.hideLibraryModel('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isModelHidden ? 'false' : 'true'})`
        },
        ...(isOwner ? [
          { type: 'divider' },
          {
            label: t('编辑'),
            onClick: `app.showEditModelModal('${this._jsString(modelId)}')`
          },
          {
            label: t('发布'),
            onClick: `app.publishModel('${this._jsString(modelId)}')`
          },
          {
            label: t('删除'),
            className: 'danger',
            onClick: `app.deleteUserModel('${this._jsString(modelId)}')`
          }
        ] : [])
      ];

      return `
      <div class="model-library-item ml-model-detail-card ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" data-variant="hover" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            <button type="button" class="blora-button ml-model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})">${isStarred ? '<span data-fluent-icon="star-16-filled" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="star-16-regular" data-fluent-size="16" aria-hidden="true"></span>'}</button>
            ${safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="this.remove()">` : ''}
            <span class="ml-model-name">${escapeHtml(model.name || model.id || '')}</span>
          </div>
          ${testBadgeHtml || providerTagHtml || subtitleHtml || series || isOwner || isModelHidden || isProviderDisabled ? `<div class="ml-model-item-badges">
            ${testBadgeHtml}
            ${providerTagHtml ? `<span class="blora-tag" data-variant="neutral">${providerTagHtml}</span>` : ''}
            ${subtitleHtml ? `<span class="blora-tag" data-variant="neutral">${subtitleHtml}</span>` : ''}
            ${series ? `<span class="blora-tag" data-variant="neutral">${escapeHtml(series)}</span>` : ''}
            ${isOwner ? '<span class="blora-tag" data-variant="neutral">' + t('我的') + '</span>' : ''}
            ${isModelHidden ? '<span class="blora-tag" data-variant="warning">' + t('已隐藏') + '</span>' : ''}
            ${isProviderDisabled ? '<span class="blora-tag" data-variant="warning">' + t('供应商已禁用') + '</span>' : ''}
          </div>` : ''}
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          <div class="ml-card-pricing">
            <div class="ml-card-price-caption">
              <span>${escapeHtml(t('积分 / 百万 Token'))}</span>
              ${this._renderModelMultiplierTip(model, window.ModelMultiplier.format(
                window.ModelMultiplier.expected(model.expected_multiplier, model.model_multiplier)))}
            </div>
            <dl>${priceItem('输入', multiplier)}${priceItem('输出', multiplier)}${priceItem('缓存读取', multiplier * cacheMultiplier)}</dl>
          </div>
          <div class="ml-trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>
        </div>
        <div class="ml-card-footer">
          <div class="ml-card-health">
            ${this._renderLibraryUptime(modelId, model.name, this._uptimeCache?.[modelId], { compact: true, card: true })}
            <dl class="ml-card-test-metrics" title="${escapeHtml(testHint)}">
              ${metric('延迟', latency == null ? null : latency < 1000 ? latency : Number((latency / 1000).toFixed(2)), latency >= 1000 ? 's' : 'ms')}
              ${metric('吞吐', tps, 't/s')}
            </dl>
          </div>
          <div class="model-library-item-actions">
            ${this._renderLibraryMoveControls('model', teamId, providerId)}
            ${this._renderLibraryMoreMenu(modelMoreItems)}
          </div>
        </div>
      </div>
      `;
    },

    // 预期倍率 + 玻璃悬停气泡：卡面只露一个数，悬停展开计费明细。
    _renderModelMultiplierTip(model, valueText) {
      const text = valueText != null
        ? valueText
        : window.ModelMultiplier.format(
          window.ModelMultiplier.expected(model.expected_multiplier, model.model_multiplier));
      const cacheMultiplier = model.cache_multiplier == null || model.cache_multiplier === ''
        ? 0.1
        : window.ModelMultiplier.number(model.cache_multiplier);
      const row = (label, value) => `<span class="ml-mult-tip-row"><span>${escapeHtml(t(label))}</span><b>${escapeHtml(value)}</b></span>`;
      const rows = [
        row('预期倍率', text),
        row('计费倍率', window.ModelMultiplier.format(model.model_multiplier)),
        row('缓存命中倍率', window.ModelMultiplier.format(cacheMultiplier))
      ];
      const hitRate = model.cache_hit_rate;
      if (hitRate != null && hitRate !== '' && Number.isFinite(Number(hitRate))) {
        rows.push(row('缓存命中率（30天）', `${Math.round(Number(hitRate) * 1000) / 10}%`));
      }
      rows.push(row('参考价（每百万 Token）', this._formatReferencePrices(model)));
      return `<span class="blora-tooltip ml-mult-wrap" tabindex="-1">
        <span class="ml-mult-value">${escapeHtml(text)}</span>
        <span class="blora-tooltip__bubble ml-mult-tip" role="tooltip">${rows.join('')}</span>
      </span>`;
    },

    _formatReferencePrices(model) {
      const perMillion = value => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : null;
      };
      const input = perMillion(model.reference_input_price_per_1k_tokens);
      const output = perMillion(model.reference_output_price_per_1k_tokens);
      const cached = perMillion(model.reference_cached_output_price_per_1k_tokens);
      if (input == null && output == null && cached == null) return '—';
      const formatter = new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumSignificantDigits: 4 });
      const parts = [];
      if (input != null) parts.push(`${t('输入')} ${formatter.format(input)}`);
      if (output != null) parts.push(`${t('输出')} ${formatter.format(output)}`);
      if (cached != null) parts.push(`${t('缓存')} ${formatter.format(cached)}`);
      return parts.join(' · ');
    },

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
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
