/* =========================================================================
   CrewRouter Desktop Statistics — Refined Editorial Telemetry Renderer
   Shared between User Console (#statsPage) and Admin Console (#adminStatsPage).
   Renders strictly real API metrics with concentric rings, score arcs,
   and an asymmetric two-column editorial layout.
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

  function clampPct(val, showMinWhenPositive) {
    const n = Number(val) || 0;
    if (n <= 0) return 0;
    const min = showMinWhenPositive ? 6 : 0;
    return Math.max(min, Math.min(100, n));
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

  function chevronSvg() {
    return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function dotsSvg() {
    return '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="12.5" cy="8" r="1.3" fill="currentColor"/></svg>';
  }

  /* Concentric 3-Ring SVG (Outer, Middle, Inner) */
  function threeRingsSvg(outerPct, midPct, innerPct, size) {
    const s = size || 108;
    const cx = s / 2;
    const cy = s / 2;
    const rings = [
      { r: s * 0.41, w: s * 0.095, pct: clampPct(outerPct, outerPct > 0), color: '#fb3b6a' },
      { r: s * 0.295, w: s * 0.095, pct: clampPct(midPct, midPct > 0), color: '#22c55e' },
      { r: s * 0.18, w: s * 0.095, pct: clampPct(innerPct, innerPct > 0), color: '#0ea5e9' }
    ];
    const arcs = rings.map((ring) => {
      const c = 2 * Math.PI * ring.r;
      const offset = c * (1 - ring.pct / 100);
      return `
        <circle cx="${cx}" cy="${cy}" r="${ring.r.toFixed(2)}" fill="none" stroke="${ring.color}" stroke-opacity="0.16" stroke-width="${ring.w.toFixed(2)}"/>
        <circle cx="${cx}" cy="${cy}" r="${ring.r.toFixed(2)}" fill="none" stroke="${ring.color}" stroke-width="${ring.w.toFixed(2)}"
          stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"
          transform="rotate(-90 ${cx} ${cy})"/>`;
    }).join('');
    return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true">${arcs}</svg>`;
  }

  /* Mini Ring SVG for Top Pills */
  function miniScoreRingSvg(pct, color) {
    const s = 28;
    const r = 10.5;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - clampPct(pct, pct > 0) / 100);
    return `
      <svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true">
        <circle cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-opacity="0.2" stroke-width="3.2"/>
        <circle cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-width="3.2" stroke-linecap="round"
          stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 14 14)"/>
        <text x="14" y="17.2" text-anchor="middle" font-size="8.5" font-weight="700" fill="currentColor">${Math.round(pct)}</text>
      </svg>`;
  }

  /* Segmented Multi-Arc Score Ring SVG */
  function segmentedScoreRingSvg(scorePct) {
    const s = 88;
    const cx = 44;
    const cy = 44;
    const r = 34;
    const c = 2 * Math.PI * r;
    const pct = clampPct(scorePct, scorePct > 0);
    const activeLen = c * (pct / 100);
    const segColor = pct >= 60 ? '#22c55e' : (pct >= 30 ? '#0ea5e9' : '#f59e0b');
    return `
      <svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(127,127,127,0.16)" stroke-width="8" stroke-dasharray="16 5"/>
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${segColor}" stroke-width="8" stroke-linecap="round"
          stroke-dasharray="${activeLen.toFixed(2)} ${(c - activeLen).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>
        <text x="${cx}" y="${cy + 7}" text-anchor="middle" font-size="22" font-weight="700" fill="currentColor" style="font-variant-numeric:tabular-nums;">${Math.round(scorePct)}</text>
      </svg>`;
  }

  /* Real-data Sparkline SVG for Card 2 */
  function sparklineVisualSvg(values) {
    const w = 112;
    const h = 68;
    const pts = Array.isArray(values) && values.length ? values : [0, 0, 0, 0];
    const maxV = Math.max(...pts, 1);
    const stepX = pts.length > 1 ? (w - 16) / (pts.length - 1) : 0;
    const coords = pts.map((v, i) => {
      const x = 8 + i * stepX;
      const y = h - 12 - ((v / maxV) * (h - 24));
      return [x, y];
    });
    const poly = coords.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const area = `8,${h - 10} ${poly} ${(8 + (pts.length - 1) * stepX).toFixed(1)},${h - 10}`;
    const last = coords[coords.length - 1] || [w / 2, h / 2];
    return `
      <svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
        <defs>
          <linearGradient id="crPulseFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#fb3b6a" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#fb3b6a" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        <polygon points="${area}" fill="url(#crPulseFill)"/>
        <polyline points="${poly}" fill="none" stroke="#fb3b6a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="4" fill="#fb3b6a"/>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="7.5" fill="#fb3b6a" fill-opacity="0.2"/>
      </svg>`;
  }

  function pillPulseIcon() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 12h4.2l2.4-6.2 4.4 12.4 2.4-6.2H21" stroke="#fb3b6a" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function pillMatrixIcon() {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="2.3" fill="#0ea5e9"/><circle cx="16" cy="8" r="2.3" fill="#8b5cf6"/><circle cx="8" cy="16" r="2.3" fill="#22c55e"/><circle cx="16" cy="16" r="2.3" fill="#fb3b6a"/></svg>';
  }

  function pillFlameIcon() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13.5 3.5L6.5 13h5l-1 7.5 7-9.5h-5l1-7.5z" fill="#fb3b6a" fill-opacity="0.18" stroke="#fb3b6a" stroke-width="1.8" stroke-linejoin="round"/></svg>';
  }

  function renderDistGroup(title, rows, emptyText) {
    if (!rows.length) {
      return `
        <div class="cr-health-dist-group">
          <div class="cr-health-dist-head"><span>${esc(title)}</span></div>
          <div class="cr-health-empty">${esc(emptyText)}</div>
        </div>`;
    }
    const maxReqs = Math.max(...rows.map((r) => r.requests), 1);
    return `
      <div class="cr-health-dist-group">
        <div class="cr-health-dist-head"><span>${esc(title)}</span></div>
        ${rows.map((r) => {
          const w = Math.max(4, Math.round((r.requests / maxReqs) * 100));
          const barStyle = r.color ? `width:${w}%;background:${esc(r.color)}` : `width:${w}%`;
          return `
            <div class="cr-health-dist-row ${r.onClick ? 'is-clickable' : ''}" ${r.onClick ? `onclick="${r.onClick}"` : ''}>
              <div class="cr-health-dist-top">
                <span class="cr-health-dist-name" title="${esc(r.name)}">${esc(r.name)}</span>
                <span class="cr-health-dist-val">${esc(r.valText)}</span>
              </div>
              <div class="cr-health-dist-bar"><i style="${barStyle}"></i></div>
            </div>`;
        }).join('')}
      </div>`;
  }

  function renderEditorialHtml(vm) {
    const miniBarsHtml = vm.miniBars.length
      ? vm.miniBars.map((b) => `
          <div class="cr-health-mini-bar ${b.isPeak ? 'is-peak' : ''}" style="height:${b.reqs > 0 ? Math.max(12, Math.round(b.pct)) : 8}%" title="${esc(b.title)}"></div>`).join('')
      : '<div class="cr-health-mini-bar" style="height:18%"></div><div class="cr-health-mini-bar" style="height:26%"></div><div class="cr-health-mini-bar" style="height:14%"></div>';

    const dailyHtml = vm.dailyRows.length
      ? vm.dailyRows.map((row) => `
          <div class="cr-health-daily-row" title="${esc(row.date)}">
            <span class="cr-health-daily-day">${esc(row.dayLabel)}</span>
            <span class="cr-health-daily-reqs">${esc(fmtBig(row.requests))}${esc(tr('次'))}</span>
            <div class="cr-health-daily-track">
              <div class="cr-health-daily-fill" style="width:${row.requests > 0 ? Math.max(5, Math.round(row.pct)) : 0}%"></div>
            </div>
            <span class="cr-health-daily-tok">${esc(row.rightText)}</span>
          </div>`).join('')
      : `<div class="cr-health-empty">${esc(tr('暂无每日数据'))}</div>`;

    return `
      <nav class="cr-health-pills" aria-label="${esc(tr('统计指标速览'))}">
        <button type="button" class="cr-health-pill is-icon-only" onclick="${vm.dailyAction}" title="${esc(tr('近期每日趋势'))}">
          <span class="cr-health-pill-icon">${pillPulseIcon()}</span>
        </button>
        <button type="button" class="cr-health-pill" onclick="${vm.scoreAction}">
          <span class="cr-health-pill-icon">${miniScoreRingSvg(vm.scorePct, '#0ea5e9')}</span>
          <span class="cr-health-pill-meta">
            <span class="cr-health-pill-label">${esc(vm.scorePillLabel)}</span>
            <span class="cr-health-pill-val">${esc(vm.scoreStatusText)}</span>
          </span>
        </button>
        <button type="button" class="cr-health-pill" onclick="${vm.dailyAction}">
          <span class="cr-health-pill-icon">${threeRingsSvg(vm.ringOuterPct, vm.ringMidPct, vm.ringInnerPct, 28)}</span>
          <span class="cr-health-pill-meta">
            <span class="cr-health-pill-label">${esc(tr('今日请求'))}</span>
            <span class="cr-health-pill-val">${vm.todayReqs.toLocaleString()} ${esc(tr('次'))}</span>
          </span>
        </button>
        <button type="button" class="cr-health-pill" onclick="${vm.stripAction}">
          <span class="cr-health-pill-icon">${pillFlameIcon()}</span>
          <span class="cr-health-pill-meta">
            <span class="cr-health-pill-label">${esc(vm.pill3Label)}</span>
            <span class="cr-health-pill-val">${esc(vm.pill3Val)}</span>
          </span>
        </button>
        <button type="button" class="cr-health-pill" onclick="${vm.distAction}">
          <span class="cr-health-pill-icon">${pillMatrixIcon()}</span>
          <span class="cr-health-pill-meta">
            <span class="cr-health-pill-label">${esc(vm.pill4Label)}</span>
            <span class="cr-health-pill-val">${esc(vm.pill4Val)}</span>
          </span>
        </button>
      </nav>

      <div class="cr-health-grid">
        <div class="cr-health-primary">
          <div class="cr-health-section-head">
            <div>
              <h3 class="cr-health-section-title">${esc(tr('今日用量三环'))}</h3>
              <p class="cr-health-section-sub">${esc(vm.heroSummary)}</p>
            </div>
            <button type="button" class="cr-health-more-btn" onclick="${vm.dailyAction}" title="${esc(tr('查看全部'))}">
              ${dotsSvg()}
            </button>
          </div>

          <div class="cr-health-glow-stack">
            <!-- Card 1: Triple Ring Summary -->
            <section class="cr-health-card">
              <button type="button" class="cr-health-card-kicker" onclick="${vm.dailyAction}">
                <span>${esc(tr('核心用量'))}</span>${chevronSvg()}
              </button>
              <div class="cr-health-card-main">
                <div class="cr-health-card-metrics">
                  <div class="cr-health-ring-row">
                    <span class="cr-health-dot" style="background:#fb3b6a"></span>
                    <span class="cr-health-ring-val">${vm.todayReqs.toLocaleString()} / ${vm.avgDailyReqs.toLocaleString()}</span>
                    <span class="cr-health-ring-label">${esc(tr('今日/日均请求'))}</span>
                  </div>
                  <div class="cr-health-ring-row">
                    <span class="cr-health-dot" style="background:#22c55e"></span>
                    <span class="cr-health-ring-val">${esc(fmtBig(vm.todayTokens))} / ${esc(fmtBig(vm.avgDailyTokens))}</span>
                    <span class="cr-health-ring-label">${esc(tr('今日/日均 Token'))}</span>
                  </div>
                  <div class="cr-health-ring-row">
                    <span class="cr-health-dot" style="background:#0ea5e9"></span>
                    <span class="cr-health-ring-val">${esc(vm.scoreValue)}</span>
                    <span class="cr-health-ring-label">${esc(vm.scoreTitle)}</span>
                  </div>
                </div>
                <div class="cr-health-visual">
                  ${threeRingsSvg(vm.ringOuterPct, vm.ringMidPct, vm.ringInnerPct, 108)}
                </div>
              </div>
              <div class="cr-health-divider"></div>
              <div class="cr-health-subgrid">
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('累计请求'))}</span>
                  <span class="cr-health-stat-v">${vm.totalReqs.toLocaleString()}</span>
                  <span class="cr-health-stat-avg">${esc(tr('日均'))} ${vm.avgDailyReqs.toLocaleString()} ${esc(tr('次'))}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('累计积分消耗'))}</span>
                  <span class="cr-health-stat-v">${esc(vm.totalCostText)}</span>
                  <span class="cr-health-stat-avg">${esc(tr('日均'))} ${esc(vm.avgDailyCostText)}</span>
                </div>
              </div>
              <div class="cr-health-footnote">${esc(vm.card1Footnote)}</div>
            </section>

            <!-- Card 2: Pulse / Latency / Load -->
            <section class="cr-health-card">
              <button type="button" class="cr-health-card-kicker" onclick="${vm.stripAction}">
                <span>${esc(vm.card2Kicker)}</span>${chevronSvg()}
              </button>
              <div class="cr-health-card-main">
                <div class="cr-health-card-metrics">
                  <div class="cr-health-hero-num">
                    <span class="cr-health-hero-val">${esc(vm.card2HeroVal)}</span>
                    <span class="cr-health-hero-tag">${esc(vm.card2HeroTag)}</span>
                  </div>
                  <div class="cr-health-sub-block">
                    <div class="cr-health-sub-kicker">${esc(vm.card2RangeKicker)}</div>
                    <div class="cr-health-sub-val">${esc(vm.card2RangeVal)}</div>
                  </div>
                </div>
                <div class="cr-health-visual">
                  ${sparklineVisualSvg(vm.sparkValues)}
                </div>
              </div>
              <div class="cr-health-divider"></div>
              <div class="cr-health-subgrid">
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('今日 Token'))}</span>
                  <span class="cr-health-stat-v">${esc(fmtBig(vm.todayTokens))}</span>
                  <span class="cr-health-stat-avg">${esc(tr('昨日'))}: ${esc(fmtBig(vm.yesterdayTokens))}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('今日积分'))}</span>
                  <span class="cr-health-stat-v">${esc(vm.todayCostText)}</span>
                  <span class="cr-health-stat-avg">${esc(tr('昨日'))}: ${esc(vm.yesterdayCostText)}</span>
                </div>
              </div>
              <div class="cr-health-footnote">${esc(vm.card2Footnote)}</div>
            </section>

            <!-- Card 3: Efficiency / Recognition Score -->
            <section class="cr-health-card">
              <button type="button" class="cr-health-card-kicker" onclick="${vm.scoreAction}">
                <span>${esc(vm.scoreTitle)}</span>${chevronSvg()}
              </button>
              <div class="cr-health-card-main">
                <div class="cr-health-card-metrics">
                  <div class="cr-health-hero-num">
                    <span class="cr-health-hero-val">${esc(vm.scoreStatusText)}</span>
                  </div>
                  <div class="cr-health-sub-block">
                    <div class="cr-health-sub-kicker">${esc(vm.scoreSubKicker)}</div>
                    <div class="cr-health-sub-val">${esc(vm.scoreSubVal)}</div>
                  </div>
                </div>
                <div class="cr-health-visual">
                  ${segmentedScoreRingSvg(vm.scorePct)}
                </div>
              </div>
              <div class="cr-health-footnote">${esc(vm.scoreFootnote)}</div>
            </section>
          </div>
        </div>

        <aside class="cr-health-secondary">
          <div class="cr-health-side-head">
            <h3 class="cr-health-side-title">${esc(tr('深度洞察'))}</h3>
            <button type="button" class="cr-health-side-link" onclick="${vm.distAction}">${esc(tr('查看明细'))}</button>
          </div>

          <div class="cr-health-insight-card" onclick="${vm.stripAction}" role="button" tabindex="0">
            <div class="cr-health-insight-text">
              <div class="cr-health-insight-title">${esc(vm.insightTitle)}</div>
              <div class="cr-health-insight-desc">${esc(vm.insightDesc)}</div>
            </div>
            <div class="cr-health-mini-chart" aria-hidden="true">${miniBarsHtml}</div>
          </div>

          <section class="cr-health-feature-card">
            <div class="cr-health-feature-head">
              <div>
                <h4 class="cr-health-feature-title">${esc(tr('近期每日趋势'))}</h4>
                <p class="cr-health-feature-sub">${esc(tr('最近活跃日请求量与 Token 消耗分布'))}</p>
              </div>
              <span class="cr-health-status-tag">${esc(tr('实时统计'))}</span>
            </div>
            <div class="cr-health-daily-list">${dailyHtml}</div>
          </section>

          <button type="button" class="cr-health-action-pill" onclick="${vm.dailyAction}">
            <span class="cr-health-action-pill-left">
              <span class="cr-health-action-pill-icon">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="2" y="2.5" width="12" height="11" rx="2.2" stroke="currentColor" stroke-width="1.5"/>
                  <path d="M5 9.5L7.2 7.2 9 8.8 11.5 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </span>
              <span>${esc(tr('展开完整统计报表与调用记录'))}</span>
            </span>
            ${chevronSvg()}
          </button>

          <section class="cr-health-dist-card">
            ${renderDistGroup(tr('常用模型 Top 4'), vm.modelRows, tr('暂无模型数据'))}
            ${renderDistGroup(tr('客户端来源'), vm.sourceRows, tr('暂无客户端数据'))}
          </section>
        </aside>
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

  function computeDeltaSummary(todayReqs, yesterdayReqs, totalReqs, avgDailyReqs, scoreLabel, scoreValue) {
    if (yesterdayReqs > 0) {
      const diffPct = ((todayReqs - yesterdayReqs) / yesterdayReqs) * 100;
      const dir = diffPct >= 0 ? tr('较昨日增长') : tr('较昨日回落');
      return `${tr('今日请求')}${dir} ${Math.abs(diffPct).toFixed(1)}%，${scoreLabel} ${scoreValue}。`;
    }
    if (todayReqs > 0) {
      return `${tr('今日已累计')} ${todayReqs.toLocaleString()} ${tr('次请求')}，${scoreLabel} ${scoreValue}。`;
    }
    return `${tr('当前周期共')} ${totalReqs.toLocaleString()} ${tr('次请求')}（${tr('日均')} ${avgDailyReqs.toLocaleString()} ${tr('次')}）。`;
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
    const avgDailyReqs = Math.round(totalReqs / days);
    const avgDailyTokens = Math.round(totalTokens / days);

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

    const idRate = parseFloat(s.identified_rate != null ? s.identified_rate : (data.sourceSummary?.identified_rate || 0)) * 100;
    const useCache = totalPrompt > 0 || totalCached > 0;
    const scoreTitle = useCache ? tr('Prompt 缓存命中') : tr('客户端识别率');
    const scorePct = useCache ? (totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0) : idRate;
    const scoreValue = `${scorePct.toFixed(1)}%`;
    const scoreStatusText = scorePct >= 60 ? tr('高效') : (scorePct >= 30 ? tr('良好') : tr('待提升'));

    // 24h Hourly data for mini bars + insight
    const hourMap = {};
    (Array.isArray(data.hourly) ? data.hourly : []).forEach((h) => {
      hourMap[parseInt(h.hour, 10)] = parseInt(h.requests || 0, 10);
    });
    const nowHour = shanghaiHourNow();
    const hourSlots = Array.from({ length: 12 }, (_, idx) => {
      const hr = (nowHour - 11 + idx + 24) % 24;
      return { hr, reqs: hourMap[hr] || 0 };
    });
    const maxHourReq = Math.max(...hourSlots.map((x) => x.reqs), 1);
    const peakHourSlot = hourSlots.reduce((best, cur) => (cur.reqs > best.reqs ? cur : best), { hr: nowHour, reqs: 0 });
    const miniBars = hourSlots.map((x) => ({
      reqs: x.reqs,
      pct: (x.reqs / maxHourReq) * 100,
      isPeak: x.reqs > 0 && x.hr === peakHourSlot.hr,
      title: `${x.hr}:00 · ${x.reqs.toLocaleString()} ${tr('次')}`
    }));

    const recentDaily = [...daily]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 7);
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

    const sparkValues = [...recentDaily].reverse().map((r) => parseInt(r.requests || 0, 10));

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

    const topModel = modelRows[0];
    const avgTokPerReq = totalReqs > 0 ? Math.round(totalTokens / totalReqs) : 0;

    setContainerHtml('statsBentoDesktop', renderEditorialHtml({
      dailyAction: "app.switchStatsTab('daily')",
      stripAction: "app.switchStatsTab('hourly')",
      distAction: "app.switchStatsTab('model')",
      scoreAction: "app.switchStatsTab('daily')",
      scoreTitle,
      scorePillLabel: useCache ? tr('缓存命中') : tr('识别率'),
      scoreValue,
      scorePct,
      scoreStatusText,
      scoreSubKicker: useCache ? tr('缓存命中 / 输入总量') : tr('活跃客户端种类'),
      scoreSubVal: useCache ? `${fmtBig(totalCached)} / ${fmtBig(totalPrompt)}` : `${parseInt(s.active_sources || 0, 10)} ${tr('种')}`,
      scoreFootnote: useCache
        ? `${tr('累计节省输入 Token')} ${fmtBig(totalCached)}（${tr('总输出')} ${fmtBig(totalCompletion)}）。`
        : `${tr('已识别')} ${parseInt(s.active_sources || 0, 10)} ${tr('类客户端调用来源')}。`,
      pill3Label: tr('平均延迟'),
      pill3Val: `${Math.round(avgLatency)} ms`,
      pill4Label: tr('总 Token'),
      pill4Val: fmtBig(totalTokens),
      ringOuterPct: avgDailyReqs > 0 ? (todayReqs / avgDailyReqs) * 100 : (todayReqs > 0 ? 100 : 0),
      ringMidPct: avgDailyTokens > 0 ? (todayTokens / avgDailyTokens) * 100 : (todayTokens > 0 ? 100 : 0),
      ringInnerPct: scorePct,
      todayReqs,
      avgDailyReqs,
      todayTokens,
      avgDailyTokens,
      yesterdayTokens,
      totalReqs,
      totalCostText: `${totalCost.toFixed(2)} ${tr('积分')}`,
      avgDailyCostText: `${(totalCost / days).toFixed(4)} ${tr('积分')}`,
      todayCostText: `${todayCost.toFixed(4)} ${tr('积分')}`,
      yesterdayCostText: `${yesterdayCost.toFixed(4)} ${tr('积分')}`,
      heroSummary: computeDeltaSummary(todayReqs, yesterdayReqs, totalReqs, avgDailyReqs, scoreTitle, scoreValue),
      card1Footnote: `${tr('总输入')} ${fmtBig(totalPrompt)} · ${tr('总输出')} ${fmtBig(totalCompletion)} Token。`,
      card2Kicker: tr('响应与吞吐'),
      card2HeroVal: `${Math.round(avgLatency)} ms`,
      card2HeroTag: tr('平均延迟'),
      card2RangeKicker: tr('单次请求均值'),
      card2RangeVal: `${fmtBig(avgTokPerReq)} Token/次`,
      card2Footnote: topModel
        ? `${tr('主力模型为')} ${topModel.name}（${topModel.valText}）。`
        : tr('当前时间范围内暂无模型调用记录。'),
      sparkValues,
      insightTitle: tr('24 小时时段脉冲'),
      insightDesc: peakHourSlot.reqs > 0
        ? `${tr('近期峰值出现在')} ${peakHourSlot.hr}:00（${peakHourSlot.reqs.toLocaleString()} ${tr('次请求')}），${tr('点击查看分时详情')}。`
        : tr('展示最近 12 个小时的请求分布节律，点击查看完整 24 小时统计。'),
      miniBars,
      dailyRows,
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
    const avgDailyReqs = Math.round(totalReqs / days);
    const avgDailyTokens = Math.round(totalTokens / days);
    const activeModels = Array.isArray(statsData.byModel) ? statsData.byModel.length : 0;
    const activeProviders = Array.isArray(statsData.byProvider) ? statsData.byProvider.length : 0;

    const ss = statsData.sourceSummary || {};
    const idRate = Number(ss.identified_rate || 0) * 100;
    const scoreStatusText = idRate >= 80 ? tr('极佳') : (idRate >= 50 ? tr('良好') : tr('待完善'));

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
      .slice(0, 10);
    const maxProvReq = Math.max(...providers.map((p) => parseInt(p.requests || 0, 10)), 1);
    const topProvider = providers[0];
    const miniBars = providers.map((p, idx) => {
      const reqs = parseInt(p.requests || 0, 10);
      const name = p.provider_name || p.name || tr('供应商');
      return {
        reqs,
        pct: (reqs / maxProvReq) * 100,
        isPeak: idx === 0,
        title: `${name} · ${reqs.toLocaleString()} ${tr('次')}`
      };
    });

    const recentDaily = [...daily]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 7);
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

    const sparkValues = [...recentDaily].reverse().map((r) => parseInt(r.requests || 0, 10));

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

    const topModel = modelRows[0];

    setContainerHtml('adminStatsBentoDesktop', renderEditorialHtml({
      dailyAction: "adminApp.switchStatsTab('daily')",
      stripAction: "adminApp.switchStatsTab('providers')",
      distAction: "adminApp.switchStatsTab('models')",
      scoreAction: "adminApp.switchStatsTab('clients')",
      scoreTitle: tr('客户端识别率'),
      scorePillLabel: tr('识别率'),
      scoreValue: `${idRate.toFixed(1)}%`,
      scorePct: idRate,
      scoreStatusText,
      scoreSubKicker: tr('已识别 / 总请求'),
      scoreSubVal: `${(ss.known_requests || 0).toLocaleString()} / ${(ss.total_requests || 0).toLocaleString()}`,
      scoreFootnote: `${tr('活跃识别客户端类型共')} ${ss.active_sources || 0} ${tr('种')}。`,
      pill3Label: tr('活跃模型'),
      pill3Val: `${activeModels} ${tr('个')}`,
      pill4Label: tr('总 Token'),
      pill4Val: fmtBig(totalTokens),
      ringOuterPct: avgDailyReqs > 0 ? (todayReqs / avgDailyReqs) * 100 : (todayReqs > 0 ? 100 : 0),
      ringMidPct: avgDailyTokens > 0 ? (todayTokens / avgDailyTokens) * 100 : (todayTokens > 0 ? 100 : 0),
      ringInnerPct: idRate,
      todayReqs,
      avgDailyReqs,
      todayTokens,
      avgDailyTokens,
      yesterdayTokens,
      totalReqs,
      totalCostText: `${totalCost.toFixed(2)} ${tr('积分')}`,
      avgDailyCostText: `${(totalCost / days).toFixed(2)} ${tr('积分')}`,
      todayCostText: `${todayCost.toFixed(2)} ${tr('积分')}`,
      yesterdayCostText: `${yesterdayCost.toFixed(2)} ${tr('积分')}`,
      heroSummary: computeDeltaSummary(todayReqs, yesterdayReqs, totalReqs, avgDailyReqs, tr('客户端识别率'), `${idRate.toFixed(1)}%`),
      card1Footnote: `${tr('全站累计消耗')} ${fmtBig(totalTokens)} Token（${tr('日均')} ${fmtBig(avgDailyTokens)}）。`,
      card2Kicker: tr('路由与模型负载'),
      card2HeroVal: `${activeModels} ${tr('模型')}`,
      card2HeroTag: `${activeProviders} ${tr('活跃供应商')}`,
      card2RangeKicker: tr('单次请求均值'),
      card2RangeVal: `${fmtBig(totalReqs > 0 ? Math.round(totalTokens / totalReqs) : 0)} Token/次`,
      card2Footnote: topModel
        ? `${tr('当前调用主力为')} ${topModel.name}（${topModel.valText}）。`
        : tr('当前时间范围内暂无模型调用记录。'),
      sparkValues,
      insightTitle: tr('供应商流量分布'),
      insightDesc: topProvider
        ? `${tr('主力供应商')} ${topProvider.provider_name || topProvider.name} ${tr('承担')} ${parseInt(topProvider.requests || 0, 10).toLocaleString()} ${tr('次请求')}。`
        : tr('展示各上游供应商请求占比，点击查看供应商详情。'),
      miniBars,
      dailyRows,
      modelRows,
      sourceRows
    }));
  }

  global.CrewRouterStatsBento = {
    renderUser,
    renderAdmin
  };
})(window);
