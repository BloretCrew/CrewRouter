// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
async _expandLibraryProvidersInitial(container) {
      if (!container) return;
      const providerEls = Array.from(container.querySelectorAll('.model-library-provider:not(.collapsed)'));
      // Preserve document order so bulk expansion requests begin at the top of the page.
      for (const providerEl of providerEls) {
        const teamId = providerEl.getAttribute('data-team-id');
        const providerId = providerEl.getAttribute('data-provider-id');
        const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
        if (!team || !provider) return;
        if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
          await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        } else {
          this._renderProviderModelsInto(providerEl, provider, team);
        }
      }
      await this.refreshModelTestResults?.();
    },

    // 渲染单个模型库条目（供 renderModelLibrary 与按需加载复用）
    // Key 选择器沿用原 Blora 样式；控制台模型库走下面的原生版本

    _renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isKeyPicker = options.mode === 'keyPicker';
      const isAutoBindKeyPicker = isKeyPicker && this._keyModelPicker?.autoBind === true;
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
      const testTestedAt = model.test_tested_at;
      let testBadgeHtml = '';
      if (testOk === true) {
        testBadgeHtml = `<span class="blora-badge model-test-badge pass" data-variant="success" data-tested-at="${escapeHtml(testTestedAt || '')}">${escapeHtml(t('测试通过'))}</span>`;
      } else if (testOk === false) {
        testBadgeHtml = `<span class="blora-badge model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(testTestedAt || '')}">${t('失败')}</span>`;
      }

      return `
      <div class="model-library-item ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-variant="hover" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            ${isKeyPicker ? '' : `<button type="button" class="blora-button model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})">${this._libIcon(isStarred ? 'star.fill' : 'star', 14)}</button>`}
            ${window.ModelIcon?.modelIconHtml(model, { className: 'ml-model-series-icon', escape: escapeHtml }) || (safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">` : '')}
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
          ${this._renderModelBenchmarkRankings(model)}
          <div class="model-library-item-price">
            <span class="model-price-item">
              <span class="model-price-label">${t('计费倍率')}</span>
              ${this._renderModelMultiplierTip(model)}
            </span>
          </div>
          ${isKeyPicker ? '' : `<div class="trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>`}
          ${this._renderModelUptimeSlot(modelId, model.name)}
        </div>
        <div class="model-library-item-actions">
          ${this._renderLibraryMoveControls('model', team.team_id, providerId)}
          ${isProviderDisabled
            ? '<button type="button" class="blora-button model-action-disabled" data-variant="secondary" data-size="sm" disabled>' + t('供应商已禁用') + '</button>'
            : isKeyPicker
              ? (isAutoBindKeyPicker
                ? (queueIndex === 0
                  ? `<span class="blora-tag model-action-bound" data-variant="primary">${t('当前绑定')}</span>`
                  : `<button type="button" class="blora-button model-action-primary" data-variant="${queueIndex > 0 ? 'secondary' : 'primary'}" data-size="sm">${t('绑定')}</button>`)
                : (queueIndex >= 0
                  ? `<span class="blora-tag model-action-bound" data-variant="primary" title="${t('再次点击可移出队列')}">${t('队列 #')}${queueIndex + 1}</span>`
                  : '<button type="button" class="blora-button model-action-primary" data-variant="secondary" data-size="sm">' + t('加入队列') + '</button>'))
            : `
              ${isOwner
                ? ''
                : isCurrent
                  ? '<button type="button" class="blora-button model-action-bound" data-variant="secondary" data-size="sm" disabled>' + t('已绑定') + '</button>'
                  : '<button type="button" class="blora-button model-action-primary" data-variant="primary" data-size="sm">' + t('绑定') + '</button>'}
            `}
        </div>
      </div>
      `;
    },

    _libraryModelMoreItems(model, team, isProviderDisabled, isCurrent) {
      const modelId = model.model_id || model.id;
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = `app.selectModel('${this._jsString(modelId)}')`;
      return [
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
    },

    _mlCardSig(model, team, currentModel, isProviderDisabled, options = {}) {
      if (!model) return '';
      const modelId = model.model_id || model.id;
      const bm = model.benchmark_rankings;
      const bmSig = Array.isArray(bm) && bm.length ? JSON.stringify(bm) : '';
      const details = model.billing_rate_details;
      return [
        modelId, team?.team_id || model.team_id || '', model.provider_id || model.provider || '',
        model.is_hidden ? 1 : 0, model.is_starred ? 1 : 0,
        currentModel && String(currentModel.id) === String(modelId) ? 1 : 0,
        isProviderDisabled ? 1 : 0,
        model.created_by ?? '', this.user?.id ?? '', team?.is_personal ? 1 : 0,
        model.name || '', model.display_name || '', model.is_auto_merge ? 1 : 0, model.auto_system?.members?.length || 0, model.alias || '', model.series || '', model.description || '',
        model.icon_url || '', model.series_icon_url || '', model.upstream_model_id || '', model.provider_base_url || '',
        model.provider_name || '', model.provider || '',
        model.test_ok === true ? 1 : model.test_ok === false ? 0 : '', model.test_latency_ms ?? '', model.test_tokens_per_second ?? '', model.test_tested_at || '',
        model.performance ? JSON.stringify([
          model.performance.state, model.performance.computed_at, model.performance.ttft_ms?.p50, model.performance.ttft_ms?.n,
          model.performance.total_ms?.p50, model.performance.total_ms?.n, model.performance.output_tps?.p50, model.performance.output_tps?.n,
        ]) : '',
        model.expected_multiplier ?? '', model.model_multiplier ?? '', model.cache_multiplier ?? '', model.image_ratio ?? '',
        model.provider_multiplier_factor ?? '', model.provider_multiplier_rule ? JSON.stringify(model.provider_multiplier_rule) : '',
        model.automatic_billing_rates_enabled ? 1 : 0, model.billing_rate_source || '', model.billing_rate_updated_at || '',
        model.billing_rate_zero_preserved ? 1 : 0, model.cache_hit_rate ?? '',
        model.reference_input_price_per_1k_tokens ?? '', model.reference_output_price_per_1k_tokens ?? '', model.reference_cached_output_price_per_1k_tokens ?? '',
        details?.estimate || '',
        bmSig,
        options.showProvider === false ? 0 : 1, options.subtitle || '', options.onClick || '',
        options.mode || '', options.queueIndex ?? '',
        this.libraryReorderMode ? 1 : 0,
        document.documentElement?.lang || ''
      ].join('|');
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
      const isAutoMerge = model.is_auto_merge === true || (model.is_auto_system && String(model.auto_variant || '').startsWith('merge-'));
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
      const metric = (label, value, unit, style = '') => `<div${style ? ` style="${style}"` : ''}><dt>${escapeHtml(t(label))}</dt><dd>${value == null ? '—' : `${escapeHtml(value)}<span class="ml-card-metric-unit"> ${escapeHtml(unit)}</span>`}</dd></div>`;
      const hasTestMetric = value => model.test_ok === true && value != null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
      const hasLatency = model.performance ? false : hasTestMetric(model.test_latency_ms);
      const latency = hasLatency ? Number(model.test_latency_ms) : null;
      const tps = !model.performance && hasTestMetric(model.test_tokens_per_second) ? this._formatTestTps(model.test_tokens_per_second) : null;
      const testHint = model.performance
        ? `${model.performance.window_start || ''} → ${model.performance.window_end || ''}${model.performance.computed_at ? ` · ${model.performance.computed_at}` : ''}`
        : (this._formatTestTooltip(model.test_tested_at) || (model.test_ok == null ? t('未测试') : ''));
      const perf = model.performance && typeof model.performance === 'object' ? model.performance : null;
      let metricsHtml = '';
      let performanceHint = testHint;
      if (perf) {
        const ok = perf.state === 'ok';
        const baseN = Number(perf.ttft_ms?.n) || 0;
        const tpsN = Number(perf.output_tps?.n) || 0;
        const minSamples = Number(perf.min_samples) || 5;
        const duration = ms => {
          if (!ok || ms == null || !Number.isFinite(Number(ms))) return null;
          const value = Number(ms);
          return value < 1000
            ? { value: String(Math.round(value)), unit: 'ms' }
            : { value: (value / 1000).toFixed(2), unit: 's' };
        };
        const ttft = duration(perf.ttft_ms?.p50);
        const total = duration(perf.total_ms?.p50);
        const speed = ok && perf.output_tps?.p50 != null && Number.isFinite(Number(perf.output_tps.p50))
          ? Number(perf.output_tps.p50).toFixed(1) : null;
        const sampleReason = perf.state === 'insufficient'
          ? `样本不足（${baseN}/${minSamples}）`
          : (perf.state === 'no_data'
            ? '无数据'
            : (tpsN < minSamples
              ? `真实流式 · n=${baseN}（吞吐样本不足 ${tpsN}/${minSamples}）`
              : `真实流式 · n=${baseN}（吞吐 n=${tpsN}）`));
        performanceHint = `${testHint} · ${sampleReason}`;
        metricsHtml = `<dl class="ml-card-test-metrics" data-performance-state="${escapeHtml(perf.state || 'no_data')}" title="${escapeHtml(performanceHint)}" style="display:flex;flex:1 1 auto;flex-wrap:nowrap;align-items:flex-start;gap:8px;min-width:0;margin:0">
            ${metric('首 token', ttft?.value ?? null, ttft?.unit || 'ms', 'flex:1 1 0;min-width:0')}
            ${metric('总耗时', total?.value ?? null, total?.unit || 's', 'flex:1 1 0;min-width:0')}
            ${metric('持续吞吐', speed, 't/s', 'flex:1 1 0;min-width:0')}
          </dl>`;
      } else {
        metricsHtml = `<dl class="ml-card-test-metrics" title="${escapeHtml(testHint)}">
            ${metric('延迟', latency == null ? null : latency < 1000 ? latency : Number((latency / 1000).toFixed(2)), latency >= 1000 ? 's' : 'ms')}
            ${metric('吞吐', tps, 't/s')}
          </dl>`;
      }
      const matchedModelInfo = window.BenchmarkRankings?.matchedModel?.(model) || null;
      const modelName = escapeHtml(matchedModelInfo?.name || (isAutoMerge ? (model.display_name || String(model.name || model.id || '').replace(/^合并·\s*/, '')) : (model.name || model.id || '')));
      const modelInfoTipHtml = matchedModelInfo
        ? window.BenchmarkRankings.renderModelInfo(model, { t, locale: document.documentElement?.lang || undefined })
        : (isAutoMerge ? this._renderAutoMergeInfoTip(model) : '');
      const modelNameHtml = modelInfoTipHtml
        ? `<span class="ml-model-name-wrap is-matched blora-tooltip ml-benchmark-rank-wrap" tabindex="0" style="display:flex;flex:1 1 auto;align-items:flex-start;min-width:0">
            <span class="ml-model-name" title="${modelName}">${modelName}</span>
            <span class="blora-tooltip__bubble ml-benchmark-tip ml-model-info-tip" role="tooltip">${modelInfoTipHtml}</span>
          </span>`
        : `<span class="ml-model-name" title="${modelName}">${modelName}</span>`;

      return `
      <div class="model-library-item ml-model-detail-card ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" data-variant="hover" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            <button type="button" class="blora-button ml-model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})">${isStarred ? '<span data-fluent-icon="star-16-filled" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="star-16-regular" data-fluent-size="16" aria-hidden="true"></span>'}</button>
            ${window.ModelIcon?.modelIconHtml(model, { className: 'ml-model-series-icon', escape: escapeHtml }) || (safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">` : '')}
            ${modelNameHtml}
            ${this._renderModelMultiplierTip(model, { showPrices: true })}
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
          ${model.description && !isAutoMerge ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          ${this._renderModelBenchmarkRankings(model)}
          <div class="ml-trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>
          ${this._renderLibraryUptime(modelId, isAutoMerge ? (model.display_name || model.name) : model.name, this._uptimeCache?.[modelId], { compact: true, card: true })}
        </div>
        <div class="ml-card-footer ${perf ? 'ml-card-footer--performance' : ''}"${perf ? ' style="flex-wrap:nowrap;align-items:flex-end;gap:8px"' : ''}>
          ${metricsHtml}
          <div class="model-library-item-actions"${perf ? ' style="flex:0 0 auto"' : ''}>
            ${this._renderLibraryMoveControls('model', teamId, providerId)}
            ${this._renderLibraryMoreMenuTrigger({ kind: 'model' })}
          </div>
        </div>
      </div>
      `;
    },

    _renderModelBenchmarkRankings(model) {
      return window.BenchmarkRankings?.render
        ? window.BenchmarkRankings.render(model, { t, locale: document.documentElement.lang || undefined })
        : '';
    },

    // 合并模型未匹配榜单时仍提供模型详情气泡，使卡名虚线下划线与悬停交互保持一致
    _renderAutoMergeInfoTip(model) {
      const members = Array.isArray(model?.auto_system?.members) ? model.auto_system.members : [];
      const providerNames = [...new Set(members.map(m => m?.provider_name).filter(Boolean).map(String))];
      const providerText = providerNames.length
        ? providerNames.slice(0, 3).join(' / ') + (providerNames.length > 3 ? ` 等 ${providerNames.length} 家` : '')
        : '';
      const rows = [];
      if (model?.name) rows.push(['模型调用名', model.name]);
      if (model?.series) rows.push(['系列', model.series]);
      if (providerText) rows.push(['供应商', providerText]);
      if (model?.description) rows.push(['描述', model.description]);
      const title = model?.display_name || String(model?.name || '').replace(/^合并·\s*/, '') || model?.name || '';
      return `<span class="ml-benchmark-tip-title ml-model-info-title">${escapeHtml(title)}</span>`
        + `<span class="ml-benchmark-tip-row ml-model-info-subtitle"><span>${escapeHtml(t('模型详细信息'))}</span></span>`
        + rows.map(([label, value]) => `<span class="ml-benchmark-tip-row ml-model-info-row"><span>${escapeHtml(t(label))}</span><b>${escapeHtml(value)}</b></span>`).join('');
    },

    // 预期倍率 + 玻璃悬停气泡：卡面只露一个数，气泡 DOM 在首次悬停/聚焦时才挂载。
    _mlNumberFormatter(maximumSignificantDigits) {
      const locale = document.documentElement?.lang || '';
      if (!this._mlNumberFormatters) this._mlNumberFormatters = new Map();
      const key = `${locale}:${maximumSignificantDigits}`;
      let fmt = this._mlNumberFormatters.get(key);
      if (!fmt) {
        fmt = new Intl.NumberFormat(locale || undefined, { maximumSignificantDigits });
        this._mlNumberFormatters.set(key, fmt);
      }
      return fmt;
    },

    _renderMultiplierBubbleHtml(model, text, baseText, rate, cacheMultiplier, showPrices) {
      const row = (label, value) => `<span class="ml-mult-tip-row"><span>${escapeHtml(t(label))}</span><b>${escapeHtml(value)}</b></span>`;
      const rows = [];
      const promo = window.ModelMultiplier.promotion?.(model);
      if (promo) rate = window.ModelMultiplier.number(model.expected_multiplier ?? model.model_multiplier);
      if (promo) {
        rows.push(row('当前计费倍率', text));
        rows.push(row('原模型倍率', baseText));
        rows.push(row('临时倍率系数', promo.factorText));
        const promoNote = [promo.windowText, promo.note].filter(Boolean).join(' · ');
        if (promoNote) rows.push(`<span class="ml-mult-tip-note">${escapeHtml(promoNote)}</span>`);
      } else {
        if (text !== baseText) rows.push(row('预期倍率', text));
        rows.push(row('计费倍率', baseText));
      }
      if (cacheMultiplier !== 1) rows.push(row('缓存命中倍率', window.ModelMultiplier.format(cacheMultiplier)));
      if (model.billing_rate_zero_preserved) {
        rows.push(row('计费说明', '零倍率（不扣积分），自动更新会保留'));
      }
      const hitRate = model.cache_hit_rate;
      if (hitRate != null && hitRate !== '' && Number.isFinite(Number(hitRate)) && Number(hitRate) > 0) {
        rows.push(row('缓存命中率（30天）', `${Math.round(Number(hitRate) * 1000) / 10}%`));
      }
      const reference = this._formatReferencePrices(model);
      if (reference !== '—') rows.push(row('参考价（每百万 Token）', reference));
      if (showPrices) {
        const inputImageRatio = model.automatic_billing_rates_enabled === true
          ? 1
          : (Number(model.image_ratio) > 0 ? Number(model.image_ratio) : 1);
        const price = this._mlNumberFormatter(8);
        rows.push(`<span class="ml-card-pricing">${escapeHtml(t('积分 / 百万 Token'))}</span>`,
          row('普通输入', price.format(rate)), row('输出', price.format(rate)),
          row('缓存读取', price.format(rate * cacheMultiplier)));
        if (inputImageRatio !== 1) rows.push(row('图片输入', price.format(rate * inputImageRatio)));
      }
      const details = model.billing_rate_details || {};
      const notes = [];
      if (model.billing_rate_source) {
        const source = String(model.billing_rate_source);
        const sourceLabel = ({ openrouter: 'OpenRouter', models_dev: 'models.dev' })[source]
          || (source.startsWith('p:') ? '供应商价格目录' : source);
        notes.push(t('自动倍率来源') + ' ' + sourceLabel);
        if (model.billing_rate_updated_at) {
          const date = new Date(model.billing_rate_updated_at);
          if (!Number.isNaN(date.getTime())) notes.push(t('上次调整') + ' ' + date.toLocaleString());
        }
      }
      if (details.estimate === 'peer_usage_initial') notes.push(t('新模型参考同型号其他模型的用量拟合倍率估算初始值'));
      else if (details.estimate === 'cache_mix_initial' || details.estimate === '50_50_initial') notes.push(t('新模型按含缓存的默认输入输出配比估算初始倍率'));
      else if (details.estimate === 'free_quote_initial') notes.push(t('报价免费，初始倍率设为 0'));
      if (notes.length) rows.push(`<span class="ml-mult-tip-note">${escapeHtml(notes.join(' · '))}</span>`);
      return `<span class="blora-tooltip__bubble ml-mult-tip" role="tooltip">${rows.join('')}</span>`;
    },

    _renderModelMultiplierTip(model, { showPrices = false } = {}) {
      const rateValue = value => window.ModelMultiplier.number(value);
      const text = window.ModelMultiplier.format(
        window.ModelMultiplier.expected(model.expected_multiplier, model.model_multiplier));
      const rate = rateValue(model.model_multiplier);
      const baseText = window.ModelMultiplier.format(model.model_multiplier);
      const cacheMultiplier = model.cache_multiplier == null || model.cache_multiplier === ''
        ? 1
        : rateValue(model.cache_multiplier);
      if (!this._mlMultBubbles) {
        this._mlMultBubbles = new Map();
        this._mlMultBubbleSeq = 0;
      }
      if (this._mlMultBubbles.size >= 4000) {
        this._mlMultBubbles.clear();
      }
      const bubbleKey = String(++this._mlMultBubbleSeq);
      this._mlMultBubbles.set(bubbleKey, this._renderMultiplierBubbleHtml(model, text, baseText, rate, cacheMultiplier, showPrices));
      this._scheduleIdleMultiplierBubbles?.();
      return `<span class="blora-tooltip ml-mult-wrap" data-ml-mult-bubble="${bubbleKey}" ${showPrices ? 'data-placement="bottom"' : 'tabindex="-1"'}>
        ${showPrices ? `<button type="button" class="ml-mult-value">${escapeHtml(text)}</button>` : `<span class="ml-mult-value">${escapeHtml(text)}</span>`}
      </span>`;
    },

    _mountLibraryMultiplierBubble(wrap) {
      if (!wrap) return false;
      if (wrap.querySelector?.('.ml-mult-tip')) {
        wrap.removeAttribute?.('data-ml-mult-bubble');
        return true;
      }
      const key = wrap.getAttribute('data-ml-mult-bubble');
      const html = key && this._mlMultBubbles?.get(key);
      if (!html) return false;
      wrap.insertAdjacentHTML('beforeend', html);
      wrap.removeAttribute('data-ml-mult-bubble');
      this._mlMultBubbles?.delete(key);
      return true;
    },

    // 卡片 HTML 首屏只内联轻量占位，气泡在浏览器空闲时分批补齐；未等空闲就悬停/聚焦时由事件路径立即挂载。
    _scheduleIdleMultiplierBubbles() {
      if (this._mlBubbleIdlePending) return;
      this._mlBubbleIdlePending = true;
      const runSlice = deadline => {
        this._mlBubbleIdleHandle = null;
        const nodes = document.querySelectorAll ? document.querySelectorAll('.ml-mult-wrap[data-ml-mult-bubble]') : [];
        let done = 0;
        for (let i = 0; i < nodes.length; i++) {
          const wrap = nodes[i];
          if (!wrap?.isConnected || !wrap.getAttribute?.('data-ml-mult-bubble')) continue;
          this._mountLibraryMultiplierBubble(wrap);
          done++;
          const outOfTime = deadline && typeof deadline.timeRemaining === 'function'
            ? (done >= 24 && deadline.timeRemaining() < 6)
            : done >= 24;
          if (outOfTime) break;
        }
        this._mlBubbleIdlePending = false;
        if (done > 0 && nodes.length > done) this._scheduleIdleMultiplierBubbles();
      };
      // rAF + setTimeout(0) 在首帧绘制之后执行，不像 requestIdleCallback 在持续繁忙页面会被推迟。
      const scheduleSlice = () => {
        const startSlice = () => {
          const t0 = performance.now();
          runSlice({ timeRemaining: () => Math.max(0, 12 - (performance.now() - t0)) });
        };
        this._mlBubbleIdleHandle = setTimeout(startSlice, 0);
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        this._mlBubbleIdleHandle = window.requestAnimationFrame(() => scheduleSlice());
      } else {
        scheduleSlice();
      }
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
      const formatter = this._mlNumberFormatter(4);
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
