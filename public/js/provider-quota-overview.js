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
  return { createRenderer };
});
