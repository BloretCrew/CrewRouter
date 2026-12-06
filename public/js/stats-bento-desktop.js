/* =========================================================================
   CrewRouter Desktop Statistics — Modular Bento Layout Renderer
   Shared between User Console (#statsPage) and Admin Console (#adminStatsPage).
   Renders strictly real API metrics with restrained macOS Bento layout.
   ========================================================================= */
(function (global) {
  'use strict';

  function esc(val) {
    if (typeof global.escapeHtml === 'function') return global.escapeHtml(val);
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function tr(key) {
    return typeof global.t === 'function' ? global.t(key) : key;
  }

  function fmtBig(num) {
    const n = Number(num) || 0;
    if (n >= 1e9) return `${Number((n / 1e9).toFixed(2))}B`;
    if (n >= 1e6) return `${Number((n / 1e6).toFixed(2))}M`;
    if (n >= 1e3) return `${Number((n / 1e3).toFixed(1))}K`;
    return Math.round(n).toLocaleString();
  }

  function shanghaiDateStr(offsetDays) {
    const d = new Date(Date.now() + (offsetDays || 0) * 86400000);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  }

  function shanghaiHourNow() {
    const h = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      hour12: false
    }).format(new Date());
    return parseInt(h, 10) % 24;
  }

  function formatDayLabel(dateStr, todayStr, yesterdayStr) {
    if (dateStr === todayStr) return tr('今天');
    if (dateStr === yesterdayStr) return tr('昨天');
    return String(dateStr || '').slice(5);
  }

  function iconSvg(name) {
    const paths = {
      shield: '<path d="M12 2.5L4.5 5.5v5.2c0 4.6 3.2 8.8 7.5 9.8 4.3-1 7.5-5.2 7.5-9.8V5.5L12 2.5z" fill="none" stroke="currentColor" stroke-width="1.6"/>',
      clock: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.5v4.8l3.2 1.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
      calendar: '<rect x="3.5" y="4.5" width="17" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.5 9.5h17M8 2.8v3M16 2.8v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
      pulse: '<path d="M3 12h4l2.5-6 4 12 2.5-6h5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
      cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" fill="none" stroke="currentColor" stroke-width="1.4"/>',
      tokens: '<path d="M7 17l5-10 5 10M9 13.5h6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
      coin: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.5v9M9.5 10c0-1.1 1.1-1.8 2.5-1.8s2.5.7 2.5 1.8-1.1 1.6-2.5 1.8-2.5.8-2.5 1.9 1.1 1.8 2.5 1.8 2.5-.7 2.5-1.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
      compare: '<path d="M4 8h16M4 16h16M8 5l-3 3 3 3M16 13l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
    };
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.pulse}</svg>`;
  }

  function renderDistGroup(title, rows, emptyText) {
    if (!rows.length) {
      return `
        <div class="cr-bento-dist-group">
          <div class="cr-bento-dist-subhead">${esc(title)}</div>
          <div class="cr-bento-empty">${esc(emptyText)}</div>
        </div>`;
    }
    const maxReqs = Math.max(...rows.map((r) => r.requests), 1);
    return `
      <div class="cr-bento-dist-group">
        <div class="cr-bento-dist-subhead">${esc(title)}</div>
        ${rows.map((r) => {
          const w = Math.max(3, Math.round((r.requests / maxReqs) * 100));
          const barStyle = r.color ? `width:${w}%;background:${esc(r.color)}` : `width:${w}%`;
          return `
            <div class="cr-bento-dist-row ${r.onClick ? 'is-clickable' : ''}" ${r.onClick ? `onclick="${r.onClick}"` : ''}>
              <div class="cr-bento-dist-top">
                <span class="cr-bento-dist-name" title="${esc(r.name)}">${esc(r.name)}</span>
                <span class="cr-bento-dist-val">${esc(r.valText)}</span>
              </div>
              <div class="cr-bento-dist-bar"><i style="${barStyle}"></i></div>
            </div>`;
        }).join('')}
      </div>`;
  }

  function renderBentoHtml(vm) {
    const ratioPct = Math.max(0, Math.min(100, vm.ratioPct));

    const stripHtml = vm.stripItems.length
      ? vm.stripItems.map((it) => `
          <div class="cr-bento-strip-item ${it.isNow ? 'is-now' : ''}" title="${esc(it.title || it.label)}">
            <span class="cr-bento-strip-time">${esc(it.label)}</span>
            <div class="cr-bento-strip-bar-wrap">
              <div class="cr-bento-strip-bar" style="height:${it.reqs > 0 ? Math.max(8, Math.round(it.pct)) : 3}%"></div>
            </div>
            <span class="cr-bento-strip-val">${esc(it.valText)}</span>
          </div>`).join('')
      : `<div class="cr-bento-empty">${esc(tr('暂无数据'))}</div>`;

    const dailyHtml = vm.dailyRows.length
      ? vm.dailyRows.map((row) => `
          <div class="cr-bento-range-row" title="${esc(row.date)}">
            <span class="cr-bento-range-day">${esc(row.dayLabel)}</span>
            <span class="cr-bento-range-left">${esc(fmtBig(row.requests))}${esc(tr('次'))}</span>
            <div class="cr-bento-range-track">
              <div class="cr-bento-range-fill" style="width:${row.requests > 0 ? Math.max(4, Math.round(row.pct)) : 0}%"></div>
            </div>
            <span class="cr-bento-range-right">${esc(row.rightText)}</span>
          </div>`).join('')
      : `<div class="cr-bento-empty">${esc(tr('暂无每日数据'))}</div>`;

    return `
      <div class="cr-bento-top">
        <section class="cr-bento-card">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('shield')}<span>${esc(vm.ratioTitle)}</span></span>
          </div>
          <div class="cr-bento-big-num">${esc(vm.ratioValue)}</div>
          <div class="cr-bento-bar-track">
            <div class="cr-bento-bar-fill" style="width:${ratioPct.toFixed(1)}%"></div>
          </div>
          <div class="cr-bento-subline">${esc(vm.ratioSummary)}</div>
        </section>

        <section class="cr-bento-card">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('clock')}<span>${esc(vm.stripTitle)}</span></span>
            ${vm.stripAction ? `<button type="button" class="cr-bento-card-action" onclick="${vm.stripAction.onClick}">${esc(vm.stripAction.label)}</button>` : ''}
          </div>
          <div class="cr-bento-strip">${stripHtml}</div>
        </section>
      </div>

      <div class="cr-bento-main">
        <section class="cr-bento-card cr-bento-col-daily">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('calendar')}<span>${esc(tr('近期每日趋势'))}</span></span>
            <button type="button" class="cr-bento-card-action" onclick="${vm.dailyAction}">${esc(tr('查看全部'))}</button>
          </div>
          <div class="cr-bento-range-list">${dailyHtml}</div>
        </section>

        <div class="cr-bento-col-mid">
          <section class="cr-bento-card">
            <div class="cr-bento-card-head">
              <span class="cr-bento-card-title">${iconSvg('compare')}<span>${esc(tr('今日与昨日对比'))}</span></span>
            </div>
            <div class="cr-bento-compare-table">
              <span></span>
              <span class="cr-bento-compare-head">${esc(tr('今日'))}</span>
              <span class="cr-bento-compare-head">${esc(tr('昨日'))}</span>

              <span class="cr-bento-compare-label">${esc(tr('请求数'))}</span>
              <span class="cr-bento-compare-val">${vm.todayReqs.toLocaleString()}</span>
              <span class="cr-bento-compare-val is-muted">${vm.yesterdayReqs.toLocaleString()}</span>

              <span class="cr-bento-compare-label">Token</span>
              <span class="cr-bento-compare-val">${esc(fmtBig(vm.todayTokens))}</span>
              <span class="cr-bento-compare-val is-muted">${esc(fmtBig(vm.yesterdayTokens))}</span>

              <span class="cr-bento-compare-label">${esc(tr('积分消耗'))}</span>
              <span class="cr-bento-compare-val">${esc(vm.todayCostText)}</span>
              <span class="cr-bento-compare-val is-muted">${esc(vm.yesterdayCostText)}</span>
            </div>
          </section>

          <div class="cr-bento-tiles">
            <section class="cr-bento-card cr-bento-tile">
              <div class="cr-bento-card-head">
                <span class="cr-bento-card-title">${iconSvg('pulse')}<span>${esc(tr('总请求数'))}</span></span>
              </div>
              <div class="cr-bento-tile-val">${vm.totalReqs.toLocaleString()}</div>
              <div class="cr-bento-tile-sub">${esc(tr('日均'))} ${vm.avgDailyReqs.toLocaleString()} ${esc(tr('次'))}</div>
            </section>

            <section class="cr-bento-card cr-bento-tile">
              <div class="cr-bento-card-head">
                <span class="cr-bento-card-title">${iconSvg('tokens')}<span>${esc(tr('总 Token 消耗'))}</span></span>
              </div>
              <div class="cr-bento-tile-val">${esc(fmtBig(vm.totalTokens))}</div>
              <div class="cr-bento-tile-sub">${esc(vm.tokenSub)}</div>
            </section>

            <section class="cr-bento-card cr-bento-tile">
              <div class="cr-bento-card-head">
                <span class="cr-bento-card-title">${iconSvg('coin')}<span>${esc(tr('总积分消耗'))}</span></span>
              </div>
              <div class="cr-bento-tile-val">${esc(vm.totalCostText)}</div>
              <div class="cr-bento-tile-sub">${esc(tr('日均'))} ${esc(vm.avgDailyCostText)}</div>
            </section>

            <section class="cr-bento-card cr-bento-tile">
              <div class="cr-bento-card-head">
                <span class="cr-bento-card-title">${iconSvg(vm.tile4Icon)}<span>${esc(vm.tile4Title)}</span></span>
              </div>
              <div class="cr-bento-tile-val">${esc(vm.tile4Val)}</div>
              <div class="cr-bento-tile-sub">${esc(vm.tile4Sub)}</div>
            </section>
          </div>
        </div>

        <section class="cr-bento-card cr-bento-col-dist">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('cube')}<span>${esc(tr('模型与客户端'))}</span></span>
            <button type="button" class="cr-bento-card-action" onclick="${vm.distAction}">${esc(tr('详情'))}</button>
          </div>
          ${renderDistGroup(tr('常用模型'), vm.modelRows, tr('暂无模型数据'))}
          ${renderDistGroup(tr('客户端来源'), vm.sourceRows, tr('暂无客户端数据'))}
        </section>
      </div>`;
  }

  function setContainerHtml(id, html) {
    const el = document.getElementById(id);
    if (!el) return;
    if (typeof global.setHTML === 'function') {
      global.setHTML(el, html);
    } else {
      el.innerHTML = html;
    }
  }

  function renderUser(data, appCtx) {
    const page = document.getElementById('statsPage');
    const host = document.getElementById('statsBentoDesktop');
    if (!page || !host || !data) return;
    page.classList.add('cr-bento-enabled');

    const s = data.summary || {};
    const totalReqs = parseInt(s.total_requests || 0, 10);
    const totalTokens = parseInt(s.total_tokens || 0, 10);
    const totalPrompt = parseInt(s.total_prompt_tokens || 0, 10);
    const totalCompletion = parseInt(s.total_completion_tokens || 0, 10);
    const totalCached = parseInt(s.total_cached_tokens || 0, 10);
    const totalCost = parseFloat(s.total_cost || 0);
    const avgLatency = parseFloat(s.avg_latency || 0);
    const daily = Array.isArray(data.daily) ? data.daily : [];
    const days = daily.length || 1;

    const todayStr = shanghaiDateStr(0);
    const yesterdayStr = shanghaiDateStr(-1);
    const todayData = daily.find((r) => r.date === todayStr);
    const yesterdayData = daily.find((r) => r.date === yesterdayStr);
    const todayReqs = todayData ? parseInt(todayData.requests || 0, 10) : 0;
    const todayTokens = todayData ? parseInt(todayData.tokens || 0, 10) : 0;
    const todayCost = todayData ? parseFloat(todayData.cost || 0) : 0;
    const yesterdayReqs = yesterdayData ? parseInt(yesterdayData.requests || 0, 10) : 0;
    const yesterdayTokens = yesterdayData ? parseInt(yesterdayData.tokens || 0, 10) : 0;
    const yesterdayCost = yesterdayData ? parseFloat(yesterdayData.cost || 0) : 0;

    // Top-Left: Prompt Cache Hit Rate (or Identified Rate if no prompt tokens)
    const idRate = parseFloat(s.identified_rate != null ? s.identified_rate : (data.sourceSummary?.identified_rate || 0)) * 100;
    const useCache = totalPrompt > 0 || totalCached > 0;
    const ratioTitle = useCache ? tr('Prompt 缓存命中') : tr('客户端识别率');
    const ratioPct = useCache ? (totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0) : idRate;
    const ratioValue = `${ratioPct.toFixed(1)}%`;
    const ratioSummary = useCache
      ? `${tr('命中')} ${fmtBig(totalCached)} / ${tr('输入')} ${fmtBig(totalPrompt)} Token`
      : `${tr('活跃客户端')} ${parseInt(s.active_sources || 0, 10)} ${tr('种')}`;

    // Top-Right: 24h Hourly Distribution
    const hourMap = {};
    (Array.isArray(data.hourly) ? data.hourly : []).forEach((h) => {
      hourMap[parseInt(h.hour, 10)] = parseInt(h.requests || 0, 10);
    });
    const nowHour = shanghaiHourNow();
    const hasHourly = Object.keys(hourMap).length > 0;
    const hourSlots = hasHourly
      ? Array.from({ length: 24 }, (_, offset) => {
          const hr = (nowHour + offset) % 24;
          return { hr, reqs: hourMap[hr] || 0, isNow: offset === 0 };
        })
      : [];
    const maxHourReq = Math.max(...hourSlots.map((x) => x.reqs), 1);
    const stripItems = hourSlots.map((x) => ({
      label: x.isNow ? tr('现在') : `${x.hr}${tr('时')}`,
      reqs: x.reqs,
      pct: (x.reqs / maxHourReq) * 100,
      valText: fmtBig(x.reqs),
      isNow: x.isNow,
      title: `${x.hr}:00 - ${x.hr + 1}:00 · ${x.reqs.toLocaleString()} ${tr('次')}`
    }));

    // Left: Recent 10 days (only actual days returned by API)
    const recentDaily = [...daily]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 10);
    const maxDayReq = Math.max(...recentDaily.map((r) => parseInt(r.requests || 0, 10)), 1);
    const dailyRows = recentDaily.map((r) => {
      const reqs = parseInt(r.requests || 0, 10);
      const toks = parseInt(r.tokens || 0, 10);
      return {
        date: r.date,
        dayLabel: formatDayLabel(r.date, todayStr, yesterdayStr),
        requests: reqs,
        pct: (reqs / maxDayReq) * 100,
        rightText: fmtBig(toks)
      };
    });

    const modelRows = (Array.isArray(data.byModel) ? data.byModel : [])
      .filter((m) => parseInt(m.requests || 0, 10) > 0)
      .slice(0, 4)
      .map((m) => {
        const reqs = parseInt(m.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: m.model_name || tr('(已删除)'),
          requests: reqs,
          valText: `${reqs.toLocaleString()} · ${pct}%`
        };
      });

    const sourceRows = (Array.isArray(data.bySource) ? data.bySource : [])
      .filter((src) => parseInt(src.requests || 0, 10) > 0)
      .slice(0, 4)
      .map((src) => {
        const meta = appCtx && typeof appCtx._usageRequestSourceMeta === 'function'
          ? appCtx._usageRequestSourceMeta(src.request_source)
          : { label: src.request_source || tr('未知'), color: '' };
        const reqs = parseInt(src.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        const sid = String(src.request_source || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
        return {
          name: meta.label || src.request_source,
          requests: reqs,
          color: meta.color || '',
          valText: `${reqs.toLocaleString()} · ${pct}%`,
          onClick: sid ? `app.filterStatsBySource('${sid}')` : ''
        };
      });

    setContainerHtml('statsBentoDesktop', renderBentoHtml({
      ratioTitle,
      ratioValue,
      ratioPct,
      ratioSummary,
      stripTitle: tr('24 小时时段分布'),
      stripAction: { label: tr('详情'), onClick: "app.switchStatsTab('hourly')" },
      stripItems,
      dailyAction: "app.switchStatsTab('daily')",
      dailyRows,
      todayReqs,
      yesterdayReqs,
      todayTokens,
      yesterdayTokens,
      todayCostText: `${todayCost.toFixed(4)} ${tr('积分')}`,
      yesterdayCostText: `${yesterdayCost.toFixed(4)} ${tr('积分')}`,
      totalReqs,
      avgDailyReqs: Math.round(totalReqs / days),
      totalTokens,
      tokenSub: `${tr('输入')} ${fmtBig(totalPrompt)} · ${tr('输出')} ${fmtBig(totalCompletion)}`,
      totalCostText: `${totalCost.toFixed(2)} ${tr('积分')}`,
      avgDailyCostText: `${(totalCost / days).toFixed(4)} ${tr('积分')}`,
      tile4Icon: 'clock',
      tile4Title: tr('平均延迟'),
      tile4Val: `${Math.round(avgLatency)}ms`,
      tile4Sub: `${tr('平均')} ${totalReqs > 0 ? fmtBig(Math.round(totalTokens / totalReqs)) : 0} ${tr('Token/次')}`,
      distAction: "app.switchStatsTab('model')",
      modelRows,
      sourceRows
    }));
  }

  function renderAdmin(statsData, ctx) {
    const page = document.getElementById('adminStatsPage');
    const host = document.getElementById('adminStatsBentoDesktop');
    if (!page || !host || !statsData) return;
    page.classList.add('cr-bento-enabled');

    const daily = Array.isArray(statsData.daily) ? statsData.daily : [];
    const totalReqs = daily.reduce((sum, d) => sum + parseInt(d.requests || 0, 10), 0);
    const totalTokens = daily.reduce((sum, d) => sum + parseInt(d.tokens || 0, 10), 0);
    const totalCost = daily.reduce((sum, d) => sum + parseFloat(d.cost || 0), 0);
    const days = daily.length || 1;
    const activeModels = Array.isArray(statsData.byModel) ? statsData.byModel.length : 0;
    const activeProviders = Array.isArray(statsData.byProvider) ? statsData.byProvider.length : 0;

    const ss = statsData.sourceSummary || {};
    const idRate = Number(ss.identified_rate || 0) * 100;

    const todayStr = shanghaiDateStr(0);
    const yesterdayStr = shanghaiDateStr(-1);
    const todayData = daily.find((r) => r.date === todayStr);
    const yesterdayData = daily.find((r) => r.date === yesterdayStr);
    const todayReqs = todayData ? parseInt(todayData.requests || 0, 10) : 0;
    const todayTokens = todayData ? parseInt(todayData.tokens || 0, 10) : 0;
    const todayCost = todayData ? parseFloat(todayData.cost || 0) : 0;
    const yesterdayReqs = yesterdayData ? parseInt(yesterdayData.requests || 0, 10) : 0;
    const yesterdayTokens = yesterdayData ? parseInt(yesterdayData.tokens || 0, 10) : 0;
    const yesterdayCost = yesterdayData ? parseFloat(yesterdayData.cost || 0) : 0;

    const providers = (Array.isArray(statsData.byProvider) ? statsData.byProvider : [])
      .filter((p) => parseInt(p.requests || 0, 10) > 0)
      .slice(0, 14);
    const maxProvReq = Math.max(...providers.map((p) => parseInt(p.requests || 0, 10)), 1);
    const stripItems = providers.map((p, idx) => {
      const reqs = parseInt(p.requests || 0, 10);
      const name = p.provider_name || p.name || tr('供应商');
      return {
        label: name.length > 8 ? `${name.slice(0, 7)}…` : name,
        reqs,
        pct: (reqs / maxProvReq) * 100,
        valText: fmtBig(reqs),
        isNow: idx === 0,
        title: `${name} · ${reqs.toLocaleString()} ${tr('次')}`
      };
    });

    const recentDaily = [...daily]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 10);
    const maxDayReq = Math.max(...recentDaily.map((r) => parseInt(r.requests || 0, 10)), 1);
    const dailyRows = recentDaily.map((r) => {
      const reqs = parseInt(r.requests || 0, 10);
      const toks = parseInt(r.tokens || 0, 10);
      return {
        date: r.date,
        dayLabel: formatDayLabel(r.date, todayStr, yesterdayStr),
        requests: reqs,
        pct: (reqs / maxDayReq) * 100,
        rightText: fmtBig(toks)
      };
    });

    const modelRows = (Array.isArray(statsData.byModel) ? statsData.byModel : [])
      .filter((m) => parseInt(m.requests || 0, 10) > 0)
      .slice(0, 4)
      .map((m) => {
        const reqs = parseInt(m.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: m.model_name || m.name || tr('(已删除)'),
          requests: reqs,
          valText: `${reqs.toLocaleString()} · ${pct}%`
        };
      });

    const sourceRows = (Array.isArray(statsData.bySource) ? statsData.bySource : [])
      .filter((src) => parseInt(src.requests || 0, 10) > 0)
      .slice(0, 4)
      .map((src) => {
        const meta = ctx && typeof ctx._usageRequestSourceMeta === 'function'
          ? ctx._usageRequestSourceMeta(src.request_source)
          : { label: src.request_source || tr('未知'), color: '' };
        const reqs = parseInt(src.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: meta.label || src.request_source,
          requests: reqs,
          color: meta.color || '',
          valText: `${reqs.toLocaleString()} · ${pct}%`,
          onClick: "adminApp.switchStatsTab('clients')"
        };
      });

    setContainerHtml('adminStatsBentoDesktop', renderBentoHtml({
      ratioTitle: tr('客户端识别率'),
      ratioValue: `${idRate.toFixed(1)}%`,
      ratioPct: idRate,
      ratioSummary: `${tr('已知')} ${(ss.known_requests || 0).toLocaleString()} / ${tr('共')} ${(ss.total_requests || 0).toLocaleString()} · ${tr('活跃')} ${ss.active_sources || 0} ${tr('种')}`,
      stripTitle: tr('供应商请求分布'),
      stripAction: { label: tr('详情'), onClick: "adminApp.switchStatsTab('providers')" },
      stripItems,
      dailyAction: "adminApp.switchStatsTab('daily')",
      dailyRows,
      todayReqs,
      yesterdayReqs,
      todayTokens,
      yesterdayTokens,
      todayCostText: `${todayCost.toFixed(2)} ${tr('积分')}`,
      yesterdayCostText: `${yesterdayCost.toFixed(2)} ${tr('积分')}`,
      totalReqs,
      avgDailyReqs: Math.round(totalReqs / days),
      totalTokens,
      tokenSub: `${tr('日均')} ${fmtBig(Math.round(totalTokens / days))}`,
      totalCostText: `${totalCost.toFixed(2)} ${tr('积分')}`,
      avgDailyCostText: `${(totalCost / days).toFixed(2)} ${tr('积分')}`,
      tile4Icon: 'cube',
      tile4Title: tr('活跃模型'),
      tile4Val: `${activeModels}`,
      tile4Sub: `${tr('供应商')} ${activeProviders}`,
      distAction: "adminApp.switchStatsTab('models')",
      modelRows,
      sourceRows
    }));
  }

  global.CrewRouterStatsBento = {
    renderUser,
    renderAdmin
  };
})(window);
