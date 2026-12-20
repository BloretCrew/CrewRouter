(function () {
  'use strict';
  const states = new WeakMap();
  const summaryRows = new Map();
  const tr = (key, vars) => window.I18N?.t(key, vars) || key.replace(/\{(\w+)\}/g, (_, name) => vars?.[name] ?? `{${name}}`);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const finite = value => value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
  const number = (value, digits = 0) => finite(value) ? Number(value).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—';
  const date = value => !value || Number.isNaN(new Date(value).getTime()) ? '—' : CRTime.formatTime(value);
  const array = value => Array.isArray(value) ? value : [];
  const labels = { rolling: t('滚动窗口'), monthly: t('每月'), weekly: t('每周'), daily: t('每日'), primary: t('主要窗口'), secondary: t('次要窗口'), 'account-primary': t('账户主要额度'), 'account-secondary': t('账户次要额度'), seven_day: t('7 天'), five_hour: t('5 小时'), seven_day_opus: t('Opus · 7 天'), seven_day_sonnet: t('Sonnet · 7 天'), USD: t('美元'), CNY: t('人民币'), EUR: t('欧元'), GBP: t('英镑'), tokens: 'Token', credits: t('积分'), requests: t('请求次数'), balance: t('余额'), window: t('使用窗口'), percent: t('使用率'), unknown: t('单位未提供') };
  const friendly = value => value ? tr(labels[value] || String(value).replace(/seven[_-]day/g, t('7 天')).replace(/five[_-]hour/g, t('5 小时')).replace(/[_-]/g, ' ')) : '—';
  const statuses = { success: t('正常'), ok: t('正常'), failed: t('查询失败'), error: t('查询失败'), partial: t('部分成功'), stale: t('已过期'), unknown: t('状态未提供'), cached: t('缓存') };
  const status = row => tr(statuses[row.status] || t('状态未提供')) + (row.stale && row.status !== 'stale' ? ' / ' + tr('已过期') : '');
  const isWindow = row => row.kind === 'window' || row.unit === 'percent';
  const percent = value => finite(value) ? `${number(value)}%` : '—';
  const windowLabel = row => {
    const label = row.quality?.window_label;
    if (label) return tr(label.replace(/（缓存）$/, ''));
    const key = row.window_key || '';
    if (/^(x-codex-|anthropic-ratelimit-unified-)/.test(key)) {
      if (/-5h-/.test(key)) return tr('5 小时');
      if (/-7d-/.test(key)) return tr('7 天');
      if (/primary-$/.test(key)) return friendly('primary');
      if (/secondary-$/.test(key)) return friendly('secondary');
      return tr('使用窗口');
    }
    return key ? friendly(key) : tr('使用窗口');
  };
  const overviewLimit = 3;
  const button = (action, text, extra = '') => `<button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-quota-action="${action}" ${extra}>${esc(tr(text))}</button>`;
  function select(name, label, choices) {
    return `<label>${esc(tr(label))}<blora-select name="${name}" value="" placeholder="${esc(tr(choices[0]?.[1] || label))}">${choices.map(([value, text]) => `<blora-option value="${esc(value)}">${esc(tr(text))}</blora-option>`).join('')}</blora-select></label>`;
  }
  function destroyCharts(state) {
    (state.charts || []).forEach(chart => chart.destroy());
    state.charts = [];
  }
  function mount(root, scope, providerId = '') {
    const context = root.dataset.quotaContext || 'overview';
    const previous = states.get(root);
    if (previous?.context === context && previous.scope === scope) return;
    if (previous) { ++previous.seq; ++previous.historySeq; destroyCharts(previous); previous.dispose(); }
    const state = { scope, context, providerId: String(providerId || ''), page: 1, seq: 0, historySeq: 0, accounts: [], charts: [], expanded: false };
    states.set(root, state);
    root.classList.add('quota-analysis');
    root.dataset.quotaView = context;
    const controls = `<div class="quota-controls">${select('provider_id', t('供应商'), [['', t('全部供应商')]])}${select('account_id', t('额度账户'), [['', t('全部账户')]])}${select('unit', t('单位'), [['', t('全部单位')]])}${select('window_key', t('窗口'), [['', t('全部窗口')]])}${select('status', t('状态'), [['', t('全部状态')], ['success', t('正常')], ['partial', t('部分成功')], ['failed', t('查询失败')], ['stale', t('已过期')]])}${button('apply', t('查询'))}${button('reset', t('重置'))}</div>`;
    const heading = `<div class="quota-heading"><h4>${esc(tr(context === 'multi' ? t('相关供应商额度') : context === 'dialog' ? t('额度查询记录') : t('供应商额度')))}</h4>${context === 'dialog' ? '' : `<div class="quota-card-actions">${context === 'overview' ? button('refresh', scope === 'user' ? t('刷新额度') : t('刷新')) : ''}${button('history', t('额度历史'))}</div>`}</div>`;
    root.innerHTML = `${heading}
      ${context === 'dialog' ? `<div class="quota-history-toolbar"><div><span class="quota-history-eyebrow">${esc(tr('观测记录'))}</span><p class="quota-history-intro">${esc(tr('按供应商、账户和状态快速筛选；图表仅展示成功观测。'))}</p></div></div>${controls}` : context === 'multi' ? `<details class="quota-filter-details"><summary>${esc(tr('额度筛选'))}</summary>${controls}</details>` : `<div hidden>${controls}</div>`}
      <p class="quota-status" role="status" aria-live="polite"></p>
      ${context === 'overview' ? '<p class="quota-refresh-status quota-note" role="status"></p><div class="quota-summary"></div>' : ''}
      ${context !== 'dialog' ? '<div class="quota-accounts quota-provider-grid"></div><div class="quota-more"></div>' : `<div class="quota-history"><div class="quota-history-meta"><span>${esc(tr('仅按额度筛选，不受请求维度影响'))}</span><span>${esc(tr('时间为上海时区'))}</span></div><div class="quota-history-visual"></div><section class="quota-history-records"><div class="quota-history-records-heading"><div><h4>${esc(tr('观测明细'))}</h4><p>${esc(tr('查询失败不会补值，历史观测不是实时余额。'))}</p></div><span class="quota-history-total"></span></div><div class="quota-table-wrap quota-history-rows"></div><div class="quota-pagination">${button('prev', t('上一页'), 'disabled')}<span class="quota-page"></span>${button('next', t('下一页'), 'disabled')}</div></section></div>`}
      ${context === 'overview' ? `<div class="quota-overview-details"><details class="quota-cycle-summary"><summary>${esc(tr('周期状态'))}</summary><div></div></details><details class="quota-trend-details"><summary>${esc(tr('查看额度趋势'))}</summary><p class="quota-note quota-coverage"></p><div class="quota-trend-controls">${select('trend_metric', t('趋势指标'), [['remaining', t('剩余额度')], ['used_percent', t('窗口已用率')], ['observed_consumption', t('观测消耗')], ['percent_change', t('已用率变化（百分点）')]])}</div><div class="quota-trend"></div><div class="quota-events quota-note"></div></details></div>` : ''}`;
    const click = event => {
      const el = event.target.closest('[data-quota-action]');
      if (!el || !root.contains(el)) return;
      const action = el.dataset.quotaAction;
      if (action === 'refresh') refreshOverview(root, el);
      else if (action === 'history') open(state.scope, el.dataset.provider || '', el.dataset.account || '');
      else if (action === 'cycles') openCycles(root, el.dataset.provider || '', el.dataset.account || '');
      else if (action === 'more') { state.expanded = !state.expanded; renderCards(root); }
      else if (action === 'apply' || action === 'reset') {
        if (action === 'reset') ['provider_id', 'account_id', 'unit', 'window_key', 'status'].forEach(name => { root.querySelector(`[name="${name}"]`).value = name === 'provider_id' ? state.providerId : ''; });
        state.page = 1;
        load(root);
        if (state.context === 'multi' && document.getElementById(`${state.scope}MultiDimension`)?.querySelector('[name="data_source"]')?.value === 'quota') window.CrewRouterMultiDimension?.load(state.scope);
      } else if (action === 'prev' || action === 'next') { state.page = Math.max(1, state.page + (action === 'next' ? 1 : -1)); history(root); }
    };
    const change = event => {
      if (event.target.name === 'trend_metric') renderTrend(root, state.data || {});
      if (event.target.name === 'provider_id') { root.querySelector('[name="account_id"]').value = ''; options(root, state.accounts); }
    };
    const trend = root.querySelector('.quota-trend-details');
    const toggle = () => { if (trend.open) renderTrend(root, state.data || {}); else destroyCharts(state); };
    root.addEventListener('click', click);
    root.addEventListener('change', change);
    trend?.addEventListener('toggle', toggle);
    state.dispose = () => { root.removeEventListener('click', click); root.removeEventListener('change', change); trend?.removeEventListener('toggle', toggle); };
    if (trend) root.querySelector('[name="trend_metric"]').value = 'remaining';
    options(root, []);
  }
  function params(root) {
    const state = states.get(root);
    const result = new URLSearchParams();
    const days = document.getElementById(state.scope === 'admin' ? 'adminStatsDays' : 'statsTimeRange')?.value || '30';
    if (days === 'custom') {
      const start = document.getElementById('statsStartDate')?.value;
      const end = document.getElementById('statsEndDate')?.value;
      if (!start || !end || start > end) throw new Error(tr('请选择有效时间范围'));
      result.set('start', start); result.set('end', end);
    } else result.set('days', days);
    ['provider_id', 'account_id', 'unit', 'window_key', 'status'].forEach(name => {
      const value = root.querySelector(`[name="${name}"]`).value;
      if (value) result.set(name, value);
    });
    if (root.dataset.quotaContext === 'multi') {
      const filters = state.scope === 'admin' ? { user_id: 'multiStatsUser', team_id: 'multiStatsTeam', model_id: 'multiStatsModel', request_source: 'multiStatsSource', workspace_path: 'multiStatsProject' } : { team_id: 'statsTeamFilter', model_id: 'statsModelFilter', request_source: 'statsSourceFilter' };
      Object.entries(filters).forEach(([key, id]) => { const value = document.getElementById(id)?.value; if (value) result.set(key, value); });
    }
    return result;
  }
  async function request(scope, path, query) {
    const response = await fetch(`/api/${scope}/stats/provider-quota${path}?${query}`);
    if (!response.ok) throw new Error(tr(response.status === 403 ? t('无权查看额度') : t('额度数据加载失败，请重试')));
    return response.json();
  }
  function options(root, accounts) {
    const state = states.get(root);
    for (const name of ['provider_id', 'account_id', 'unit', 'window_key']) {
      const el = root.querySelector(`[name="${name}"]`);
      const selected = el.value || (name === 'provider_id' ? state.providerId : '');
      const provider = root.querySelector('[name="provider_id"]').value;
      const map = new Map();
      accounts.forEach(row => {
        if (name === 'account_id' && provider && String(row.provider_id) !== provider) return;
        const id = row[name];
        if (id != null && String(id) !== '') map.set(String(id), name === 'provider_id' ? row.provider_name : name === 'account_id' ? friendly(row.label) : friendly(row[name]));
      });
      if (selected && !map.has(selected)) map.set(selected, selected === state.providerId ? tr('当前供应商') : tr('当前筛选'));
      const html = `<blora-option value="">${esc(tr(({ provider_id: t('全部供应商'), account_id: t('全部账户'), unit: t('全部单位'), window_key: t('全部窗口') })[name]))}</blora-option>` + [...map].map(([id, label]) => `<blora-option value="${esc(id)}">${esc(label || tr('名称未提供'))}</blora-option>`).join('');
      if (el.dataset.quotaOptions !== html) {
        el.innerHTML = html;
        el.dataset.quotaOptions = html;
        el.value = selected;
      }
      if (name === 'provider_id' && state.providerId) el.disabled = true;
    }
  }
  function metric(row, compact = false) {
    if (isWindow(row)) return `<span class="quota-metric-label">${esc(friendly(row.window_key) === '—' ? tr('使用窗口') : friendly(row.window_key))}</span><strong>${esc(percent(row.used_percent))}</strong><span class="quota-note">${esc(tr('已用'))} · ${esc(tr('重置'))} ${esc(date(row.resets_at))}</span>`;
    if (row.kind === 'status' || (!row.kind && ![row.total, row.used, row.remaining].some(finite))) return `<span class="quota-note">${esc(tr('本次未取得有效额度；请查看查询状态。'))}</span>`;
    const unit = row.unit && row.unit !== 'unknown' ? friendly(row.unit) : tr('单位未提供');
    return `<span class="quota-metric-label">${esc(tr('余额'))} · ${esc(unit)}</span><strong>${esc(number(row.remaining, 2))}</strong><span class="quota-note">${esc(tr('剩余'))}${compact ? '' : ` · ${esc(tr('已用'))} ${esc(number(row.used, 2))} / ${esc(tr('总额'))} ${esc(number(row.total, 2))}`}</span>${row.quality?.unknown_used ? `<small class="quota-note">${esc(tr('上游未提供已用和剩余数据'))}</small>` : ''}`;
  }
  function groups(rows) {
    const providers = new Map();
    rows.forEach(row => {
      const key = String(row.provider_id);
      if (!providers.has(key)) providers.set(key, []);
      providers.get(key).push(row);
    });
    return [...providers];
  }
  function providerCards(rows, scope, multi = false, usage = []) {
    return groups(rows).map(([id, accounts]) => {
      const contribution = usage.filter(row => String(row.provider_id) === id);
      const total = key => contribution.length ? contribution.reduce((sum, row) => sum + (finite(row[key]) ? Number(row[key]) : 0), 0) : accounts[0][key];
      // Account rows repeat provider-wide contribution; never sum those rows.
      const related = multi ? `<p class="quota-contribution">${esc(tr('相关请求'))} <strong>${esc(number(total('requests')))}</strong> · Token ${esc(number(total('tokens')))} · ${esc(tr('积分'))} ${esc(number(total('cost'), 2))}</p>` : '';
      const item = row => `<div class="quota-account-item"><div class="quota-account-heading"><span>${esc(friendly(row.label) === '—' ? tr('额度账户') : friendly(row.label))}</span><span class="quota-state" data-state="${esc(row.status || 'unknown')}">${esc(status(row))}</span></div><div class="quota-metric">${metric(row, true)}</div></div>`;
      return `<article class="quota-provider-card" data-quota-provider-id="${esc(id)}"><header><h5><button type="button" class="quota-provider-title" data-quota-action="history" data-provider="${esc(id)}">${esc(accounts[0].provider_name || tr('供应商名称未提供'))}</button></h5><div class="quota-card-actions">${button('cycles', t('查看周期'), `data-provider="${esc(id)}"`)}</div></header>${accounts.slice(0, 3).map(item).join('')}${accounts.length > 3 ? `<details class="quota-account-more"><summary>${esc(tr('更多账户 / 窗口'))} (${accounts.length - 3})</summary>${accounts.slice(3).map(item).join('')}</details>` : ''}${related}</article>`;
    }).join('');
  }
  // Keep each provider title once; repeat an account label only when it changes.
  function overviewCards(rows) {
    return groups(rows).map(([id, accounts]) => {
      const name = accounts[0].provider_name || tr('供应商名称未提供');
      const accountCount = new Set(accounts.map(row => row.account_id)).size;
      let lastAccount;
      const item = row => {
        const showAccount = (accountCount > 1 || (row.label && row.label !== name)) && lastAccount !== row.account_id;
        lastAccount = row.account_id;
        const account = showAccount ? `<div class="quota-overview-account">${esc(row.label || tr('额度账户'))}</div>` : '';
        const note = !['success', 'ok'].includes(row.status) || row.stale ? status(row) : '';
        const cached = row.quality?.cached ? tr('缓存') : '';
        if (!row.kind || row.kind === 'status') return `${account}<div class="quota-overview-empty quota-note">${esc(note || tr('本次未取得有效额度；请查看查询状态。'))}</div>`;
        const window = isWindow(row);
        const label = window ? windowLabel(row) : `${tr('剩余额度')} · ${friendly(row.unit || 'unknown')}`;
        const rawPercent = finite(row.used_percent) ? row.used_percent
          : !window && Number(row.total) > 0 && finite(row.used) ? Number(row.used) / Number(row.total) * 100 : null;
        const pct = Number(rawPercent);
        const progress = finite(rawPercent) ? `<progress class="quota-overview-progress" data-level="${pct >= 90 ? 'high' : pct >= 70 ? 'warn' : 'normal'}" max="100" value="${Math.max(0, Math.min(100, pct))}" aria-label="${esc(`${label} · ${tr('已用')}`)}"></progress>` : '';
        const reset = date(row.resets_at);
        const observed = date(row.observed_at);
        const timing = reset !== '—' ? `${tr('重置')} ${reset}` : observed !== '—' ? `${tr('最后有效观测')} ${observed}` : '';
        return `${account}<div class="quota-overview-row">
          <div class="quota-overview-line"><div class="quota-overview-label"><span>${esc(label)}</span>${timing ? `<span class="quota-note">${esc(timing)}</span>` : ''}</div><strong>${esc(window ? percent(row.used_percent) : number(row.remaining, 2))}</strong>
            ${note || cached ? `<div class="quota-overview-meta quota-note">${esc([note, cached].filter(Boolean).join(' · '))}</div>` : ''}</div>${progress}</div>`;
      };
      return `<article class="quota-provider-card" data-quota-provider-id="${esc(id)}"><header><h5><button type="button" class="quota-provider-title" data-quota-action="history" data-provider="${esc(id)}" title="${esc(tr('额度历史'))}">${esc(name)}</button></h5>${button('cycles', t('查看周期'), `data-provider="${esc(id)}"`)}</header>${accounts.slice(0, 3).map(item).join('')}${accounts.length > 3 ? `<details class="quota-account-more"><summary>${esc(tr('更多账户 / 窗口'))} (${accounts.length - 3})</summary>${accounts.slice(3).map(item).join('')}</details>` : ''}</article>`;
    }).join('');
  }
  function renderCards(root) {
    const state = states.get(root);
    const data = state.data || {};
    const rows = array(data.accounts);
    const providers = groups(rows);
    const limit = state.context === 'overview' ? overviewLimit : window.innerWidth <= 640 ? 3 : 6;
    const visible = new Set((state.expanded ? providers : providers.slice(0, limit)).map(([id]) => id));
    const shown = rows.filter(row => visible.has(String(row.provider_id)));
    const cards = root.querySelector('.quota-accounts');
    cards.innerHTML = !shown.length ? `<p class="quota-note">${esc(tr('当前条件下暂无可见额度账户'))}</p>` : state.context === 'overview' ? overviewCards(shown) : providerCards(shown, state.scope, state.context === 'multi', array(data.usage_trend));
    const more = root.querySelector('.quota-more');
    const restoreFocus = more.contains(document.activeElement);
    more.innerHTML = providers.length > limit ? button('more', state.expanded ? t('收起供应商') : t('展开更多供应商'), `aria-expanded="${state.expanded}"`) : '';
    if (restoreFocus) more.querySelector('button')?.focus({ preventScroll: true });
  }
  function historyTable(rows) {
    const headings = [t('供应商 / 账户'), t('额度 / 窗口'), t('重置时间'), t('查询时间'), t('状态'), t('详情')];
    return `<table><thead><tr>${headings.map(label => `<th scope="col">${esc(tr(label))}</th>`).join('')}</tr></thead><tbody>${rows.map(row => {
      const detail = [[t('有效观测时间'), date(row.observed_at)], [t('最近尝试时间'), date(row.last_attempt_at || row.checked_at)], [t('最近尝试状态'), tr(statuses[row.last_attempt_status || row.status] || t('状态未提供'))]];
      if (!isWindow(row) && row.kind === 'balance') detail.push([t('总额度'), number(row.total, 2)], [t('已用'), number(row.used, 2)], [t('剩余'), number(row.remaining, 2)]);
      return `<tr><td data-label="${esc(tr(headings[0]))}"><strong>${esc(row.provider_name || tr('供应商名称未提供'))}</strong><span class="quota-cell-sub">${esc(friendly(row.label) === '—' ? tr('额度账户') : friendly(row.label))}</span></td><td data-label="${esc(tr(headings[1]))}"><div class="quota-metric">${metric(row)}</div></td><td data-label="${esc(tr(headings[2]))}">${esc(date(row.resets_at))}</td><td data-label="${esc(tr(headings[3]))}">${esc(date(row.checked_at))}</td><td data-label="${esc(tr(headings[4]))}"><span class="quota-state" data-state="${esc(row.status || 'unknown')}">${esc(status(row))}</span></td><td data-label="${esc(tr(headings[5]))}"><details class="quota-row-detail"><summary>${esc(tr('展开'))}</summary><dl>${detail.map(([label, value]) => `<dt>${esc(tr(label))}</dt><dd>${esc(value)}</dd>`).join('')}</dl></details></td></tr>`;
    }).join('')}</tbody></table>`;
  }
  function renderHistoryVisual(root, rows, total) {
    const target = root.querySelector('.quota-history-visual');
    if (!target) return;
    target.replaceChildren();
    const snapshots = array(rows).filter(row => {
      const key = String(row.status || '').toLowerCase();
      return ['success', 'partial', 'ok', 'completed'].includes(key);
    });
    if (!snapshots.length) {
      target.innerHTML = `<p class="quota-history-empty">${esc(tr('当前筛选没有可绘制的成功观测；可展开原始记录查看查询状态。'))}</p>`;
      return;
    }
    const groups = new Map();
    snapshots.forEach(row => {
      const window = isWindow(row);
      const metricKey = window ? 'used_percent' : 'remaining';
      if (!finite(row[metricKey])) return;
      const key = JSON.stringify([row.provider_id, row.account_id, row.kind, row.unit, row.window_key || '']);
      if (!groups.has(key)) groups.set(key, { label: `${row.provider_name || tr('供应商')} / ${row.label || tr('额度账户')}${row.window_key ? ` / ${friendly(row.window_key)}` : ''}`, kind: window ? 'window' : 'balance', unit: window ? '%' : row.unit || 'unknown', rows: [] });
      groups.get(key).rows.push({ date: row.checked_at || row.observed_at, value: Number(row[metricKey]), row });
    });
    const series = [...groups.values()].filter(group => group.rows.length);
    if (!series.length || !window.Chart) {
      target.innerHTML = `<p class="quota-history-empty">${esc(series.length ? tr('图表组件暂不可用，请展开原始记录查看。') : tr('当前页记录没有可绘制的额度数值。'))}</p>`;
      return;
    }
    series.forEach(group => group.rows.sort((a, b) => Date.parse(a.date) - Date.parse(b.date)));
    const timeKey = value => {
      const time = Date.parse(value || '');
      return Number.isFinite(time) ? new Date(time).toISOString() : '';
    };
    const labels = [...new Set(series.flatMap(group => group.rows.map(item => timeKey(item.date)).filter(Boolean)))].sort((a, b) => Date.parse(a) - Date.parse(b));
    const unitText = [...new Set(series.map(group => group.unit))].join(' / ');
    const section = document.createElement('section');
    section.className = 'quota-history-chart-card';
    const heading = document.createElement('div');
    heading.className = 'quota-history-chart-heading';
    heading.innerHTML = `<strong>${esc(tr('额度变化趋势'))}</strong><span>${esc(tr('当前页 {count} 条观测 · 共 {total} 条记录', { count: rows.length, total }))}</span>`;
    const hint = document.createElement('p');
    hint.className = 'quota-note';
    hint.textContent = tr('余额曲线显示剩余额度；窗口曲线显示已用百分比。成功观测按时间连接，查询失败不补值。');
    const chartBox = document.createElement('div');
    chartBox.className = 'quota-history-chart-box';
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', tr('供应商额度历史趋势图'));
    chartBox.append(canvas);
    const legend = document.createElement('div');
    legend.className = 'quota-history-series-list';
    legend.innerHTML = series.map(group => `<span><i class="${group.kind === 'window' ? 'is-window' : 'is-balance'}"></i>${esc(group.label)} · ${esc(group.kind === 'window' ? tr('窗口已用') : tr('余额剩余'))}</span>`).join('');
    section.append(heading, hint, chartBox, legend);
    target.append(section);
    const colors = ['#0f766e', '#6366f1', '#d97706', '#dc2626', '#0891b2', '#7c3aed', '#16a34a', '#be123c'];
    const datasets = series.map((group, index) => ({
      label: `${group.label} · ${group.kind === 'window' ? tr('窗口已用') : tr('余额剩余')} (${group.unit})`,
      data: labels.map(label => {
        const point = group.rows.find(item => timeKey(item.date) === label);
        return point ? point.value : null;
      }),
      borderColor: colors[index % colors.length],
      backgroundColor: colors[index % colors.length],
      borderWidth: 2,
      pointRadius: 2,
      pointHoverRadius: 5,
      tension: 0.18,
      spanGaps: false,
      yAxisID: group.kind === 'window' ? 'yPercent' : 'yAmount'
    }));
    const state = states.get(root);
    state.charts.push(new window.Chart(canvas, {
      type: 'line',
      data: { labels: labels.map(value => date(value)), datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'nearest', intersect: false, axis: 'x' },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: context => `${context.dataset.label}: ${Number(context.raw).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}` } }
        },
        scales: {
          x: { ticks: { maxTicksLimit: 7, maxRotation: 0, minRotation: 0 } },
          yAmount: { type: 'linear', position: 'left', beginAtZero: true, display: series.some(group => group.kind === 'balance'), title: { display: series.some(group => group.kind === 'balance'), text: unitText }, ticks: { callback: value => Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) } },
          yPercent: { type: 'linear', position: 'right', beginAtZero: true, max: 100, display: series.some(group => group.kind === 'window'), title: { display: series.some(group => group.kind === 'window'), text: tr('窗口已用（%）') }, grid: { drawOnChartArea: false }, ticks: { callback: value => `${value}%` } }
        }
      }
    }));
  }

  function renderTrend(root, data) {
    const state = states.get(root);
    const disclosure = root.querySelector('.quota-trend-details');
    if (!disclosure?.open) return;
    destroyCharts(state);
    const metric = root.querySelector('[name="trend_metric"]').value || 'remaining';
    const percentage = ['used_percent', 'percent_change'].includes(metric);
    const rows = array(data.trend).filter(row => finite(row[metric]) && (percentage ? isWindow(row) : !isWindow(row)));
    const target = root.querySelector('.quota-trend');
    target.replaceChildren();
    if (!rows.length || !window.Chart) { target.textContent = tr(rows.length ? t('图表暂不可用，请查看额度历史。') : t('暂无适用的额度趋势，实际查询后开始记录')); return; }
    const units = [...new Set(rows.map(row => percentage ? (metric === 'percent_change' ? tr('百分点') : '%') : row.unit || 'unknown'))];
    units.forEach(unit => {
      const selected = rows.filter(row => percentage || (row.unit || 'unknown') === unit);
      const days = [...new Set(selected.map(row => row.date || row.observed_at).filter(Boolean))].sort();
      const series = new Map();
      selected.forEach(row => {
        const key = JSON.stringify([row.provider_id, row.account_id, row.kind, row.window_key]);
        if (!series.has(key)) series.set(key, []);
        series.get(key).push(row);
      });
      const title = document.createElement('h5'); title.textContent = friendly(unit);
      const box = document.createElement('div'); box.className = 'quota-chart-box';
      const canvas = document.createElement('canvas'); box.append(canvas); target.append(title, box);
      state.charts.push(new window.Chart(canvas, { type: 'line', data: { labels: days, datasets: [...series.values()].map((values, index) => ({ label: `${values[0].provider_name || tr('供应商')} / ${friendly(values[0].label || tr('额度账户'))}${values[0].window_key ? ' / ' + friendly(values[0].window_key) : ''}`, data: days.map(day => { const row = values.find(item => (item.date || item.observed_at) === day); return finite(row?.[metric]) ? Number(row[metric]) : null; }), borderColor: ['#14b8a6', '#6366f1', '#f59e0b', '#ef4444'][index % 4], spanGaps: false })) }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } }, scales: { y: { title: { display: true, text: friendly(unit) } } } } }));
    });
    const coverage = data.coverage || {};
    root.querySelector('.quota-coverage').textContent = `${tr('历史始于')} ${date(coverage.started_at || coverage.first_observed_at)} · ${tr('样本')} ${number(coverage.samples ?? coverage.sample_count)} · ${tr('采样缺口')} ${number(coverage.gaps ?? coverage.gap_count)}`;
    root.querySelector('.quota-events').textContent = tr('额度为上游观测，可能包含平台外使用。不同单位和窗口不可相加；重置、充值和稀疏采样会影响变化。');
  }
  function clear(root) {
    const state = states.get(root);
    destroyCharts(state);
    state.data = null;
    state.cardKey = null;
    state.accounts = [];
    state.page = 1;
    ['.quota-summary', '.quota-cycle-summary > div', '.quota-cycle-summary > summary', '.quota-accounts', '.quota-more', '.quota-trend', '.quota-events', '.quota-coverage', '.quota-history-rows', '.quota-page'].forEach(selector => root.querySelector(selector)?.replaceChildren());
    ['provider_id', 'account_id', 'unit', 'window_key', 'status'].forEach(name => {
      const control = root.querySelector(`[name="${name}"]`);
      control.value = '';
      delete control.dataset.quotaOptions;
    });
    options(root, []);
    root.querySelectorAll('[data-quota-action="prev"], [data-quota-action="next"]').forEach(el => { el.disabled = true; });
  }
  async function load(root) {
    const state = states.get(root);
    if (!state) return;
    const seq = ++state.seq;
    ++state.historySeq;
    const message = root.querySelector('.quota-status');
    if (!state.data) message.textContent = tr('正在加载...');
    if (state.context === 'dialog') root.querySelector('.quota-history-rows').replaceChildren();
    try {
      const data = await request(state.scope, '', params(root));
      if (seq !== state.seq) return;
      state.data = data;
      const accounts = array(data.accounts).filter(row => state.context !== 'multi' || (finite(row.requests) && Number(row.requests) > 0) || array(data.usage_trend).some(item => String(item.provider_id) === String(row.provider_id) && Number(item.requests) > 0));
      state.data = { ...data, accounts };
      if (!state.accounts.length || !root.querySelector('[name="provider_id"]').value) state.accounts = accounts;
      options(root, state.accounts);
      message.textContent = tr(state.context === 'dialog' ? t('查询记录不等同于实时余额；未适用或未提供的数据以破折号显示。') : state.context === 'multi' ? t('选定请求的供应商额度上下文，不代表请求成本分摊；贡献按供应商计一次。') : t('最后有效观测，非实时余额；查询失败时可能保留旧值。'));
      if (state.context === 'dialog') { await history(root); return; }
      if (state.context === 'overview') {
        if (root.closest('#modelLibraryPage, #adminModelLibraryPage')) {
          const section = root.closest('.ml-model-quota-section');
          if (section) section.hidden = !accounts.length;
          const grid = root.closest('#providerQuotaGrid');
          if (grid) window.setBloraState?.('providerQuotaGrid', accounts.length ? 'success' : 'empty');
        }
        summaryRows.set(state.scope, accounts);
        syncSummaries(state.scope);
        const summary = data.summary || {};
        root.querySelector('.quota-summary').innerHTML = [['success', t('正常')], ['low', t('低额度')], ['failed', t('查询失败')], ['stale', t('已过期')]].map(([key, label]) => {
          const count = summary[key] ?? summary[key + '_count'];
          return finite(count) && Number(count) > 0 ? `<div><span>${esc(tr(label))}</span><strong>${esc(number(count))}</strong></div>` : '';
        }).join('');
        root.querySelector('.quota-overview-details').hidden = !accounts.length;
      }
      const cardKey = state.context === 'overview' ? JSON.stringify(accounts) : null;
      if (cardKey == null || cardKey !== state.cardKey) renderCards(root);
      state.cardKey = cardKey;
      renderTrend(root, data);
      if (state.context === 'overview' && accounts.length) cycleSummary(root, seq);
    } catch (error) {
      if (seq !== state.seq) return;
      clear(root);
      if (state.context === 'overview') {
        summaryRows.set(state.scope, []);
        syncSummaries(state.scope);
        const grid = root.closest('#providerQuotaGrid');
        if (grid) window.setBloraState?.('providerQuotaGrid', 'error');
        root.querySelector('.quota-overview-details').hidden = true;
      }
      message.textContent = error.message;
    }
  }
  async function history(root) {
    const state = states.get(root);
    if (state.context !== 'dialog') return;
    const seq = ++state.historySeq;
    const querySeq = state.seq;
    const target = root.querySelector('.quota-history-rows');
    root.querySelector('.quota-history-visual')?.replaceChildren();
    target.textContent = tr('正在加载...');
    root.querySelector('.quota-page').textContent = '';
    root.querySelectorAll('[data-quota-action="prev"], [data-quota-action="next"]').forEach(el => { el.disabled = true; });
    try {
      const query = params(root);
      ['user_id', 'team_id', 'model_id', 'request_source', 'workspace_path', 'api_key_id', 'data_source'].forEach(key => query.delete(key));
      query.set('page', state.page); query.set('limit', '20');
      const data = await request(state.scope, '/history', query);
      if (seq !== state.historySeq || querySeq !== state.seq) return;
      const rows = array(data.rows);
      renderHistoryVisual(root, rows, Number(data.total) || 0);
      target.innerHTML = rows.length ? historyTable(rows) : `<p class="quota-note">${esc(tr('暂无额度历史，实际查询后开始记录'))}</p>`;
      const page = Number(data.page) || state.page;
      const limit = Number(data.limit) || 20;
      const total = Number(data.total) || 0;
      state.page = page;
      root.querySelector('.quota-history-total').textContent = tr('共 {total} 条观测', { total });
      root.querySelector('.quota-page').textContent = tr('第 {page} 页，共 {total} 条', { page, total });
      root.querySelector('[data-quota-action="prev"]').disabled = page <= 1;
      root.querySelector('[data-quota-action="next"]').disabled = page * limit >= total;
    } catch (error) {
      if (seq !== state.historySeq || querySeq !== state.seq) return;
      clear(root);
      target.textContent = error.message;
      root.querySelector('.quota-status').textContent = error.message;
    }
  }
  function openCycles(root, providerId = '', accountId = '') {
    const state = states.get(root);
    try {
      const query = params(root);
      if (providerId) query.set('provider_id', providerId);
      if (accountId) query.set('account_id', accountId);
      window.CrewRouterQuotaCycleReport?.open(state.scope, query, state.accounts);
    } catch (error) { root.querySelector('.quota-status').textContent = error.message; }
  }
  async function cycleSummary(root, seq) {
    const state = states.get(root), target = root.querySelector('.quota-cycle-summary');
    target.querySelector('summary').textContent = tr('周期状态');
    target.querySelector('div').textContent = tr('正在加载周期状态...');
    target.setAttribute('aria-busy', 'true');
    try {
      const query = params(root);
      ['user_id', 'team_id', 'model_id', 'request_source', 'workspace_path', 'api_key_id', 'data_source', 'status'].forEach(key => query.delete(key));
      query.set('page', '1'); query.set('limit', '20');
      const data = await request(state.scope, '/cycles', query);
      if (seq !== state.seq) return;
      const labels = { complete: t('完整周期'), partial: t('部分周期'), pending_reconciliation: t('待对账'), pending: t('待对账'), open: t('进行中'), active: t('进行中'), exhausted_pending_reconciliation: t('待对账'), reset_before_exhaustion: t('重置前未耗尽'), adjusted: t('额度调整'), invalidated: t('报告失效') };
      target.querySelector('summary').textContent = tr('周期状态') + ' · ' + number(data.total);
      target.querySelector('div').innerHTML = array(data.rows).map(row => `<p class="quota-note">${esc(row.provider_name || state.accounts.find(r => String(r.account_id) === String(row.account_id))?.provider_name || tr('供应商'))} / ${esc(row.account_label || row.label || state.accounts.find(r => String(r.account_id) === String(row.account_id))?.label || tr('额度账户'))} · ${esc(tr(labels[row.state || row.status] || t('状态未提供')))}</p>`).join('') + button('cycles', t('查看周期'));
      target.removeAttribute('aria-busy');
    } catch (error) {
      if (seq !== state.seq) return;
      target.querySelector('div').textContent = error.message;
      target.removeAttribute('aria-busy');
      if (error.message === tr('无权查看额度')) { clear(root); root.querySelector('.quota-status').textContent = error.message; }
    }
  }
  async function refreshOverview(root, control) {
    const refreshStatus = root.querySelector('.quota-refresh-status');
    control.disabled = true;
    control.setAttribute('aria-busy', 'true');
    refreshStatus.textContent = tr('正在刷新供应商额度，请稍候...');
    try {
      const { scope } = states.get(root);
      const response = await fetch(`/api/${scope}/providers/quota/refresh`, { method: 'POST' });
      if (!response.ok) throw new Error();
      const data = await response.json();
      const failed = scope === 'admin' ? data.failed : array(data.providers).filter(provider => ['failed', 'error'].includes(provider.status) || provider.error || provider.history?.recorded === false).length;
      const total = scope === 'admin' ? data.total : array(data.providers).length;
      await load(root);
      refreshStatus.textContent = failed ? `${tr(failed === total ? '刷新失败' : '部分成功')} (${failed}/${total})` : '';
    } catch (_) {
      refreshStatus.textContent = tr('刷新失败');
    } finally {
      control.disabled = false;
      control.removeAttribute('aria-busy');
    }
  }
  function summaryHtml(providerId, rows, scope) {
    const name = rows[0]?.provider_name || tr('供应商名称未提供');
    const lines = rows.slice(0, 3).map(row => {
      const window = isWindow(row);
      const label = window ? windowLabel(row) : `${tr('剩余额度')} · ${friendly(row.unit || 'unknown')}`;
      const rawPercent = finite(row.used_percent) ? row.used_percent
        : !window && Number(row.total) > 0 && finite(row.used) ? Number(row.used) / Number(row.total) * 100 : null;
      const value = window ? percent(rawPercent) : number(row.remaining, 2);
      const progress = window && finite(rawPercent)
        ? `<progress class="quota-overview-progress" data-level="${Number(rawPercent) >= 90 ? 'high' : Number(rawPercent) >= 70 ? 'warn' : 'normal'}" max="100" value="${Math.max(0, Math.min(100, Number(rawPercent)))}" aria-label="${esc(`${label} · ${tr('已用')}`)}"></progress>` : '';
      const meta = !['success', 'ok'].includes(row.status) || row.stale ? `<span class="quota-note">${esc(status(row))}</span>` : '';
      return `<div class="quota-summary-line"><span>${esc(label)}</span><strong>${esc(value)}</strong>${meta}${progress}</div>`;
    }).join('');
    const more = rows.length > 3 ? `<span class="quota-note">${esc(tr('+ {count} 项', { count: rows.length - 3 }))}</span>` : '';
    return `<div class="quota-summary-card"><button type="button" class="quota-summary-provider" data-quota-summary-history data-provider="${esc(providerId)}" data-scope="${esc(scope)}" title="${esc(tr('查看额度历史：{name}', { name }))}">${esc(name)}</button><div class="quota-summary-lines">${lines}</div>${more}</div>`;
  }
  function syncSummaries(scope) {
    const rows = summaryRows.get(scope);
    if (!rows) return;
    const grouped = new Map(groups(rows));
    document.querySelectorAll(`[data-provider-quota-summary][data-provider-id]`).forEach(host => {
      const page = host.closest(scope === 'admin' ? '#adminModelLibraryPage' : '#modelLibraryPage');
      if (!page) return;
      const id = String(host.dataset.providerId || '');
      const matches = grouped.get(id) || [];
      host.innerHTML = matches.length ? summaryHtml(id, matches, scope) : '';
      host.hidden = !matches.length;
    });
  }
  document.addEventListener('click', event => {
    const control = event.target.closest('[data-quota-summary-history]');
    if (control) open(control.dataset.scope, control.dataset.provider || '');
  });
  function refresh(scope) {
    document.querySelectorAll(`[data-quota-scope="${scope}"]`).forEach(root => {
      if (root.hidden || !root.closest('.page.active') || root.closest('.stats-tab-content')?.style.display === 'none') return;
      mount(root, scope);
      const state = states.get(root);
      const inStatsPage = !!root.closest(`#${scope === 'admin' ? 'adminStatsPage' : 'statsPage'}`);
      const selectedProvider = inStatsPage && scope === 'user' ? document.getElementById('statsProviderFilter')?.value
        : inStatsPage && state.context === 'multi' ? document.getElementById('multiStatsProvider')?.value : undefined;
      if (state.context !== 'dialog' && selectedProvider !== undefined && state.externalProvider !== selectedProvider) {
        root.querySelector('[name="provider_id"]').value = selectedProvider;
        root.querySelector('[name="account_id"]').value = '';
        state.externalProvider = selectedProvider;
      }
      try {
        const key = params(root).toString();
        if (state.pendingRefresh && state.inFlightKey === key) return;
        if (state.queryKey !== key) { state.page = 1; state.expanded = false; state.cardKey = null; }
        state.queryKey = state.inFlightKey = key;
      } catch (_) { state.page = 1; state.inFlightKey = null; }
      const pending = state.pendingRefresh = load(root);
      pending.finally(() => { if (state.pendingRefresh === pending) state.pendingRefresh = null; });
    });
  }
  function open(scope, providerId = '', accountId = '') {
    let dialog = document.getElementById('quotaHistoryDialog');
    if (!dialog) {
      dialog = document.createElement('blora-dialog'); dialog.id = 'quotaHistoryDialog'; dialog.classList.add('lg-scope');
      dialog.innerHTML = `<div class="modal-content"><div class="modal-header"><h3>${esc(tr('额度历史'))}</h3><button type="button" class="modal-close" aria-label="${esc(tr('关闭'))}">&times;</button></div><div class="modal-body"><section></section></div></div>`;
      document.body.append(dialog);
      dialog.querySelector('button').addEventListener('click', () => dialog.close ? dialog.close() : dialog.removeAttribute('open'));
    }
    const oldRoot = dialog.querySelector('section');
    const oldState = states.get(oldRoot);
    if (oldState) { ++oldState.seq; ++oldState.historySeq; destroyCharts(oldState); oldState.dispose(); }
    const root = document.createElement('section'); root.dataset.quotaContext = 'dialog'; oldRoot.replaceWith(root);
    mount(root, scope, providerId);
    root.querySelector('[name="account_id"]').value = String(accountId || '');
    options(root, []);
    if (dialog.show) dialog.show(); else dialog.setAttribute('open', '');
    load(root);
  }
  async function detail(root, scope, providerId) {
    if (!root) return;
    const seq = Number(root.dataset.quotaSeq || 0) + 1;
    root.dataset.quotaSeq = seq;
    root.classList.add('quota-analysis');
    root.textContent = tr('正在加载最后有效观测...');
    try {
      const data = await request(scope, '', new URLSearchParams({ days: '30', provider_id: providerId }));
      if (Number(root.dataset.quotaSeq) !== seq) return;
      const rows = array(data.accounts);
      root.innerHTML = `<h5>${esc(tr('最后有效观测'))}</h5><p class="quota-note">${esc(tr('最近查询失败时保留有效观测；这不是实时余额。'))}</p><div class="quota-provider-grid">${rows.length ? providerCards(rows, scope) : esc(tr('暂无有效额度观测'))}</div>`;
      root.querySelectorAll('[data-quota-action="history"]').forEach(el => el.addEventListener('click', () => open(scope, el.dataset.provider)));
      root.querySelectorAll('[data-quota-action="cycles"]').forEach(el => el.addEventListener('click', () => window.CrewRouterQuotaCycleReport?.open(scope, new URLSearchParams({ days: '30', provider_id: el.dataset.provider }), rows)));
    } catch (error) { if (Number(root.dataset.quotaSeq) === seq) root.textContent = error.message; }
  }
  window.CrewRouterQuotaStats = { refresh, open, detail, syncSummaries };
})();
