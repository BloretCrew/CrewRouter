(function () {
  const dimensions = {
    user: t('成员'), team: 'Team', project: t('项目'), source: t('客户端'), model: t('模型'), provider: t('供应商'), key: '平台 API Key', account: t('额度账户'), kind: t('额度类型'), unit: t('单位'), window: t('窗口'), date: t('日期')
  };
  const metrics = { requests: t('请求数'), tokens: 'Token', cost: t('积分'), remaining: t('剩余额度'), used: t('已用'), total: t('总额度'), used_percent: t('窗口使用率'), observed_consumption: t('观测消耗'), percent_change: t('使用率变化（百分点）') };
  const tr = key => window.I18N?.t(key) || key;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const destroy = id => { (instances.get(id) || []).forEach(chart => chart.destroy()); instances.delete(id); };
  const instances = new Map();
  const renderedResultSignatures = new Map();
  const selections = new WeakMap();
  const sourceKey = value => ({ usage: 'requests', association: 'related', provider_quota: 'quota' })[value] || value || 'requests';
  const checked = el => typeof el.checked === 'boolean' ? el.checked : el.hasAttribute('checked');
  const chosenDimensions = group => [...new Set([...group.querySelectorAll('blora-checkbox')].filter(checked).map(el => el.getAttribute('value')))];
  function activeSelection(root) {
    const state = selections.get(root);
    return chosenDimensions(state.groups.requests);
  }
  function displayLabel(key, value) {
    if (value === '__unknown__') return tr('未识别项目');
    if (key === 'source') return tr(({ grok: 'Grok', codex: 'Codex', claude_code: 'Claude Code', opencode: 'OpenCode', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness', blora_agent: 'Blora Agent', unknown: t('未知/其他') })[value] || value || t('未知/其他'));
    if (key === 'kind') return tr(({ balance: t('余额'), window: t('使用率窗口'), status: '查询状态' })[value] || value || t('未知'));
    if (key === 'window') return tr(({ primary: t('主窗口'), secondary: t('次窗口'), daily: t('每日'), weekly: t('每周'), monthly: t('每月'), five_hour: t('5 小时'), seven_day: t('7 天'), 'account-primary': t('账户主要额度'), 'account-secondary': t('账户次要额度'), '5h': t('5 小时'), '7d': t('7 天') })[value] || value || t('无窗口'));
    if (key === 'unit' && value === 'percent') return '%';
    return value || tr('未知');
  }

  function render(targetId, result) {
    const container = document.getElementById(targetId);
    if (!container) return;
    const signature = JSON.stringify(result);
    if (renderedResultSignatures.get(targetId) === signature) return;
    destroy(targetId);
    renderedResultSignatures.set(targetId, signature);
    const rows = result.rows || [];
    container.innerHTML = '';
    const quota = result.data_source === 'quota';
    if (!rows.length && !result.provider_quota?.accounts?.length) {
      container.innerHTML = `<p class="stats-insight-empty">${t('当前条件下暂无数据')}</p>`;
      return;
    }
    const format = row => { const value = quota ? row.value : row[result.metric]; return value == null ? tr('未知') : Number(value).toLocaleString(undefined, {maximumFractionDigits: quota ? (['used_percent', 'percent_change'].includes(result.metric) ? 0 : 2) : (result.metric === 'cost' ? 4 : 0)}) + (quota ? ' ' + (['used_percent','percent_change'].includes(result.metric) ? (result.metric === 'percent_change' ? tr('百分点') : '%') : row.unit || tr('未知单位')) : ''); };
    const names = rows.map(row => (row.labels || []).map((label, index) => displayLabel(result.dimensions[index], label)).join(' / '));
    const cellHtml = (row, index) => {
      const label = displayLabel(result.dimensions[index], row.labels?.[index]);
      const iconModel = result.dimensions[index] === 'model' ? row.modelIcons?.[index] : null;
      return window.ModelIcon?.modelDisplayHtml?.(iconModel, label, { className: 'model-inline-icon', escape }) || escape(label);
    };
    const requestTable = `<div class="multi-dimension-table-wrap"><table><thead><tr><th>${escape(result.dimensions.map(key => tr(dimensions[key] || key)).join(' / '))}</th><th>${escape(tr(metrics[result.metric]))}</th><th>${escape(tr('数据质量'))}</th></tr></thead><tbody>${rows.map((row,i) => `<tr><td>${(row.labels || []).map((_, index) => cellHtml(row, index)).join(' / ')}</td><td>${escape(format(row))}</td><td>${escape(tr(({reset:t('周期重置'),gap:t('采样缺口'),backfill:t('历史回补'),adjustment:t('额度调整'),initial:t('首次观测'),window_change:t('窗口变化'),observed_consumption:t('观测消耗'),success:t('正常'),partial:t('部分成功'),failed:t('查询失败')})[row.quality?.last_event || row.quality?.event || row.status] || '—'))}</td></tr>`).join('')}</tbody></table></div>`;
    container.innerHTML = requestTable;
    if (!window.Chart) return;
    const quotaRows = (result.provider_quota?.accounts || []).filter(row => row.kind !== 'status').map(row => {
      const unit = row.unit || tr('未知单位');
      const windowQuota = row.kind === 'window' || unit === 'percent';
      const value = windowQuota ? row.used_percent : row.remaining;
      const normalized = windowQuota ? value : Number(row.total) > 0 && value != null ? Number(value) / Number(row.total) * 100 : null;
      return { row, unit, value: value == null || !Number.isFinite(Number(value)) ? null : Number(value), normalized: normalized == null || !Number.isFinite(Number(normalized)) ? null : Number(normalized) };
    }).filter(item => item.value !== null && item.normalized !== null);
    const quotaGroups = new Map();
    for (const { row, unit, value, normalized } of quotaRows) {
      const windowQuota = row.kind === 'window' || unit === 'percent';
      const groupKey = windowQuota ? 'windows' : JSON.stringify(['balance', unit]);
      if (!quotaGroups.has(groupKey)) quotaGroups.set(groupKey, { unit: windowQuota ? 'percent' : unit, kind: windowQuota ? 'window' : 'balance', windows: new Set(), value: null, actualValue: null, items: [], seenAccounts: new Set() });
      const group = quotaGroups.get(groupKey);
      const uniqueId = row.account_id == null ? `${row.provider_id}:${row.label || ''}` : String(row.account_id);
      if (group.seenAccounts.has(uniqueId)) continue;
      group.seenAccounts.add(uniqueId);
      if (row.window_key) group.windows.add(row.window_key);
      group.items.push({ row, value, normalized });
      if (group.kind === 'balance') {
        group.total = (group.total || 0) + Number(row.total || 0);
        group.actualValue = (group.actualValue || 0) + Number(value);
        group.value = group.total > 0 ? group.actualValue / group.total * 100 : null;
      } else {
        group.value = group.value === null ? normalized : Math.max(group.value, normalized);
        group.actualValue = group.actualValue == null ? value : Math.max(group.actualValue, value);
      }
    }
    const categories = names.length ? names : [tr('暂无请求用量')];
    if (result.quota_mode === 'member_estimate') {
      const note = document.createElement('p');
      note.className = 'stats-insight-empty';
      note.textContent = tr('成员额度按同一供应商下的请求贡献比例估算，不代表个人实际账单。');
      container.prepend(note);
    } else if (quotaGroups.size) {
      const note = document.createElement('p');
      note.className = 'stats-insight-empty';
      note.textContent = tr('同一图表类目上的额度是供应商级参照，不分摊到个人');
      container.prepend(note);
    }
    if (!rows.length && quotaGroups.size) {
      const empty = document.createElement('p');
      empty.className = 'stats-insight-empty';
      empty.textContent = tr('当前条件下暂无请求用量；图中显示供应商级额度参照');
      container.prepend(empty);
    }
    const charts = [];
    const box = document.createElement('div'); box.className = 'multi-dimension-chart-container';
    const canvas = document.createElement('canvas');
    if (quotaGroups.size) canvas.setAttribute('aria-label', `${tr('请求用量与供应商额度参照')}：${tr('额度关联上下文')}；${categories.join('、')}`);
    box.append(canvas);
    container.append(box);
    // Liquid Glass 页：柱与额度参照线改用 Apple 系统色（与 app.js 图表配色一致）
    const lgStyle = container.closest('.lg-page') ? getComputedStyle(container) : null;
    const lgColor = (token, fallback) => (lgStyle && lgStyle.getPropertyValue(token).trim()) || fallback;
    const barColor = lgColor('--lg-teal', '#14b8a6');
    const windowColor = lgColor('--lg-orange', '#f97316');
    const balanceColor = lgColor('--lg-purple', '#a855f7');
    const datasets = [
      { label: tr(metrics[result.metric]), data: rows.map(row => Number(row[quota ? 'value' : result.metric])), backgroundColor: barColor, borderRadius: lgStyle ? 6 : 5, xAxisID: 'xUsage' },
      ...[...(result.quota_mode === 'member_estimate' ? [] : quotaGroups.values())].map((group, groupIndex) => {
        const color = group.kind === 'window' ? windowColor : balanceColor;
        return {
          type: 'line',
          label: group.kind === 'window'
            ? `${[...new Set(group.items.map(({ row }) => row.provider_name || tr('供应商')))].join('、')} · ${tr('窗口额度使用率')}（${[...group.windows].map(windowKey => displayLabel('window', windowKey)).join(' / ')}）`
            : `${[...new Set(group.items.map(({ row }) => row.provider_name || tr('供应商')))].join('、')} · ${tr('余额剩余比例')}（${displayLabel('unit', group.unit)}）`,
          data: categories.map(() => group.value),
          backgroundColor: color, borderColor: color, borderWidth: 2, borderDash: [6, 4], pointRadius: 0, spanGaps: true, tension: 0,
          xAxisID: `xQuota${group.axisIndex}`
        };
      })
    ];
    const scales = { xUsage: { type: 'linear', position: 'bottom', beginAtZero: true, title: { display: true, text: tr(metrics[result.metric]) } }, y: { ticks: { autoSkip: false } } };
    if (result.quota_mode === 'member_estimate') {
      const estimates = result.quota_estimates || [];
      const memberNames = [...new Set(estimates.map(estimate => estimate.category_labels?.join(' / ') || estimate.user_name))];
      const memberTable = document.createElement('div');
      memberTable.id = 'quotaMemberEstimateDetails';
      memberTable.className = 'multi-dimension-table-wrap quota-member-estimate-wrap';
      const estimateStatus = result.quota_estimate_status || (estimates.length ? 'ok' : 'empty');
      const estimateSummary = estimateStatus === 'truncated' ? tr('估算结果已达到安全上限') : estimateStatus === 'empty' ? tr('没有可估算的供应商额度') : `${memberNames.length} ${tr('个成员')} · ${estimates.length} ${tr('条估算')}`;
      memberTable.innerHTML = `<div class="quota-member-estimate-heading"><strong>${escape(tr('成员额度估算明细'))}</strong><span>${escape(estimateSummary)}</span></div>${estimates.length ? `<table><thead><tr><th>${escape(tr(result.dimensions.map(key => tr(dimensions[key] || key)).join(' / ')))}</th><th>${escape(tr('供应商'))}</th><th>${escape(tr('额度类型 / 窗口'))}</th><th>${escape(tr('估算额度使用'))}</th><th>${escape(tr('计算依据'))}</th></tr></thead><tbody>${estimates.map(estimate => `<tr><td>${escape(estimate.category_labels?.join(' / ') || estimate.user_name)}</td><td>${escape(estimate.provider_name || estimate.provider_id)}</td><td>${escape(tr(estimate.kind === 'window' ? t('窗口') : t('余额')))}${estimate.window_key ? ` / ${escape(displayLabel('window', estimate.window_key))}` : ''}</td><td><strong>${escape(Number(estimate.estimated_value).toLocaleString())} ${escape(displayLabel('unit', estimate.unit))}</strong><small>${escape(Number(estimate.estimated_percent).toFixed(1))}% · ${escape(tr(estimate.kind === 'window' ? t('窗口使用率') : t('余额使用率')))}</small></td><td>${escape(tr(estimate.share_label || estimate.share_basis))} ${t('占比估算')}</td></tr>`).join('')}</tbody></table>` : `<p class="stats-insight-empty">${escape(estimateStatus === 'truncated' ? result.quota_estimate_caveat || tr('估算结果不完整，请缩小筛选范围') : tr('当前筛选范围内没有可用的供应商额度，无法估算成员额度'))}</p>`}`;
      container.append(memberTable);
      const caveat = document.createElement('p');
      caveat.className = 'stats-insight-empty';
      caveat.textContent = `${tr('估算额度按同一供应商下成员的所选用量占比分摊，不代表个人实际账单。')} ${tr('成员')}: ${memberNames.join('、')}`;
      container.prepend(caveat);
      scales.xUsage.beginAtZero = true;
      scales.xUsage.title.text = tr(metrics[result.metric]);
    }
    if (!rows.length) scales.y.display = false;
    const quotaKindAxes = new Map([['window', 0], ['balance', 0]]);
    [...quotaGroups.values()].forEach(group => {
      group.axisIndex = quotaKindAxes.get(group.kind);
      if (!scales[`xQuota${group.axisIndex}`]) scales[`xQuota${group.axisIndex}`] = { type: 'linear', position: 'top', beginAtZero: true, max: 100, display: group.axisIndex === 0, title: { display: group.axisIndex === 0, text: tr('额度参照比例（百分比）') } };
    });
    charts.push(new Chart(canvas, {
      type: 'bar', data: { labels: categories, datasets },
      options: {
        indexAxis: 'y', responsive: true, maintainAspectRatio: false,
        animation: false,
        plugins: { legend: { display: quotaGroups.size > 0 || result.quota_mode === 'member_estimate', position: 'bottom', labels: { boxWidth: 24, boxHeight: 8, padding: 12, usePointStyle: false } }, tooltip: { callbacks: { label: context => {
          if (result.quota_mode === 'member_estimate' && context.dataset.xAxisID === 'xQuota0') return `${context.dataset.label}: ${Number(context.raw).toLocaleString()}%`;
          const quotaGroup = context.dataset.xAxisID.startsWith('xQuota') ? [...quotaGroups.values()].find(group => group.axisIndex === Number(context.dataset.xAxisID.slice(6))) : null;
          if (!quotaGroup) return `${context.dataset.label}: ${Number(context.raw).toLocaleString()}`;
          const actual = quotaGroup.actualValue == null ? '' : ` · ${tr('实际额度')} ${Number(quotaGroup.actualValue).toLocaleString()} ${displayLabel('unit', quotaGroup.unit)}`;
          const windowDetail = quotaGroup.kind === 'window' ? ` · ${tr('额度窗口')} ${[...quotaGroup.windows].map(windowKey => displayLabel('window', windowKey)).join(' / ')}` : '';
          return `${context.dataset.label}: ${Number(context.raw).toLocaleString()}%${actual}${windowDetail}`;
        } } } },
        scales
      }
    }));
    if (lgStyle) {
      const chart = charts[charts.length - 1];
      const text = lgColor('--lg-fg-secondary', '#8e8e93');
      const grid = lgColor('--lg-divider', 'rgba(0,0,0,.08)');
      Object.values(chart.options.scales).forEach(scale => {
        scale.ticks = { ...(scale.ticks || {}), color: text };
        if (scale.grid?.display !== false) scale.grid = { ...(scale.grid || {}), color: grid, drawTicks: false };
        scale.border = { ...(scale.border || {}), display: false };
        if (scale.title) scale.title = { ...scale.title, color: text };
      });
      chart.options.plugins.tooltip = { ...chart.options.plugins.tooltip, backgroundColor: lgColor('--lg-tooltip-bg', 'rgba(29,29,31,.9)'), titleColor: '#fff', bodyColor: '#fff', borderWidth: 0, cornerRadius: 12, padding: 10, caretSize: 0 };
      if (chart.options.plugins.legend?.labels) chart.options.plugins.legend.labels = { ...chart.options.plugins.legend.labels, color: text };
      chart.update('none');
    }
    instances.set(targetId, charts);
  }

  async function load(scope) {
    const prefix = scope === 'admin' ? 'admin' : 'user';
    const root = document.getElementById(`${prefix}MultiDimension`);
    if (!root) return;
    init();
    const status = root.querySelector('.multi-dimension-status');
    const includeQuota = checked(selections.get(root).quotaToggle);
    const quotaModeControl = selections.get(root).quotaMode;
    const memberMode = root.querySelector('.quota-member-mode');
    const hasMemberDimension = checked(selections.get(root).groups.requests.querySelector('[value="user"]') || { checked: false });
    if (memberMode) memberMode.hidden = !(includeQuota && hasMemberDimension);
    if (quotaModeControl?.value === 'member_estimate' && (!includeQuota || !hasMemberDimension)) quotaModeControl.value = 'reference';
    const source = 'requests';
    const quotaRoot = document.querySelector(`[data-quota-scope="${scope}"][data-quota-context="multi"]`);
    if (quotaRoot) quotaRoot.hidden = true;
    const isQuota = source === 'quota';
    const chosen = activeSelection(root, source);
    const targetId = `${prefix}MultiDimensionResult`;
    const seq = Number(root.dataset.requestSeq || 0) + 1;
    root.dataset.requestSeq = seq;
    if (!chosen.length) {
      destroy(targetId);
      renderedResultSignatures.delete(targetId);
      document.getElementById(targetId).replaceChildren();
      status.textContent = t('请至少选择一个维度');
      return;
    }
    const resultContainer = document.getElementById(targetId);
    const estimatingMembers = scope === 'admin' && includeQuota && hasMemberDimension && quotaModeControl?.value === 'member_estimate';
    status.textContent = estimatingMembers ? t('正在按供应商分摊成员额度，请稍候…') : t('正在加载...');
    if (estimatingMembers && resultContainer?.prepend) {
      resultContainer.querySelector('.quota-member-estimate-loading')?.remove();
      const loader = document.createElement('p');
      loader.className = 'stats-insight-empty quota-member-estimate-loading';
      loader.setAttribute('role', 'status');
      loader.textContent = t('正在计算成员额度估算，数据较多时可能需要一些时间…');
      resultContainer.prepend(loader);
      requestAnimationFrame(() => resultContainer.classList.add('is-estimate-loading'));
    }
    try {
      const params = new URLSearchParams({
        dimensions: chosen.join(','), metric: root.querySelector(isQuota ? '[name="quota_metric"]' : '[name="metric"]').value, data_source: 'usage', include_quota: String(includeQuota),
        days: scope === 'admin' ? (document.getElementById('adminStatsDays')?.value || '30') : (document.getElementById('statsTimeRange')?.value || '30')
      });
      if (scope === 'user' && params.get('days') === 'custom') {
        const start = document.getElementById('statsStartDate')?.value;
        const end = document.getElementById('statsEndDate')?.value;
        if (!start || !end) {
          status.textContent = t('请选择自定义时间范围');
          return;
        }
        params.delete('days');
        params.set('start', start);
        params.set('end', end);
      }
      const filters = scope === 'admin' ? {user_id:'multiStatsUser',team_id:'multiStatsTeam',model_id:'multiStatsModel',provider_id:'multiStatsProvider',request_source:'multiStatsSource',workspace_path:'multiStatsProject'} : {model_id:'statsModelFilter',provider_id:'statsProviderFilter',request_source:'statsSourceFilter'};
      Object.entries(filters).forEach(([key,id]) => {const value=document.getElementById(id)?.value;if(value)params.set(key,value);});
      if (includeQuota && hasMemberDimension && quotaModeControl?.value === 'member_estimate') params.set('quota_mode', 'member_estimate');
      if (isQuota) {
        const panel = document.querySelector(`[data-quota-scope="${scope}"][data-quota-context="multi"]`);
        ['provider_id','account_id','unit','window_key','status'].forEach(key=>{const value=panel?.querySelector(`[name="${key}"]`)?.value;if(value)params.set(key,value);});
      }
      const response = await fetch(`/api/${scope}/stats/multi-dimension?${params}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t('加载失败'));
      if (Number(root.dataset.requestSeq) !== seq) return;
      const summary = document.getElementById(scope === 'admin' ? 'multiDimensionResultSummary' : 'userMultiDimensionResultSummary');
      if (data.quota_estimate_status === 'truncated') {
        status.textContent = data.quota_estimate_caveat || t('额度估算已触及安全上限，结果可能不完整。');
      } else if (data.quota_mode === 'member_estimate') {
        status.textContent = `${t('成员额度估算完成 ·')} ${data.quota_estimates?.length || 0} ${t('条估算')}`;
      } else {
        status.textContent = isQuota ? `${t('展示')} ${data.rows.length} ${t('个额度组合')}` : `${t('展示')} ${data.rows.length} ${t('个组合（最多 30 个）')}${includeQuota ? t(' · 供应商额度为账户参照，不分摊到个人') : ''}`;
      }
      if (summary) summary.textContent = status.textContent;
      render(targetId, data);
      resultContainer?.classList?.remove('is-estimate-loading');
    } catch (error) {
      if (Number(root.dataset.requestSeq) === seq) {
        resultContainer?.classList?.remove('is-estimate-loading');
        destroy(targetId);
        document.getElementById(targetId).replaceChildren();
        status.textContent = error.message || t('加载失败');
        if (estimatingMembers) {
          const errorState = document.createElement('p');
          errorState.className = 'stats-insight-empty quota-member-estimate-error';
          errorState.textContent = `${tr('成员额度估算失败')}：${error.message || tr('请缩小筛选范围后重试')}`;
          document.getElementById(targetId).append(errorState);
        }
      }
    }
  }

  function init() {
    for (const scope of ['admin', 'user']) {
      const root = document.getElementById(`${scope}MultiDimension`);
      if (!root || root.dataset.autoLoadBound) continue;
      root.dataset.autoLoadBound = 'true';
      const quotaRoot = document.querySelector(`[data-quota-scope="${scope}"][data-quota-context="multi"]`);
      if (quotaRoot && quotaRoot.parentElement !== root) root.append(quotaRoot);
      const usageChoices = root.querySelector('.multi-dimension-choices:not(.quota-dimension-choices)');
      usageChoices.dataset.dimensionGroup = 'usage';
      const choices = document.createElement('div'); choices.className = 'quota-dimension-choices multi-dimension-choices'; choices.hidden = true;
      choices.dataset.dimensionGroup = 'quota';
      choices.setAttribute('role', 'group');
      choices.setAttribute('aria-label', tr('额度维度'));
      choices.innerHTML = ['provider','account','kind','unit','window','date'].map(key => `<blora-checkbox value="${key}" label="${escape(tr(dimensions[key]))}" aria-label="${escape(tr(dimensions[key]))}" ${['provider','account'].includes(key)?'checked':''}></blora-checkbox>`).join('');
      usageChoices.after(choices);
      const dimensionRow = document.createElement('div'); dimensionRow.className = 'multi-dimension-row';
      usageChoices.before(dimensionRow); dimensionRow.append(usageChoices);
      const quotaToggle = document.createElement('blora-checkbox');
      quotaToggle.setAttribute('value', 'provider_quota'); quotaToggle.setAttribute('label', tr('供应商额度'));
      quotaToggle.setAttribute('aria-label', tr('供应商额度')); quotaToggle.setAttribute('data-quota-dimension', '');
      dimensionRow.append(quotaToggle);
      const label = document.createElement('label');label.hidden=true;
      label.innerHTML = `${escape(tr('额度指标'))} <blora-select name="quota_metric" value="remaining" aria-label="${escape(tr('额度指标'))}">${['remaining','used','total','used_percent','observed_consumption','percent_change'].map(key=>`<blora-option value="${key}">${escape(tr(metrics[key]))}</blora-option>`).join('')}</blora-select>`;
      const actions = root.querySelector('.multi-dimension-actions');
      actions.querySelector('[name="metric"]').closest('label').after(label);
      dimensionRow.before(actions);
      actions.querySelector('[name="data_source"]').closest('label').hidden = true;
      const heading = document.createElement('p'); heading.textContent = tr('分析维度');
      actions.after(heading);
      usageChoices.querySelectorAll('blora-checkbox').forEach(el => el.setAttribute('aria-label', el.getAttribute('label') || tr(dimensions[el.getAttribute('value')])));
      const usageMetric = actions.querySelector('[name="metric"]');
      const quotaMetric = actions.querySelector('[name="quota_metric"]');
      const quotaMode = actions.querySelector('[name="quota_mode"]');
      selections.set(root, {
        quotaToggle,
        quotaMode,
        source: sourceKey(actions.querySelector('[name="data_source"]').value),
        groups: { requests: usageChoices, related: usageChoices, quota: choices },
        metrics: { requests: usageMetric, related: usageMetric, quota: quotaMetric },
        values: {
          requests: { dimensions: chosenDimensions(usageChoices), metric: usageMetric.value },
          related: { dimensions: chosenDimensions(usageChoices), metric: usageMetric.value },
          quota: { dimensions: chosenDimensions(choices), metric: quotaMetric.value }
        }
      });
      root.addEventListener('change', event => {
        if (event.target.closest('blora-checkbox, blora-select[name="metric"], blora-select[name="data_source"], blora-select[name="quota_metric"], blora-select[name="quota_mode"]')) load(scope);
      });
    }
  }

  window.CrewRouterMultiDimension = { load, init };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
