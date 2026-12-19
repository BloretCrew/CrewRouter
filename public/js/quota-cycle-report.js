(function () {
  'use strict';
  const tr = (key, vars) => window.I18N?.t(key, vars) || key.replace(/\{(\w+)\}/g, (_, name) => vars?.[name] ?? `{${name}}`);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const rows = value => Array.isArray(value) ? value : [];
  const num = value => value == null || value === '' || !Number.isFinite(Number(value)) ? '—' : Number(value).toLocaleString(window.I18N?.lang === 'en' ? 'en-US' : 'zh-CN', { maximumFractionDigits: 2 });
  const date = value => !value || Number.isNaN(new Date(value).getTime()) ? '—' : CRTime.formatTime(value);
  const modelDisplay = (value, model = {}) => {
    const identity = { ...model, name: value ?? model.name ?? model.model ?? model.model_id ?? '' };
    const rendered = window.ModelIcon?.modelDisplayHtml?.(identity, identity.name || '—', { className: 'model-inline-icon', escape: esc });
    return rendered || esc(identity.name || '—');
  };
  const statusLabels = { complete: t('完整周期'), partial: t('部分周期'), pending: t('待对账'), pending_reconciliation: t('待对账'), open: t('进行中'), active: t('进行中'), exhausted_pending_reconciliation: t('待对账'), reset_before_exhaustion: t('重置前未耗尽'), adjusted: t('额度调整'), invalidated: t('报告失效'), adjustment: t('额度调整'), topup: t('充值'), unchanged: t('额度未变化'), unknown: t('状态未提供'), cancelled: t('已取消'), rate_limited: t('采集限流'), unsupported: t('不支持采集'), running: t('进行中'), certain: t('确定关联'), candidate: t('候选关联'), reset: t('重置'), exhausted: t('额度耗尽'), increase: t('额度增加'), consumption: t('观测消耗'), initial: t('首次观测'), correction: t('观测修订'), gap: t('采样缺口'), success: t('正常'), failed: t('查询失败'), error: t('查询失败') };
  const windowLabel = value => tr(({ rolling: t('滚动窗口'), monthly: t('每月'), weekly: t('每周'), daily: t('每日'), primary: t('主要窗口'), secondary: t('次要窗口'), seven_day: t('7 天'), five_hour: t('5 小时'), percent: t('使用率') })[value] || value || '—');
  const label = value => tr(statusLabels[value] || t('状态未提供'));
  const button = (action, text, attrs = '') => `<button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-cycle-action="${action}" ${attrs}>${esc(tr(text))}</button>`;
  const badge = cycle => `<span class="cycle-badge" data-state="${esc(cycle.state || cycle.status || 'partial')}">${esc(label(cycle.state || cycle.status))}</span>`;
  function table(headings, values) {
    if (!values.length) return `<p class="quota-note">${esc(tr('当前条件下暂无周期数据'))}</p>`;
    return `<div class="cycle-table-wrap"><table><thead><tr>${headings.map(h => `<th scope="col">${esc(tr(h))}</th>`).join('')}</tr></thead><tbody>${values.map(cells => `<tr>${cells.map((cell, i) => `<td data-label="${esc(tr(headings[i]))}">${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  function metrics(values) { return `<dl class="cycle-metrics">${values.map(([key, value]) => `<div><dt>${esc(tr(key))}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`; }
  function pager(kind, data) {
    const page = Number(data.page) || 1, limit = Number(data.limit) || 20, total = Number(data.total) || 0;
    return `<div class="cycle-pagination">${button(kind + '-prev', t('上一页'), page <= 1 ? 'disabled' : '')}<span>${esc(tr('第 {page} 页，共 {total} 条', { page, total }))}</span>${button(kind + '-next', t('下一页'), page * limit >= total ? 'disabled' : '')}</div>`;
  }
  let active;
  function clear(state) {
    ++state.seq; state.controller?.abort();
    state.cycle = null;
    state.accounts = []; state.dimensions = {}; state.report = null; state.attemptRows = [];
    state.root.querySelector('.cycle-list').replaceChildren();
    state.root.querySelector('.cycle-report').replaceChildren();
    state.root.querySelector('.cycle-filters').replaceChildren();
  }
  async function request(state, path, query, signal) {
    const response = await fetch(`/api/${state.scope}/stats/provider-quota/cycles${path}?${query}`, { signal });
    if (!response.ok) {
      const error = new Error(tr(response.status === 403 ? t('无权查看额度') : t('额度数据加载失败，请重试')));
      error.denied = response.status === 403;
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  function query(state) {
    const result = new URLSearchParams(state.query);
    ['user_id', 'team_id', 'model_id', 'request_source', 'workspace_path', 'api_key_id', 'data_source', 'status', 'page', 'limit'].forEach(key => result.delete(key));
    state.root.querySelectorAll('.cycle-filters blora-select').forEach(el => { const name = el.getAttribute('name'); if (el.value) result.set(name, el.value); else result.delete(name); });
    return result;
  }
  async function run(state, work) {
    state.controller?.abort();
    const seq = ++state.seq;
    state.root.querySelector('.cycle-status').textContent = tr('正在加载...');
    try {
      const apply = await work();
      if (active !== state || seq !== state.seq) return;
      apply();
      state.root.querySelector('.cycle-status').textContent = '';
    } catch (error) {
      if (active !== state || seq !== state.seq) return;
      if (error.denied) clear(state);
      state.root.querySelector('.cycle-status').textContent = error.message;
    }
  }
  function list(state) {
    state.cycle = null; state.report = null; state.dimensions = {}; state.attemptRows = [];
    state.root.querySelector('.cycle-report').replaceChildren();
    state.root.querySelector('.cycle-list').replaceChildren();
    return run(state, async () => {
      const q = query(state); q.set('page', state.page); q.set('limit', '20');
      const data = await request(state, '', q);
      return () => {
        state.page = Number(data.page) || state.page;
        const items = rows(data.rows);
        state.root.querySelector('.cycle-list').innerHTML = items.length ? `<div class="cycle-list-heading"><div><h4>${esc(tr('周期记录'))}</h4><p>${esc(tr('按周期查看额度状态与起止时间'))}</p></div><span>${esc(tr('共 {total} 个周期', { total: Number(data.total) || 0 }))}</span></div><div class="cycle-list-grid">${items.map(c => {
          const provider = c.provider_name || state.accounts.find(r => String(r.account_id) === String(c.account_id))?.provider_name || tr('供应商名称未提供');
          const account = c.account_label || c.label || state.accounts.find(r => String(r.account_id) === String(c.account_id))?.label || c.account_id;
          const startAt = date(c.started_at), endAt = date(c.ended_at);
          return `<article class="cycle-list-card"><div class="cycle-list-card-heading"><div><strong>${esc(provider)}</strong>${account && account !== provider ? `<span>${esc(account)}</span>` : ''}</div>${badge(c)}</div><dl class="cycle-list-facts"><div><dt>${esc(tr('额度窗口'))}</dt><dd>${esc(windowLabel(c.window_key || c.unit))}</dd></div><div><dt>${esc(tr('周期开始'))}</dt><dd>${esc(startAt)}</dd></div><div><dt>${esc(tr('周期结束'))}</dt><dd>${esc(endAt)}</dd></div></dl><div class="cycle-list-card-footer">${button('report', t('查看周期报告'), `data-id="${esc(c.id)}"`)}</div></article>`;
        }).join('')}</div>${pager('list', data)}` : `<div class="cycle-list-empty">${esc(tr('当前条件下暂无周期数据'))}</div>`;
      };
    });
  }
  function quotaChart(cycle, samples) {
    const valid = samples.filter(sample => {
      const status = sample.status || sample.quality?.status;
      return sample.used_percent != null && Number.isFinite(Number(sample.used_percent)) && (!status || status === 'success' || status === 'ok');
    }).map(sample => ({ at: new Date(sample.observed_at).getTime(), value: Math.max(0, Math.min(100, Number(sample.used_percent))) }))
      .filter(sample => Number.isFinite(sample.at)).sort((a, b) => a.at - b.at);
    const cycleStart = cycle.start_percent == null ? null : Number(cycle.start_percent);
    const cycleEnd = cycle.end_percent == null ? null : Number(cycle.end_percent);
    const start = Number.isFinite(cycleStart) ? Math.max(0, Math.min(100, cycleStart)) : valid[0]?.value ?? null;
    const end = Number.isFinite(cycleEnd) ? Math.max(0, Math.min(100, cycleEnd)) : null;
    const current = end ?? valid.at(-1)?.value ?? start;
    const progress = current == null ? 0 : current;
    const points = valid.map((sample, index) => {
      const x = valid.length < 2 ? 50 : 12 + index / (valid.length - 1) * 76;
      const y = 90 - sample.value * 0.72;
      return { x, y, value: sample.value };
    });
    const line = points.map(point => `${point.x},${point.y}`).join(' ');
    const hasTrend = points.length > 1;
    const trendContent = hasTrend
      ? `<svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="${esc(tr('使用率随时间变化'))}"><line x1="12" y1="18" x2="88" y2="18"/><line x1="12" y1="54" x2="88" y2="54"/><line x1="12" y1="90" x2="88" y2="90"/><polyline points="${line}"/>${points.map(point => `<circle cx="${point.x}" cy="${point.y}" r="1.7"><title>${esc(num(point.value))}%</title></circle>`).join('')}</svg><div class="cycle-chart-axis"><span>100%</span><span>50%</span><span>0%</span></div><div class="cycle-chart-dates"><span>${esc(date(valid[0].at))}</span><span>${esc(date(valid.at(-1).at))}</span></div>`
      : `<p class="cycle-chart-empty">${esc(tr(valid.length ? t('目前只有 1 个有效观测，暂不能形成趋势线') : t('暂无有效使用率观测')))}${valid.length ? `<strong>${esc(num(valid[0].value))}%</strong><time>${esc(date(valid[0].at))}</time>` : ''}</p>`;
    return `<section class="cycle-quota-visual${hasTrend ? '' : ' is-sparse'}" aria-label="${esc(tr('周期额度可视化'))}">
      <div class="cycle-quota-current"><div><span>${esc(tr('当前使用率'))}</span><strong>${current == null ? '—' : `${esc(num(current))}%`}</strong><small>${esc(tr('周期起始'))} ${start == null ? '—' : `${esc(num(start))}%`} · ${esc(tr('有效观测'))} ${valid.length}</small></div><div class="cycle-quota-track" role="img" aria-label="${esc(current == null ? tr('暂无使用率数据') : tr('额度使用率 {value}%', { value: num(current) }))}"><span style="width:${progress}%"></span></div></div>
      <div class="cycle-quota-trend"><div class="cycle-chart-heading"><strong>${esc(tr('使用率变化'))}</strong><span>${esc(tr('{count} 个有效观测', { count: valid.length }))}</span></div>${trendContent}</div>
    </section>`;
  }
  function renderReport(state, data, intervals) {
    const c = data.cycle || {}, s = data.summary || {}, coverage = data.coverage || {};
    const samples = rows(data.samples).length ? data.samples : [...new Map([c.initial_snapshot, ...rows(intervals.rows).flatMap(r => [r.before_snapshot, r.after_snapshot]), c.final_snapshot].filter(Boolean).map(r => [r.observed_at, r])).values()];
    state.dimensions = data.dimensions || {}; state.dimension = 'user'; state.rank = 'attempts';
    const account = state.accounts.find(r => String(r.account_id) === String(c.account_id));
    state.report = data; state.cycle = c; state.intervalPage = Number(intervals.page) || 1;
    state.root.querySelector('.cycle-report').innerHTML = `<header class="cycle-report-heading"><h4>${esc(tr('周期报告'))}</h4>${badge(c)}${button('export', t('导出 JSON'))}</header><div class="cycle-export-status" role="status"></div>
      <p class="quota-note">${esc(account?.provider_name || c.provider_name || tr('供应商'))} / ${esc(account?.label || c.account_id)} · ${esc(date(c.started_at))} – ${esc(date(c.ended_at))} · ${esc(tr('报告版本'))} ${esc(num(data.report_version || c.report_version || c.version))}</p>
      <p class="cycle-disclaimer">${esc(tr('观测额度变化不是精确请求成本；平台外使用、采样缺口与重置会影响归因。'))}</p>
      ${quotaChart(c, samples)}${metrics([[t('观测消耗'), num(s.observed_consumption ?? data.quota?.observed_consumption)], [t('相关请求'), num(s.requests ?? s.attempt_count ?? s.attempts)], ['Token', num(s.tokens ?? s.total_tokens)], [t('积分'), num(s.cost ?? s.points)], [t('样本'), num(coverage.sample_count ?? coverage.samples ?? c.quality?.samples ?? samples.length)], [t('采样缺口'), num(coverage.gap_count ?? coverage.gaps ?? c.quality?.gaps)]])}<details class="cycle-report-statistics"><summary>${esc(tr('详尽统计与覆盖质量'))}</summary>${metrics([[t('逻辑请求'), num(s.logical_requests)], [t('成功'), num(s.success)], [t('失败'), num(s.failed)], [t('已取消'), num(s.cancelled)], [t('重试'), num(s.retries)], [t('流式'), num(s.streaming)], [t('确定关联'), num(s.certain)], [t('候选关联'), num(s.candidate)], [t('待对账'), num(s.pending)], [t('输入 Token'), num(s.input_tokens)], [t('输出 Token'), num(s.output_tokens)], [t('缓存读取 Token'), num(s.cache_read_tokens)], [t('缓存创建 Token'), num(s.cache_creation_tokens)], [t('加权 Token'), num(s.weighted_tokens)], [t('未知用量'), num(s.unknown_usage)], [t('估算用量'), num(s.estimated_usage)], [t('P50 / P95 / P99（毫秒）'), [s.latency_ms?.p50, s.latency_ms?.p95, s.latency_ms?.p99].map(num).join(' / ')], [t('每秒请求'), num(s.throughput_per_second)], [t('首次请求'), date(s.first_request_at)], [t('末次请求'), date(s.last_request_at)], [t('使用率变化（百分点）'), num(data.quota?.percent_change)], [t('失败采样'), num(coverage.failed_samples)], [t('不支持采样'), num(coverage.unsupported_samples)], [t('缺失采样'), num(coverage.missing_samples)], [t('缓存采样'), num(coverage.cached_samples)], [t('请求后补采基线'), num(coverage.post_start_baselines)], [t('期初使用率'), c.start_percent == null ? '—' : num(c.start_percent) + '%'], [t('期末使用率'), c.end_percent == null ? '—' : num(c.end_percent) + '%'], [t('耗尽时间'), date(c.exhausted_at)], [t('对账确认时间'), date(c.confirmed_at)]])}</details>
      <p class="quota-note">${esc(tr(coverage.platform_requests_complete ? t('平台请求覆盖完整') : t('平台请求覆盖未确认')))} · ${esc(tr(c.inferred ? t('推断周期边界') : t('观测周期边界')))}</p><section><h5>${esc(tr('变化时间线'))}</h5><div class="cycle-intervals">${timeline(intervals)}</div></section>
      <section><h5>${esc(tr('用户贡献'))}</h5><div class="cycle-contribution-controls"><label>${esc(tr('贡献维度'))}<blora-select name="contribution_dimension">${Object.entries({ user: t('用户'), team: 'Team', model: t('模型'), project: t('项目'), client: t('客户端'), key: '平台 Key', session: t('会话') }).map(([key, text]) => `<blora-option value="${key}">${esc(tr(text))}</blora-option>`).join('')}</blora-select></label><label>${esc(tr('排序指标'))}<blora-select name="contribution_rank"><blora-option value="attempts">${esc(tr('相关请求'))}</blora-option><blora-option value="total_tokens">Token</blora-option><blora-option value="points">${esc(tr('积分'))}</blora-option></blora-select></label></div><div class="cycle-contributors"></div></section>
      <section><h5>${esc(tr('请求尝试明细'))}</h5><div class="cycle-requests"></div></section>
      <details class="cycle-samples"><summary>${esc(tr('观测样本'))}</summary>${table([t('有效观测时间'), t('状态'), t('已用'), t('剩余'), t('使用率')], samples.map(r => [esc(date(r.observed_at)), esc(label(r.status)), esc(num(r.used)), esc(num(r.remaining)), r.used_percent == null ? '—' : esc(num(r.used_percent)) + '%']))}</details>`;
  }
  function renderContributors(state) {
    const names = { user: t('用户'), team: 'Team', model: t('模型'), project: t('项目'), client: t('客户端'), key: '平台 Key', session: t('会话') };
    const entries = rows(state.dimensions[state.dimension]).slice().sort((a, b) => Number(b[state.rank] || 0) - Number(a[state.rank] || 0));
    state.root.querySelector('.cycle-contributors').innerHTML = table([names[state.dimension], t('相关请求'), 'Token', t('积分'), t('请求占比'), t('Token 占比'), t('积分占比')], entries.map(r => {
      const label = state.dimension === 'model'
        ? modelDisplay(r.key ?? r.model_name ?? r.model, r)
        : esc(r.key ?? '—');
      return [label, esc(num(r.attempts)), esc(num(r.total_tokens)), esc(num(r.points)), ...['request_share', 'token_share', 'points_share'].map(key => r[key] == null ? '—' : esc(num(r[key] * 100)) + '%')];
    }));
  }
  function requestSamples(state, attemptId) {
    const row = state.attemptRows.find(r => String(r.attempt_id || r.snapshot?.id) === attemptId);
    if (!row) return;
    const sampleRows = rows(row.samples).flatMap(sample => {
      const snap = sample.normalized_snapshot || sample.snapshot || {};
      return (rows(snap.items).length ? snap.items : [snap]).map(item => [esc(tr(sample.phase === 'terminal' ? t('请求后') : t('请求前'))), esc(label(sample.status || sample.quality?.status || snap.status)), esc(date(snap.observed_at)), esc(windowLabel(item.window_key || item.unit)), esc(num(item.used)), esc(num(item.remaining)), item.used_percent == null ? '—' : esc(num(item.used_percent)) + '%', esc(num(sample.sample_age_ms)), esc(sample.reused ? tr('缓存') : tr('实际观测'))]);
    });
    state.root.querySelector('.cycle-attempt-samples').innerHTML = `<h5>${esc(tr('请求前后样本'))} · ${esc(attemptId)}</h5>${table([t('采集阶段'), t('状态'), t('有效观测时间'), t('窗口'), t('已用'), t('剩余'), t('使用率'), t('样本年龄（毫秒）'), t('来源')], sampleRows)}`;
    state.root.querySelector('.cycle-attempt-samples').scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
  const EXPORT_PAGE_SIZE = 200;
  const EXPORT_MAX_PAGES = 200;
  const changedExport = () => new Error(tr('导出期间数据发生变化，请重试'));

  function appendExportPage(data, { page, total, collected, ids }) {
    const expectedCount = Math.min(EXPORT_PAGE_SIZE, total - collected.length);
    if (Number(data.page) !== page || Number(data.limit) !== EXPORT_PAGE_SIZE || Number(data.total) !== total ||
        !Array.isArray(data.rows) || data.rows.length !== expectedCount) throw changedExport();
    for (const row of data.rows) {
      const id = row?.attempt_id || row?.snapshot?.id;
      if (typeof id !== 'string' || !id || ids.has(id)) throw changedExport();
      ids.add(id);
      collected.push(row);
    }
  }

  async function exportAll(state) {
    state.controller?.abort();
    const controller = state.controller = new AbortController(), seq = ++state.seq, id = state.id;
    const target = state.root.querySelector('.cycle-export-status');
    const valid = () => active === state && seq === state.seq && !controller.signal.aborted;
    target.innerHTML = button('cancel-export', t('取消导出'));
    try {
      const path = '/' + encodeURIComponent(id);
      const q = query(state);
      const payload = await request(state, path, q, controller.signal);
      if (!valid()) return;
      const version = Number(payload.report_version ?? payload.cycle?.version);
      if (!Number.isSafeInteger(version) || version < 1) throw changedExport();
      q.set('expected_version', version);
      q.set('limit', EXPORT_PAGE_SIZE);
      const collected = [], ids = new Set();
      let total;
      for (let page = 1; total === undefined || collected.length < total; page++) {
        q.set('page', page);
        const data = await request(state, path + '/requests', q, controller.signal);
        if (!valid()) return;
        if (page === 1) {
          total = Number(data.total);
          if (data.total == null || !Number.isSafeInteger(total) || total < 0 || total > EXPORT_PAGE_SIZE * EXPORT_MAX_PAGES) throw new Error(tr('导出超过安全范围，请缩小日期范围'));
        }
        appendExportPage(data, { page, total, collected, ids });
        if (collected.length < total) target.innerHTML = `<span>${esc(tr('正在导出 {count} / {total}', { count: collected.length, total }))}</span>${button('cancel-export', t('取消导出'))}`;
      }
      const complete = { ...payload, requests: { rows: collected, total, page: 1, limit: total }, export_paged: false, export_complete: true };
      const url = URL.createObjectURL(new Blob([JSON.stringify(complete, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = `quota-cycle-${id}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      target.textContent = tr('已导出全部 {total} 条请求', { total });
    } catch (error) {
      if (!valid()) return;
      const message = error.status === 409 ? tr('导出期间数据发生变化，请重试') : error.message;
      if (error.denied) clear(state);
      else target.textContent = message;
      state.root.querySelector('.cycle-status').textContent = message;
    }
  }
  function timeline(data) {
    return `<ol class="cycle-timeline">${rows(data.rows).map(r => `<li><time>${esc(date(r.started_at))} – ${esc(date(r.ended_at))}</time><strong>${esc(label(r.event || r.kind || r.status))}</strong><span>${esc(tr('观测消耗'))} ${esc(num(r.observed_consumption))} · ${esc(tr('相关请求'))} ${esc(num(r.requests ?? r.attempt_count ?? r.summary?.attempts))}</span></li>`).join('') || `<li>${esc(tr('当前条件下暂无周期数据'))}</li>`}</ol>${pager('intervals', data)}`;
  }
  function intervals(state) {
    state.root.querySelector('.cycle-intervals').replaceChildren();
    return run(state, async () => {
      const q = query(state); q.set('page', state.intervalPage); q.set('limit', '20');
      const data = await request(state, '/' + encodeURIComponent(state.id) + '/intervals', q);
      return () => { state.intervalPage = Number(data.page) || state.intervalPage; state.root.querySelector('.cycle-intervals').innerHTML = timeline(data); };
    });
  }
  function report(state, id) {
    state.id = id; state.requestPage = 1;
    state.root.querySelector('.cycle-report').replaceChildren();
    return run(state, async () => {
      const q = query(state), path = '/' + encodeURIComponent(id);
      const [data, intervals, attempts] = await Promise.all([request(state, path, q), request(state, path + '/intervals', q), request(state, path + '/requests', new URLSearchParams([...q, ['page', '1'], ['limit', '20']]))]);
      return () => { renderReport(state, data, intervals); state.root.querySelector('[name="contribution_dimension"]').value = 'user'; state.root.querySelector('[name="contribution_rank"]').value = 'attempts'; renderContributors(state); renderRequests(state, attempts); state.root.querySelector('.cycle-report').scrollIntoView({ block: 'start', behavior: 'instant' }); };
    });
  }
  function renderRequests(state, data) {
    state.requestPage = Number(data.page) || state.requestPage; state.attemptRows = rows(data.rows);
    state.root.querySelector('.cycle-requests').innerHTML = table([t('请求时间'), t('尝试 / 关联'), t('用户'), t('模型'), t('状态'), 'Token', t('积分'), t('详情')], rows(data.rows).map(row => {
      const r = { ...row, ...row.snapshot };
      const modelLabel = r.model_name || r.model || r.model_id || '—';
      const modelIdentity = {
        ...r,
        name: modelLabel,
        model_id: r.model_id || r.model,
        series: r.model_series || r.series,
        alias: r.model_alias || r.alias,
        upstream_model_id: r.model_upstream_model_id || r.upstream_model_id,
        provider_name: r.model_provider_name || r.provider_name,
        provider_base_url: r.model_provider_base_url || r.provider_base_url,
        icon_url: r.model_icon_url || r.icon_url,
        series_icon_url: r.model_series_icon_url || r.series_icon_url,
      };
      return [esc(date(r.started_at || r.created_at)), esc(r.attempt_id || r.id || '—') + `<small>${esc(label(r.relation))}</small>`, esc(r.user_name || r.username || r.user_id || r.key || '—'), modelDisplay(modelLabel, modelIdentity), esc(label(r.status)), esc(num(r.total_tokens ?? r.tokens)), esc(num(r.cost ?? r.points)), button('attempt-samples', t('请求前后样本'), `data-attempt="${esc(row.attempt_id || row.snapshot?.id)}"`)];
    })) + pager('requests', data) + '<div class="cycle-attempt-samples"></div>';
  }
  function requests(state) {
    state.root.querySelector('.cycle-requests').replaceChildren();
    return run(state, async () => {
      const q = query(state); q.set('page', state.requestPage); q.set('limit', '20');
      const data = await request(state, '/' + encodeURIComponent(state.id) + '/requests', q);
      return () => renderRequests(state, data);
    });
  }
  function open(scope, initial = {}, accounts = []) {
    let dialog = document.getElementById('quotaCycleDialog');
    if (!dialog) {
      dialog = document.createElement('blora-dialog'); dialog.id = 'quotaCycleDialog'; dialog.classList.add('lg-scope'); document.body.append(dialog);
      dialog.addEventListener('click', event => {
        const el = event.target.closest('[data-cycle-action]'); if (!el || !active) return;
        const state = active, action = el.dataset.cycleAction;
        if (action === 'apply') { state.page = 1; list(state); }
        else if (action === 'report') report(state, el.dataset.id);
        else if (action.startsWith('list-')) { state.page = Math.max(1, state.page + (action.endsWith('next') ? 1 : -1)); list(state); }
        else if (action.startsWith('intervals-')) { state.intervalPage = Math.max(1, state.intervalPage + (action.endsWith('next') ? 1 : -1)); intervals(state); }
        else if (action.startsWith('requests-')) { state.requestPage = Math.max(1, state.requestPage + (action.endsWith('next') ? 1 : -1)); requests(state); }
        else if (action === 'attempt-samples') requestSamples(state, el.dataset.attempt);
        else if (action === 'export') exportAll(state);
        else if (action === 'cancel-export') { ++state.seq; state.controller?.abort(); state.root.querySelector('.cycle-export-status').textContent = tr('导出已取消'); }
      });
      dialog.addEventListener('blora-close', () => { if (active) { active.controller?.abort(); ++active.seq; } });
    }
    if (active) { active.controller?.abort(); ++active.seq; }
    dialog.innerHTML = `<span slot="title">${esc(tr('账户额度周期'))}</span><div class="quota-cycle"><div class="cycle-toolbar"><p class="quota-note">${esc(tr('仅按额度筛选，不受请求维度影响。时间为上海时区。'))}</p><div class="cycle-filters"></div></div><p class="cycle-status" role="status" aria-live="polite"></p><div class="cycle-list"></div><div class="cycle-report"></div></div>`;
    const state = active = { intervalPage: 1, scope, query: new URLSearchParams(initial), accounts, root: dialog.querySelector('.quota-cycle'), page: 1, requestPage: 1, seq: 0 };
    state.root.querySelector('.cycle-filters').innerHTML = [['provider_id', t('供应商'), t('全部供应商')], ['account_id', t('额度账户'), t('全部账户')], ['window_key', t('窗口'), t('全部窗口')]].map(([name, title, all]) => {
      const values = new Map(); accounts.forEach(r => { if (r[name]) values.set(String(r[name]), name === 'provider_id' ? r.provider_name : name === 'account_id' ? r.label : windowLabel(r.window_key)); });
      const selected = state.query.get(name) || ''; if (selected && !values.has(selected)) values.set(selected, tr('当前筛选'));
      return `<label>${esc(tr(title))}<blora-select name="${name}" aria-label="${esc(tr(title))}" placeholder="${esc(tr(all))}"><blora-option value="">${esc(tr(all))}</blora-option>${[...values].map(([value, text]) => `<blora-option value="${esc(value)}">${esc(text)}</blora-option>`).join('')}</blora-select></label>`;
    }).join('') + button('apply', t('查询'));
    state.root.querySelectorAll('blora-select').forEach(el => { el.value = state.query.get(el.getAttribute('name')) || ''; });
    state.root.addEventListener('change', event => {
      if (event.target.getAttribute('name') === 'contribution_dimension') { state.dimension = event.target.value; renderContributors(state); return; }
      if (event.target.getAttribute('name') === 'contribution_rank') { state.rank = event.target.value; renderContributors(state); return; }
      if (event.target.getAttribute('name') !== 'provider_id') return;
      const provider = event.target.value, el = state.root.querySelector('[name="account_id"]');
      el.value = '';
      const values = new Map(state.accounts.filter(r => !provider || String(r.provider_id) === provider).map(r => [String(r.account_id), r.label]));
      el.innerHTML = `<blora-option value="">${esc(tr('全部账户'))}</blora-option>` + [...values].map(([value, text]) => `<blora-option value="${esc(value)}">${esc(text)}</blora-option>`).join('');
    });
    dialog.show(); list(state);
  }
  window.CrewRouterQuotaCycleReport = { open };
})();
