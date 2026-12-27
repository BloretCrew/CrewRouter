(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CrewRouterQuotaOverview = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';
  function createRenderer({ tr, esc, number, percent, isWindow, windowLabel, friendly, date }) {
    const finite = value => value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
    const groups = rows => {
      const providers = new Map();
      rows.forEach(row => { const id = String(row.provider_id); if (!providers.has(id)) providers.set(id, []); providers.get(id).push(row); });
      return [...providers];
    };
    const displayRows = rows => rows.filter(row => row.kind !== 'status' && (isWindow(row) ? finite(row.used_percent) : finite(row.remaining) || finite(row.total) || finite(row.used)));
    const lineContent = row => {
      const window = isWindow(row);
      const rawPercent = finite(row.used_percent) ? row.used_percent : !window && Number(row.total) > 0 && finite(row.used) ? Number(row.used) / Number(row.total) * 100 : null;
      const resetTime = window && row.resets_at && Number.isFinite(Date.parse(row.resets_at)) ? date(row.resets_at) : '';
      return { label: window ? windowLabel(row) : `${tr('剩余额度')} · ${friendly(row.unit || 'unknown')}`, value: window ? percent(rawPercent) : number(row.remaining, 2), rawPercent: window && finite(rawPercent) ? Number(rawPercent) : null, resetTime };
    };
    const progress = (rawPercent, label) => rawPercent == null ? '' : `<progress class="quota-overview-progress" data-level="${rawPercent >= 90 ? 'high' : rawPercent >= 70 ? 'warn' : 'normal'}" max="100" value="${Math.max(0, Math.min(100, rawPercent))}" aria-label="${esc(`${label} · ${tr('已用')}`)}"></progress>`;
    const overviewCards = function overviewCards(rows) {
      return groups(rows).map(([id, accounts]) => {
        const name = accounts[0].provider_name || tr('供应商名称未提供');
        const quotaRows = displayRows(accounts);
        if (!quotaRows.length) return '';
        const item = row => {
          const line = lineContent(row);
          const timing = line.resetTime ? `<span class="quota-note quota-overview-reset" title="${esc(line.resetTime)}">${esc(tr('重置'))} ${esc(line.resetTime)}</span>` : '';
          return `<div class="quota-overview-row"><div class="quota-overview-line"><span class="quota-overview-label">${esc(line.label)}${timing}</span><strong>${esc(line.value)}</strong></div>${progress(line.rawPercent, line.label)}</div>`;
        };
        return `<article class="quota-provider-card" data-quota-provider-id="${esc(id)}"><header><h5><button type="button" class="quota-provider-title" data-quota-action="history" data-provider="${esc(id)}" title="${esc(tr('额度历史'))}">${esc(name)}</button></h5></header>${quotaRows.slice(0, 3).map(item).join('')}${quotaRows.length > 3 ? `<details class="quota-account-more"><summary>${esc(tr('更多账户 / 窗口'))} (${quotaRows.length - 3})</summary>${quotaRows.slice(3).map(item).join('')}</details>` : ''}</article>`;
      }).filter(Boolean).join('');
    };
    return { overviewCards, lineContent };
  }
    const defaultEsc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const formatQuotaResetTime = (resetAt, tr) => {
      if (!resetAt) return '';
      const target = new Date(resetAt);
      if (Number.isNaN(target.getTime())) return `${tr('重置于')}${resetAt}`;
      const diff = target.getTime() - Date.now();
      if (diff <= 0) return tr('即将重置');
      const minutes = Math.floor(diff / 60000);
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      const restMinutes = minutes % 60;
      if (days > 0) return `${days}${tr('天')}${hours}${tr('小时后重置')}`;
      if (hours > 0) return `${hours}${tr('小时')}${restMinutes}${tr('分钟后重置')}`;
      return `${Math.max(1, restMinutes)}${tr('分钟后重置')}`;
    };
    // 与用户控制台模型库一致的供应商额度卡片结构，管理端复用同一渲染器。
    const renderProviderCards = function renderProviderCards(providers, options = {}) {
      const tr = options.t || (key => key);
      const esc = options.escapeHtml || defaultEsc;
      const formatTime = options.formatTime || (value => window.CRTime?.formatTime ? window.CRTime.formatTime(value) : String(value));
      const list = Array.isArray(providers) ? providers : [];
      const usageBadge = pct => `<span>${tr('已用')} ${pct}%</span>`;
      const progressBar = (pct, label) => `<progress class="model-quota-progress" max="100" value="${Math.max(0, Math.min(100, Number(pct) || 0))}" aria-label="${esc(label)}"></progress>`;
      return list.map(p => {
        const providerId = esc(String(p.id ?? p.provider_id ?? ''));
        const historyLink = `<button type="button" class="ml-model-quota-name quota-history-title" data-quota-provider="${providerId}" aria-label="${esc(tr('查看额度历史：{name}', { name: p.name }))}">${esc(p.name)}</button>`;
        const latest = p.latest_valid_quota || p.last_valid_quota || p.latest_valid?.quota;
        const quota = latest || p.quota;
        const failed = !!p.error || ['failed', 'error'].includes(p.status);
        if (failed && !quota) {
          return `
            <article class="ml-model-quota-card error">
              <div class="ml-model-quota-header">
                ${historyLink}
                <span>${tr('查询失败')}</span>
              </div>
            </article>`;
        }
        const q = quota || {};
        const keyEntries = Array.isArray(p.keys) ? p.keys.filter(k => k && (k.ok || k.error || k.quota)) : [];
        const agg = p.aggregated || q.aggregated || null;
        const total = parseFloat(q.total) || 0;
        const used = parseFloat(q.used) || 0;
        const periods = Array.isArray(q.periods) ? q.periods : [];
        const rawPercent = q.currentPercent ?? periods.find(period => period.key === 'current_period')?.percent;
        const currentPercent = rawPercent == null || rawPercent === '' ? NaN : Number(rawPercent);
        const pct = Number.isFinite(currentPercent)
          ? Math.round(currentPercent)
          : (total > 0 && q.used != null ? Math.round(used / total * 100) : null);
        const credits = q.credits || {};
        const formatQuotaNumber = value => {
          if (value == null || value === '') return tr('未知');
          const num = Number(value);
          return Number.isFinite(num) ? num.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : String(value);
        };
        const resetCredits = q.rateLimitResetCredits?.available_count;
        const creditsHtml = (credits.hasCredits || credits.unlimited || credits.balance !== undefined || resetCredits !== undefined) ? `
          <div class="model-quota-credits">
            <span>Credits：${esc(credits.unlimited ? tr('无限') : formatQuotaNumber(credits.balance ?? '0'))}</span>
            ${resetCredits !== undefined ? `<span>${tr('可手动重置：')}${esc(String(resetCredits))}${tr('次')}</span>` : ''}
          </div>` : '';
        const collapseAfter = Number.isFinite(options.collapseAfter) && options.collapseAfter > 0 ? Math.floor(options.collapseAfter) : Infinity;
        const renderPeriodItems = list => list.map(period => {
              const periodPct = period.percent == null || period.percent === '' ? null : Math.max(0, Math.min(100, Number(period.percent)));
              const periodLabel = period.label || period.key || tr('额度');
              const resetTitle = period.resetsAt ? formatTime(period.resetsAt) : '';
              const periodRange = period.startsAt || period.resetsAt
                ? `${period.startsAt ? formatQuotaResetTime(period.startsAt, tr) : ''}${period.startsAt && period.resetsAt ? tr(' 至 ') : ''}${period.resetsAt ? formatQuotaResetTime(period.resetsAt, tr) : tr('未知')}`
                : '';
              return `
                <div class="model-quota-period">
                  <div class="ml-model-quota-period-header">
                    <span>${esc(periodLabel)}</span>
                    ${periodPct == null ? tr('未知') : usageBadge(Math.round(periodPct))}
                  </div>
                  ${periodPct == null ? '' : progressBar(periodPct, periodLabel)}
                  ${periodRange ? `<div class="model-quota-period-reset" title="${esc(resetTitle)}">${tr('周期：')}${esc(periodRange)}</div>` : ''}
                </div>`;
        });
        const periodHtml = periods.length ? `
          <div class="model-quota-periods">
            ${renderPeriodItems(collapseAfter < periods.length ? periods.slice(0, collapseAfter) : periods).join('')}
            ${collapseAfter < periods.length ? `<details class="quota-account-more"><summary>${esc(tr('更多窗口'))} (+${periods.length - collapseAfter})</summary>${renderPeriodItems(periods.slice(collapseAfter)).join('')}</details>` : ''}
          </div>` : `
          <div class="model-quota-period">
            <div class="ml-model-quota-period-header">
              <span>${tr('额度')}</span>
              ${pct == null ? `<span>${tr('未知')}</span>` : usageBadge(Math.min(pct, 100))}
            </div>
            ${pct == null ? '' : progressBar(pct, tr('额度'))}
          </div>`;
        const keysHtml = keyEntries.length > 1 ? `
          <div class="model-quota-keys">
            ${keyEntries.map(key => {
              const kq = key.quota || {};
              const kTotal = parseFloat(kq.total) || 0;
              const kUsed = parseFloat(kq.used) || 0;
              const kPct = kTotal > 0 && kq.used != null ? Math.min(100, Math.round(kUsed / kTotal * 100)) : null;
              const keyLabel = key.label || key.masked_key || `${tr('Key')} ${key.index + 1}`;
              if (!key.ok && !key.quota) {
                return `
                  <div class="model-quota-key" style="opacity:0.75;">
                    <div class="ml-model-quota-period-header">
                      <span><code style="font-size:11px;">${esc(keyLabel)}</code></span>
                      <span>${tr('查询失败')}</span>
                    </div>
                    ${key.error ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;" title="${esc(key.error)}">${esc(key.error.length > 60 ? key.error.slice(0, 60) + '…' : key.error)}</div>` : ''}
                  </div>`;
              }
              const kRaw = kq.currentPercent ?? kPct;
              const kCurrent = kRaw == null || kRaw === '' ? null : Number(kRaw);
              return `
                <div class="model-quota-key">
                  <div class="ml-model-quota-period-header">
                    <span><code style="font-size:11px;">${esc(keyLabel)}</code></span>
                    ${kCurrent == null ? tr('未知') : usageBadge(Math.max(0, Math.min(100, kCurrent)))}
                  </div>
                  ${kCurrent == null ? '' : progressBar(Math.max(0, Math.min(100, kCurrent)), keyLabel)}
                  ${kTotal > 0 ? `<div style="font-size:11px;color:var(--muted-foreground);">${esc(formatQuotaNumber(kq.remaining))} / ${esc(formatQuotaNumber(kTotal))}</div>` : ''}
                </div>`;
            }).join('')}
          </div>` : '';
        return `
          <article class="ml-model-quota-card">
            <div class="ml-model-quota-header">
              ${historyLink}
              ${q.planName && q.planName !== p.name ? `<span class="ml-model-quota-plan">${esc(q.planName)}</span>` : ''}
              ${keyEntries.length > 1 ? `<span class="ml-model-quota-plan">${tr('共')} ${keyEntries.length} ${tr('个 Key')}</span>` : ''}
            </div>
            ${periods.length ? periodHtml : `
            <div class="ml-model-quota-numbers">
              <span class="ml-model-quota-remaining">${esc(formatQuotaNumber((agg || q).remaining))}</span>
              <span class="ml-model-quota-total">/ ${esc(formatQuotaNumber((agg || q).total))}</span>
            </div>
            ${periodHtml}`}
            ${keysHtml}
            ${creditsHtml}
          </article>`;
      }).join('');
    };


  const windowLabels = { monthly: '每月', weekly: '每周', daily: '每日', five_hour: '5 小时', '5h': '5 小时', seven_day: '7 天', '7d': '7 天', primary: '主要窗口', secondary: '次要窗口' };
  const finiteNum = value => value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
  function shortWindowLabel(row, tr) {
    const key = String(row.window_key || '').trim();
    if (windowLabels[key]) return tr(windowLabels[key]);
    const qualityLabel = String(row.quality?.window_label || '').replace(/（缓存）$/, '').trim();
    const lower = qualityLabel.toLowerCase();
    if (lower === 'monthly' || lower === 'month') return tr('每月');
    if (lower === 'weekly' || lower === 'week') return tr('每周');
    if (lower === 'daily' || lower === 'day') return tr('每日');
    if (key && !key.includes('/')) {
      const tail = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
      if (tail.length <= 28) return tail;
    }
    if (qualityLabel && qualityLabel.length <= 32) return qualityLabel;
    if (key) {
      const tail = key.slice(key.lastIndexOf(':') + 1);
      return tail.length <= 28 ? tail : `${tail.slice(0, 28)}…`;
    }
    return tr('额度');
  }

  // 把统计概览的额度窗口/余额行转换为 ml-model-quota-card 卡片数据，供管理端补齐快照未覆盖的额度账户。
  function overviewRowsToProviderCards(rows, options = {}) {
    const tr = options.t || (key => key);
    const groups = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.provider_id == null || row.kind === 'status') continue;
      const id = String(row.provider_id);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(row);
    }
    const result = [];
    for (const [id, list] of groups) {
      const periods = [];
      const seen = new Set();
      let balance = null;
      for (const row of list) {
        const isWin = row.kind === 'window' || row.unit === 'percent';
        if (isWin && finiteNum(row.used_percent)) {
          const label = shortWindowLabel(row, tr);
          const dedupeKey = `${label}::${row.window_key || ''}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          periods.push({ key: String(row.window_key || `w${periods.length}`), label, percent: Number(row.used_percent), resetsAt: row.resets_at || null });
        } else if (!isWin && !balance && (finiteNum(row.remaining) || finiteNum(row.total))) {
          balance = { remaining: finiteNum(row.remaining) ? Number(row.remaining) : null, total: finiteNum(row.total) ? Number(row.total) : null, used: finiteNum(row.used) ? Number(row.used) : null, unit: row.unit && row.unit !== 'balance' ? row.unit : 'unknown' };
        }
      }
      if (!periods.length && !balance) continue;
      const name = list[0].provider_name || list[0].label || tr('供应商名称未提供');
      const unit = balance?.unit;
      const planName = !periods.length && ['CNY', 'USD', 'EUR', 'GBP'].includes(unit) ? unit : undefined;
      result.push({ id, name, status: list[0].status || 'success', quota: { periods, ...(balance || {}), ...(planName ? { planName } : {}) } });
    }
    return result;
  }

  return { createRenderer, renderProviderCards, formatQuotaResetTime, overviewRowsToProviderCards };
});
