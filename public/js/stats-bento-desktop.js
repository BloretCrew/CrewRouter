/* =========================================================================
   CrewRouter Desktop Statistics — Modular Bento Dashboard Renderer
   Shared between User Console (#statsPage) and Admin Console (#adminStatsPage).
   Desktop only (> 640px); mobile continues using Apple Health view.
   ========================================================================= */
(function (global) {
  'use strict';

  const PALETTE = [
    '#3b82f6', // blue
    '#8b5cf6', // purple
    '#10b981', // green
    '#f59e0b', // amber
    '#06b6d4', // cyan
    '#ec4899'  // pink
  ];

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

  function deltaBadge(curr, prev) {
    if (!prev || prev <= 0) {
      return curr > 0 ? `<span class="cr-bento-delta is-up">${esc(tr('新增'))}</span>` : '';
    }
    const pct = ((curr - prev) / prev) * 100;
    if (Math.abs(pct) < 0.5) return '';
    const cls = pct >= 0 ? 'is-up' : 'is-down';
    const sign = pct >= 0 ? '+' : '';
    return `<span class="cr-bento-delta ${cls}">${sign}${pct.toFixed(0)}%</span>`;
  }

  function iconSvg(name) {
    const paths = {
      shield: '<path d="M12 2.5L4.5 5.5v5.2c0 4.6 3.2 8.8 7.5 9.8 4.3-1 7.5-5.2 7.5-9.8V5.5L12 2.5z" fill="none" stroke="currentColor" stroke-width="1.7"/>',
      clock: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 7.5v4.8l3.2 1.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
      calendar: '<rect x="3.5" y="4.5" width="17" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M3.5 9.5h17M8 2.8v3M16 2.8v3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
      pulse: '<path d="M3 12h4l2.5-6 4 12 2.5-6h5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
      cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
      tokens: '<path d="M7 17l5-10 5 10M9 13.5h6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
      coin: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 7.5v9M9.5 10c0-1.1 1.1-1.8 2.5-1.8s2.5.7 2.5 1.8-1.1 1.6-2.5 1.8-2.5.8-2.5 1.9 1.1 1.8 2.5 1.8 2.5-.7 2.5-1.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
      gauge: '<path d="M5.5 17.5a8.5 8.5 0 1113 0" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M12 12l4-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/>'
    };
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.pulse}</svg>`;
  }

  function renderRadialGauge(pct, centerText, subText) {
    const clamped = Math.max(0, Math.min(100, pct));
    const r = 38;
    const circ = 2 * Math.PI * r;
    const arcLen = (clamped / 100) * circ * 0.78; // 280deg sweep
    const trackLen = circ * 0.78;
    const ticks = Array.from({ length: 24 }, (_, i) => {
      const angle = (140 + (i / 23) * 280) * (Math.PI / 180);
      const x1 = (48 + Math.cos(angle) * 43).toFixed(1);
      const y1 = (48 + Math.sin(angle) * 43).toFixed(1);
      const x2 = (48 + Math.cos(angle) * 46).toFixed(1);
      const y2 = (48 + Math.sin(angle) * 46).toFixed(1);
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.3" stroke-linecap="round"/>`;
    }).join('');

    return `
      <div class="cr-bento-gauge">
        <svg viewBox="0 0 96 96" aria-hidden="true">
          ${ticks}
          <circle cx="48" cy="48" r="${r}" fill="none" stroke="currentColor" stroke-opacity="0.12"
            stroke-width="6" stroke-linecap="round"
            stroke-dasharray="${trackLen.toFixed(1)} ${circ.toFixed(1)}"
            transform="rotate(140 48 48)"/>
          <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--lg-accent, #3b82f6)"
            stroke-width="6" stroke-linecap="round"
            stroke-dasharray="${arcLen.toFixed(1)} ${circ.toFixed(1)}"
            transform="rotate(140 48 48)"/>
        </svg>
        <div class="cr-bento-gauge-center">
          <span class="cr-bento-gauge-num">${esc(centerText)}</span>
          <span class="cr-bento-gauge-sub">${esc(subText)}</span>
        </div>
      </div>`;
  }

  function renderBubbleCluster(items, totalReqs) {
    if (!items.length) {
      return `<div class="cr-bento-empty">${esc(tr('暂无模型分布数据'))}</div>`;
    }
    // Pre-computed balanced layout slots for up to 5 bubbles inside 320x184 viewBox
    const slots = [
      { cx: 112, cy: 92, maxR: 54 },
      { cx: 218, cy: 70, maxR: 42 },
      { cx: 228, cy: 142, maxR: 30 },
      { cx: 44, cy: 142, maxR: 26 },
      { cx: 48, cy: 44, maxR: 24 }
    ];
    const top = items.slice(0, slots.length);
    const maxCount = Math.max(...top.map((it) => it.requests), 1);

    const circles = top.map((it, idx) => {
      const slot = slots[idx];
      const ratio = Math.sqrt(it.requests / maxCount);
      const r = Math.max(18, Math.round(slot.maxR * (0.62 + 0.38 * ratio)));
      const color = it.color || PALETTE[idx % PALETTE.length];
      const pct = totalReqs > 0 ? ((it.requests / totalReqs) * 100).toFixed(0) : '0';
      const shortName = it.name.length > 12 ? `${it.name.slice(0, 11)}…` : it.name;
      const showLabel = r >= 26;
      return `
        <g>
          <circle cx="${slot.cx}" cy="${slot.cy}" r="${r}"
            fill="${color}" fill-opacity="0.20"
            stroke="${color}" stroke-opacity="0.72" stroke-width="1.5">
            <title>${esc(it.name)}: ${it.requests.toLocaleString()} (${pct}%)</title>
          </circle>
          ${showLabel ? `
            <text x="${slot.cx}" y="${slot.cy - 2}" text-anchor="middle"
              fill="currentColor" font-size="${r >= 40 ? 11.5 : 9.5}" font-weight="600">${esc(shortName)}</text>
            <text x="${slot.cx}" y="${slot.cy + 12}" text-anchor="middle"
              fill="currentColor" fill-opacity="0.72" font-size="10" font-weight="600">${pct}%</text>
          ` : `
            <text x="${slot.cx}" y="${slot.cy + 3.5}" text-anchor="middle"
              fill="currentColor" font-size="9.5" font-weight="600">${pct}%</text>
          `}
        </g>`;
    }).join('');

    return `<svg viewBox="0 0 320 184" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${circles}</svg>`;
  }

  function renderBentoHtml(vm) {
    const spectrumDotLeft = Math.max(3, Math.min(97, vm.spectrumPct));

    // Top-Right Strip
    const stripHtml = vm.stripItems.length
      ? vm.stripItems.map((it) => `
          <div class="cr-bento-strip-item ${it.isNow ? 'is-now' : ''} ${it.isPeak ? 'is-peak' : ''}" title="${esc(it.title || it.label)}">
            <span class="cr-bento-strip-time">${esc(it.label)}</span>
            <div class="cr-bento-strip-bar-wrap">
              <div class="cr-bento-strip-bar" style="height:${Math.max(10, Math.round(it.pct))}%"></div>
            </div>
            <span class="cr-bento-strip-val">${esc(it.valText)}</span>
          </div>`).join('')
      : `<div class="cr-bento-empty">${esc(tr('暂无时段或分布数据'))}</div>`;

    // Left 10-Day Range List
    const dailyHtml = vm.dailyRows.length
      ? vm.dailyRows.map((row) => `
          <div class="cr-bento-range-row" title="${esc(row.date)}: ${row.requests.toLocaleString()} ${esc(tr('次'))} · ${esc(row.rightText)}">
            <span class="cr-bento-range-day">${esc(row.dayLabel)}</span>
            <span class="cr-bento-range-left">${esc(fmtBig(row.requests))}${esc(tr('次'))}</span>
            <div class="cr-bento-range-track">
              <div class="cr-bento-range-fill ${row.pct >= 75 ? 'is-high' : ''}" style="width:${Math.max(4, Math.round(row.pct))}%"></div>
            </div>
            <span class="cr-bento-range-right">${esc(row.rightText)}</span>
          </div>`).join('')
      : `<div class="cr-bento-empty">${esc(tr('当前时间范围内暂无每日数据'))}</div>`;

    // Distribution Legend List
    const distRowsHtml = vm.distLegend.length
      ? vm.distLegend.map((item) => `
          <div class="cr-bento-dist-row ${item.onClick ? 'is-clickable' : ''}" ${item.onClick ? `onclick="${item.onClick}"` : ''}>
            <span class="cr-bento-dist-name">
              <span class="cr-bento-dot" style="background:${esc(item.color)}"></span>
              <span>${esc(item.name)}</span>
            </span>
            <span class="cr-bento-dist-val">${esc(item.valText)}</span>
          </div>`).join('')
      : `<div class="cr-bento-empty">${esc(tr('暂无来源分布数据'))}</div>`;

    return `
      <div class="cr-bento-top">
        <section class="cr-bento-card">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('shield')}<span>${esc(vm.spectrumTitle)}</span></span>
          </div>
          <div class="cr-bento-spectrum-main">
            <span class="cr-bento-big-num">${esc(vm.spectrumValue)}</span>
            <span class="cr-bento-status-pill" style="--cr-pill-tint:${esc(vm.spectrumColor)}">${esc(vm.spectrumStatus)}</span>
          </div>
          <div class="cr-bento-spectrum-track">
            <div class="cr-bento-spectrum-dot" style="left:${spectrumDotLeft.toFixed(1)}%"></div>
          </div>
          <div class="cr-bento-subline">${esc(vm.spectrumSummary)}</div>
        </section>

        <section class="cr-bento-card">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('clock')}<span>${esc(vm.stripTitle)}</span></span>
            ${vm.stripAction ? `<button type="button" class="cr-bento-card-action" onclick="${vm.stripAction.onClick}">${esc(vm.stripAction.label)} →</button>` : ''}
          </div>
          <div class="cr-bento-strip">${stripHtml}</div>
        </section>
      </div>

      <div class="cr-bento-main">
        <section class="cr-bento-card cr-bento-col-daily">
          <div class="cr-bento-card-head">
            <span class="cr-bento-card-title">${iconSvg('calendar')}<span>${esc(tr('近期每日用量'))}</span></span>
            <button type="button" class="cr-bento-card-action" onclick="${vm.dailyAction}">${esc(tr('全部趋势'))} →</button>
          </div>
          <div class="cr-bento-range-list">${dailyHtml}</div>
        </section>

        <div class="cr-bento-col-mid">
          <section class="cr-bento-card">
            <div class="cr-bento-card-head">
              <span class="cr-bento-card-title">${iconSvg('gauge')}<span>${esc(tr('今日用量脉搏'))}</span></span>
            </div>
            <div class="cr-bento-pulse-body">
              <div class="cr-bento-kv-list">
                <div class="cr-bento-kv-row">
                  <span class="cr-bento-kv-label">${esc(tr('今日请求'))}</span>
                  <span class="cr-bento-kv-val">${vm.todayReqs.toLocaleString()} ${deltaBadge(vm.todayReqs, vm.yesterdayReqs)}</span>
                </div>
                <div class="cr-bento-kv-row">
                  <span class="cr-bento-kv-label">${esc(tr('今日 Token'))}</span>
                  <span class="cr-bento-kv-val">${esc(fmtBig(vm.todayTokens))} ${deltaBadge(vm.todayTokens, vm.yesterdayTokens)}</span>
                </div>
                <div class="cr-bento-kv-row">
                  <span class="cr-bento-kv-label">${esc(tr('今日积分'))}</span>
                  <span class="cr-bento-kv-val">${esc(vm.todayCostText)} ${deltaBadge(vm.todayCost, vm.yesterdayCost)}</span>
                </div>
              </div>
              ${renderRadialGauge(vm.gaugePct, vm.gaugeText, vm.gaugeSub)}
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
              ${vm.tokenSplitBar || `<div class="cr-bento-tile-sub">${esc(vm.tokenSub)}</div>`}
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
            <span class="cr-bento-card-title">${iconSvg('cube')}<span>${esc(tr('模型与客户端分布'))}</span></span>
            <button type="button" class="cr-bento-card-action" onclick="${vm.distAction}">${esc(tr('模型分析'))} →</button>
          </div>
          <div class="cr-bento-cluster-canvas">
            ${renderBubbleCluster(vm.bubbleItems, vm.totalReqs)}
          </div>
          <div class="cr-bento-dist-list">${distRowsHtml}</div>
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

    // Spectrum: Prompt Cache Hit Rate (or Identified Rate if no prompt tokens)
    let spectrumTitle = tr('Prompt 缓存效率');
    let spectrumPct = totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0;
    let spectrumValue = `${spectrumPct.toFixed(1)}%`;
    let spectrumStatus = spectrumPct >= 50 ? tr('极佳') : spectrumPct >= 20 ? tr('良好') : tr('待提升');
    let spectrumColor = spectrumPct >= 50 ? 'var(--lg-green, #10b981)' : spectrumPct >= 20 ? 'var(--lg-accent, #3b82f6)' : 'var(--lg-orange, #f59e0b)';
    let spectrumSummary = totalPrompt > 0
      ? `${tr('已命中')} ${fmtBig(totalCached)} ${tr('Token')} · ${tr('总输入')} ${fmtBig(totalPrompt)}`
      : tr('当前周期暂无输入 Token 缓存记录');

    if (totalPrompt === 0 && totalReqs > 0) {
      const idRate = parseFloat(s.identified_rate != null ? s.identified_rate : (data.sourceSummary?.identified_rate || 0)) * 100;
      spectrumTitle = tr('客户端识别率');
      spectrumPct = idRate;
      spectrumValue = `${idRate.toFixed(1)}%`;
      spectrumStatus = idRate >= 80 ? tr('稳定') : idRate >= 40 ? tr('一般') : tr('偏低');
      spectrumSummary = `${tr('活跃客户端')} ${parseInt(s.active_sources || 0, 10)} ${tr('种')}`;
    }

    // Top-Right: 24h Hourly Rhythm starting at current Shanghai hour
    const hourMap = {};
    (Array.isArray(data.hourly) ? data.hourly : []).forEach((h) => {
      hourMap[parseInt(h.hour, 10)] = parseInt(h.requests || 0, 10);
    });
    const nowHour = shanghaiHourNow();
    const hourSlots = Array.from({ length: 24 }, (_, offset) => {
      const hr = (nowHour + offset) % 24;
      return { hr, reqs: hourMap[hr] || 0, isNow: offset === 0 };
    });
    const maxHourReq = Math.max(...hourSlots.map((x) => x.reqs), 1);
    const stripItems = hourSlots.map((x) => ({
      label: x.isNow ? tr('现在') : `${x.hr}${tr('时')}`,
      pct: (x.reqs / maxHourReq) * 100,
      valText: fmtBig(x.reqs),
      isNow: x.isNow,
      isPeak: x.reqs > 0 && x.reqs === maxHourReq,
      title: `${x.hr}:00 - ${x.hr + 1}:00 · ${x.reqs.toLocaleString()} ${tr('次请求')}`
    }));

    // Left: Recent 10 days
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

    // Gauge: Today's load vs daily average
    const avgDailyReqs = Math.round(totalReqs / days);
    const loadRatio = avgDailyReqs > 0 ? Math.round((todayReqs / avgDailyReqs) * 100) : (todayReqs > 0 ? 100 : 0);
    const gaugePct = Math.min(100, Math.round((loadRatio / 150) * 100));

    // Token input/output split bar
    const inPct = totalTokens > 0 ? Math.round((totalPrompt / totalTokens) * 100) : 50;
    const tokenSplitBar = `
      <div class="cr-bento-mini-bar" title="${esc(tr('输入'))} ${fmtBig(totalPrompt)} / ${esc(tr('输出'))} ${fmtBig(totalCompletion)}">
        <div class="cr-bento-mini-bar-in" style="width:${inPct}%"></div>
        <div class="cr-bento-mini-bar-out" style="width:${100 - inPct}%"></div>
      </div>
      <div class="cr-bento-tile-sub">${esc(tr('输入'))} ${esc(fmtBig(totalPrompt))} · ${esc(tr('输出'))} ${esc(fmtBig(totalCompletion))}</div>`;

    // Bubbles: Top Models
    const bubbleItems = (Array.isArray(data.byModel) ? data.byModel : [])
      .filter((m) => parseInt(m.requests || 0, 10) > 0)
      .slice(0, 5)
      .map((m, idx) => ({
        name: m.model_name || tr('(已删除)'),
        requests: parseInt(m.requests || 0, 10),
        color: PALETTE[idx % PALETTE.length]
      }));

    // Legend: Top Clients (clickable filter)
    const distLegend = (Array.isArray(data.bySource) ? data.bySource : [])
      .filter((src) => parseInt(src.requests || 0, 10) > 0)
      .slice(0, 5)
      .map((src, idx) => {
        const meta = appCtx && typeof appCtx._usageRequestSourceMeta === 'function'
          ? appCtx._usageRequestSourceMeta(src.request_source)
          : { label: src.request_source || tr('未知'), color: PALETTE[idx % PALETTE.length] };
        const reqs = parseInt(src.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        const sid = String(src.request_source || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
        return {
          name: meta.label || src.request_source,
          color: meta.color || PALETTE[idx % PALETTE.length],
          valText: `${fmtBig(reqs)} · ${pct}%`,
          onClick: sid ? `app.filterStatsBySource('${sid}')` : ''
        };
      });

    setContainerHtml('statsBentoDesktop', renderBentoHtml({
      spectrumTitle,
      spectrumValue,
      spectrumPct,
      spectrumStatus,
      spectrumColor,
      spectrumSummary,
      stripTitle: tr('24 小时请求节律'),
      stripAction: { label: tr('时段详情'), onClick: "app.switchStatsTab('hourly')" },
      stripItems,
      dailyAction: "app.switchStatsTab('daily')",
      dailyRows,
      todayReqs,
      yesterdayReqs,
      todayTokens,
      yesterdayTokens,
      todayCost,
      yesterdayCost,
      todayCostText: `${todayCost.toFixed(2)} ${tr('积分')}`,
      gaugePct,
      gaugeText: `${loadRatio}%`,
      gaugeSub: tr('日均负载比'),
      totalReqs,
      avgDailyReqs,
      totalTokens,
      tokenSplitBar,
      totalCostText: totalCost.toFixed(2),
      avgDailyCostText: `${(totalCost / days).toFixed(2)} ${tr('积分')}`,
      tile4Icon: 'clock',
      tile4Title: tr('平均延迟'),
      tile4Val: `${Math.round(avgLatency)}ms`,
      tile4Sub: `${tr('平均')} ${totalReqs > 0 ? fmtBig(Math.round(totalTokens / totalReqs)) : 0} ${tr('Token/次')}`,
      distAction: "app.switchStatsTab('model')",
      bubbleItems,
      distLegend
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
    const spectrumStatus = idRate >= 80 ? tr('健康') : idRate >= 45 ? tr('一般') : tr('偏低');
    const spectrumColor = idRate >= 80 ? 'var(--lg-green, #10b981)' : idRate >= 45 ? 'var(--lg-accent, #3b82f6)' : 'var(--lg-orange, #f59e0b)';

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

    // Top-Right Strip: Providers Load Distribution
    const providers = (Array.isArray(statsData.byProvider) ? statsData.byProvider : [])
      .filter((p) => parseInt(p.requests || 0, 10) > 0)
      .slice(0, 14);
    const maxProvReq = Math.max(...providers.map((p) => parseInt(p.requests || 0, 10)), 1);
    const stripItems = providers.map((p, idx) => {
      const reqs = parseInt(p.requests || 0, 10);
      const name = p.provider_name || p.name || tr('供应商');
      return {
        label: name.length > 8 ? `${name.slice(0, 7)}…` : name,
        pct: (reqs / maxProvReq) * 100,
        valText: fmtBig(reqs),
        isNow: idx === 0,
        isPeak: reqs === maxProvReq,
        title: `${name} · ${reqs.toLocaleString()} ${tr('次请求')}`
      };
    });

    // Left: Recent 10 days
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

    const avgDailyReqs = Math.round(totalReqs / days);
    const loadRatio = avgDailyReqs > 0 ? Math.round((todayReqs / avgDailyReqs) * 100) : (todayReqs > 0 ? 100 : 0);
    const gaugePct = Math.min(100, Math.round((loadRatio / 150) * 100));

    const bubbleItems = (Array.isArray(statsData.byModel) ? statsData.byModel : [])
      .filter((m) => parseInt(m.requests || 0, 10) > 0)
      .slice(0, 5)
      .map((m, idx) => ({
        name: m.model_name || m.name || tr('(已删除)'),
        requests: parseInt(m.requests || 0, 10),
        color: PALETTE[idx % PALETTE.length]
      }));

    const distLegend = (Array.isArray(statsData.bySource) ? statsData.bySource : [])
      .filter((src) => parseInt(src.requests || 0, 10) > 0)
      .slice(0, 5)
      .map((src, idx) => {
        const meta = ctx && typeof ctx._usageRequestSourceMeta === 'function'
          ? ctx._usageRequestSourceMeta(src.request_source)
          : { label: src.request_source || tr('未知'), color: PALETTE[idx % PALETTE.length] };
        const reqs = parseInt(src.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: meta.label || src.request_source,
          color: meta.color || PALETTE[idx % PALETTE.length],
          valText: `${fmtBig(reqs)} · ${pct}%`,
          onClick: "adminApp.switchStatsTab('clients')"
        };
      });

    setContainerHtml('adminStatsBentoDesktop', renderBentoHtml({
      spectrumTitle: tr('客户端识别率'),
      spectrumValue: `${idRate.toFixed(1)}%`,
      spectrumPct: idRate,
      spectrumStatus,
      spectrumColor,
      spectrumSummary: `${tr('已知')} ${(ss.known_requests || 0).toLocaleString()} / ${tr('共')} ${(ss.total_requests || 0).toLocaleString()} · ${tr('活跃')} ${ss.active_sources || 0} ${tr('种')}`,
      stripTitle: tr('供应商负载分布'),
      stripAction: { label: tr('供应商分析'), onClick: "adminApp.switchStatsTab('providers')" },
      stripItems,
      dailyAction: "adminApp.switchStatsTab('daily')",
      dailyRows,
      todayReqs,
      yesterdayReqs,
      todayTokens,
      yesterdayTokens,
      todayCost,
      yesterdayCost,
      todayCostText: `${todayCost.toFixed(2)} ${tr('积分')}`,
      gaugePct,
      gaugeText: `${loadRatio}%`,
      gaugeSub: tr('日均负载比'),
      totalReqs,
      avgDailyReqs,
      totalTokens,
      tokenSub: `${tr('日均')} ${fmtBig(Math.round(totalTokens / days))}`,
      totalCostText: totalCost.toFixed(2),
      avgDailyCostText: `${(totalCost / days).toFixed(2)} ${tr('积分')}`,
      tile4Icon: 'cube',
      tile4Title: tr('活跃模型'),
      tile4Val: `${activeModels}`,
      tile4Sub: `${tr('活跃供应商')} ${activeProviders} ${tr('个')}`,
      distAction: "adminApp.switchStatsTab('models')",
      bubbleItems,
      distLegend
    }));
  }

  global.CrewRouterStatsBento = {
    renderUser,
    renderAdmin
  };
})(window);
