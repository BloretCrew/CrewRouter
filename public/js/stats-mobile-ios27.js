// public/js/stats-mobile-ios27.js — iOS 27 Health-inspired mobile statistics UI
(function (global) {
  'use strict';

  const state = {
    user: { view: 'overview' },
    admin: { view: 'overview' }
  };

  function esc(val) {
    if (typeof global.escapeHtml === 'function') return global.escapeHtml(val);
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function tr(key) {
    return typeof global.t === 'function' ? global.t(key) : key;
  }

  function setSafeHtml(el, html) {
    if (!el) return;
    if (typeof global.setHTML === 'function') {
      global.setHTML(el, html);
    } else {
      el.innerHTML = html;
    }
  }

  function fmtBig(ctx, n) {
    if (ctx && typeof ctx._formatBigNumber === 'function') {
      return ctx._formatBigNumber(n);
    }
    const num = Number(n || 0);
    if (num >= 1e9) return (num / 1e9).toFixed(2) + 'B';
    if (num >= 1e6) return (num / 1e6).toFixed(2) + 'M';
    if (num >= 1e3) return (num / 1e3).toFixed(1) + 'K';
    return String(Math.round(num));
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function polar(cx, cy, r, angleDeg) {
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    return {
      x: cx + r * Math.cos(rad),
      y: cy + r * Math.sin(rad)
    };
  }

  function arcPath(cx, cy, r, startDeg, endDeg) {
    const s = polar(cx, cy, r, startDeg);
    const e = polar(cx, cy, r, endDeg);
    const sweep = endDeg - startDeg;
    const largeArc = sweep > 180 ? 1 : 0;
    return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
  }

  // Mini SVG glyphs for top pill bar
  function miniRingsSvg(p1, p2, p3) {
    const ring = (r, pct, color) => {
      const c = 2 * Math.PI * r;
      const dash = (clamp(pct, 0.06, 1) * c).toFixed(2);
      return `
        <circle cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-opacity="0.22" stroke-width="2.6"/>
        <circle cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round"
          stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 14 14)"/>`;
    };
    return `<svg viewBox="0 0 28 28" class="m-ios27-pill__svg" aria-hidden="true">
      ${ring(11.2, p1, '#ff2d55')}
      ${ring(7.8, p2, '#30d158')}
      ${ring(4.4, p3, '#00c7be')}
    </svg>`;
  }

  function miniSegmentRingSvg(scoreText) {
    return `<svg viewBox="0 0 28 28" class="m-ios27-pill__svg" aria-hidden="true">
      <circle cx="14" cy="14" r="10.5" fill="none" stroke="#ff7a59" stroke-width="3" stroke-dasharray="15 51" stroke-dashoffset="0" transform="rotate(-90 14 14)"/>
      <circle cx="14" cy="14" r="10.5" fill="none" stroke="#0a84ff" stroke-width="3" stroke-dasharray="26 40" stroke-dashoffset="-18" transform="rotate(-90 14 14)"/>
      <circle cx="14" cy="14" r="10.5" fill="none" stroke="#30d158" stroke-width="3" stroke-dasharray="19 47" stroke-dashoffset="-47" transform="rotate(-90 14 14)"/>
      <text x="14" y="16.5" text-anchor="middle" class="m-ios27-pill__svg-num">${esc(scoreText)}</text>
    </svg>`;
  }

  function miniArcGaugeSvg(pct, label) {
    const start = -125;
    const end = 125;
    const activeEnd = start + (end - start) * clamp(pct, 0.08, 1);
    const dot = polar(14, 15.5, 10, activeEnd);
    return `<svg viewBox="0 0 28 28" class="m-ios27-pill__svg" aria-hidden="true">
      <path d="${arcPath(14, 15.5, 10, start, end)}" fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="3" stroke-linecap="round"/>
      <path d="${arcPath(14, 15.5, 10, start, activeEnd)}" fill="none" stroke="#0a84ff" stroke-opacity="0.45" stroke-width="3" stroke-linecap="round"/>
      <circle cx="${dot.x.toFixed(1)}" cy="${dot.y.toFixed(1)}" r="2.2" fill="#0a84ff"/>
      <text x="14" y="18.5" text-anchor="middle" class="m-ios27-pill__svg-num" fill="#0a84ff">${esc(label)}</text>
    </svg>`;
  }

  function miniDeltaRingSvg(pct) {
    const c = 2 * Math.PI * 10;
    const dash = (clamp(pct, 0.12, 1) * c).toFixed(2);
    return `<svg viewBox="0 0 28 28" class="m-ios27-pill__svg" aria-hidden="true">
      <circle cx="14" cy="14" r="10" fill="none" stroke="currentColor" stroke-opacity="0.15" stroke-width="3"/>
      <circle cx="14" cy="14" r="10" fill="none" stroke="#5ac8fa" stroke-width="3" stroke-linecap="round"
        stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 14 14)"/>
      <circle cx="14" cy="4" r="1.8" fill="#0a84ff"/>
    </svg>`;
  }

  function normalizeMetrics(mode, m, ctx) {
    const daily = Array.isArray(m.daily) ? m.daily : [];
    const days = Math.max(1, Number(m.days || daily.length || 1));
    const totalReqs = Number(m.totalReqs || 0);
    const totalTokens = Number(m.totalTokens || 0);
    const totalCost = Number(m.totalCost || 0);
    const totalPrompt = Number(m.totalPrompt || 0);
    const totalCompletion = Number(m.totalCompletion || 0);
    const totalCached = Number(m.totalCached || 0);
    const avgLatency = Number(m.avgLatency || 0);
    const identifiedRate = Number(m.identifiedRate || 0);
    const activeSources = Number(m.activeSources || 0);
    const unknownReqs = Number(m.unknownReqs || 0);
    const activeModels = Number(m.activeModels || 0);
    const activeProviders = Number(m.activeProviders || 0);

    const todayReqs = mode === 'admin'
      ? Number(m.todayReqs || 0)
      : Number(m.todayData?.requests || 0);
    const yesterdayReqs = mode === 'admin'
      ? Number(m.yesterdayReqs || 0)
      : Number(m.yesterdayData?.requests || 0);
    const todayToks = mode === 'admin'
      ? Number(m.todayToks || 0)
      : Number(m.todayData?.tokens || 0);
    const yesterdayToks = mode === 'admin'
      ? Number(m.yesterdayToks || 0)
      : Number(m.yesterdayData?.tokens || 0);
    const todayCost = mode === 'admin'
      ? Number(m.todayCost || 0)
      : Number(m.todayData?.cost || 0);
    const yesterdayCost = mode === 'admin'
      ? Number(m.yesterdayCost || 0)
      : Number(m.yesterdayData?.cost || 0);

    const avgDailyReqs = totalReqs / days;
    const avgDailyToks = totalTokens / days;
    const avgDailyCost = totalCost / days;
    const cacheHitRate = totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0;

    // Efficiency score (1-10 scale like iOS 27 Readiness, computed from real metrics)
    let effScore = 7;
    if (mode === 'user') {
      const latPart = avgLatency <= 0 ? 0.8 : clamp(1 - (avgLatency - 400) / 4000, 0.25, 1);
      const cachePart = totalPrompt > 0 ? clamp(cacheHitRate / 60, 0.2, 1) : 0.65;
      const idPart = clamp(identifiedRate, 0.2, 1);
      effScore = Math.round(clamp((latPart * 0.4 + cachePart * 0.35 + idPart * 0.25) * 10, 1, 10));
    } else {
      const idPart = clamp(identifiedRate, 0.25, 1);
      const actPart = totalReqs > 0 ? clamp(todayReqs / Math.max(avgDailyReqs, 1), 0.3, 1) : 0.4;
      effScore = Math.round(clamp((idPart * 0.65 + actPart * 0.35) * 10, 1, 10));
    }
    if (totalReqs === 0) effScore = 0;

    const effLabel = effScore >= 8 ? tr('极佳') : effScore >= 6 ? tr('良好') : effScore > 0 ? tr('一般') : tr('暂无');

    // Delta vs period daily avg
    const reqDeltaPct = avgDailyReqs > 0 ? ((todayReqs - avgDailyReqs) / avgDailyReqs) * 100 : 0;

    // Top model / source from ctx if available
    const statsRaw = mode === 'admin' ? ctx?.stats : ctx?._statsData;
    const byModel = Array.isArray(statsRaw?.byModel) ? statsRaw.byModel : [];
    const bySource = Array.isArray(statsRaw?.bySource) ? statsRaw.bySource : [];
    const byProvider = Array.isArray(statsRaw?.byProvider) ? statsRaw.byProvider : [];

    return {
      mode,
      daily,
      days,
      totalReqs,
      totalTokens,
      totalCost,
      totalPrompt,
      totalCompletion,
      totalCached,
      avgLatency,
      identifiedRate,
      activeSources,
      unknownReqs,
      activeModels,
      activeProviders,
      todayReqs,
      yesterdayReqs,
      todayToks,
      yesterdayToks,
      todayCost,
      yesterdayCost,
      avgDailyReqs,
      avgDailyToks,
      avgDailyCost,
      cacheHitRate,
      effScore,
      effLabel,
      reqDeltaPct,
      byModel,
      bySource,
      byProvider
    };
  }

  function renderTopPills(mode, d, ctx, activeView) {
    const idPct = (d.identifiedRate * 100).toFixed(0);
    const reqRatio = d.avgDailyReqs > 0 ? d.todayReqs / Math.max(d.avgDailyReqs * 1.4, 1) : (d.todayReqs > 0 ? 0.7 : 0.15);
    const tokRatio = d.avgDailyToks > 0 ? d.todayToks / Math.max(d.avgDailyToks * 1.4, 1) : (d.todayToks > 0 ? 0.65 : 0.15);
    const thirdRatio = mode === 'user' && d.totalPrompt > 0 ? d.cacheHitRate / 100 : d.identifiedRate;

    const deltaSign = d.reqDeltaPct >= 0 ? '+' : '';
    const deltaStr = d.avgDailyReqs > 0 ? `${deltaSign}${Math.round(d.reqDeltaPct)}%` : '0%';

    const fourthPill = mode === 'user'
      ? {
          id: 'latency',
          label: tr('延迟'),
          value: `${Math.round(d.avgLatency)} ms`,
          icon: `<span class="m-ios27-pill__heart" aria-hidden="true"><span data-fluent-icon="heart-pulse-20-filled" data-fluent-size="18"></span></span>`
        }
      : {
          id: 'models',
          label: tr('模型'),
          value: `${d.activeModels} ${tr('个')}`,
          icon: `<span class="m-ios27-pill__heart m-ios27-pill__heart--purple" aria-hidden="true"><span data-fluent-icon="cube-20-filled" data-fluent-size="18"></span></span>`
        };

    const pills = [
      {
        id: 'overview',
        label: tr('概览'),
        value: `${d.todayReqs.toLocaleString()} ${tr('次')}`,
        icon: miniRingsSvg(reqRatio, tokRatio, thirdRatio)
      },
      {
        id: 'tokens',
        label: 'Token',
        value: fmtBig(ctx, d.totalTokens),
        icon: miniSegmentRingSvg(mode === 'user' && d.totalPrompt > 0 ? `${Math.round(d.cacheHitRate)}%` : `${idPct}%`)
      },
      {
        id: 'readiness',
        label: tr('效能'),
        value: d.effLabel,
        icon: miniArcGaugeSvg(d.effScore / 10, String(d.effScore))
      },
      fourthPill,
      {
        id: 'compare',
        label: tr('日均对比'),
        value: deltaStr,
        icon: miniDeltaRingSvg(clamp(0.5 + d.reqDeltaPct / 200, 0.12, 0.95))
      }
    ];

    return `
      <div class="m-ios27-topbar">
        <div class="m-ios27-pills" role="tablist" aria-label="${esc(tr('统计视图'))}">
          <button type="button" class="m-ios27-pill m-ios27-pill--icon ${activeView === 'forYou' ? 'is-active' : ''}"
            data-view="forYou" role="tab" aria-selected="${activeView === 'forYou'}" aria-label="${esc(tr('智能洞察'))}">
            <span class="m-ios27-pill__sparkle" aria-hidden="true">
              <span data-fluent-icon="sparkle-20-filled" data-fluent-size="18"></span>
            </span>
          </button>
          ${pills.map(p => `
            <button type="button" class="m-ios27-pill ${activeView === p.id ? 'is-active' : ''}"
              data-view="${p.id}" role="tab" aria-selected="${activeView === p.id}">
              <span class="m-ios27-pill__glyph">${p.icon}</span>
              <span class="m-ios27-pill__text">
                <span class="m-ios27-pill__label">${esc(p.label)}</span>
                <span class="m-ios27-pill__val">${esc(p.value)}</span>
              </span>
            </button>
          `).join('')}
        </div>
      </div>
    `;
  }

  // View 1: Overview — Concentric 3-Ring Hero (ref 01_insights_cardio_fitness.jpg)
  function renderOverviewView(mode, d, ctx, ns) {
    const reqTarget = Math.max(d.avgDailyReqs * 1.25, 1);
    const tokTarget = Math.max(d.avgDailyToks * 1.25, 1);
    const p1 = d.todayReqs > 0 ? clamp(d.todayReqs / reqTarget, 0.08, 0.96) : 0.06;
    const p2 = d.todayToks > 0 ? clamp(d.todayToks / tokTarget, 0.08, 0.96) : 0.06;
    const p3Val = mode === 'user' && d.totalPrompt > 0 ? d.cacheHitRate / 100 : d.identifiedRate;
    const p3 = p3Val > 0 ? clamp(p3Val, 0.08, 0.96) : 0.06;

    const ringSpec = [
      { r: 88, pct: p1, color: '#ff2d55', track: 'rgba(255,45,85,0.16)', marker: '→' },
      { r: 66, pct: p2, color: '#5ac700', track: 'rgba(90,199,0,0.18)', marker: '»' },
      { r: 44, pct: p3, color: '#00c7be', track: 'rgba(0,199,190,0.18)', marker: '↑' }
    ];

    const ringsSvg = `
      <svg viewBox="0 0 220 220" class="m-ios27-hero-rings" aria-hidden="true">
        ${ringSpec.map(s => {
          const c = 2 * Math.PI * s.r;
          const dash = (s.pct * c).toFixed(2);
          return `
            <circle cx="110" cy="110" r="${s.r}" fill="none" stroke="${s.track}" stroke-width="18"/>
            <circle cx="110" cy="110" r="${s.r}" fill="none" stroke="${s.color}" stroke-width="18" stroke-linecap="round"
              stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 110 110)"/>
            <text x="110" y="${110 - s.r + 4.5}" text-anchor="middle" class="m-ios27-ring-arrow">${s.marker}</text>
          `;
        }).join('')}
      </svg>
    `;

    let headline = tr('请求节奏保持稳定');
    let subline = `${tr('今日已处理 ')}${d.todayReqs.toLocaleString()}${tr(' 次请求，当前周期日均 ')}${Math.round(d.avgDailyReqs).toLocaleString()}${tr(' 次。')}`;
    if (d.todayReqs === 0 && d.totalReqs === 0) {
      headline = tr('暂无调用记录');
      subline = tr('当前筛选范围内还没有产生 API 请求，发起调用后将自动生成趋势洞察。');
    } else if (d.todayReqs > d.yesterdayReqs && d.yesterdayReqs > 0) {
      const upPct = Math.round(((d.todayReqs - d.yesterdayReqs) / d.yesterdayReqs) * 100);
      headline = tr('今日活跃度领先昨日');
      subline = `${tr('今日请求量较昨日同期提升 ')}${upPct}%${tr('，整体吞吐处于高活跃区间。')}`;
    } else if (d.todayReqs < d.yesterdayReqs) {
      headline = tr('今日负载相对平稳');
      subline = `${tr('今日请求数低于昨日（')}${d.yesterdayReqs.toLocaleString()}${tr(' 次），系统余量充足。')}`;
    }

    // 3-row mini bar sparkline (recent 12 days)
    const slice = d.daily.slice(-12);
    const maxR = Math.max(...slice.map(x => Number(x.requests || 0)), 1);
    const maxT = Math.max(...slice.map(x => Number(x.tokens || 0)), 1);
    const barRow = (arr, maxV, color, yBase) => {
      return arr.map((item, idx) => {
        const v = Number(item || 0);
        const h = v > 0 ? Math.max(3, Math.round((v / maxV) * 16)) : 2;
        const x = 4 + idx * 11;
        return `<rect x="${x}" y="${yBase - h}" width="4.5" height="${h}" rx="2" fill="${color}" opacity="${v > 0 ? 0.9 : 0.25}"/>`;
      }).join('');
    };

    const thirdMetricText = mode === 'user' && d.totalPrompt > 0
      ? `${d.cacheHitRate.toFixed(1)}% ${tr('缓存命中')}`
      : `${(d.identifiedRate * 100).toFixed(1)}% ${tr('客户端识别')}`;

    const miniTimelineSvg = `
      <svg viewBox="0 0 144 68" class="m-ios27-mini-bars" aria-hidden="true">
        <line x1="2" y1="20" x2="142" y2="20" class="m-ios27-grid"/>
        <line x1="2" y1="42" x2="142" y2="42" class="m-ios27-grid"/>
        <line x1="2" y1="56" x2="142" y2="56" class="m-ios27-grid"/>
        ${barRow(slice.map(s => s.requests), maxR, '#ff2d55', 19)}
        ${barRow(slice.map(s => s.tokens), maxT, '#5ac700', 41)}
        ${slice.map((_, idx) => `<circle cx="${6.2 + idx * 11}" cy="51" r="2.2" fill="#00c7be" opacity="${idx === slice.length - 1 ? 1 : 0.45}"/>`).join('')}
        <text x="4" y="66" class="m-ios27-axis">${esc(slice[0]?.date ? String(slice[0].date).slice(5) : '')}</text>
        <text x="136" y="66" text-anchor="end" class="m-ios27-axis">${esc(slice[slice.length - 1]?.date ? String(slice[slice.length - 1].date).slice(5) : '')}</text>
      </svg>
    `;

    const costFixed = mode === 'admin' ? d.totalCost.toFixed(2) : d.totalCost.toFixed(4);
    const avgCostFixed = mode === 'admin' ? d.avgDailyCost.toFixed(2) : d.avgDailyCost.toFixed(4);

    return `
      <section class="m-ios27-stage">
        <div class="m-ios27-hero-visual">${ringsSvg}</div>
        <h2 class="m-ios27-headline">${esc(headline)}</h2>
        <p class="m-ios27-lead">${esc(subline)}</p>

        <div class="m-ios27-split-metrics">
          <div class="m-ios27-split-metrics__chart">${miniTimelineSvg}</div>
          <div class="m-ios27-split-metrics__nums">
            <div class="m-ios27-color-stat" style="color:#ff2d55;">${d.todayReqs.toLocaleString()} / ${Math.round(d.avgDailyReqs).toLocaleString()} ${esc(tr('次'))}</div>
            <div class="m-ios27-color-stat" style="color:#5ac700;">${esc(fmtBig(ctx, d.todayToks))} TOKEN</div>
            <div class="m-ios27-color-stat" style="color:#00a3a3;">${esc(thirdMetricText)}</div>
          </div>
        </div>

        <div class="m-ios27-two-col">
          <button type="button" class="m-ios27-stat-link" data-detail="requests">
            <span class="m-ios27-stat-link__label" style="color:#ff2d55;">${esc(tr('总请求数'))} <span aria-hidden="true">›</span></span>
            <strong class="m-ios27-stat-link__val">${d.totalReqs.toLocaleString()}</strong>
            <span class="m-ios27-stat-link__sub">${esc(tr('日均'))}: ${Math.round(d.avgDailyReqs).toLocaleString()}</span>
          </button>
          <button type="button" class="m-ios27-stat-link" data-detail="cost">
            <span class="m-ios27-stat-link__label" style="color:#ff2d55;">${esc(tr('总积分消耗'))} <span aria-hidden="true">›</span></span>
            <strong class="m-ios27-stat-link__val">${esc(costFixed)}</strong>
            <span class="m-ios27-stat-link__sub">${esc(tr('日均'))}: ${esc(avgCostFixed)}</span>
          </button>
        </div>
      </section>
    `;
  }

  // View 2: Tokens — Segmented Donut + Multi-stage Card (ref 02_insights_sleep.jpg)
  function renderTokensView(mode, d, ctx) {
    const prompt = d.totalPrompt;
    const comp = d.totalCompletion;
    const cached = d.totalCached;
    const total = Math.max(d.totalTokens, prompt + comp, 1);

    const hasBreakdown = mode === 'user' && (prompt > 0 || comp > 0);
    const pPct = hasBreakdown ? clamp(prompt / (prompt + comp), 0.15, 0.85) : 0.62;
    const cPct = hasBreakdown ? clamp(comp / (prompt + comp), 0.12, 0.8) : 0.38;
    const hitPct = mode === 'user' && prompt > 0 ? clamp(cached / prompt, 0.05, 0.9) : clamp(d.identifiedRate, 0.1, 0.9);

    const centerBadge = mode === 'user' && prompt > 0
      ? `${Math.round(d.cacheHitRate)}%`
      : `${Math.round(d.identifiedRate * 100)}%`;

    const r = 34;
    const circ = 2 * Math.PI * r;
    const seg1 = pPct * circ * 0.68;
    const seg2 = cPct * circ * 0.68;
    const seg3 = Math.max(12, circ - seg1 - seg2 - 12);

    const donutSvg = `
      <svg viewBox="0 0 92 92" class="m-ios27-donut" aria-hidden="true">
        <circle cx="46" cy="46" r="${r}" fill="none" stroke="#ff7a59" stroke-width="11" stroke-linecap="round"
          stroke-dasharray="${seg1.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 46 46)"/>
        <circle cx="46" cy="46" r="${r}" fill="none" stroke="#0a84ff" stroke-width="11" stroke-linecap="round"
          stroke-dasharray="${seg2.toFixed(1)} ${circ.toFixed(1)}" stroke-dashoffset="-${(seg1 + 5).toFixed(1)}" transform="rotate(-90 46 46)"/>
        <circle cx="46" cy="46" r="${r}" fill="none" stroke="#30d158" stroke-width="11" stroke-linecap="round"
          stroke-dasharray="${seg3.toFixed(1)} ${circ.toFixed(1)}" stroke-dashoffset="-${(seg1 + seg2 + 10).toFixed(1)}" transform="rotate(-90 46 46)"/>
        <text x="46" y="51" text-anchor="middle" class="m-ios27-donut__val">${esc(centerBadge)}</text>
      </svg>
    `;

    // Stage bars from recent 14 days
    const slice = d.daily.slice(-14);
    const maxTok = Math.max(...slice.map(x => Number(x.tokens || 0)), 1);
    const stageBars = slice.map((item, idx) => {
      const val = Number(item.tokens || 0);
      const h = val > 0 ? Math.max(6, Math.round((val / maxTok) * 58)) : 3;
      const x = 4 + idx * 11;
      const y = 64 - h;
      const color = idx === slice.length - 1 ? '#0a84ff' : (val > d.avgDailyToks ? '#30d158' : '#5ac8fa');
      return `<rect x="${x}" y="${y}" width="6" height="${h}" rx="3" fill="${color}" opacity="${val > 0 ? 0.92 : 0.22}"/>`;
    }).join('');

    const tokTitle = mode === 'user' && d.cacheHitRate >= 30
      ? tr('缓存命中表现出色')
      : tr('Token 消耗结构');
    const tokSub = mode === 'user'
      ? `${tr('当前周期共消耗 ')}${fmtBig(ctx, d.totalTokens)}${tr(' Token，其中输入 ')}${fmtBig(ctx, prompt)}${tr('、输出 ')}${fmtBig(ctx, comp)}。`
      : `${tr('当前周期全站共消耗 ')}${fmtBig(ctx, d.totalTokens)}${tr(' Token，日均 ')}${fmtBig(ctx, Math.round(d.avgDailyToks))}。`;

    const rows = mode === 'user'
      ? [
          { label: tr('输入 Prompt'), val: fmtBig(ctx, prompt), color: '#ff7a59' },
          { label: tr('输出 Completion'), val: fmtBig(ctx, comp), color: '#0a84ff' },
          { label: tr('缓存命中 Cached'), val: fmtBig(ctx, cached), color: '#30d158' },
          { label: tr('日均消耗'), val: fmtBig(ctx, Math.round(d.avgDailyToks)), color: '#5e5ce6' }
        ]
      : [
          { label: tr('总 Token'), val: fmtBig(ctx, d.totalTokens), color: '#0a84ff' },
          { label: tr('今日消耗'), val: fmtBig(ctx, d.todayToks), color: '#30d158' },
          { label: tr('昨日消耗'), val: fmtBig(ctx, d.yesterdayToks), color: '#ff7a59' },
          { label: tr('日均消耗'), val: fmtBig(ctx, Math.round(d.avgDailyToks)), color: '#5e5ce6' }
        ];

    return `
      <section class="m-ios27-stage">
        <h2 class="m-ios27-headline m-ios27-headline--left">${esc(tokTitle)}</h2>
        <p class="m-ios27-lead m-ios27-lead--left">${esc(tokSub)}</p>

        <div class="m-ios27-card">
          <div class="m-ios27-card__head">
            <div>
              <span class="m-ios27-card__kicker">${esc(tr('Token 效率'))}</span>
              <strong class="m-ios27-card__status">${esc(mode === 'user' && d.cacheHitRate >= 25 ? tr('高缓存命中') : tr('稳定吞吐'))}</strong>
              <span class="m-ios27-card__subkicker">${esc(tr('总计'))}</span>
              <strong class="m-ios27-card__subval">${esc(fmtBig(ctx, total))}</strong>
            </div>
            <div class="m-ios27-card__ring">${donutSvg}</div>
          </div>

          <div class="m-ios27-stage-split">
            <div class="m-ios27-stage-rows">
              ${rows.map(rw => `
                <div class="m-ios27-stage-row">
                  <span style="color:${rw.color};">${esc(rw.label)}</span>
                  <strong>${esc(rw.val)}</strong>
                </div>
              `).join('')}
            </div>
            <svg viewBox="0 0 162 72" class="m-ios27-stage-svg" aria-hidden="true">${stageBars}</svg>
          </div>

          <p class="m-ios27-card__foot">
            ${esc(mode === 'user' && cached > 0
              ? `${tr('Prompt 缓存已为您节省 ')}${fmtBig(ctx, cached)}${tr(' Token 的原价计费。')}`
              : `${tr('最近 ')}${d.days}${tr(' 天平均每次请求消耗 ')}${d.totalReqs > 0 ? fmtBig(ctx, Math.round(d.totalTokens / d.totalReqs)) : '0'}${tr(' Token。')}`)}
          </p>
        </div>

        <button type="button" class="m-ios27-card m-ios27-card--compact" data-detail="tokens">
          <div class="m-ios27-card--compact__left">
            <span class="m-ios27-card__kicker">${esc(tr('效能评分'))}</span>
            <strong class="m-ios27-card__status">${esc(d.effLabel)}</strong>
            <span class="m-ios27-card__foot-inline">${esc(tr('点击查看每日 Token 明细与趋势图 ›'))}</span>
          </div>
          <div class="m-ios27-card--compact__right">
            ${miniArcGaugeSvg(d.effScore / 10, String(d.effScore))}
          </div>
        </button>
      </section>
    `;
  }

  // View 3: Readiness / Efficiency — Large Arc Gauge + Raising Score (ref 03_insights_readiness.jpg)
  function renderReadinessView(mode, d, ctx) {
    const start = -125;
    const end = 125;
    const ratio = clamp(d.effScore / 10, 0.06, 1);
    const activeEnd = start + (end - start) * ratio;
    const dot = polar(120, 120, 82, activeEnd);

    const arcSvg = `
      <svg viewBox="0 0 240 165" class="m-ios27-arc-hero" aria-hidden="true">
        <path d="${arcPath(120, 120, 82, start, end)}" fill="none" stroke="currentColor" stroke-opacity="0.12" stroke-width="24" stroke-linecap="round"/>
        <path d="${arcPath(120, 120, 82, start, activeEnd)}" fill="none" stroke="#0a84ff" stroke-opacity="0.28" stroke-width="24" stroke-linecap="round"/>
        <circle cx="${dot.x.toFixed(1)}" cy="${dot.y.toFixed(1)}" r="8" fill="#0a84ff"/>
        <text x="120" y="128" text-anchor="middle" class="m-ios27-arc-hero__num">${d.effScore}</text>
      </svg>
    `;

    const badges = mode === 'user'
      ? [
          { icon: 'checkmark-circle-20-filled', ok: d.cacheHitRate >= 10 },
          { icon: 'heart-pulse-20-filled', ok: d.avgLatency === 0 || d.avgLatency <= 2500 },
          { icon: 'people-20-filled', ok: d.identifiedRate >= 0.7 }
        ]
      : [
          { icon: 'pulse-20-filled', ok: d.totalReqs > 0 },
          { icon: 'cube-20-filled', ok: d.activeModels > 0 },
          { icon: 'people-20-filled', ok: d.identifiedRate >= 0.7 }
        ];

    const latStatus = d.avgLatency <= 0 ? tr('暂无') : d.avgLatency <= 1200 ? tr('优秀') : d.avgLatency <= 2800 ? tr('正常') : tr('偏高');
    const idStatus = d.identifiedRate >= 0.85 ? tr('极高') : d.identifiedRate >= 0.6 ? tr('良好') : tr('偏低');

    const factors = mode === 'user'
      ? [
          { key: 'cache', title: tr('Prompt 缓存命中'), status: `${d.cacheHitRate.toFixed(1)}%`, pct: clamp(d.cacheHitRate / 100, 0.1, 1) },
          { key: 'latency', title: tr('平均响应延迟'), status: `${Math.round(d.avgLatency)} ms (${latStatus})`, pct: d.avgLatency > 0 ? clamp(1 - d.avgLatency / 4000, 0.15, 0.95) : 0.7 },
          { key: 'source', title: tr('客户端识别率'), status: `${(d.identifiedRate * 100).toFixed(1)}% (${idStatus})`, pct: clamp(d.identifiedRate, 0.1, 1) }
        ]
      : [
          { key: 'source', title: tr('客户端识别率'), status: `${(d.identifiedRate * 100).toFixed(1)}% (${idStatus})`, pct: clamp(d.identifiedRate, 0.1, 1) },
          { key: 'models', title: tr('活跃模型覆盖'), status: `${d.activeModels} ${tr('个模型 · ')}${d.activeProviders} ${tr('供应商')}`, pct: clamp(d.activeModels / 10, 0.2, 0.95) },
          { key: 'requests', title: tr('今日活跃度'), status: `${d.todayReqs.toLocaleString()} ${tr('次')}`, pct: d.avgDailyReqs > 0 ? clamp(d.todayReqs / (d.avgDailyReqs * 1.3), 0.15, 0.95) : 0.3 }
        ];

    return `
      <section class="m-ios27-stage">
        <div class="m-ios27-hero-visual m-ios27-hero-visual--arc">${arcSvg}</div>

        <div class="m-ios27-check-strip">
          ${badges.map(b => `
            <span class="m-ios27-check-item">
              <span data-fluent-icon="${b.icon}" data-fluent-size="16" aria-hidden="true"></span>
              <span class="m-ios27-check-dot ${b.ok ? 'is-ok' : ''}">✓</span>
            </span>
          `).join('')}
        </div>

        <h2 class="m-ios27-headline m-ios27-headline--left">${esc(d.effLabel)}</h2>
        <p class="m-ios27-lead m-ios27-lead--left">
          ${esc(d.effScore >= 7
            ? tr('各项关键指标处于健康区间，缓存命中与客户端识别均表现良好。')
            : tr('部分指标仍有优化空间，可查看下方分项贡献定位瓶颈。'))}
        </p>

        <h3 class="m-ios27-subhead">${esc(tr('评分构成'))}</h3>
        <div class="m-ios27-card m-ios27-factor-list">
          ${factors.map(f => `
            <button type="button" class="m-ios27-factor-row" data-detail="${f.key}">
              <div class="m-ios27-factor-row__left">
                <span class="m-ios27-factor-row__title">
                  <span class="m-ios27-check-dot is-ok">✓</span>
                  <span>${esc(f.title)}</span>
                  <span aria-hidden="true">›</span>
                </span>
                <strong class="m-ios27-factor-row__val">${esc(f.status)}</strong>
              </div>
              <div class="m-ios27-factor-row__mini">
                <div class="m-ios27-band">
                  <span class="m-ios27-band__dot" style="left:${Math.round(f.pct * 84 + 6)}%;"></span>
                </div>
              </div>
            </button>
          `).join('')}
        </div>
      </section>
    `;
  }

  // View 4: Latency / Models — Glowing Heart/Orb Hero + Range Timeline (ref 05_heart_health_insights.jpg)
  function renderHeroOrbView(mode, d, ctx, ns) {
    const isUser = mode === 'user';
    const bigNum = isUser ? String(Math.round(d.avgLatency)) : String(d.activeModels);
    const bigUnit = isUser ? 'MS' : tr('个模型');
    const headline = isUser
      ? (d.avgLatency <= 0 ? tr('暂无延迟数据') : d.avgLatency <= 1500 ? tr('响应速度表现优秀') : tr('平均延迟趋势'))
      : tr('多模型协同路由');
    const subline = isUser
      ? `${tr('当前周期平均延迟 ')}${Math.round(d.avgLatency)}ms${tr('，每次请求平均消耗 ')}${d.totalReqs > 0 ? fmtBig(ctx, Math.round(d.totalTokens / d.totalReqs)) : '0'}${tr(' Token。')}`
      : `${tr('当前共有 ')}${d.activeModels}${tr(' 个活跃模型与 ')}${d.activeProviders}${tr(' 个上游供应商提供服务。')}`;

    const gradId = `mIosOrb_${ns}`;
    const orbSvg = `
      <svg viewBox="0 0 200 186" class="m-ios27-orb-svg" aria-hidden="true">
        <defs>
          <radialGradient id="${gradId}" cx="50%" cy="38%" r="62%">
            <stop offset="0%" stop-color="${isUser ? '#ff6482' : '#bf5af2'}"/>
            <stop offset="100%" stop-color="${isUser ? '#ff2d55' : '#8944ab'}"/>
          </radialGradient>
        </defs>
        <path d="M100 172 C42 134 16 98 16 62 C16 34 38 14 64 14 C82 14 94 24 100 36 C106 24 118 14 136 14 C162 14 184 34 184 62 C184 98 158 134 100 172 Z"
          fill="url(#${gradId})" opacity="${isUser ? '1' : '0.92'}"/>
      </svg>
    `;

    // Range pills across recent 18 days
    const slice = d.daily.slice(-18);
    const vals = slice.map(x => Number(x.requests || 0));
    const minV = vals.length ? Math.min(...vals) : 0;
    const maxV = vals.length ? Math.max(...vals, 1) : 1;
    const rangePills = slice.map((item, idx) => {
      const v = Number(item.requests || 0);
      const h = Math.max(6, Math.round((v / maxV) * 28));
      const y = 34 - h;
      const isLast = idx === slice.length - 1;
      return `<rect x="${4 + idx * 14}" y="${y}" width="5" height="${h}" rx="2.5" fill="${isLast ? '#ff2d55' : 'rgba(255,45,85,0.34)'}"/>`;
    }).join('');

    const leftLink = isUser
      ? { key: 'tokens', label: tr('单次均耗'), val: `${d.totalReqs > 0 ? fmtBig(ctx, Math.round(d.totalTokens / d.totalReqs)) : '0'} Token` }
      : { key: 'models', label: tr('活跃供应商'), val: `${d.activeProviders} ${tr('个')}` };
    const rightLink = { key: 'source', label: tr('客户端识别'), val: `${(d.identifiedRate * 100).toFixed(1)}%` };

    return `
      <section class="m-ios27-stage">
        <div class="m-ios27-orb-wrap ${isUser ? '' : 'is-purple'}">
          ${orbSvg}
          <div class="m-ios27-orb-text">
            <strong>${esc(bigNum)}</strong>
            <span>${esc(bigUnit)}</span>
          </div>
        </div>

        <h2 class="m-ios27-headline m-ios27-headline--left">${esc(headline)}</h2>
        <p class="m-ios27-lead m-ios27-lead--left">${esc(subline)}</p>

        <div class="m-ios27-range-block">
          <div class="m-ios27-range-label">${minV.toLocaleString()}–${maxV.toLocaleString()} ${esc(tr('次/日'))}</div>
          <svg viewBox="0 0 260 46" class="m-ios27-range-svg" aria-hidden="true">
            ${rangePills}
            <text x="4" y="44" class="m-ios27-axis">${esc(slice[0]?.date ? String(slice[0].date).slice(5) : '')}</text>
            <text x="256" y="44" text-anchor="end" class="m-ios27-axis">${esc(slice[slice.length - 1]?.date ? String(slice[slice.length - 1].date).slice(5) : '')}</text>
          </svg>
        </div>

        <div class="m-ios27-two-col">
          <button type="button" class="m-ios27-stat-link" data-detail="${leftLink.key}">
            <span class="m-ios27-stat-link__label" style="color:#ff2d55;">${esc(leftLink.label)} <span aria-hidden="true">›</span></span>
            <strong class="m-ios27-stat-link__val">${esc(leftLink.val)}</strong>
          </button>
          <button type="button" class="m-ios27-stat-link" data-detail="${rightLink.key}">
            <span class="m-ios27-stat-link__label" style="color:#ff2d55;">${esc(rightLink.label)} <span aria-hidden="true">›</span></span>
            <strong class="m-ios27-stat-link__val">${esc(rightLink.val)}</strong>
          </button>
        </div>
      </section>
    `;
  }

  // View 5: For You / Insights — Editorial Recommendation + Thumbnail Rows (ref 04_for_you.jpg)
  function renderForYouView(mode, d, ctx) {
    let tip = tr('您的路由调用分布均衡，建议定期关注模型分布与 Prompt 缓存命中率以持续降低积分消耗。');
    if (d.totalReqs === 0) {
      tip = tr('当前时间范围内暂无请求记录，您可以切换更长的时间范围或检查客户端配置。');
    } else if (mode === 'user' && d.cacheHitRate < 15 && d.totalPrompt > 0) {
      tip = tr('当前 Prompt 缓存命中率偏低，建议在长对话或固定系统提示词场景启用缓存以显著节省 Token 费用。');
    } else if (d.identifiedRate < 0.7 && d.unknownReqs > 0) {
      tip = `${tr('检测到 ')}${d.unknownReqs.toLocaleString()}${tr(' 次未识别客户端请求，建议规范请求标识以便按客户端维度追踪用量。')}`;
    } else if (d.todayReqs > d.yesterdayReqs * 1.3 && d.yesterdayReqs > 0) {
      tip = tr('今日请求量明显高于昨日，建议留意热门模型配额与供应商延迟变化。');
    }

    const topModel = d.byModel[0]?.model || d.byModel[0]?.name || tr('全部模型');
    const topSource = d.bySource[0]?.source || d.bySource[0]?.client_source || tr('多客户端');

    const articles = [
      {
        tab: 'distribution',
        title: tr('模型用量与分布洞察'),
        desc: `${tr('当前主力模型：')}${topModel}${tr('，点击查看各模型请求与积分占比。')}`,
        meta: tr('分布分析 · 立即查看'),
        bg: 'linear-gradient(135deg, #ffd1dc 0%, #9bb7ff 100%)',
        icon: 'cube-24-filled'
      },
      {
        tab: 'trends',
        title: tr('每日请求与 Token 趋势'),
        desc: `${tr('近 ')}${d.days}${tr(' 天累计 ')}${d.totalReqs.toLocaleString()}${tr(' 次请求，追踪高峰时段与波动。')}`,
        meta: tr('趋势图表 · 立即查看'),
        bg: 'linear-gradient(135deg, #d8f5c7 0%, #64d2ff 100%)',
        icon: 'data-trending-24-filled'
      },
      {
        tab: 'details',
        title: tr('客户端与供应商明细'),
        desc: `${tr('主要来源：')}${topSource}${tr('，识别率 ')}${(d.identifiedRate * 100).toFixed(1)}%。`,
        meta: tr('明细表格 · 立即查看'),
        bg: 'linear-gradient(135deg, #ffe3b3 0%, #ff9f68 100%)',
        icon: 'table-24-filled'
      }
    ];

    return `
      <section class="m-ios27-stage">
        <h2 class="m-ios27-headline m-ios27-headline--left">${esc(tr('智能洞察'))}</h2>

        <div class="m-ios27-foryou-kicker">
          <span>
            <span data-fluent-icon="person-16-filled" data-fluent-size="14" aria-hidden="true"></span>
            ${esc(tr('BASED ON YOUR USAGE'))}
          </span>
        </div>
        <p class="m-ios27-foryou-quote">${esc(tip)}</p>

        <div class="m-ios27-article-list">
          ${articles.map(a => `
            <button type="button" class="m-ios27-article-row" data-jump-tab="${a.tab}">
              <div class="m-ios27-article-row__body">
                <strong>${esc(a.title)}</strong>
                <p>${esc(a.desc)}</p>
                <span>
                  <span data-fluent-icon="clock-16-regular" data-fluent-size="13" aria-hidden="true"></span>
                  ${esc(a.meta)}
                </span>
              </div>
              <div class="m-ios27-article-row__thumb" style="background:${a.bg};" aria-hidden="true">
                <span data-fluent-icon="${a.icon}" data-fluent-size="28"></span>
              </div>
            </button>
          `).join('')}
        </div>
      </section>
    `;
  }

  // View 6: Period Delta — Longevity Ring Hero (ref 07_longevity_health_age.jpg)
  function renderCompareView(mode, d, ctx, ns) {
    const pct = d.avgDailyReqs > 0 ? Math.round(((d.todayReqs - d.avgDailyReqs) / d.avgDailyReqs) * 100) : 0;
    const sign = pct > 0 ? '+' : '';
    const bigText = `${sign}${pct}%`;

    const r = 84;
    const circ = 2 * Math.PI * r;
    const sweep = 0.78;
    const trackLen = circ * sweep;
    const activeFrac = clamp(0.5 + pct / 200, 0.12, 0.96);
    const activeLen = trackLen * activeFrac;
    const dotAngle = -140 + 280 * activeFrac;
    const dotPos = polar(110, 110, r, dotAngle);
    const gradId = `mIosDelta_${ns}`;

    const ringSvg = `
      <svg viewBox="0 0 220 205" class="m-ios27-longevity-svg" aria-hidden="true">
        <defs>
          <linearGradient id="${gradId}" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#64d2ff"/>
            <stop offset="55%" stop-color="#0a84ff"/>
            <stop offset="100%" stop-color="#bf5af2"/>
          </linearGradient>
        </defs>
        <circle cx="110" cy="110" r="${r}" fill="none" stroke="currentColor" stroke-opacity="0.1" stroke-width="20" stroke-linecap="round"
          stroke-dasharray="${trackLen.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(129 110 110)"/>
        <circle cx="110" cy="110" r="${r}" fill="none" stroke="url(#${gradId})" stroke-opacity="0.45" stroke-width="20" stroke-linecap="round"
          stroke-dasharray="${activeLen.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(129 110 110)"/>
        <line x1="110" y1="20" x2="110" y2="32" stroke="currentColor" stroke-opacity="0.24" stroke-width="3" stroke-linecap="round"/>
        <circle cx="${dotPos.x.toFixed(1)}" cy="${dotPos.y.toFixed(1)}" r="7" fill="#0a84ff"/>
        <text x="110" y="114" text-anchor="middle" class="m-ios27-longevity-num">${esc(bigText)}</text>
        <text x="110" y="136" text-anchor="middle" class="m-ios27-longevity-sub">${esc(tr('VS 日均'))}</text>
      </svg>
    `;

    const headline = pct >= 0 ? tr('今日调用高于周期日均') : tr('今日调用低于周期日均');
    const subline = `${tr('今日请求 ')}${d.todayReqs.toLocaleString()}${tr(' 次，对比近 ')}${d.days}${tr(' 天日均 ')}${Math.round(d.avgDailyReqs).toLocaleString()}${tr(' 次。')}`;

    return `
      <section class="m-ios27-stage">
        <div class="m-ios27-hero-visual">${ringSvg}</div>
        <h2 class="m-ios27-headline m-ios27-headline--left">${esc(headline)}</h2>
        <p class="m-ios27-lead m-ios27-lead--left">${esc(subline)}</p>

        <div class="m-ios27-two-col">
          <button type="button" class="m-ios27-stat-link" data-detail="requests">
            <span class="m-ios27-stat-link__label">${esc(tr('今日请求'))}</span>
            <strong class="m-ios27-stat-link__val">${d.todayReqs.toLocaleString()} ${esc(tr('次'))}</strong>
          </button>
          <button type="button" class="m-ios27-stat-link" data-detail="requests">
            <span class="m-ios27-stat-link__label">${esc(tr('周期日均'))}</span>
            <strong class="m-ios27-stat-link__val">${Math.round(d.avgDailyReqs).toLocaleString()} ${esc(tr('次'))}</strong>
          </button>
        </div>
      </section>
    `;
  }

  function renderFooterActions(d) {
    return `
      <div class="m-ios27-footer-actions">
        <button type="button" class="m-health-all-link m-ios27-all-btn" data-detail="all">
          <span>${esc(tr('显示所有统计与明细'))}</span>
          <span class="m-health-card__chev" aria-hidden="true">›</span>
        </button>
      </div>
    `;
  }

  function bindEvents(host, mode, ctx, ns) {
    host.querySelectorAll('[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-view');
        if (!v || state[ns].view === v) return;
        state[ns].view = v;
        render(ns, host, ctx._mHealthData || ctx._lastMobileStatsInput, ctx);
      });
    });

    host.querySelectorAll('[data-detail]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-detail');
        if (key === 'all') {
          ctx?.openMobileStatsDetail?.('all', 'overview');
        } else {
          ctx?.openMobileStatsDetail?.(key);
        }
      });
    });

    host.querySelectorAll('[data-jump-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-jump-tab');
        if (typeof ctx?._jumpMobileStatsTab === 'function') {
          ctx._jumpMobileStatsTab(tab);
        } else {
          ctx?.openMobileStatsDetail?.('all', tab);
        }
      });
    });
  }

  function render(ns, host, rawMetrics, ctx) {
    if (!host || !rawMetrics) return;
    if (ctx) ctx._lastMobileStatsInput = rawMetrics;
    const mode = ns === 'admin' ? 'admin' : 'user';
    const d = normalizeMetrics(mode, rawMetrics, ctx);

    const validViews = mode === 'user'
      ? ['forYou', 'overview', 'tokens', 'readiness', 'latency', 'compare']
      : ['forYou', 'overview', 'tokens', 'readiness', 'models', 'compare'];
    if (!validViews.includes(state[ns].view)) {
      state[ns].view = 'overview';
    }
    const activeView = state[ns].view;

    let bodyHtml = '';
    if (activeView === 'overview') {
      bodyHtml = renderOverviewView(mode, d, ctx, ns);
    } else if (activeView === 'tokens') {
      bodyHtml = renderTokensView(mode, d, ctx);
    } else if (activeView === 'readiness') {
      bodyHtml = renderReadinessView(mode, d, ctx);
    } else if (activeView === 'latency' || activeView === 'models') {
      bodyHtml = renderHeroOrbView(mode, d, ctx, ns);
    } else if (activeView === 'forYou') {
      bodyHtml = renderForYouView(mode, d, ctx);
    } else {
      bodyHtml = renderCompareView(mode, d, ctx, ns);
    }

    const html = `
      <div class="m-ios27-shell">
        ${renderTopPills(mode, d, ctx, activeView)}
        ${bodyHtml}
        ${renderFooterActions(d)}
      </div>
    `;

    setSafeHtml(host, html);
    if (typeof global.hydrateFluentIcons === 'function') {
      global.hydrateFluentIcons(host);
    }
    bindEvents(host, mode, ctx, ns);
  }

  global.CrewRouterStatsMobile = {
    renderUser(host, metrics, appCtx) {
      render('user', host, metrics, appCtx);
    },
    renderAdmin(host, metrics, adminCtx) {
      render('admin', host, metrics, adminCtx);
    }
  };
})(window);
