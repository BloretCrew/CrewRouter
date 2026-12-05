// public/js/app/stats-03-chart-engine.js — extracted console statistics methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _formatBigNumber(num) {
      if (!num && num !== 0) return '-';
      const compact = (value, unit, digits) => {
        const text = Number((value / unit).toFixed(digits)).toString();
        return `${text}${unit === 1000000000 ? 'B' : unit === 1000000 ? 'M' : 'K'}`;
      };
      if (num >= 1000000000) return compact(num, 1000000000, 2);
      if (num >= 1000000) return compact(num, 1000000, 2);
      if (num >= 1000) return compact(num, 1000, 1);
      return Number(num).toLocaleString();
    },

    async _fetchStats(params) {
      const seq = (this._statsLoadSeq = (this._statsLoadSeq || 0) + 1);
      const details = document.getElementById('detailedStats');
      if (details) {
        details.setAttribute('aria-busy', 'true');
        setHTML(details, pageLoadingHtml(t('正在加载统计数据...'), { compact: true }));
      }
      try {
        const res = await fetch(`/api/user/stats?${params}`);
        if (!res.ok) throw new Error(t('加载失败'));
        const data = await res.json();
        if (seq !== this._statsLoadSeq) return; // 丢弃过期响应
        this._statsData = data;
        this._renderStatsOverview();
        this._renderOverviewInsights();
        this._renderDailyCharts();
        this._renderHourlyChart();
        this._renderModelCharts();
        this._renderApiKeyChart();
        this._renderSourceCharts();
        this._renderDailyTable();
        this._renderModelTable();
        this._renderApiKeyTable();
        this._renderSourceTable();
        this._renderSourceModelTable();
      } catch (error) {
        if (seq !== this._statsLoadSeq) return;
        console.error(t('加载统计数据失败:'), error);
        if (details) setHTML(details, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载统计数据失败'))}</p>`);
      } finally {
        if (seq === this._statsLoadSeq) details?.removeAttribute('aria-busy');
      }
    },

    _renderStatsOverview() {
      const d = this._statsData;
      if (!d) return;
      const s = d.summary || {};
      const totalReqs = parseInt(s.total_requests || 0);
      const totalTokens = parseInt(s.total_tokens || 0);
      const totalPrompt = parseInt(s.total_prompt_tokens || 0);
      const totalCompletion = parseInt(s.total_completion_tokens || 0);
      const totalCached = parseInt(s.total_cached_tokens || 0);
      const totalCost = parseFloat(s.total_cost || 0);
      const avgLatency = parseFloat(s.avg_latency || 0);
      const daily = Array.isArray(d.daily) ? d.daily : [];
      const days = daily.length || 1;

      document.getElementById('statsTotalRequests').textContent = totalReqs.toLocaleString();
      document.getElementById('statsTotalTokens').textContent = this._formatBigNumber(totalTokens);
      document.getElementById('statsTotalCost').textContent = totalCost.toFixed(4) + t(' 积分');
      document.getElementById('statsAvgLatency').textContent = Math.round(avgLatency) + 'ms';
      document.getElementById('statsAvgDailyRequests').textContent = t('日均 ') + Math.round(totalReqs / days).toLocaleString();
      document.getElementById('statsAvgDailyCost').textContent = t('日均 ') + (totalCost / days).toFixed(4) + t(' 积分');

      document.getElementById('statsTokenBreakdown').textContent = `${t('输入')}${this._formatBigNumber(totalPrompt)}${t('/ 输出')}${this._formatBigNumber(totalCompletion)}`;
      document.getElementById('statsAvgTokensPerReq').textContent = t('平均 ') + (totalReqs > 0 ? this._formatBigNumber(Math.round(totalTokens / totalReqs)) : 0) + t(' Token/请求');

      const identifiedRate = parseFloat(s.identified_rate != null ? s.identified_rate : (d.sourceSummary?.identified_rate || 0));
      const activeSources = parseInt(s.active_sources != null ? s.active_sources : (d.sourceSummary?.active_sources || 0), 10);
      const unknownReqs = parseInt(s.unknown_requests != null ? s.unknown_requests : (d.sourceSummary?.unknown_requests || 0), 10);
      const rateEl = document.getElementById('statsIdentifiedRate');
      const activeEl = document.getElementById('statsActiveSources');
      if (rateEl) rateEl.textContent = (identifiedRate * 100).toFixed(1) + '%';
      if (activeEl) {
        activeEl.textContent = `${t('活跃')}${activeSources}${t('种 · 未知')}${unknownReqs.toLocaleString()}${t('次')}`;
      }

      // 缓存命中率进度条
      const cacheSection = document.getElementById('cacheHitSection');
      if (totalCached > 0 || totalPrompt > 0) {
        const cacheHitRate = totalPrompt > 0 ? (totalCached / totalPrompt * 100) : 0;
        const savedTokens = totalCached; // 缓存命中的 token 本应按原价计费，命中后节省了 90%
        document.getElementById('cacheHitPercent').textContent = cacheHitRate.toFixed(1) + '%';
        document.getElementById('cacheHitBar').style.width = Math.min(cacheHitRate, 100) + '%';
        document.getElementById('cacheHitTokens').textContent = this._formatBigNumber(totalCached);
        document.getElementById('cacheTotalPrompt').textContent = this._formatBigNumber(totalPrompt);
        document.getElementById('cacheSavedTokens').textContent = this._formatBigNumber(savedTokens);
        cacheSection.style.display = 'block';
      } else {
        cacheSection.style.display = 'none';
      }

      // 与后端一致：按 Asia/Shanghai 日历日匹配「今日/昨日」
      const shParts = (date) => {
        const fmt = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
        });
        return fmt.format(date); // YYYY-MM-DD
      };
      const today = shParts(new Date());
      const yesterday = shParts(new Date(Date.now() - 86400000));
      const todayData = daily.find(r => r.date === today);
      const yesterdayData = daily.find(r => r.date === yesterday);

      document.getElementById('todayRequests').textContent = todayData ? parseInt(todayData.requests).toLocaleString() : '0';
      document.getElementById('todayTokens').textContent = todayData ? this._formatBigNumber(parseInt(todayData.tokens)) : '0';
      document.getElementById('todayCost').textContent = todayData ? parseFloat(todayData.cost).toFixed(4) + t(' 积分') : t('0 积分');
      document.getElementById('yesterdayRequests').textContent = yesterdayData ? parseInt(yesterdayData.requests).toLocaleString() : '0';
      document.getElementById('yesterdayTokens').textContent = yesterdayData ? this._formatBigNumber(parseInt(yesterdayData.tokens)) : '0';
      document.getElementById('yesterdayCost').textContent = yesterdayData ? parseFloat(yesterdayData.cost).toFixed(4) + t(' 积分') : t('0 积分');

      // 计算趋势
      this._renderTrend('todayRequestsTrend', todayData ? parseInt(todayData.requests) : 0, yesterdayData ? parseInt(yesterdayData.requests) : 0);
      this._renderTrend('todayTokensTrend', todayData ? parseInt(todayData.tokens) : 0, yesterdayData ? parseInt(yesterdayData.tokens) : 0);
      this._renderTrend('todayCostTrend', todayData ? parseFloat(todayData.cost) : 0, yesterdayData ? parseFloat(yesterdayData.cost) : 0);

      // 渲染移动端 Apple Health 风格摘要与提要卡片
      this._renderMobileHealthStats({
        totalReqs, totalTokens, totalPrompt, totalCompletion, totalCached,
        totalCost, avgLatency, identifiedRate, activeSources, unknownReqs,
        days, daily, todayData, yesterdayData
      });
    },

    _jumpMobileStatsTab(tabName) {
      if (typeof this.switchStatsTab === 'function') this.switchStatsTab(tabName);
      const tabBar = document.querySelector('#statsPage .stats-tab-bar');
      tabBar?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },

    _healthSparkSvg(values, toneColor) {
      const pts = (Array.isArray(values) ? values : []).slice(-10).map(v => Math.max(0, Number(v) || 0));
      const len = pts.length;
      if (!len) {
        return `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><line x1="6" y1="16" x2="82" y2="16" stroke="${toneColor}" stroke-width="2.5" stroke-linecap="round" opacity="0.45"/></svg>`;
      }
      const max = Math.max(...pts, 1);
      const barW = 5;
      const gap = 3.5;
      const totalW = len * barW + (len - 1) * gap;
      const startX = Math.max(2, 88 - totalW);
      const bars = pts.map((v, idx) => {
        const h = Math.max(5, Math.round((v / max) * 26));
        const x = (startX + idx * (barW + gap)).toFixed(1);
        const y = (30 - h).toFixed(1);
        const isLast = idx === len - 1;
        return `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="2.5" fill="${isLast ? toneColor : 'currentColor'}" opacity="${isLast ? '1' : '0.24'}"/>`;
      }).join('');
      return `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true">${bars}</svg>`;
    },

    _renderMobileHealthStats(m) {
      const host = document.getElementById('mStatsHealth');
      if (!host) return;
      const rangeSelect = document.getElementById('statsTimeRange');
      const selectedOpt = rangeSelect?.querySelector(`blora-option[value="${rangeSelect.value}"]`) || rangeSelect?.querySelector('blora-option[selected]');
      const rangeLabel = selectedOpt?.textContent?.trim() || t('最近 30 天');

      const reqSeries = m.daily.map(d => parseInt(d.requests || 0));
      const tokSeries = m.daily.map(d => parseInt(d.tokens || 0));
      const costSeries = m.daily.map(d => parseFloat(d.cost || 0));
      const avgDailyReqs = Math.round(m.totalReqs / m.days).toLocaleString();
      const avgDailyCost = (m.totalCost / m.days).toFixed(4);
      const avgTokPerReq = m.totalReqs > 0 ? this._formatBigNumber(Math.round(m.totalTokens / m.totalReqs)) : '0';
      const cacheHitRate = m.totalPrompt > 0 ? (m.totalCached / m.totalPrompt * 100) : 0;

      const pinnedCards = [
        {
          tone: 'blue',
          color: '#0a84ff',
          icon: 'pulse-20-regular',
          title: t('总请求数'),
          sub: `${t('日均 ')}${avgDailyReqs}`,
          value: m.totalReqs.toLocaleString(),
          unit: t('次'),
          spark: this._healthSparkSvg(reqSeries, '#0a84ff'),
          tab: 'daily'
        },
        {
          tone: 'teal',
          color: '#32ade6',
          icon: 'data-histogram-20-regular',
          title: t('总 Token 消耗'),
          sub: `${t('输入')} ${this._formatBigNumber(m.totalPrompt)} · ${t('输出')} ${this._formatBigNumber(m.totalCompletion)}`,
          value: this._formatBigNumber(m.totalTokens),
          unit: 'Token',
          spark: this._healthSparkSvg(tokSeries, '#32ade6'),
          tab: 'daily'
        },
        {
          tone: 'orange',
          color: '#ff9500',
          icon: 'flame-20-regular',
          title: t('总积分消耗'),
          sub: `${t('日均 ')}${avgDailyCost} ${t('积分')}`,
          value: m.totalCost.toFixed(4),
          unit: t('积分'),
          spark: this._healthSparkSvg(costSeries, '#ff9500'),
          tab: 'daily'
        },
        {
          tone: 'pink',
          color: '#ff375f',
          icon: 'heart-pulse-20-regular',
          title: t('平均延迟'),
          sub: `${t('平均 ')}${avgTokPerReq} Token/${t('请求')}`,
          value: String(Math.round(m.avgLatency)),
          unit: 'ms',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><line x1="8" y1="16" x2="72" y2="16" stroke="#ff375f" stroke-width="2.5" stroke-linecap="round" opacity="0.35"/><circle cx="76" cy="16" r="4" fill="#ff375f"/></svg>`,
          tab: 'latency'
        },
        (m.totalCached > 0 || m.totalPrompt > 0) ? {
          tone: 'green',
          color: '#30d158',
          icon: 'checkmark-circle-20-regular',
          title: t('Prompt 缓存命中'),
          sub: `${t('节省')} ${this._formatBigNumber(m.totalCached)} Token`,
          value: cacheHitRate.toFixed(1),
          unit: '%',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><rect x="8" y="13" width="74" height="6" rx="3" fill="currentColor" opacity="0.18"/><rect x="8" y="13" width="${Math.max(8, Math.round(cacheHitRate / 100 * 74))}" height="6" rx="3" fill="#30d158"/></svg>`,
          tab: 'overview'
        } : {
          tone: 'cyan',
          color: '#5ac8fa',
          icon: 'people-20-regular',
          title: t('客户端识别率'),
          sub: `${t('活跃')}${m.activeSources}${t('种 · 未知')}${m.unknownReqs.toLocaleString()}${t('次')}`,
          value: (m.identifiedRate * 100).toFixed(1),
          unit: '%',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><rect x="8" y="13" width="74" height="6" rx="3" fill="currentColor" opacity="0.18"/><rect x="8" y="13" width="${Math.max(8, Math.round(m.identifiedRate * 74))}" height="6" rx="3" fill="#5ac8fa"/></svg>`,
          tab: 'source'
        }
      ];

      const todayReqs = m.todayData ? parseInt(m.todayData.requests || 0) : 0;
      const yesterdayReqs = m.yesterdayData ? parseInt(m.yesterdayData.requests || 0) : 0;
      const reqMax = Math.max(todayReqs, yesterdayReqs, 1);
      const reqInsight = todayReqs > yesterdayReqs
        ? t('今天的请求数比昨天多。')
        : todayReqs < yesterdayReqs
          ? t('今天的请求数比昨天少。')
          : t('今天的请求数与昨天持平。');

      const todayTok = m.todayData ? parseInt(m.todayData.tokens || 0) : 0;
      const yesterdayTok = m.yesterdayData ? parseInt(m.yesterdayData.tokens || 0) : 0;
      const tokMax = Math.max(todayTok, yesterdayTok, 1);
      const tokInsight = todayTok > yesterdayTok
        ? t('今天的 Token 消耗比昨天多。')
        : todayTok < yesterdayTok
          ? t('今天的 Token 消耗比昨天少。')
          : t('今天的 Token 消耗与昨天持平。');

      const renderPinned = (c) => `
        <button type="button" class="m-health-card" data-tone="${c.tone}" onclick="app._jumpMobileStatsTab('${c.tab}')">
          <div class="m-health-card__top">
            <span class="m-health-card__cat" style="color:${c.color};">
              <span data-fluent-icon="${c.icon}" data-fluent-size="16" aria-hidden="true"></span>
              <span>${escapeHtml(c.title)}</span>
            </span>
            <span class="m-health-card__meta">
              <span>${escapeHtml(rangeLabel)}</span>
              <span class="m-health-card__chev" aria-hidden="true">›</span>
            </span>
          </div>
          <div class="m-health-card__bottom">
            <div class="m-health-card__metric">
              <span class="m-health-card__sub">${escapeHtml(c.sub)}</span>
              <div class="m-health-card__val-row">
                <strong class="m-health-card__val">${escapeHtml(c.value)}</strong>
                <span class="m-health-card__unit">${escapeHtml(c.unit)}</span>
              </div>
            </div>
            <div class="m-health-card__spark">${c.spark}</div>
          </div>
        </button>`;

      const renderCompare = ({ tone, color, icon, title, insight, curVal, curText, prevVal, prevText, unit, max, tab }) => {
        const curPct = curVal > 0 ? Math.max(18, Math.round((curVal / max) * 100)) : 14;
        const prevPct = prevVal > 0 ? Math.max(18, Math.round((prevVal / max) * 100)) : 14;
        return `
          <button type="button" class="m-health-card m-health-compare" data-tone="${tone}" onclick="app._jumpMobileStatsTab('${tab}')">
            <div class="m-health-card__top">
              <span class="m-health-card__cat" style="color:${color};">
                <span data-fluent-icon="${icon}" data-fluent-size="16" aria-hidden="true"></span>
                <span>${escapeHtml(title)}</span>
              </span>
              <span class="m-health-card__meta"><span class="m-health-card__chev" aria-hidden="true">›</span></span>
            </div>
            <p class="m-health-compare__insight">${escapeHtml(insight)}</p>
            <div class="m-health-compare__rows">
              <div class="m-health-compare__row">
                <div class="m-health-compare__num"><strong>${escapeHtml(curText)}</strong><span>${escapeHtml(unit)}</span></div>
                <div class="m-health-compare__bar" style="width:${curPct}%;background:${color};"><span>${escapeHtml(t('今日'))}</span></div>
              </div>
              <div class="m-health-compare__row">
                <div class="m-health-compare__num"><strong>${escapeHtml(prevText)}</strong><span>${escapeHtml(unit)}</span></div>
                <div class="m-health-compare__bar m-health-compare__bar--muted" style="width:${prevPct}%;"><span>${escapeHtml(t('昨日'))}</span></div>
              </div>
            </div>
          </button>`;
      };

      setHTML(host, `
        <div class="m-health-list">${pinnedCards.map(renderPinned).join('')}</div>
        <div class="m-health-section-head m-health-section-head--sub">
          <h3 class="m-health-section-title">${escapeHtml(t('提要'))}</h3>
        </div>
        <div class="m-health-list">
          ${renderCompare({
            tone: 'orange', color: '#ff9500', icon: 'flame-20-regular',
            title: t('请求对比'), insight: reqInsight,
            curVal: todayReqs, curText: todayReqs.toLocaleString(),
            prevVal: yesterdayReqs, prevText: yesterdayReqs.toLocaleString(),
            unit: t('次'), max: reqMax, tab: 'daily'
          })}
          ${renderCompare({
            tone: 'blue', color: '#0a84ff', icon: 'data-histogram-20-regular',
            title: t('Token 对比'), insight: tokInsight,
            curVal: todayTok, curText: this._formatBigNumber(todayTok),
            prevVal: yesterdayTok, prevText: this._formatBigNumber(yesterdayTok),
            unit: 'Token', max: tokMax, tab: 'daily'
          })}
        </div>
      `);
    },

    _renderTrend(elementId, current, previous) {
      const element = document.getElementById(elementId);
      if (!element) return;

      if (previous === 0) {
        setHTML(element, current > 0 ? '<span class="trend-up">' + t('新增') + '</span>' : '');
        return;
      }

      const change = ((current - previous) / previous * 100).toFixed(1);
      const isUp = current > previous;
      const isNeutral = current === previous;

      if (isNeutral) {
        setHTML(element, '<span class="trend-neutral">' + t('持平') + '</span>');
      } else {
        const arrow = isUp ? '<span data-fluent-icon="arrow-up-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="arrow-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>';
        const colorClass = isUp ? 'trend-up' : 'trend-down';
        setHTML(element, `<span class="${colorClass}">${arrow} ${Math.abs(change)}%</span>`);
      }
    },

    _renderOverviewInsights() {
      const d = this._statsData;
      if (!d) return;
      const daily = Array.isArray(d.daily) ? d.daily : [];

      // 最常用模型 Top 3
      const topModelsContainer = document.getElementById('topModelsList');
      if (topModelsContainer && d.byModel && d.byModel.length > 0) {
        const top3 = d.byModel.slice(0, 3);
        setHTML(topModelsContainer, top3.map((m, i) => {
          const modelName = m.model_name || t('(已删除)');
          const requests = parseInt(m.requests || 0);
          const cost = parseFloat(m.cost || 0);
          const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : '🥉';
          return `<div class="stats-insight-item">
            <span class="stats-insight-rank">${medal}</span>
            <span class="stats-insight-name">${modelName}</span>
            <span class="stats-insight-value">${requests.toLocaleString()} 次</span>
          </div>`;
        }).join(''));
      }

      // 高峰时段
      const peakHoursContainer = document.getElementById('peakHoursList');
      if (peakHoursContainer && d.hourly && d.hourly.length > 0) {
        const sortedHours = [...d.hourly].sort((a, b) => parseInt(b.requests || 0) - parseInt(a.requests || 0));
        const top3Hours = sortedHours.slice(0, 3);
        setHTML(peakHoursContainer, top3Hours.map((h, i) => {
          const hour = parseInt(h.hour);
          const requests = parseInt(h.requests || 0);
          const timeRange = `${hour}:00 - ${hour + 1}:00`;
          return `<div class="stats-insight-item">
            <span class="stats-insight-rank">${i === 0 ? '<span data-fluent-icon="trophy-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : i === 1 ? '<span data-fluent-icon="flash-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="data-bar-vertical-16-regular" data-fluent-size="16" aria-hidden="true"></span>'}</span>
            <span class="stats-insight-name">${timeRange}</span>
            <span class="stats-insight-value">${requests.toLocaleString()} 次</span>
          </div>`;
        }).join(''));
      }

      // 客户端来源（有数据的全部列出 + 占比条）
      const topClientsContainer = document.getElementById('topClientsList');
      if (topClientsContainer) {
        const rows = (d.bySource || []).filter((s) => parseInt(s.requests || 0, 10) > 0);
        if (rows.length > 0) {
          const maxReq = Math.max(...rows.map((s) => parseInt(s.requests || 0, 10)), 1);
          setHTML(topClientsContainer, rows.map((s) => {
            const meta = this._usageRequestSourceMeta(s.request_source);
            const requests = parseInt(s.requests || 0, 10);
            const share = s.share_requests != null ? s.share_requests : (requests / maxReq);
            const pct = ((s.share_requests != null ? s.share_requests : requests / Math.max(parseInt(d.summary?.total_requests || 0, 10), 1)) * 100).toFixed(1);
            const barW = Math.max(4, Math.round((requests / maxReq) * 100));
            const sid = escapeHtml(String(s.request_source || 'unknown'));
            return `<div class="stats-insight-item" style="flex-direction:column;align-items:stretch;gap:4px;cursor:pointer;" onclick="app.filterStatsBySource('${sid}')" title="${t('点击筛选此客户端')}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span class="stats-insight-name">${this._usageRequestSourceBadge(s.request_source)}</span>
                <span class="stats-insight-value">${requests.toLocaleString()} · ${pct}%</span>
              </div>
              <div style="height:4px;background:var(--muted);border-radius:2px;overflow:hidden;">
                <div style="height:100%;width:${barW}%;background:${meta.color};border-radius:2px;"></div>
              </div>
            </div>`;
          }).join(''));
        } else {
          setHTML(topClientsContainer, '<div class="stats-insight-empty">' + t('暂无数据') + '</div>');
        }
      }

      // 插件维度（stats:record 写入的 plugin_meta 维度键）
      const topPluginsContainer = document.getElementById('topPluginsList');
      if (topPluginsContainer) {
        const rows = (d.byPlugin || []).filter((s) => parseInt(s.requests || 0, 10) > 0).slice(0, 5);
        if (rows.length > 0) {
          const maxReq = Math.max(...rows.map((s) => parseInt(s.requests || 0, 10)), 1);
          setHTML(topPluginsContainer, rows.map((s) => {
            const requests = parseInt(s.requests || 0, 10);
            const barW = Math.max(4, Math.round((requests / maxReq) * 100));
            const dim = escapeHtml(String(s.plugin_dim || 'plugin'));
            return `<div class="stats-insight-item" style="flex-direction:column;align-items:stretch;gap:4px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span class="stats-insight-name">🧩 ${dim}</span>
                <span class="stats-insight-value">${requests.toLocaleString()}</span>
              </div>
              <div style="height:4px;background:var(--muted);border-radius:2px;overflow:hidden;">
                <div style="height:100%;width:${barW}%;background:var(--cyan);border-radius:2px;"></div>
              </div>
            </div>`;
          }).join(''));
        } else {
          setHTML(topPluginsContainer, '<div class="stats-insight-empty">' + t('暂无数据') + '</div>');
        }
      }

      // 费用趋势（最近 7 天 vs 前 7 天）
      const costTrendContainer = document.getElementById('costTrendList');
      if (costTrendContainer && daily.length >= 14) {
        const recent7 = daily.slice(-7);
        const prev7 = daily.slice(-14, -7);
        const recent7Cost = recent7.reduce((sum, r) => sum + parseFloat(r.cost || 0), 0);
        const prev7Cost = prev7.reduce((sum, r) => sum + parseFloat(r.cost || 0), 0);
        const change = prev7Cost > 0 ? ((recent7Cost - prev7Cost) / prev7Cost * 100).toFixed(1) : 0;
        const isUp = recent7Cost > prev7Cost;

        setHTML(costTrendContainer, `
          <div class="stats-insight-item">
            <span class="stats-insight-rank">💰</span>
            <span class="stats-insight-name">最近 7 天</span>
            <span class="stats-insight-value">${recent7Cost.toFixed(4)} 积分</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">📅</span>
            <span class="stats-insight-name">前 7 天</span>
            <span class="stats-insight-value">${prev7Cost.toFixed(4)} 积分</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">${isUp ? '📈' : '📉'}</span>
            <span class="stats-insight-name">环比变化</span>
            <span class="stats-insight-value ${isUp ? 'trend-up-text' : 'trend-down-text'}">${isUp ? '+' : ''}${change}%</span>
          </div>`);
      }

      // 关键指标
      const keyMetricsContainer = document.getElementById('keyMetricsList');
      if (keyMetricsContainer) {
        const s = d.summary || {};
        const totalReqs = parseInt(s.total_requests || 0);
        const totalTokens = parseInt(s.total_tokens || 0);
        const totalCost = parseFloat(s.total_cost || 0);
        const avgLatency = parseFloat(s.avg_latency || 0);
        const daily = Array.isArray(d.daily) ? d.daily : [];
        const days = daily.length || 1;

        setHTML(keyMetricsContainer, `
          <div class="stats-insight-item">
            <span class="stats-insight-rank">📊</span>
            <span class="stats-insight-name">日均请求</span>
            <span class="stats-insight-value">${Math.round(totalReqs / days).toLocaleString()}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">🎯</span>
            <span class="stats-insight-name">平均 Token/请求</span>
            <span class="stats-insight-value">${totalReqs > 0 ? this._formatBigNumber(Math.round(totalTokens / totalReqs)) : 0}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">💵</span>
            <span class="stats-insight-name">日均积分</span>
            <span class="stats-insight-value">${(totalCost / days).toFixed(4)} 积分</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">⏱️</span>
            <span class="stats-insight-name">平均延迟</span>
            <span class="stats-insight-value">${Math.round(avgLatency)}ms</span>
          </div>`);
      }
    },

    _getChartColors() {
      const style = getComputedStyle(document.documentElement);
      return {
        text: style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8'),
        border: style.getPropertyValue('--border').trim() || 'rgba(148,163,184,0.1)'
      };
    },

    _destroyChart(name) {
      if (this[name]) { this[name].destroy(); this[name] = null; }
    },

    _upsertChart(storeKey, canvasEl, type, data, options) {
      if (!canvasEl || typeof Chart === 'undefined') return null;
      // canvas 不认识 var(--x)，先按图表所在页面解析颜色；Liquid Glass 页再套玻璃图表外观
      const scope = canvasEl.closest?.('.page') || document.documentElement;
      const style = getComputedStyle(scope);
      const glass = !!scope.classList?.contains('lg-page');
      data = {
        ...data,
        datasets: (data.datasets || []).map(ds => ({ ...ds, ...(glass ? this._glassChartDataset(ds, type, style) : this._resolveChartDataset(ds, style)) }))
      };
      if (glass) {
        options = this._glassChartOptions(options, type, style);
        this._watchGlassChartTheme();
      }
      const existing = this[storeKey];
      if (existing) {
        try {
          existing.data.labels = data.labels || [];
          const nextDatasets = data.datasets || [];
          while (existing.data.datasets.length < nextDatasets.length) {
            existing.data.datasets.push({ data: [] });
          }
          if (existing.data.datasets.length > nextDatasets.length) {
            existing.data.datasets.length = nextDatasets.length;
          }
          nextDatasets.forEach((ds, i) => {
            const cur = existing.data.datasets[i];
            Object.keys(ds).forEach(k => {
              cur[k] = ds[k];
            });
          });
          existing.update('none');
          return existing;
        } catch (e) {
          console.warn(t('[Chart] update 失败，回退重建:'), e);
          try { existing.destroy(); } catch (_) {}
          this[storeKey] = null;
        }
      }
      this[storeKey] = new Chart(canvasEl, { type, data, options });
      return this[storeKey];
    },

    _resolveChartColor(value, style, glass = false) {
      if (Array.isArray(value)) return value.map(v => this._resolveChartColor(v, style, glass));
      if (typeof value !== 'string' || !value.includes('var(')) return value;
      return value.replace(/var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/g, (_, name, fallback) => {
        const alias = glass ? this._glassChartTokens[name] : '';
        return (alias && style.getPropertyValue(alias).trim()) || style.getPropertyValue(name).trim() || (fallback || '').trim() || '#8e8e93';
      });
    },

    _resolveChartDataset(ds, style) {
      const out = {};
      ['borderColor', 'backgroundColor', 'pointBackgroundColor', 'pointBorderColor', 'hoverBackgroundColor', 'hoverBorderColor'].forEach((key) => {
        if (ds[key] != null) out[key] = this._resolveChartColor(ds[key], style);
      });
      return out;
    },

    _chartColorWithAlpha(color, alpha) {
      if (typeof color !== 'string') return color;
      const c = color.trim();
      const hex = c.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
      if (hex) {
        const full = hex[1].length <= 4 ? hex[1].replace(/./g, ch => ch + ch) : hex[1];
        const [r, g, b] = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
      const rgb = c.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
      return rgb ? `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})` : c;
    },

    _chartAlphaOf(color) {
      if (typeof color !== 'string') return null;
      const c = color.trim();
      const hex = c.match(/^#[0-9a-f]{6}([0-9a-f]{2})$/i);
      if (hex) return Math.round(parseInt(hex[1], 16) / 2.55) / 100;
      const rgba = c.match(/^rgba?\(.*[,/]\s*([\d.]+)(%?)\s*\)$/i);
      if (!rgba) return null;
      return rgba[2] ? parseFloat(rgba[1]) / 100 : parseFloat(rgba[1]);
    },

    _glassChartDataset(ds, chartType, style) {
      const type = ds.type || chartType;
      const stroke = this._resolveChartColor(ds.borderColor, style, true);
      const fill = this._resolveChartColor(ds.backgroundColor, style, true);
      const out = { $crColors: { borderColor: ds.borderColor, backgroundColor: ds.backgroundColor, fill: ds.fill } };
      if (type === 'line') {
        const color = typeof stroke === 'string' ? stroke : (typeof fill === 'string' ? fill : '#8e8e93');
        Object.assign(out, {
          borderColor: color, borderWidth: 2,
          pointRadius: 0, pointHitRadius: 12, pointHoverRadius: 5, pointHoverBorderWidth: 2,
          pointBackgroundColor: color, pointBorderColor: color, pointHoverBackgroundColor: color,
          pointHoverBorderColor: style.getPropertyValue('--lg-surface').trim() || '#fff'
        });
        if (ds.fill && ds.stack) {
          // 堆叠面积：只填到下一层，各层不互相叠色
          out.fill = 'stack';
          out.backgroundColor = this._chartColorWithAlpha(color, 0.78);
        } else if (ds.fill) {
          const top = this._chartColorWithAlpha(color, 0.26);
          const bottom = this._chartColorWithAlpha(color, 0);
          out.backgroundColor = ({ chart }) => {
            const area = chart?.chartArea;
            if (!area) return top;
            const gradient = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
            gradient.addColorStop(0, top);
            gradient.addColorStop(1, bottom);
            return gradient;
          };
        } else {
          out.backgroundColor = color;
        }
      } else if (type === 'bar') {
        const base = stroke ?? fill;
        const alpha = this._chartAlphaOf(Array.isArray(ds.backgroundColor) ? ds.backgroundColor[0] : ds.backgroundColor) ?? 0.85;
        const tint = c => this._chartColorWithAlpha(c, alpha);
        Object.assign(out, {
          backgroundColor: Array.isArray(base) ? base.map(tint) : tint(base),
          hoverBackgroundColor: base, borderColor: base,
          borderWidth: 0, borderRadius: 6, borderSkipped: 'start', maxBarThickness: 28
        });
      } else if (type === 'doughnut' || type === 'pie') {
        Object.assign(out, { backgroundColor: fill, borderWidth: 0, spacing: 2, borderRadius: 4, hoverOffset: 6 });
      } else {
        if (stroke != null) out.borderColor = stroke;
        if (fill != null) out.backgroundColor = fill;
      }
      return out;
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
