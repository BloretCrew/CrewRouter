(() => {
  'use strict';

  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const safeHttpUrl = value => {
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
      return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
      const url = new URL(raw);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
    } catch (_) { return ''; }
  };
  const text = (key, vars) => window.AdminLibraryText ? window.AdminLibraryText(key, vars) : String(key).replace(/\{(\w+)\}/g, (match, name) => vars?.[name] ?? match);
  const html = (key, vars) => esc(text(key, vars));
  const bool = value => value === true || value === 'true' || value === 1;
  const button = (action, label, id = '') => `<button type="button" class="blora-button aml-button" data-variant="secondary" data-size="sm" data-action="${action}" data-id="${esc(id)}">${html(label)}</button>`;
  const icon = '<span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>';
  const multiplierLabel = value => (window.ModelMultiplier ? window.ModelMultiplier.label(value) : String(value ?? ''));

  function menu(items, label = '更多操作', options = {}) {
    const iconOnly = !!options.iconOnly;
    const cls = options.className ? ` ${options.className}` : '';
    const trigger = iconOnly
      ? `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="ghost" data-size="sm" data-icon-only aria-label="${html(label)}" title="${html(label)}"><span data-fluent-icon="more-horizontal-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`
      : `<button slot="trigger" type="button" class="blora-button ml-library-more-trigger" data-variant="${options.variant || 'secondary'}" data-size="sm" aria-label="${html(label)}" title="${html(label)}"><span>${html(label)}</span><span data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span><span class="ml-more-ellipsis" data-fluent-icon="more-horizontal-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`;
    return `<blora-dropdown class="library-more-menu ml-library-more-menu${cls}" align="end">${trigger}${items.map(([action, name, id = '']) => `<blora-dropdown-item value="admin-library:${esc(encodeURIComponent(JSON.stringify([action, id])))}">${html(name)}</blora-dropdown-item>`).join('')}</blora-dropdown>`;
  }

  function shell(markup, library) {
    const template = document.createElement('template');
    template.innerHTML = markup;
    const root = template.content;
    const header = root.querySelector('.aml-header');
    if (header) {
      const moreItems = [
        ['add-gateway', '添加网关系统'],
        ['add-model', '添加模型'],
        ['manage-models', '模型管理'],
        ...(library.canManageTeams() ? [['create-team', '创建 TEAM'], ['manage-teams', 'TEAM 管理']] : []),
        ['run-auto-multiplier', '手动激活一次自动倍率'],
        ['refresh', '刷新']
      ];
      header.innerHTML = `<div class="model-library-header-left"><h2 class="ml-visually-hidden">${html('模型库')}</h2><span class="model-library-header-hint">${html('管理供应商模型与系统启用状态。')}</span></div><div class="model-library-header-actions">${button('manage-providers', '供应商管理')}${button('add-provider', '添加供应商')}<div class="model-library-header-more">${menu(moreItems, '更多', { iconOnly: true, className: 'library-header-more' })}</div></div>`;
      const manage = header.querySelector('[data-action="manage-providers"]');
      if (manage) manage.insertAdjacentHTML('afterbegin', '<span aria-hidden="true" data-fluent-icon="box-20-regular" data-fluent-size="20"></span>');
      const add = header.querySelector('[data-action="add-provider"]');
      if (add) add.dataset.variant = 'primary';
    }

    const batchEntry = root.querySelector('.aml-batch-entry');
    if (batchEntry) batchEntry.innerHTML = menu([['select-page', '选择已加载模型'], ['enable-filtered', '启用当前筛选'], ['disable-filtered', '关闭当前筛选']], '批量范围');

    return template.innerHTML;
  }

  function providerTestSummary(models) {
    if (!Array.isArray(models) || !models.length) return null;
    let tested = 0, ok = 0, failed = 0, latSum = 0, latN = 0, tpsSum = 0, tpsN = 0;
    for (const m of models) {
      if (m.test_ok === true || m.test_ok === false) tested++;
      if (m.test_ok === true) {
        ok++;
        if (Number.isFinite(Number(m.test_latency_ms))) { latSum += Number(m.test_latency_ms); latN++; }
        if (Number.isFinite(Number(m.test_tokens_per_second))) { tpsSum += Number(m.test_tokens_per_second); tpsN++; }
      } else if (m.test_ok === false) failed++;
    }
    if (!tested) return { text: text('未测试'), variant: 'neutral', title: text('暂无测试记录') };
    const parts = [];
    if (failed) parts.push(`${ok} 个成功，${failed} 个失败`);
    else parts.push(failed || ok < tested ? `${ok} 个成功` : text('全部成功'));
    if (latN) parts.push(`平均${Math.round(latSum / latN)}ms`);
    if (tpsN) parts.push(`${(tpsSum / tpsN).toFixed(1)} t/s`);
    const summaryText = parts.join(' - ');
    return {
      text: summaryText,
      variant: failed ? 'warning' : 'success',
      title: text('共{total}个模型，已测试{tested}个，成功{ok}个，失败{failed}个', { total: models.length, tested, ok, failed })
    };
  }

  function providerSwitchChecked(library, item) {
    if (library.teamId) {
      const count = Number(item.model_count ?? item.models_count ?? item.total_models ?? item.total ?? 0);
      return count > 0 && Number(item.team_enabled_count || 0) >= count;
    }
    return (item.provider_enabled ?? item.enabled) !== false;
  }

  function provider(library, item) {
    const id = String(item.provider_id ?? item.id ?? item.provider ?? '');
    const expanded = library.expanded.has(id);
    const count = item.model_count ?? item.models_count ?? item.total_models ?? item.total ?? 0;
    const enabled = item.provider_enabled ?? item.enabled;
    const authorized = library.teamId ? item.team_enabled_count : item.system_enabled_count;
    const quota = item.quota_remaining ?? item.remaining_quota;
    const tags = Array.isArray(item.tags) ? item.tags : [];
    const locked = enabled === false;
    const gatewayId = item.gateway_id ? String(item.gateway_id) : '';
    const gatewayKey = item.gateway_provider_key ? String(item.gateway_provider_key) : '';
    const gatewayName = item.gateway_name ? String(item.gateway_name) : '';
    const syncAction = gatewayId ? 'sync-gateway' : 'sync-provider';
    const syncId = gatewayId || id;
    const name = item.provider_name ?? item.name ?? item.provider ?? text('未命名供应商');
    const providerTag = window.renderProviderNameTag
      ? window.renderProviderNameTag(name, { tag: false })
      : `<span class="model-provider-name">${esc(name)}</span>`;
    const providerMenu = menu([
      ['edit-provider', '编辑', id],
      [syncAction, gatewayId ? '由网关同步' : '同步模型', syncId],
      ['test-provider', '连通性', id],
      ['quota-provider', '额度 / 刷新', id],
      ['trace-provider', '模型归因', id],
      ...(library.teamId ? [['enable-provider', '全部授权', id], ['disable-provider', '全部取消授权', id]] : []),
      ['provider-manager', '完整管理', id]
    ]);
    const group = library.groups?.get ? library.groups.get(id) : null;
    const summary = providerTestSummary(group?.items);
    const switchChecked = providerSwitchChecked(library, item);
    const dimmed = !library.teamId && locked;
    const switchLabel = library.teamId ? text('TEAM 授权供应商 {name}', { name }) : text('全局启用供应商 {name}', { name });
    const switchTitle = library.teamId
      ? html('已授权 {authorized} / {count} 个模型', { authorized: authorized ?? 0, count }) + ' · ' + html('开关控制该 TEAM 授权') + (locked ? ' · ' + html('供应商全局已关闭') : '')
      : html('供应商全局启用（影响所有 TEAM）');
    return `<div class="model-library-provider aml-provider ${expanded ? '' : 'collapsed'} ${dimmed ? 'provider-disabled' : ''}" data-provider="${esc(id)}" data-provider-id="${esc(id)}"${gatewayId ? ` data-gateway-id="${esc(gatewayId)}"` : ''}${dimmed ? ' style="position:relative;"' : ''}>
      ${dimmed ? '<div class="provider-disabled-overlay"></div>' : ''}
      <div class="model-library-provider-header">
        <button type="button" class="model-library-provider-title aml-provider-toggle" data-action="expand" data-id="${esc(id)}" aria-expanded="${expanded}" aria-label="${esc(name)}">
          ${icon}
          ${providerTag}
          <span class="blora-tag ml-provider-test-summary" data-provider-test-summary="${esc(id)}" data-variant="${summary ? summary.variant : 'neutral'}" title="${esc(summary?.title || '')}"${summary ? '' : ' hidden'}>${esc(summary?.text || '')}</span>
          ${gatewayId ? `<span class="blora-tag aml-gateway-badge" data-variant="info" title="${esc(gatewayName ? text('来自网关 {name}', { name: gatewayName }) : text('来自网关'))}">${esc(text('来自网关'))}${gatewayKey ? ` · ${esc(gatewayKey === 'group' ? text('路由组') : gatewayKey)}` : ''}</span>` : ''}
          ${tags.slice(0, 4).map(tag => `<span class="blora-tag" data-variant="info">${esc(tag.name)}</span>`).join('')}${tags.length > 4 ? `<span class="aml-provider-tag-more">+${tags.length - 4}</span>` : ''}
          ${locked ? `<span class="blora-tag" data-variant="danger">${html(library.teamId ? '全局已关闭' : '已禁用')}</span>` : ''}
        </button>
        <div class="model-library-provider-actions">
          <blora-switch role="switch" class="aml-provider-switch" aria-label="${esc(switchLabel)}" title="${switchTitle}" aria-checked="${switchChecked}" ${switchChecked ? 'checked' : ''} data-action="toggle-provider" data-id="${esc(id)}" data-enabled="${!switchChecked}"></blora-switch>
          <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" data-action="test-provider" data-id="${esc(id)}" title="${html('检测连通性')}" aria-label="${html('检测连通性')}"><span data-fluent-icon="plug-connected-20-regular" data-fluent-size="20" aria-hidden="true"></span></button>
          ${providerMenu}
          <span class="provider-model-count ml-provider-model-count">${html('{count} 个模型', { count })}</span>
        </div>
      </div>
      <div class="ml-provider-quota-summary aml-provider-quota-summary" data-provider-quota-summary data-provider-id="${esc(id)}" hidden></div>
      <div class="aml-provider-content" ${expanded ? '' : 'hidden'}>
        <div class="model-library-list aml-model-grid"></div>
        <div class="aml-model-pages"></div>
      </div>
    </div>`;
  }

  function gateway(library, gw) {
    if (!gw || !gw.id) return '';
    const id = String(gw.id);
    const enabled = gw.enabled !== false;
    const locked = enabled === false;
    const providerCount = gw.provider_count ?? '';
    const modelCount = gw.model_count ?? '';
    const typeLabel = gw.type === 'magpie' ? 'Magpie' : (gw.type || 'gateway');
    const syncLabel = gw.last_sync_at ? text('上次同步：{time}', { time: String(gw.last_sync_at).slice(0, 16).replace('T', ' ') }) : text('尚未同步');
    return `<section class="blora-card aml-gateway ${locked ? 'gateway-disabled' : ''}" data-variant="hover" data-gateway-id="${esc(id)}">
      <div class="aml-gateway-header">
        <div class="aml-gateway-title">
          <span class="blora-badge aml-gateway-kind" data-variant="info">${esc(typeLabel)}</span>
          <strong>${esc(gw.name || text('网关系统'))}</strong>
          ${gw.base_url ? `<small title="${esc(gw.base_url)}">${esc(gw.base_url)}</small>` : ''}
        </div>
        <div class="aml-gateway-meta">
          ${providerCount !== '' ? `<span>${html('{count} 个子供应商', { count: providerCount })}</span>` : ''}
          ${modelCount !== '' ? `<span>${html('{count} 个模型', { count: modelCount })}</span>` : ''}
          <span class="aml-gateway-sync-state ${gw.last_sync_ok === false ? 'is-error' : ''}" title="${esc(gw.last_sync_error || '')}">${esc(syncLabel)}</span>
        </div>
        <div class="model-library-provider-actions aml-gateway-actions">
          <blora-switch role="switch" class="aml-provider-switch" aria-label="${html('网关全局启用（联动子供应商）')}" title="${html('网关全局启用（联动子供应商）')}" aria-checked="${enabled}" ${enabled ? 'checked' : ''} data-action="toggle-gateway" data-id="${esc(id)}" data-enabled="${!enabled}"></blora-switch>
          ${button('sync-gateway', '立即同步', id)}
          ${menu([['edit-gateway', '编辑网关', id], ['toggle-gateway', enabled ? '停用网关' : '启用网关', id], ['delete-gateway', '删除网关', id]])}
        </div>
      </div>
    </section>`;
  }

  let cachedPriceFormatter = null;
  let cachedPriceFormatterLocale = '';

  function multiplierTip(model, showPrices) {
    if (!window.ModelMultiplier) return '';
    const fmt = window.ModelMultiplier.format;
    const expected = window.ModelMultiplier.expected(model.expected_multiplier, model.model_multiplier);
    const label = fmt(expected);
    const baseText = fmt(model.model_multiplier);
    const rate = window.ModelMultiplier.number(model.model_multiplier);
    const cache = model.cache_multiplier == null || model.cache_multiplier === '' ? 1 : window.ModelMultiplier.number(model.cache_multiplier);
    const row = (k, v) => `<span class="ml-mult-tip-row"><span>${html(k)}</span><b>${esc(v)}</b></span>`;
    const rows = [];
    const promo = window.ModelMultiplier.promotion?.(model);
    const effectiveRate = promo ? window.ModelMultiplier.number(model.expected_multiplier ?? model.model_multiplier) : rate;
    if (promo) {
      rows.push(row('当前计费倍率', label));
      rows.push(row('原模型倍率', baseText));
      rows.push(row('临时倍率系数', window.ModelMultiplier.formatFactor(promo.factor)));
      const promoNote = [promo.windowText, promo.note].filter(Boolean).join(' · ');
      if (promoNote) rows.push(`<span class="ml-mult-tip-note">${esc(promoNote)}</span>`);
    } else {
      if (label !== baseText) rows.push(row('预期倍率', label));
      rows.push(row('计费倍率', baseText));
    }
    if (cache !== 1) rows.push(row('缓存命中倍率', fmt(cache)));
    if (showPrices) {
      const locale = document.documentElement?.lang || undefined;
      if (!cachedPriceFormatter || cachedPriceFormatterLocale !== locale) {
        cachedPriceFormatter = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8 });
        cachedPriceFormatterLocale = locale;
      }
      const formattedRate = cachedPriceFormatter.format(effectiveRate);
      rows.push(`<span class="ml-card-pricing">${html('积分 / 百万 Token')}</span>`, row('普通输入', formattedRate), row('输出', formattedRate), row('缓存读取', cachedPriceFormatter.format(effectiveRate * cache)));
    }
    return `<span class="blora-tooltip ml-mult-wrap" ${showPrices ? 'data-placement="bottom"' : 'tabindex="-1"'}>${showPrices ? `<button type="button" class="ml-mult-value">${esc(label)}</button>` : `<span class="ml-mult-value">${esc(label)}</span>`}<span class="blora-tooltip__bubble ml-mult-tip" role="tooltip">${rows.join('')}</span></span>`;
  }

  function card(library, model) {
    const id = String(model.model_id ?? model.id ?? '');
    const systemEnabled = bool(model.system_enabled ?? model.enabled);
    const teamEnabled = bool(model.team_enabled ?? model.team_model_enabled ?? false);
    const providerEnabled = model.provider_enabled !== false;
    const enabled = library.teamId ? teamEnabled : systemEnabled;
    const available = systemEnabled && providerEnabled && (!library.teamId || teamEnabled);
    const failed = model.test_ok === false || model.test_status === 'fail';
    const testLabel = failed ? '测试失败' : (model.test_ok === true ? '延迟与吞吐' : '未测试');
    const selected = library.selected.has(id);
    const latencyVal = model.test_latency_ms ?? model.last_test_latency_ms;
    const speedVal = model.test_tokens_per_second ?? model.last_test_tokens_per_second;
    const hasLatency = model.test_ok === true && latencyVal != null && latencyVal !== '' && Number.isFinite(Number(latencyVal)) && Number(latencyVal) >= 0;
    const latency = hasLatency ? Number(latencyVal) : null;
    const speed = hasLatency && speedVal != null && speedVal !== '' && Number.isFinite(Number(speedVal)) ? speedVal : null;
    const tpsText = speed != null ? (Math.round(Number(speed) * 10) / 10) : null;
    const unavailableLabel = !providerEnabled ? '供应商已关闭' : !systemEnabled ? '系统已关闭' : library.teamId && !teamEnabled ? 'TEAM 未授权' : '不可用';
    const switchDisabled = library.busy;
    const name = model.alias || model.name || model.upstream_model_id || id;
    const benchmarkRankings = window.BenchmarkRankings?.render
      ? window.BenchmarkRankings.render(model, { t: text, locale: document.documentElement.lang || undefined })
      : '';
    const seriesIcon = window.ModelIcon?.modelIconHtml(model, { className: 'ml-model-series-icon', escape: esc }) || '';
    const testBadge = failed
      ? `<span class="blora-tag ml-model-test-badge fail" data-variant="danger" title="${esc(model.last_test_error || model.test_error || '')}">${html('测试失败')}</span>`
      : '';
    const statusBadge = available ? '' : `<span class="blora-tag" data-variant="warning">${html(unavailableLabel)}</span>`;
    const series = model.series && model.series !== name ? `<span class="blora-tag" data-variant="neutral">${esc(model.series)}</span>` : '';
    const badges = `${testBadge}${statusBadge}${series}`;
    const metric = (label, value, unit) => `<div><dt>${html(label)}</dt><dd>${value == null ? '—' : `${esc(value)}<span class="ml-card-metric-unit"> ${unit}</span>`}</dd></div>`;
    const cachedSummary = library.app?._uptimeCache?.[id] || null;
    const uptimeHtml = renderCardUptime(library, id, model.name || name, cachedSummary);
    const switchLabel = library.teamId ? 'TEAM 授权 {name}' : '全局启用 {name}';
    const modelMenu = menu([
      ['edit-model', '编辑', id],
      ...(library.teamId && !systemEnabled ? [['system-enable', '前往系统启用', id]] : []),
      ['test-model', '测试', id],
      ['trace-model', '模型归因', id],
      ['uptime-model', '在线状态', id],
      ['model-manager', '高级管理', id]
    ]);

    return `<div class="model-library-item ml-model-detail-card aml-card ${selected ? 'selected is-selected' : ''} ${available ? '' : 'is-unavailable model-disabled'}" data-variant="hover" data-model="${esc(id)}" data-model-id="${esc(id)}" data-provider-id="${esc(model.provider_id || '')}" data-upstream-model-id="${esc(model.upstream_model_id || '')}">
      <div class="model-library-item-info">
        <div class="model-library-item-name">
          <label class="aml-check" title="${html('勾选用于批量操作')}"><input type="checkbox" data-select="${esc(id)}" ${selected ? 'checked' : ''} ${library.busy ? 'disabled' : ''} aria-label="${html('选择 {name}', { name })}"></label>
          ${seriesIcon}
          <span class="ml-model-name" title="${esc(name)}">${esc(name)}</span>
          ${multiplierTip(model, true)}
        </div>
        ${badges ? `<div class="ml-model-item-badges">${badges}</div>` : ''}
        ${model.description ? `<div class="model-library-item-desc">${esc(model.description)}</div>` : ''}
        ${benchmarkRankings}
        <div class="ml-trace-latest" data-trace-latest="${esc(id)}"></div>
        ${uptimeHtml}
      </div>
      <div class="ml-card-footer">
        <dl class="ml-card-test-metrics" title="${html(testLabel)}">
          ${metric('延迟', latency == null ? null : (latency < 1000 ? latency : Number((latency / 1000).toFixed(2))), latency != null && latency >= 1000 ? 's' : 'ms')}
          ${metric('吞吐', tpsText, 't/s')}
        </dl>
        <div class="model-library-item-actions aml-card-actions">
          <blora-switch role="switch" class="aml-model-switch" aria-checked="${enabled}" ${enabled ? 'checked' : ''} aria-label="${html(switchLabel, { name })}" title="${html(switchLabel, { name })}" data-action="toggle-model" data-id="${esc(id)}" data-enabled="${!enabled}" ${switchDisabled ? 'disabled' : ''} data-system-locked="false"></blora-switch>
          ${modelMenu}
        </div>
      </div>
    </div>`;
  }

  function renderCardUptime(library, modelId, modelName, summary) {
    const pctNum = summary?.uptime_pct == null ? null : Number(summary.uptime_pct);
    const pct = pctNum == null || !Number.isFinite(pctNum) ? '—' : `${pctNum.toFixed(2)}%`;
    const n = 96;
    const spark = Array.isArray(summary?.spark) ? summary.spark.slice(-n) : [];
    let slots = spark.length < n ? Array(n - spark.length).fill('none').concat(spark) : spark;
    const rank = { none: 0, ok: 1, degraded: 2, outage: 3 };
    const merged = [];
    for (let i = 0; i < slots.length; i += 4) {
      const real = slots.slice(i, i + 4).filter(x => x && x !== 'none');
      merged.push(real.length ? real.reduce((a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a)) : 'none');
    }
    const segs = merged.map(st => `<span class="ml-uptime-seg" data-status="${['ok', 'degraded', 'outage'].includes(st) ? st : 'none'}"></span>`).join('');
    const danger = pctNum != null && pctNum < 99.0;
    return `<div class="ml-model-uptime ml-card-uptime${danger ? ' is-danger' : ''}" data-uptime-model="${esc(modelId)}" data-uptime-name="${esc(modelName || modelId)}">
      <button type="button" class="ml-card-uptime-head" data-action="uptime-model" data-id="${esc(modelId)}" aria-label="${html('近 24 小时可用率')} ${esc(pct)}"><span>${html('近 24 小时可用率')}</span><strong class="ml-model-uptime-pct">${esc(pct)}</strong></button>
      <span class="ml-uptime-track" aria-hidden="true">${segs}</span>
    </div>`;
  }

  window.AdminLibraryConsoleView = { provider, gateway, card, shell, providerSwitchChecked, providerTestSummary, uptimeHtml: (id, name, summary) => renderCardUptime({ app: {} }, id, name, summary) };
})();
