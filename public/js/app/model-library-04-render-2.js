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
              ${this._renderModelMultiplierTip(model)}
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
      const modelName = escapeHtml(model.name || model.id || '');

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
            <span class="ml-model-name" title="${modelName}">${modelName}</span>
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
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          ${this._renderModelBenchmarkRankings(model)}
          <div class="ml-trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>
          ${this._renderLibraryUptime(modelId, model.name, this._uptimeCache?.[modelId], { compact: true, card: true })}
        </div>
        <div class="ml-card-footer">
          <dl class="ml-card-test-metrics" title="${escapeHtml(testHint)}">
            ${metric('延迟', latency == null ? null : latency < 1000 ? latency : Number((latency / 1000).toFixed(2)), latency >= 1000 ? 's' : 'ms')}
            ${metric('吞吐', tps, 't/s')}
          </dl>
          <div class="model-library-item-actions">
            ${this._renderLibraryMoveControls('model', teamId, providerId)}
            ${this._renderLibraryMoreMenu(modelMoreItems)}
          </div>
        </div>
      </div>
      `;
    },

    _renderModelBenchmarkRankings(model) {
      const rankings = window.BenchmarkRankings
        ? window.BenchmarkRankings.normalize(model.benchmark_rankings)
        : [];
      if (!rankings.length) return '';
      const bestByBoard = new Map();
      for (const item of rankings) {
        const boardKey = `${item.source}::${item.category}`;
        const current = bestByBoard.get(boardKey);
        const itemRank = item.rank == null ? Number.POSITIVE_INFINITY : Number(item.rank);
        const currentRank = current?.rank == null ? Number.POSITIVE_INFINITY : Number(current.rank);
        if (!current || itemRank < currentRank) bestByBoard.set(boardKey, item);
      }
      const rows = [...bestByBoard.values()].map(item => {
        const icon = item.source_icon_url
          ? `<img class="ml-benchmark-icon" src="${escapeHtml(item.source_icon_url)}" alt="" loading="lazy" onerror="this.hidden=true">`
          : '';
        const score = item.score == null ? '—' : new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumFractionDigits: 2 }).format(item.score);
        const rank = item.rank == null ? '—' : `#${Number(item.rank).toLocaleString(document.documentElement.lang || undefined)}`;
        const details = [
          ['来源', item.source_label],
          ['榜单', item.category],
          ['分数', `${t(item.score_label)} ${score}`],
          ['排名', rank],
          ['模型配置', item.config || '—'],
          ['更新时间', item.updated_at || '—']
        ].map(([label, value]) => `<span class="ml-benchmark-tip-row"><span>${escapeHtml(t(label))}</span><b>${escapeHtml(value)}</b></span>`).join('');
        const sourceLink = item.url
          ? `<a class="ml-benchmark-source-link" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escapeHtml(t('查看榜单'))}</a>`
          : '';
        return `<div class="ml-benchmark-item" data-benchmark-source="${escapeHtml(item.source)}" data-benchmark-category="${escapeHtml(item.category)}">
          <span class="ml-benchmark-head">${icon}<span class="ml-benchmark-source">${escapeHtml(item.source_label)}</span></span>
          <span class="ml-benchmark-line"><span>${escapeHtml(item.category)}</span><span class="ml-benchmark-score">${escapeHtml(t(item.score_label))} ${escapeHtml(score)}</span></span>
          <span class="ml-benchmark-rank-wrap blora-tooltip" tabindex="0">
            <span class="ml-benchmark-rank">${escapeHtml(t('排名'))} ${escapeHtml(rank)}</span>
            <span class="blora-tooltip__bubble ml-benchmark-tip" role="tooltip">
              <span class="ml-benchmark-tip-title">${escapeHtml(item.source_label)} · ${escapeHtml(item.category)}</span>
              ${details}
              ${sourceLink}
            </span>
          </span>
        </div>`;
      }).join('');
      return `<div class="ml-model-benchmarks" aria-label="${escapeHtml(t('模型榜单'))}">${rows}</div>`;
    },

    // 预期倍率 + 玻璃悬停气泡：卡面只露一个数，悬停展开计费明细。
    _renderModelMultiplierTip(model, { showPrices = false } = {}) {
      const text = window.ModelMultiplier.format(
        window.ModelMultiplier.expected(model.expected_multiplier, model.model_multiplier));
      const cacheMultiplier = model.cache_multiplier == null || model.cache_multiplier === ''
        ? 1
        : window.ModelMultiplier.number(model.cache_multiplier);
      const row = (label, value) => `<span class="ml-mult-tip-row"><span>${escapeHtml(t(label))}</span><b>${escapeHtml(value)}</b></span>`;
      const rows = [
        row('预期倍率', text),
        row('计费倍率', window.ModelMultiplier.format(model.model_multiplier)),
        row('缓存命中倍率', window.ModelMultiplier.format(cacheMultiplier))
      ];
      if (model.billing_rate_zero_preserved) {
        rows.push(row('自动倍率状态', '当前为零倍率，不扣积分，定时更新会保留零倍率'));
      }
      const hitRate = model.cache_hit_rate;
      if (hitRate != null && hitRate !== '' && Number.isFinite(Number(hitRate))) {
        rows.push(row('缓存命中率（30天）', `${Math.round(Number(hitRate) * 1000) / 10}%`));
      }
      rows.push(row('参考价（每百万 Token）', this._formatReferencePrices(model)));
      if (model.billing_rate_source) {
        const details = model.billing_rate_details || {};
        rows.push(row('自动倍率价格来源', model.billing_rate_source));
        if (details.quote_currency && details.exchange_rate != null) {
          rows.push(row('来源币种 / 人民币汇率', details.quote_currency + ' / ' + Number(details.exchange_rate).toFixed(6)));
        }
        if (details.input_price_cny_per_million != null) rows.push(row('输入价（元/百万 Token）', Number(details.input_price_cny_per_million).toFixed(6)));
        if (details.output_price_cny_per_million != null) rows.push(row('输出价（元/百万 Token）', Number(details.output_price_cny_per_million).toFixed(6)));
        if (details.cached_input_price_cny_per_million != null) rows.push(row('缓存价（元/百万 Token）', Number(details.cached_input_price_cny_per_million).toFixed(6)));
        if (details.image_input_price_cny_per_million != null) {
          rows.push(row('图片价（元/百万 Token）', Number(details.image_input_price_cny_per_million).toFixed(6) + (details.image_price_fallback ? '（按输入价）' : '')));
        }
        rows.push(row('图片与缓存重叠', '按缓存价格计费，避免同一 Token 重复计算'));
        if (details.quote_fetched_at) rows.push(row('价格抓取时间', new Date(details.quote_fetched_at).toLocaleString()));
        if (model.billing_rate_target != null) rows.push(row('目标倍率', window.ModelMultiplier.format(model.billing_rate_target)));
        if (details.applied_cache_multiplier != null) {
          rows.push(row('缓存倍率', window.ModelMultiplier.format(details.current_cache_multiplier ?? cacheMultiplier)
            + ' → ' + window.ModelMultiplier.format(details.applied_cache_multiplier)));
        }
        if (model.billing_rate_updated_at) {
          const date = new Date(model.billing_rate_updated_at);
          rows.push(row('上次自动调整', Number.isNaN(date.getTime()) ? String(model.billing_rate_updated_at) : date.toLocaleString()));
        }
        if (details.window_days) rows.push(row('拟合窗口', String(details.window_days) + ' 天'));
        if (details.upstream_cost_cny != null) rows.push(row('估算上游成本', Number(details.upstream_cost_cny).toFixed(6) + ' 元'));
        if (details.estimate === 'usage' && details.usage?.weighted_tokens) rows.push(row('窗口加权 Token', Number(details.usage.weighted_tokens).toLocaleString()));
        if (details.estimate === '50_50_initial') rows.push(row('计算方式', '新模型 50% 输入 / 50% 输出初始估算'));
      }
      const availableQuotes = model.billing_rate_details?.quotes;
      const quoteError = model.billing_rate_details?.quote_error;
      if (quoteError) rows.push(row('图片 Token 未返回', '自动倍率只按上游实际返回的图片 Token 计费，本次未提供'));
      if (Array.isArray(availableQuotes) && availableQuotes.length) {
        for (const quote of availableQuotes) {
          const label = quote.source_label || quote.source;
          const sourceStatus = quote.source_status && quote.source_status !== 'ok'
            ? ' · 当前来源状态 ' + quote.source_status + '，仅供排障，不参与倍率拟合' + (quote.source_error ? '：' + quote.source_error : '')
            : '';
          const prices = [
            '输入 ' + quote.currency + ' ' + quote.input_price,
            '输出 ' + quote.currency + ' ' + quote.output_price,
            quote.cached_input_price == null ? '' : '缓存 ' + quote.currency + ' ' + quote.cached_input_price,
            quote.image_input_price == null ? '' : '图片 ' + quote.currency + ' ' + quote.image_input_price,
          ].filter(Boolean).join(' / ');
          const converted = quote.exchange_rate == null ? '' : ' · 折合 ¥'
            + [quote.input_price, quote.output_price, quote.cached_input_price, quote.image_input_price]
              .map(value => value == null ? null : new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumSignificantDigits: 6 }).format(Number(value) * Number(quote.exchange_rate)))
              .filter(value => value != null).join(' / ')
            + '（同顺序对应输入/输出/缓存/图片，每百万 Token）'
            + (quote.exchange_rate_fetched_at ? ' · 汇率时间 ' + new Date(quote.exchange_rate_fetched_at).toLocaleString() : '');
          const fetched = quote.fetched_at ? new Date(quote.fetched_at).toLocaleString() : '时间未知';
          rows.push(row('来源报价 · ' + label, prices + '（' + (quote.unit || '单位未知') + '）' + converted + ' · ' + fetched + sourceStatus));
        }
      }
      if (showPrices) {
        const rate = window.ModelMultiplier.number(model.model_multiplier);
        const inputImageRatio = model.automatic_billing_rates_enabled === true
          ? 1
          : (Number(model.image_ratio) > 0 ? Number(model.image_ratio) : 1);
        const price = new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumSignificantDigits: 8 });
        rows.push(`<span class="ml-card-pricing">${escapeHtml(t('积分 / 百万 Token'))}</span>`,
          row('普通输入', price.format(rate)), row('输出', price.format(rate)),
          row('缓存读取', price.format(rate * cacheMultiplier)),
          row('图片输入', price.format(rate * inputImageRatio)));
      }
      return `<span class="blora-tooltip ml-mult-wrap" ${showPrices ? 'data-placement="bottom" onclick="event.stopPropagation()"' : 'tabindex="-1"'}>
        ${showPrices ? `<button type="button" class="ml-mult-value">${escapeHtml(text)}</button>` : `<span class="ml-mult-value">${escapeHtml(text)}</span>`}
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
