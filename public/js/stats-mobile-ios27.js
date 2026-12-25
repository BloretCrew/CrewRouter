// public/js/stats-mobile-ios27.js — iOS 27 Health-inspired mobile statistics UI with user customization
(function (global) {
  'use strict';

  const STORAGE_PREFIX = 'crewrouter.stats.mobile.prefs.v1.';
  const DEFAULT_ORDER = {
    user: ['forYou', 'overview', 'tokens', 'readiness', 'latency', 'compare'],
    admin: ['forYou', 'overview', 'tokens', 'readiness', 'models', 'compare']
  };

  const state = {
    user: { view: null, initialized: false },
    admin: { view: null, initialized: false }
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

  function defaultPrefs(ns) {
    return {
      order: [...(DEFAULT_ORDER[ns] || DEFAULT_ORDER.user)],
      hidden: [],
      defaultView: 'overview',
      goalMode: 'auto',
      dailyReqGoal: 1000,
      dailyTokGoalK: 500,
      showComparisonCard: true
    };
  }

  function loadPrefs(ns) {
    const base = defaultPrefs(ns);
    try {
      const raw = global.localStorage?.getItem(STORAGE_PREFIX + ns);
      if (!raw) return base;
      const parsed = JSON.parse(raw);
      const validIds = DEFAULT_ORDER[ns] || DEFAULT_ORDER.user;
      const order = Array.isArray(parsed.order)
        ? parsed.order.filter(id => validIds.includes(id))
        : [];
      validIds.forEach(id => {
        if (!order.includes(id)) order.push(id);
      });
      const hidden = Array.isArray(parsed.hidden)
        ? parsed.hidden.filter(id => validIds.includes(id))
        : [];
      // Ensure at least 1 view stays visible
      if (hidden.length >= order.length) hidden.pop();
      return {
        order,
        hidden,
        defaultView: validIds.includes(parsed.defaultView) ? parsed.defaultView : 'overview',
        goalMode: parsed.goalMode === 'custom' ? 'custom' : 'auto',
        dailyReqGoal: Math.max(1, parseInt(parsed.dailyReqGoal || 1000, 10)),
        dailyTokGoalK: Math.max(1, parseInt(parsed.dailyTokGoalK || 500, 10)),
        showComparisonCard: parsed.showComparisonCard !== false
      };
    } catch (_) {
      return base;
    }
  }

  function savePrefs(ns, prefs) {
    try {
      global.localStorage?.setItem(STORAGE_PREFIX + ns, JSON.stringify(prefs));
    } catch (_) {
      // ignore storage quota / private mode errors
    }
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

  function miniRingsSvg(p1, p2, p3) {
    const ring = (r, pct, color) => {
      const c = 2 * Math.PI * r;
      const dash = (clamp(pct, 0.06, 1) * c).toFixed(2);
      return `
        <circle cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-opacity="0.22" stroke-width="2.6"/>
        <circle class="m-ios27-ring-arc" cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round"
          stroke-dasharray="${dash} ${c.toFixed(2)}" style="--m-ring-dash:${dash};--m-ring-circ:${c.toFixed(2)}" transform="rotate(-90 14 14)"/>`;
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
      <circle class="m-ios27-ring-arc" cx="14" cy="14" r="10" fill="none" stroke="#5ac8fa" stroke-width="3" stroke-linecap="round"
        stroke-dasharray="${dash} ${c.toFixed(2)}" style="--m-ring-dash:${dash};--m-ring-circ:${c.toFixed(2)}" transform="rotate(-90 14 14)"/>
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

    const todayReqs = mode === 'admin' ? Number(m.todayReqs || 0) : Number(m.todayData?.requests || 0);
    const yesterdayReqs = mode === 'admin' ? Number(m.yesterdayReqs || 0) : Number(m.yesterdayData?.requests || 0);
    const todayToks = mode === 'admin' ? Number(m.todayToks || 0) : Number(m.todayData?.tokens || 0);
    const yesterdayToks = mode === 'admin' ? Number(m.yesterdayToks || 0) : Number(m.yesterdayData?.tokens || 0);
    const todayCost = mode === 'admin' ? Number(m.todayCost || 0) : Number(m.todayData?.cost || 0);
    const yesterdayCost = mode === 'admin' ? Number(m.yesterdayCost || 0) : Number(m.yesterdayData?.cost || 0);

    const avgDailyReqs = totalReqs / days;
    const avgDailyToks = totalTokens / days;
    const avgDailyCost = totalCost / days;
    const cacheHitRate = totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0;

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
    const reqDeltaPct = avgDailyReqs > 0 ? ((todayReqs - avgDailyReqs) / avgDailyReqs) * 100 : 0;

    const statsRaw = mode === 'admin' ? ctx?.stats : ctx?._statsData;
    const byModel = Array.isArray(statsRaw?.byModel) ? statsRaw.byModel : [];
    const bySource = Array.isArray(statsRaw?.bySource) ? statsRaw.bySource : [];
    const byProvider = Array.isArray(statsRaw?.byProvider) ? statsRaw.byProvider : [];

    return {
      mode, daily, days, totalReqs, totalTokens, totalCost, totalPrompt, totalCompletion,
      totalCached, avgLatency, identifiedRate, activeSources, unknownReqs, activeModels,
      activeProviders, todayReqs, yesterdayReqs, todayToks, yesterdayToks, todayCost,
      yesterdayCost, avgDailyReqs, avgDailyToks, avgDailyCost, cacheHitRate, effScore,
      effLabel, reqDeltaPct, byModel, bySource, byProvider
    };
  }

  function getViewCatalog(mode, d, ctx, prefs) {
    const idPct = (d.identifiedRate * 100).toFixed(0);
    const reqGoal = prefs.goalMode === 'custom' ? prefs.dailyReqGoal : Math.max(d.avgDailyReqs * 1.25, 1);
    const tokGoal = prefs.goalMode === 'custom' ? prefs.dailyTokGoalK * 1000 : Math.max(d.avgDailyToks * 1.25, 1);
    const reqRatio = d.todayReqs > 0 ? d.todayReqs / reqGoal : 0.12;
    const tokRatio = d.todayToks > 0 ? d.todayToks / tokGoal : 0.12;
    const thirdRatio = mode === 'user' && d.totalPrompt > 0 ? d.cacheHitRate / 100 : d.identifiedRate;
    const deltaSign = d.reqDeltaPct >= 0 ? '+' : '';
    const deltaStr = d.avgDailyReqs > 0 ? `${deltaSign}${Math.round(d.reqDeltaPct)}%` : '0%';

    return {
      forYou: {
        id: 'forYou',
        title: tr('智能洞察'),
        desc: tr('个性化使用建议与分布快捷入口'),
        isIconOnly: true,
        icon: `<span class="m-ios27-pill__sparkle" aria-hidden="true"><span data-fluent-icon="sparkle-20-filled" data-fluent-size="18"></span></span>`
      },
      overview: {
        id: 'overview',
        title: tr('概览'),
        desc: tr('三环活跃度、今日对比与核心指标'),
        value: `${d.todayReqs.toLocaleString()} ${tr('次')}`,
        icon: miniRingsSvg(reqRatio, tokRatio, thirdRatio)
      },
      tokens: {
        id: 'tokens',
        title: 'Token',
        desc: tr('输入输出结构、缓存节省与阶段趋势'),
        value: fmtBig(ctx, d.totalTokens),
        icon: miniSegmentRingSvg(mode === 'user' && d.totalPrompt > 0 ? `${Math.round(d.cacheHitRate)}%` : `${idPct}%`)
      },
      readiness: {
        id: 'readiness',
        title: tr('效能'),
        desc: tr('综合效能评分与分项健康度'),
        value: d.effLabel,
        icon: miniArcGaugeSvg(d.effScore / 10, String(d.effScore))
      },
      latency: {
        id: 'latency',
        title: tr('延迟'),
        desc: tr('平均响应耗时与每日区间波动'),
        value: `${Math.round(d.avgLatency)} ms`,
        icon: `<span class="m-ios27-pill__heart" aria-hidden="true"><span data-fluent-icon="heart-pulse-20-filled" data-fluent-size="18"></span></span>`
      },
      models: {
        id: 'models',
        title: tr('模型'),
        desc: tr('活跃模型与上游供应商概览'),
        value: `${d.activeModels} ${tr('个')}`,
        icon: `<span class="m-ios27-pill__heart m-ios27-pill__heart--purple" aria-hidden="true"><span data-fluent-icon="cube-20-filled" data-fluent-size="18"></span></span>`
      },
      compare: {
        id: 'compare',
        title: tr('日均对比'),
        desc: tr('今日请求与周期日均基准对比'),
        value: deltaStr,
        icon: miniDeltaRingSvg(clamp(0.5 + d.reqDeltaPct / 200, 0.12, 0.95))
      }
    };
  }

  function renderTopPills(mode, d, ctx, prefs, activeView) {
    const catalog = getViewCatalog(mode, d, ctx, prefs);
    const visibleIds = prefs.order.filter(id => catalog[id] && !prefs.hidden.includes(id));

    return `
      <div class="m-ios27-topbar">
        <div class="m-ios27-pills" role="tablist" aria-label="${esc(tr('统计视图'))}">
          ${visibleIds.map(id => {
            const p = catalog[id];
            if (p.isIconOnly) {
              return `
                <button type="button" class="m-ios27-pill m-ios27-pill--icon ${activeView === p.id ? 'is-active' : ''}"
                  data-view="${p.id}" role="tab" aria-selected="${activeView === p.id}" aria-label="${esc(p.title)}">
                  ${p.icon}
                </button>`;
            }
            return `
              <button type="button" class="m-ios27-pill ${activeView === p.id ? 'is-active' : ''}"
                data-view="${p.id}" role="tab" aria-selected="${activeView === p.id}">
                <span class="m-ios27-pill__glyph">${p.icon}</span>
                <span class="m-ios27-pill__text">
                  <span class="m-ios27-pill__label">${esc(p.title)}</span>
                  <span class="m-ios27-pill__val">${esc(p.value)}</span>
                </span>
              </button>`;
          }).join('')}
          <button type="button" class="m-ios27-pill m-ios27-pill--edit" data-open-customize="1" aria-label="${esc(tr('自定义统计视图'))}">
            <span class="m-ios27-pill__edit-ico" aria-hidden="true">
              <span data-fluent-icon="options-20-regular" data-fluent-size="18"></span>
            </span>
            <span class="m-ios27-pill__val">${esc(tr('自定义'))}</span>
          </button>
        </div>
      </div>
    `;
  }

  function renderOverviewView(mode, d, ctx, prefs) {
    const reqTarget = prefs.goalMode === 'custom' ? prefs.dailyReqGoal : Math.max(d.avgDailyReqs * 1.25, 1);
    const tokTarget = prefs.goalMode === 'custom' ? prefs.dailyTokGoalK * 1000 : Math.max(d.avgDailyToks * 1.25, 1);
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
            <circle class="m-ios27-ring-arc" cx="110" cy="110" r="${s.r}" fill="none" stroke="${s.color}" stroke-width="18" stroke-linecap="round"
              stroke-dasharray="${dash} ${c.toFixed(2)}" style="--m-ring-dash:${dash};--m-ring-circ:${c.toFixed(2)}" transform="rotate(-90 110 110)"/>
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
    } else if (prefs.goalMode === 'custom' && d.todayReqs >= prefs.dailyReqGoal) {
      headline = tr('已达成今日请求目标');
      subline = `${tr('今日已完成 ')}${d.todayReqs.toLocaleString()} / ${prefs.dailyReqGoal.toLocaleString()}${tr(' 次自定义目标。')}`;
    } else if (d.todayReqs > d.yesterdayReqs && d.yesterdayReqs > 0) {
      const upPct = Math.round(((d.todayReqs - d.yesterdayReqs) / d.yesterdayReqs) * 100);
      headline = tr('今日活跃度领先昨日');
      subline = `${tr('今日请求量较昨日同期提升 ')}${upPct}%${tr('，整体吞吐处于高活跃区间。')}`;
    } else if (d.todayReqs < d.yesterdayReqs) {
      headline = tr('今日负载相对平稳');
      subline = `${tr('今日请求数低于昨日（')}${d.yesterdayReqs.toLocaleString()}${tr(' 次），系统余量充足。')}`;
    }

    const slice = d.daily.slice(-12);
    const maxR = Math.max(...slice.map(x => Number(x.requests || 0)), 1);
    const maxT = Math.max(...slice.map(x => Number(x.tokens || 0)), 1);
    const barRow = (arr, maxV, color, yBase) => arr.map((item, idx) => {
      const v = Number(item || 0);
      const h = v > 0 ? Math.max(3, Math.round((v / maxV) * 16)) : 2;
      const x = 4 + idx * 11;
      return `<rect x="${x}" y="${yBase - h}" width="4.5" height="${h}" rx="2" fill="${color}" opacity="${v > 0 ? 0.9 : 0.25}"/>`;
    }).join('');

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
    const reqGoalLabel = prefs.goalMode === 'custom' ? prefs.dailyReqGoal.toLocaleString() : Math.round(d.avgDailyReqs).toLocaleString();
    const tokGoalLabel = prefs.goalMode === 'custom' ? ` / ${fmtBig(ctx, prefs.dailyTokGoalK * 1000)}` : '';

    const compareCardHtml = prefs.showComparisonCard ? `
      <div class="m-ios27-card m-ios27-compare-mini">
        <div class="m-ios27-compare-mini__head">
          <span>${esc(tr('今日 vs 昨日'))}</span>
          <button type="button" class="m-ios27-inline-link" data-detail="requests">${esc(tr('详情 ›'))}</button>
        </div>
        <div class="m-ios27-compare-mini__grid">
          <div>
            <span>${esc(tr('今日请求'))}</span>
            <strong>${d.todayReqs.toLocaleString()}</strong>
            <small>${esc(tr('昨日'))} ${d.yesterdayReqs.toLocaleString()}</small>
          </div>
          <div>
            <span>${esc(tr('今日 Token'))}</span>
            <strong>${esc(fmtBig(ctx, d.todayToks))}</strong>
            <small>${esc(tr('昨日'))} ${esc(fmtBig(ctx, d.yesterdayToks))}</small>
          </div>
        </div>
      </div>
    ` : '';

    return `
      <section class="m-ios27-stage">
        <div class="m-ios27-hero-visual">${ringsSvg}</div>
        <h2 class="m-ios27-headline">${esc(headline)}</h2>
        <p class="m-ios27-lead">${esc(subline)}</p>

        <div class="m-ios27-split-metrics">
          <div class="m-ios27-split-metrics__chart">${miniTimelineSvg}</div>
          <div class="m-ios27-split-metrics__nums">
            <div class="m-ios27-color-stat" style="color:#ff2d55;">${d.todayReqs.toLocaleString()} / ${esc(reqGoalLabel)} ${esc(tr('次'))}</div>
            <div class="m-ios27-color-stat" style="color:#5ac700;">${esc(fmtBig(ctx, d.todayToks))}${esc(tokGoalLabel)} TOKEN</div>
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

        ${compareCardHtml}
      </section>
    `;
  }

  function renderTokensView(mode, d, ctx) {
    const prompt = d.totalPrompt;
    const comp = d.totalCompletion;
    const cached = d.totalCached;
    const total = Math.max(d.totalTokens, prompt + comp, 1);

    const hasBreakdown = mode === 'user' && (prompt > 0 || comp > 0);
    const pPct = hasBreakdown ? clamp(prompt / (prompt + comp), 0.15, 0.85) : 0.62;
    const cPct = hasBreakdown ? clamp(comp / (prompt + comp), 0.12, 0.8) : 0.38;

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

    const tokTitle = mode === 'user' && d.cacheHitRate >= 30 ? tr('缓存命中表现出色') : tr('Token 消耗结构');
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

  function renderReadinessView(mode, d) {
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

  function renderForYouView(mode, d) {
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

  function renderCompareView(mode, d, ctx, ns) {
    const pct = d.avgDailyReqs > 0 ? Math.round(((d.todayReqs - d.avgDailyReqs) / d.avgDailyReqs) * 100) : 0;
    const sign = pct > 0 ? '+' : '';
    const bigText = `${sign}${pct}%`;

    const r = 84;
    const circ = 2 * Math.PI * r;
    const trackLen = circ * 0.78;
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

  function renderFooterActions(mode) {
    const adminLinks = mode === 'admin' ? `
        <button type="button" class="m-health-all-link m-ios27-all-btn" data-jump-tab="billing">
          <span>${esc(tr('计费数据'))}</span>
          <span class="m-health-card__chev" aria-hidden="true">›</span>
        </button>
        <button type="button" class="m-health-all-link m-ios27-all-btn" data-jump-tab="database">
          <span>${esc(tr('数据库'))}</span>
          <span class="m-health-card__chev" aria-hidden="true">›</span>
        </button>
    ` : '';
    return `
      <div class="m-ios27-footer-actions">
        <button type="button" class="m-health-all-link m-ios27-all-btn" data-detail="all">
          <span>${esc(tr('显示所有统计与明细'))}</span>
          <span class="m-health-card__chev" aria-hidden="true">›</span>
        </button>
        ${adminLinks}
      </div>
    `;
  }

  function openCustomizeSheet(ns, host, rawMetrics, ctx) {
    const existing = document.getElementById('mIos27CustomizeOverlay');
    if (existing) existing.remove();

    const mode = ns === 'admin' ? 'admin' : 'user';
    const d = normalizeMetrics(mode, rawMetrics, ctx);
    const catalog = getViewCatalog(mode, d, ctx, loadPrefs(ns));
    let draft = loadPrefs(ns);

    const overlay = document.createElement('div');
    overlay.id = 'mIos27CustomizeOverlay';
    overlay.className = 'm-ios27-sheet-backdrop';

    const closeSheet = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKeyDown);
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') closeSheet();
    };
    document.addEventListener('keydown', onKeyDown);

    const renderSheetBody = () => {
      const visibleCount = draft.order.filter(id => !draft.hidden.includes(id)).length;
      const rowsHtml = draft.order.map((id, idx) => {
        const item = catalog[id];
        if (!item) return '';
        const isVisible = !draft.hidden.includes(id);
        const isDefault = draft.defaultView === id;
        return `
          <div class="m-ios27-pref-row" data-pref-id="${id}">
            <div class="m-ios27-pref-row__info">
              <div class="m-ios27-pref-row__title-line">
                <strong>${esc(item.title)}</strong>
                ${isDefault ? `<span class="m-ios27-badge">${esc(tr('默认'))}</span>` : ''}
              </div>
              <span>${esc(item.desc)}</span>
            </div>
            <div class="m-ios27-pref-row__ctrl">
              ${isVisible && !isDefault ? `<button type="button" class="m-ios27-mini-btn" data-set-default="${id}" title="${esc(tr('设为默认首屏'))}">${esc(tr('设默认'))}</button>` : ''}
              <button type="button" class="m-ios27-icon-btn" data-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="${esc(tr('上移'))}">↑</button>
              <button type="button" class="m-ios27-icon-btn" data-move="down" data-idx="${idx}" ${idx === draft.order.length - 1 ? 'disabled' : ''} aria-label="${esc(tr('下移'))}">↓</button>
              <label class="m-ios27-switch">
                <input type="checkbox" data-toggle-view="${id}" ${isVisible ? 'checked' : ''} ${isVisible && visibleCount <= 1 ? 'disabled' : ''}>
                <span></span>
              </label>
            </div>
          </div>
        `;
      }).join('');

      setSafeHtml(overlay, `
        <div class="m-ios27-sheet" role="dialog" aria-modal="true" aria-label="${esc(tr('自定义统计视图'))}">
          <div class="m-ios27-sheet__grabber" aria-hidden="true"></div>
          <div class="m-ios27-sheet__header">
            <button type="button" class="m-ios27-sheet__btn" data-reset-prefs="1">${esc(tr('恢复默认'))}</button>
            <h3>${esc(tr('自定义统计'))}</h3>
            <button type="button" class="m-ios27-sheet__btn m-ios27-sheet__btn--primary" data-save-prefs="1">${esc(tr('完成'))}</button>
          </div>

          <div class="m-ios27-sheet__body">
            <div class="m-ios27-sheet__section">
              <h4>${esc(tr('视图显示与排序'))}</h4>
              <div class="m-ios27-sheet__group">${rowsHtml}</div>
            </div>

            <div class="m-ios27-sheet__section">
              <h4>${esc(tr('概览三环每日目标'))}</h4>
              <div class="m-ios27-sheet__group m-ios27-sheet__group--pad">
                <div class="m-ios27-seg">
                  <button type="button" class="${draft.goalMode === 'auto' ? 'is-active' : ''}" data-goal-mode="auto">${esc(tr('自动（基于日均）'))}</button>
                  <button type="button" class="${draft.goalMode === 'custom' ? 'is-active' : ''}" data-goal-mode="custom">${esc(tr('自定义目标'))}</button>
                </div>
                ${draft.goalMode === 'custom' ? `
                  <div class="m-ios27-goal-inputs">
                    <label>
                      <span>${esc(tr('每日请求目标（次）'))}</span>
                      <input type="number" min="1" step="50" id="mIosGoalReqInput" value="${draft.dailyReqGoal}">
                    </label>
                    <label>
                      <span>${esc(tr('每日 Token 目标（K）'))}</span>
                      <input type="number" min="1" step="50" id="mIosGoalTokInput" value="${draft.dailyTokGoalK}">
                    </label>
                  </div>
                ` : ''}
              </div>
            </div>

            <div class="m-ios27-sheet__section">
              <h4>${esc(tr('附加卡片'))}</h4>
              <div class="m-ios27-sheet__group">
                <div class="m-ios27-pref-row">
                  <div class="m-ios27-pref-row__info">
                    <strong>${esc(tr('今日 vs 昨日对比卡'))}</strong>
                    <span>${esc(tr('在概览视图底部显示今日与昨日快速对比'))}</span>
                  </div>
                  <label class="m-ios27-switch">
                    <input type="checkbox" id="mIosShowCompareToggle" ${draft.showComparisonCard ? 'checked' : ''}>
                    <span></span>
                  </label>
                </div>
              </div>
            </div>
          </div>
        </div>
      `);

      overlay.querySelectorAll('[data-move]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-idx'));
          const dir = btn.getAttribute('data-move');
          const target = dir === 'up' ? idx - 1 : idx + 1;
          if (target < 0 || target >= draft.order.length) return;
          const next = [...draft.order];
          [next[idx], next[target]] = [next[target], next[idx]];
          draft.order = next;
          renderSheetBody();
        });
      });

      overlay.querySelectorAll('[data-toggle-view]').forEach(cb => {
        cb.addEventListener('change', () => {
          const id = cb.getAttribute('data-toggle-view');
          if (cb.checked) {
            draft.hidden = draft.hidden.filter(x => x !== id);
          } else {
            const visible = draft.order.filter(x => !draft.hidden.includes(x));
            if (visible.length <= 1) {
              cb.checked = true;
              return;
            }
            if (!draft.hidden.includes(id)) draft.hidden.push(id);
            if (draft.defaultView === id) {
              draft.defaultView = draft.order.find(x => !draft.hidden.includes(x)) || 'overview';
            }
          }
          renderSheetBody();
        });
      });

      overlay.querySelectorAll('[data-set-default]').forEach(btn => {
        btn.addEventListener('click', () => {
          draft.defaultView = btn.getAttribute('data-set-default');
          renderSheetBody();
        });
      });

      overlay.querySelectorAll('[data-goal-mode]').forEach(btn => {
        btn.addEventListener('click', () => {
          draft.goalMode = btn.getAttribute('data-goal-mode') === 'custom' ? 'custom' : 'auto';
          renderSheetBody();
        });
      });

      const reqIn = overlay.querySelector('#mIosGoalReqInput');
      const tokIn = overlay.querySelector('#mIosGoalTokInput');
      const cmpCb = overlay.querySelector('#mIosShowCompareToggle');
      if (reqIn) reqIn.addEventListener('input', () => { draft.dailyReqGoal = Math.max(1, parseInt(reqIn.value || 1000, 10)); });
      if (tokIn) tokIn.addEventListener('input', () => { draft.dailyTokGoalK = Math.max(1, parseInt(tokIn.value || 500, 10)); });
      if (cmpCb) cmpCb.addEventListener('change', () => { draft.showComparisonCard = cmpCb.checked; });

      overlay.querySelector('[data-reset-prefs]')?.addEventListener('click', () => {
        draft = defaultPrefs(ns);
        renderSheetBody();
      });

      overlay.querySelector('[data-save-prefs]')?.addEventListener('click', () => {
        savePrefs(ns, draft);
        if (draft.hidden.includes(state[ns].view)) {
          state[ns].view = draft.defaultView;
        }
        closeSheet();
        render(ns, host, rawMetrics, ctx);
      });
    };

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeSheet();
    });

    document.body.appendChild(overlay);
    renderSheetBody();
  }

  function bindEvents(host, mode, rawMetrics, ctx, ns) {
    host.querySelectorAll('[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-view');
        if (!v || state[ns].view === v) return;
        state[ns].view = v;
        render(ns, host, rawMetrics, ctx);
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

    host.querySelector('[data-open-customize]')?.addEventListener('click', () => {
      openCustomizeSheet(ns, host, rawMetrics, ctx);
    });
  }

  function prefersReducedMotion() {
    return typeof global.matchMedia === 'function' && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  const numberFormatCache = new Map();
  function animateNumberText(el) {
    if (!el || el.dataset.crCounting === '1') return;
    const finalText = el.textContent || '';
    const pattern = /-?\d[\d,]*(?:\.\d+)?/g;
    const tokens = [];
    let match;
    while ((match = pattern.exec(finalText))) {
      const raw = match[0];
      const target = parseFloat(raw.replace(/,/g, ''));
      if (!Number.isFinite(target) || target === 0) continue;
      tokens.push({
        start: match.index,
        end: match.index + raw.length,
        target,
        decimals: raw.includes('.') ? raw.split('.')[1].length : 0,
        grouped: raw.includes(',')
      });
    }
    if (!tokens.length) return;
    el.dataset.crCounting = '1';
    const duration = 680;
    const startAt = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    const format = (value, token) => {
      const fixed = value.toFixed(token.decimals);
      if (!token.grouped) return fixed;
      let nf = numberFormatCache.get(token.decimals);
      if (!nf) {
        nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: token.decimals, maximumFractionDigits: token.decimals });
        numberFormatCache.set(token.decimals, nf);
      }
      return nf.format(Number(fixed));
    };
    const tick = (now) => {
      if (!el.isConnected) return;
      const progress = Math.min(1, (now - startAt) / duration);
      if (progress >= 1) {
        el.textContent = finalText;
        el.dataset.crCounting = '';
        return;
      }
      const eased = ease(progress);
      let cursor = 0;
      let nextText = '';
      tokens.forEach((token) => {
        nextText += finalText.slice(cursor, token.start);
        nextText += format(token.target * eased, token);
        cursor = token.end;
      });
      nextText += finalText.slice(cursor);
      el.textContent = nextText;
      global.requestAnimationFrame ? global.requestAnimationFrame(tick) : global.setTimeout(() => tick(performance.now()), 16);
    };
    global.requestAnimationFrame ? global.requestAnimationFrame(tick) : global.setTimeout(() => tick(performance.now()), 16);
  }

  function animateMobileNumbers(host) {
    if (!host || prefersReducedMotion()) return;
    host.querySelectorAll([
      '.m-ios27-pill__val',
      '.m-ios27-pill__svg-num',
      '.m-ios27-stat-link__val',
      '.m-ios27-card__status',
      '.m-ios27-longevity-num',
      '.m-ios27-arc-hero__num',
      '.m-ios27-color-stat strong',
      '.m-ios27-compare-mini__grid strong',
      '.m-ios27-donut__val'
    ].join(',')).forEach(animateNumberText);
  }

  function applyTopDownReveal(root, selector, options = {}) {
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll(selector));
    if (!nodes.length) return;
    const step = options.step == null ? 45 : options.step;
    const max = options.max == null ? 800 : options.max;
    const prop = options.prop || '--m-delay';
    if (options.domOrder) {
      nodes.forEach((el, order) => {
        el.style.setProperty(prop, `${Math.min(max, order * step)}ms`);
      });
      return;
    }
    const metrics = nodes.map((el, index) => {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { top: 0, left: 0 };
      return { el, index, top: rect.top, left: rect.left };
    });
    metrics.sort((a, b) => {
      if (Math.abs(a.top - b.top) > 2) return a.top - b.top;
      if (Math.abs(a.left - b.left) > 2) return a.left - b.left;
      return a.index - b.index;
    });
    metrics.forEach((item, order) => {
      item.el.style.setProperty(prop, `${Math.min(max, order * step)}ms`);
    });
  }

  function render(ns, host, rawMetrics, ctx) {
    if (!host || !rawMetrics) return;
    if (ctx) ctx._lastMobileStatsInput = rawMetrics;
    const mode = ns === 'admin' ? 'admin' : 'user';
    const prefs = loadPrefs(ns);
    const d = normalizeMetrics(mode, rawMetrics, ctx);

    const visibleIds = prefs.order.filter(id => !prefs.hidden.includes(id));
    if (!state[ns].initialized) {
      state[ns].view = visibleIds.includes(prefs.defaultView) ? prefs.defaultView : (visibleIds[0] || 'overview');
      state[ns].initialized = true;
    }
    if (!visibleIds.includes(state[ns].view)) {
      state[ns].view = visibleIds[0] || 'overview';
    }
    const activeView = state[ns].view;

    let bodyHtml = '';
    if (activeView === 'overview') {
      bodyHtml = renderOverviewView(mode, d, ctx, prefs);
    } else if (activeView === 'tokens') {
      bodyHtml = renderTokensView(mode, d, ctx);
    } else if (activeView === 'readiness') {
      bodyHtml = renderReadinessView(mode, d);
    } else if (activeView === 'latency' || activeView === 'models') {
      bodyHtml = renderHeroOrbView(mode, d, ctx, ns);
    } else if (activeView === 'forYou') {
      bodyHtml = renderForYouView(mode, d);
    } else {
      bodyHtml = renderCompareView(mode, d, ctx, ns);
    }

    const viewKey = `${mode}:${activeView}`;
    const shouldAnimate = host.dataset.crStatsView !== viewKey || host.dataset.crStatsRendered !== '1';
    host.dataset.crStatsView = viewKey;
    host.dataset.crStatsRendered = '1';

    setSafeHtml(host, `
      <div class="m-ios27-shell">
        ${renderTopPills(mode, d, ctx, prefs, activeView)}
        ${bodyHtml}
        ${renderFooterActions(mode)}
      </div>
    `);

    if (!prefersReducedMotion()) {
      applyTopDownReveal(
        host,
        '.m-ios27-shell > *, .m-ios27-pill, .m-ios27-card, .m-health-card, .m-ios27-stat-link, .m-ios27-article-row, .m-ios27-factor-row',
        { step: 48, max: 820, domOrder: true }
      );
    }

    if (shouldAnimate) {
      const replayAnimate = host.classList.contains('m-ios27-animate');
      if (replayAnimate) host.classList.remove('m-ios27-animate');
      if (!prefersReducedMotion()) {
        if (replayAnimate) void host.offsetWidth;
        host.classList.add('m-ios27-animate');
        if (host._crMobileAnimTimer) global.clearTimeout(host._crMobileAnimTimer);
        host._crMobileAnimTimer = global.setTimeout(() => host.classList.remove('m-ios27-animate'), 1600);
        if (global.requestAnimationFrame) global.requestAnimationFrame(() => animateMobileNumbers(host));
        else global.setTimeout(() => animateMobileNumbers(host), 16);
      }
    }

    if (typeof global.hydrateFluentIcons === 'function') {
      global.hydrateFluentIcons(host);
    }
    bindEvents(host, mode, rawMetrics, ctx, ns);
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
