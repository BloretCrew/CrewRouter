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

    _setStatsLoadingState(loading, options = {}) {
      const page = document.getElementById('statsPage');
      if (page) page.classList.toggle('is-stats-loading', Boolean(loading));
      if (loading && !options.preserveContent && !this._isMobileStatsViewport?.()) {
        window.CrewRouterStatsBento?.showLoading?.('user');
      }
      if (!loading || options.preserveContent) return;
      const spinnerCard = (text) => `<div class="m-health-loading-card"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>${escapeHtml(text)}</span></div>`;
      const mHost = document.getElementById('mStatsHealth');
      if (mHost) {
        setHTML(mHost, `
          <div class="m-health-list">
            ${spinnerCard(t('正在加载置顶统计...'))}
            <div class="m-health-skeleton-card"><div class="blora-skeleton" data-variant="text" style="width:36%"></div><div class="blora-skeleton" data-variant="text" style="width:62%;height:26px"></div></div>
            <div class="m-health-skeleton-card"><div class="blora-skeleton" data-variant="text" style="width:42%"></div><div class="blora-skeleton" data-variant="text" style="width:55%;height:26px"></div></div>
          </div>
          <div class="m-health-section-head m-health-section-head--sub">
            <h3 class="m-health-section-title">${escapeHtml(t('提要'))}</h3>
          </div>
          <div class="m-health-list">${spinnerCard(t('正在加载对比提要...'))}</div>
        `);
      }
      if (this._mHealthMetric && this._mHealthMetric !== 'all') {
        const detailHost = document.getElementById('mHealthDetailPage');
        if (detailHost && !detailHost.hidden) {
          setHTML(detailHost, `<div class="m-health-loading-card m-health-loading-card--tall"><span class="blora-spinner" data-size="md" aria-hidden="true"></span><span>${escapeHtml(t('正在更新数据...'))}</span></div>`);
        }
      }
      ['topModelsList', 'topKeysList', 'topSourcesList'].forEach(id => {
        const el = document.getElementById(id);
        if (el) setHTML(el, pageLoadingHtml(t('加载中...'), { compact: true }));
      });
    },

    _isMobileStatsViewport() {
      return window.innerWidth <= 640
        || (window.innerWidth === 0 && document.documentElement?.clientWidth <= 640)
        || (window.innerWidth === 0 && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches);
    },

    _applyStatsData(data, signature) {
      this._statsData = data;
      this._statsDataSignature = signature || JSON.stringify(data);
      this._chartColorsCache = null;
      this._statsStyleCache = typeof WeakMap === 'function' ? new WeakMap() : null;
      const tabRenderers = this._statsTabRenderers || {};
      this._statsTabDirty = new Set(Object.keys(tabRenderers));
      // 首屏只渲染可见的概览；其余 tab（图表较重）在首次切换到该 tab 时再渲染。
      this._renderStatsOverview();
      this._renderOverviewInsights();
      this._statsTabDirty.delete('overview');
      const activeTab = this._visibleStatsTab ? this._visibleStatsTab() : 'overview';
      if (activeTab !== 'overview' && tabRenderers[activeTab]) {
        if (typeof Chart !== 'undefined' || !this._statsChartPromise) {
          this._renderStatsTabGroup(activeTab);
        } else {
          this._runWhenStatsChartReady(() => {
            if (this._statsData === data) this._ensureStatsTabRendered(activeTab);
          });
        }
      }
      if (this._mHealthMetric && this._mHealthMetric !== 'all') {
        this._renderMobileHealthDetail(this._mHealthMetric);
      }
    },

    async _fetchStats(params) {
      const lastParams = this._statsQuerySignature || '';
      const seq = (this._statsLoadSeq = (this._statsLoadSeq || 0) + 1);
      const queryChanged = Boolean(this._statsData) && lastParams !== params;
      this._statsQuerySignature = params;
      const hasExistingData = Boolean(this._statsData) && !queryChanged;
      this._setStatsLoadingState(true, { preserveContent: hasExistingData });
      const details = document.getElementById('detailedStats');
      if (details) {
        details.setAttribute('aria-busy', 'true');
        if (!hasExistingData) setHTML(details, pageLoadingHtml(t('正在加载统计数据...'), { compact: true }));
      }
      try {
        const res = await fetch(`/api/user/stats?${params}`);
        if (!res.ok) throw new Error(t('加载失败'));
        const data = await res.json();
        if (seq !== this._statsLoadSeq) return; // 丢弃过期响应
        const signature = JSON.stringify(data);
        if (signature === this._statsDataSignature && this._statsData) {
          // 相同数据不重绘图表和表格，避免定时刷新造成页面跳动。
          if (this._isMobileStatsViewport() && this._mHealthData) {
            const mobileHost = document.getElementById('mStatsHealth');
            if (mobileHost && !mobileHost.querySelector('.m-health-card')) {
              this._renderMobileHealthStats(this._mHealthData);
            }
          }
          return;
        }
        this._applyStatsData(data, signature);
      } catch (error) {
        if (seq !== this._statsLoadSeq) return;
        console.error(t('加载统计数据失败:'), error);
        if (!hasExistingData) {
          if (details) setHTML(details, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载统计数据失败'))}</p>`);
          const mHost = document.getElementById('mStatsHealth');
          if (mHost) setHTML(mHost, `<div class="m-health-loading-card"><span style="color:var(--destructive);">${escapeHtml(error.message || t('加载统计数据失败'))}</span></div>`);
          if (!this._isMobileStatsViewport?.()) {
            window.CrewRouterStatsBento?.renderError?.('user', error.message || t('加载统计数据失败'));
          }
        }
      } finally {
        if (seq === this._statsLoadSeq) {
          details?.removeAttribute('aria-busy');
          this._setStatsLoadingState(false);
        }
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

      this._mHealthData = {
        totalReqs, totalTokens, totalPrompt, totalCompletion, totalCached,
        totalCost, avgLatency, identifiedRate, activeSources, unknownReqs,
        days, daily, todayData, yesterdayData
      };
      // 统计页在 640px 处切换移动端与桌面端两套视图，只渲染实际可见的一侧。
      if (this._isMobileStatsViewport()) {
        this._renderMobileHealthStats(this._mHealthData);
      } else {
        window.CrewRouterStatsBento?.renderUser(d, this, { animate: true });
      }
    },

    _syncStatsViewport() {
      if (this.currentPage !== 'stats' || !this._statsData) return;
      const mobile = this._isMobileStatsViewport();
      if (mobile) {
        if (!this._mHealthData) return;
        this._renderMobileHealthStats(this._mHealthData);
        if (this._mHealthMetric && this._mHealthMetric !== 'all') {
          this._renderMobileHealthDetail(this._mHealthMetric);
        }
      }
    },

    _jumpMobileStatsTab(tabName) {
      if (typeof this.switchStatsTab === 'function') this.switchStatsTab(tabName);
      this.openMobileStatsDetail('all', tabName);
    },

    openMobileStatsDetail(metricKey, tabHint) {
      const statsPage = document.getElementById('statsPage');
      const detailHost = document.getElementById('mHealthDetailPage');
      if (!statsPage || !detailHost) return;
      this._mHealthMetric = metricKey || 'requests';
      const titleMap = {
        requests: t('总请求数'),
        tokens: t('总 Token 消耗'),
        cost: t('总积分消耗'),
        latency: t('平均延迟'),
        cache: t('Prompt 缓存命中'),
        source: t('客户端识别率'),
        all: t('所有统计与明细')
      };
      statsPage.classList.add('m-health-sub');
      statsPage.classList.toggle('m-health-sub--all', this._mHealthMetric === 'all');
      detailHost.hidden = this._mHealthMetric === 'all';
      document.body.dataset.mobileNavDepth = 'sub';
      document.body.dataset.mobileNavDir = 'push';
      const backBtn = document.getElementById('mobileBackBtn');
      const titleEl = document.getElementById('mobilePageTitle');
      if (backBtn) backBtn.hidden = false;
      if (titleEl) titleEl.textContent = titleMap[this._mHealthMetric] || t('统计详情');
      if (this._mHealthMetric === 'all') {
        if (tabHint && typeof this.switchStatsTab === 'function') this.switchStatsTab(tabHint);
      } else {
        this._renderMobileHealthDetail(this._mHealthMetric);
      }
      window.scrollTo({ top: 0 });
    },

    closeMobileStatsDetail() {
      const statsPage = document.getElementById('statsPage');
      const detailHost = document.getElementById('mHealthDetailPage');
      this._mHealthMetric = null;
      if (statsPage) {
        statsPage.classList.remove('m-health-sub', 'm-health-sub--all');
      }
      if (detailHost) detailHost.hidden = true;
      document.body.dataset.mobileNavDepth = 'root';
      document.body.dataset.mobileNavDir = 'pop';
      const backBtn = document.getElementById('mobileBackBtn');
      const titleEl = document.getElementById('mobilePageTitle');
      if (backBtn) backBtn.hidden = true;
      if (titleEl) titleEl.textContent = t('使用统计');
      window.scrollTo({ top: 0 });
    },

    _setMobileStatsRange(daysValue) {
      const rangeSelect = document.getElementById('statsTimeRange');
      if (!rangeSelect) return;
      rangeSelect.value = String(daysValue);
      this.loadStats();
    },

    _healthDetailChartSvg(points, color) {
      const list = Array.isArray(points) ? points : [];
      if (!list.length) {
        return `<div class="m-health-detail-empty">${escapeHtml(t('当前时间范围内暂无每日数据'))}</div>`;
      }
      const w = 320;
      const h = 170;
      const padL = 8;
      const padR = 36;
      const padT = 14;
      const padB = 24;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxVal = Math.max(...list.map(p => p.val), 1);
      const midVal = maxVal / 2;
      const fmtY = (v) => v >= 1000 ? this._formatBigNumber(Math.round(v)) : (Number.isInteger(v) ? String(v) : v.toFixed(1));
      const barStep = plotW / Math.max(list.length, 1);
      const barW = Math.max(3, Math.min(10, barStep * 0.55));
      const bars = list.map((p, idx) => {
        const bh = Math.max(4, Math.round((p.val / maxVal) * plotH));
        const x = (padL + idx * barStep + (barStep - barW) / 2).toFixed(1);
        const y = (padT + plotH - bh).toFixed(1);
        return `<rect x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${bh}" rx="${(barW / 2).toFixed(1)}" fill="${color}" opacity="${idx === list.length - 1 ? '1' : '0.82'}"/>`;
      }).join('');
      const xLabelsIdx = [0, Math.floor((list.length - 1) / 2), list.length - 1].filter((v, i, a) => a.indexOf(v) === i && list[v]);
      const xLabels = xLabelsIdx.map(idx => {
        const x = (padL + idx * barStep + barStep / 2).toFixed(1);
        const label = String(list[idx].date || '').slice(5);
        return `<text x="${x}" y="${h - 5}" text-anchor="middle" class="m-health-axis-text">${escapeHtml(label)}</text>`;
      }).join('');
      return `
        <svg viewBox="0 0 ${w} ${h}" class="m-health-detail-svg" role="img" aria-label="${escapeHtml(t('趋势图'))}">
          <line x1="${padL}" y1="${padT}" x2="${w - padR}" y2="${padT}" class="m-health-grid-line"/>
          <line x1="${padL}" y1="${padT + plotH / 2}" x2="${w - padR}" y2="${padT + plotH / 2}" class="m-health-grid-line"/>
          <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" class="m-health-grid-line"/>
          <text x="${w - padR + 6}" y="${padT + 4}" class="m-health-axis-text">${escapeHtml(fmtY(maxVal))}</text>
          <text x="${w - padR + 6}" y="${padT + plotH / 2 + 4}" class="m-health-axis-text">${escapeHtml(fmtY(midVal))}</text>
          <text x="${w - padR + 6}" y="${padT + plotH + 4}" class="m-health-axis-text">0</text>
          ${bars}
          ${xLabels}
        </svg>`;
    },

    _renderMobileHealthDetail(metricKey) {
      const host = document.getElementById('mHealthDetailPage');
      const d = this._statsData;
      // 移动端推入动画期间视口宽度可能瞬时变宽，详情容器已展开时按可见状态继续渲染。
      if (!host || (host.hidden && !this._isMobileStatsViewport())) return;
      if (!d) {
        setHTML(host, `<div class="m-health-loading-card m-health-loading-card--tall"><span class="blora-spinner" data-size="md" aria-hidden="true"></span><span>${escapeHtml(t('正在加载数据...'))}</span></div>`);
        return;
      }
      const s = d.summary || {};
      const daily = Array.isArray(d.daily) ? d.daily : [];
      const curRange = document.getElementById('statsTimeRange')?.value || '30';
      const ranges = [
        { val: '7', label: t('7天') },
        { val: '30', label: t('30天') },
        { val: '90', label: t('90天') },
        { val: '180', label: t('6个月') },
        { val: '365', label: t('年') }
      ];
      const totalReqs = parseInt(s.total_requests || 0);
      const totalTokens = parseInt(s.total_tokens || 0);
      const totalPrompt = parseInt(s.total_prompt_tokens || 0);
      const totalCached = parseInt(s.total_cached_tokens || 0);
      const totalCost = parseFloat(s.total_cost || 0);
      const avgLatency = Math.round(parseFloat(s.avg_latency || 0));
      const identifiedRate = parseFloat(s.identified_rate != null ? s.identified_rate : (d.sourceSummary?.identified_rate || 0));
      const days = daily.length || 1;
      const firstDate = daily[0]?.date || '-';
      const lastDate = daily[daily.length - 1]?.date || '-';
      const dateSpan = daily.length ? `${firstDate} — ${lastDate}` : t('所选时间范围');

      const configs = {
        requests: {
          color: '#0a84ff',
          kicker: t('总计'),
          bigVal: totalReqs.toLocaleString(),
          unit: t('次'),
          points: daily.map(r => ({ date: r.date, val: parseInt(r.requests || 0) })),
          latestLabel: daily.length ? `${t('最新')}：${lastDate}` : t('最新'),
          latestVal: daily.length ? `${parseInt(daily[daily.length - 1].requests || 0).toLocaleString()} ${t('次')}` : '-',
          avgVal: `${Math.round(totalReqs / days).toLocaleString()} ${t('次/天')}`,
          moreLabel: t('显示更多请求数据'),
          moreTab: 'daily',
          aboutTitle: t('关于总请求数'),
          aboutBody: t('统计所选时间范围内经过 CrewRouter 网关的 API 请求总次数，帮助你观察日常调用频率与峰值波动。')
        },
        tokens: {
          color: '#32ade6',
          kicker: t('总计'),
          bigVal: this._formatBigNumber(totalTokens),
          unit: 'Token',
          points: daily.map(r => ({ date: r.date, val: parseInt(r.tokens || 0) })),
          latestLabel: daily.length ? `${t('最新')}：${lastDate}` : t('最新'),
          latestVal: daily.length ? `${this._formatBigNumber(parseInt(daily[daily.length - 1].tokens || 0))} Token` : '-',
          avgVal: `${this._formatBigNumber(Math.round(totalTokens / days))} Token/${t('天')}`,
          moreLabel: t('显示更多 Token 数据'),
          moreTab: 'daily',
          aboutTitle: t('关于 Token 消耗'),
          aboutBody: t('汇总输入（Prompt）与输出（Completion）的 Token 总量。结合缓存命中可有效降低长上下文场景的重复开销。')
        },
        cost: {
          color: '#ff9500',
          kicker: t('总计'),
          bigVal: totalCost.toFixed(4),
          unit: t('积分'),
          points: daily.map(r => ({ date: r.date, val: parseFloat(r.cost || 0) })),
          latestLabel: daily.length ? `${t('最新')}：${lastDate}` : t('最新'),
          latestVal: daily.length ? `${parseFloat(daily[daily.length - 1].cost || 0).toFixed(4)} ${t('积分')}` : '-',
          avgVal: `${(totalCost / days).toFixed(4)} ${t('积分/天')}`,
          moreLabel: t('显示更多积分数据'),
          moreTab: 'model',
          aboutTitle: t('关于积分消耗'),
          aboutBody: t('按模型费率与实际消耗 Token 计算的网关积分花费。可在模型分析中查看各模型花费占比。')
        },
        latency: {
          color: '#ff375f',
          kicker: t('平均延迟'),
          bigVal: String(avgLatency),
          unit: 'ms',
          points: daily.map(r => ({ date: r.date, val: parseInt(r.requests || 0) })),
          latestLabel: t('平均每次请求'),
          latestVal: `${totalReqs > 0 ? this._formatBigNumber(Math.round(totalTokens / totalReqs)) : 0} Token`,
          avgVal: `${avgLatency} ms`,
          moreLabel: t('显示更多延迟与吞吐数据'),
          moreTab: 'latency',
          aboutTitle: t('关于平均延迟'),
          aboutBody: t('统计请求从到达网关到完成响应的平均耗时。进入「延迟与吞吐」可查看 TTFT、TPOT 与各模型速度对比。')
        },
        cache: {
          color: '#30d158',
          kicker: t('命中率'),
          bigVal: (totalPrompt > 0 ? (totalCached / totalPrompt * 100) : 0).toFixed(1),
          unit: '%',
          points: daily.map(r => ({ date: r.date, val: parseInt(r.tokens || 0) })),
          latestLabel: t('缓存命中 Token'),
          latestVal: this._formatBigNumber(totalCached),
          avgVal: `${this._formatBigNumber(totalPrompt)} ${t('总输入')}`,
          moreLabel: t('显示更多概览数据'),
          moreTab: 'overview',
          aboutTitle: t('关于 Prompt 缓存命中'),
          aboutBody: t('命中的 Prompt 缓存 Token 无需按全价重复计费，可显著节省长系统提示词与多轮会话成本。')
        },
        source: {
          color: '#5ac8fa',
          kicker: t('识别率'),
          bigVal: (identifiedRate * 100).toFixed(1),
          unit: '%',
          points: daily.map(r => ({ date: r.date, val: parseInt(r.requests || 0) })),
          latestLabel: t('活跃客户端类型'),
          latestVal: `${parseInt(s.active_sources || d.sourceSummary?.active_sources || 0, 10)} ${t('种')}`,
          avgVal: `${parseInt(s.unknown_requests || d.sourceSummary?.unknown_requests || 0, 10).toLocaleString()} ${t('次未知')}`,
          moreLabel: t('显示更多客户端数据'),
          moreTab: 'source',
          aboutTitle: t('关于客户端识别率'),
          aboutBody: t('统计能够识别出明确客户端（如 Claude Code、Codex、OpenCode 等）的请求占比。')
        }
      };

      const cfg = configs[metricKey] || configs.requests;
      setHTML(host, `
        <div class="m-health-seg" role="tablist" aria-label="${escapeHtml(t('时间范围'))}">
          ${ranges.map(r => `<button type="button" class="m-health-seg__btn ${curRange === r.val ? 'is-active' : ''}" onclick="app._setMobileStatsRange('${r.val}')">${escapeHtml(r.label)}</button>`).join('')}
        </div>
        <div class="m-health-detail-summary">
          <span class="m-health-detail-summary__kicker">${escapeHtml(cfg.kicker)}</span>
          <div class="m-health-detail-summary__val"><strong>${escapeHtml(cfg.bigVal)}</strong><span>${escapeHtml(cfg.unit)}</span></div>
          <span class="m-health-detail-summary__date">${escapeHtml(dateSpan)}</span>
        </div>
        <div class="m-health-detail-chart">
          ${this._healthDetailChartSvg(cfg.points, cfg.color)}
        </div>
        <div class="m-health-detail-rows">
          <div class="m-health-detail-row"><span>${escapeHtml(cfg.latestLabel)}</span><strong>${escapeHtml(cfg.latestVal)}</strong></div>
          <div class="m-health-detail-row"><span>${escapeHtml(t('日均水平'))}</span><strong>${escapeHtml(cfg.avgVal)}</strong></div>
        </div>
        <button type="button" class="m-health-detail-more" onclick="app._jumpMobileStatsTab('${cfg.moreTab}')">${escapeHtml(cfg.moreLabel)}</button>
        <div class="m-health-detail-about">
          <h4>${escapeHtml(cfg.aboutTitle)}</h4>
          <p>${escapeHtml(cfg.aboutBody)}</p>
        </div>
      `);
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
      if (!this._isMobileStatsViewport()) return;
      if (window.CrewRouterStatsMobile?.renderUser) {
        window.CrewRouterStatsMobile.renderUser(host, m, this);
        return;
      }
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
          key: 'requests',
          tone: 'blue',
          color: '#0a84ff',
          icon: 'pulse-20-regular',
          title: t('总请求数'),
          sub: `${t('日均 ')}${avgDailyReqs}`,
          value: m.totalReqs.toLocaleString(),
          unit: t('次'),
          spark: this._healthSparkSvg(reqSeries, '#0a84ff')
        },
        {
          key: 'tokens',
          tone: 'teal',
          color: '#32ade6',
          icon: 'data-histogram-20-regular',
          title: t('总 Token 消耗'),
          sub: `${t('输入')} ${this._formatBigNumber(m.totalPrompt)} · ${t('输出')} ${this._formatBigNumber(m.totalCompletion)}`,
          value: this._formatBigNumber(m.totalTokens),
          unit: 'Token',
          spark: this._healthSparkSvg(tokSeries, '#32ade6')
        },
        {
          key: 'cost',
          tone: 'orange',
          color: '#ff9500',
          icon: 'fire-20-regular',
          title: t('总积分消耗'),
          sub: `${t('日均 ')}${avgDailyCost} ${t('积分')}`,
          value: m.totalCost.toFixed(4),
          unit: t('积分'),
          spark: this._healthSparkSvg(costSeries, '#ff9500')
        },
        {
          key: 'latency',
          tone: 'pink',
          color: '#ff375f',
          icon: 'heart-pulse-20-regular',
          title: t('平均延迟'),
          sub: `${t('平均 ')}${avgTokPerReq} Token/${t('请求')}`,
          value: String(Math.round(m.avgLatency)),
          unit: 'ms',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><line x1="8" y1="16" x2="72" y2="16" stroke="#ff375f" stroke-width="2.5" stroke-linecap="round" opacity="0.35"/><circle cx="76" cy="16" r="4" fill="#ff375f"/></svg>`
        },
        (m.totalCached > 0 || m.totalPrompt > 0) ? {
          key: 'cache',
          tone: 'green',
          color: '#30d158',
          icon: 'checkmark-circle-20-regular',
          title: t('Prompt 缓存命中'),
          sub: `${t('节省')} ${this._formatBigNumber(m.totalCached)} Token`,
          value: cacheHitRate.toFixed(1),
          unit: '%',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><rect x="8" y="13" width="74" height="6" rx="3" fill="currentColor" opacity="0.18"/><rect x="8" y="13" width="${Math.max(8, Math.round(cacheHitRate / 100 * 74))}" height="6" rx="3" fill="#30d158"/></svg>`
        } : {
          key: 'source',
          tone: 'cyan',
          color: '#5ac8fa',
          icon: 'people-20-regular',
          title: t('客户端识别率'),
          sub: `${t('活跃')}${m.activeSources}${t('种 · 未知')}${m.unknownReqs.toLocaleString()}${t('次')}`,
          value: (m.identifiedRate * 100).toFixed(1),
          unit: '%',
          spark: `<svg viewBox="0 0 88 32" class="m-health-spark-svg" aria-hidden="true"><rect x="8" y="13" width="74" height="6" rx="3" fill="currentColor" opacity="0.18"/><rect x="8" y="13" width="${Math.max(8, Math.round(m.identifiedRate * 74))}" height="6" rx="3" fill="#5ac8fa"/></svg>`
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
        <button type="button" class="m-health-card" data-tone="${c.tone}" onclick="app.openMobileStatsDetail('${c.key}')">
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

      const renderCompare = ({ key, tone, color, icon, title, insight, curVal, curText, prevVal, prevText, unit, max }) => {
        const curPct = curVal > 0 ? Math.max(18, Math.round((curVal / max) * 100)) : 14;
        const prevPct = prevVal > 0 ? Math.max(18, Math.round((prevVal / max) * 100)) : 14;
        return `
          <button type="button" class="m-health-card m-health-compare" data-tone="${tone}" onclick="app.openMobileStatsDetail('${key}')">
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
            key: 'requests', tone: 'orange', color: '#ff9500', icon: 'fire-20-regular',
            title: t('请求对比'), insight: reqInsight,
            curVal: todayReqs, curText: todayReqs.toLocaleString(),
            prevVal: yesterdayReqs, prevText: yesterdayReqs.toLocaleString(),
            unit: t('次'), max: reqMax
          })}
          ${renderCompare({
            key: 'tokens', tone: 'blue', color: '#0a84ff', icon: 'data-histogram-20-regular',
            title: t('Token 对比'), insight: tokInsight,
            curVal: todayTok, curText: this._formatBigNumber(todayTok),
            prevVal: yesterdayTok, prevText: this._formatBigNumber(yesterdayTok),
            unit: 'Token', max: tokMax
          })}
        </div>
        <button type="button" class="m-health-all-link" onclick="app.openMobileStatsDetail('all', 'overview')">
          <span>${escapeHtml(t('显示所有统计与明细'))}</span>
          <span class="m-health-card__chev" aria-hidden="true">›</span>
        </button>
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
      if (topModelsContainer) {
        if (d.byModel && d.byModel.length > 0) {
          const top3 = d.byModel.slice(0, 3);
          setHTML(topModelsContainer, top3.map((m, i) => {
            const modelName = m.model_name || t('(已删除)');
            const modelDisplay = window.ModelIcon?.modelDisplayHtml?.(m, modelName, { className: 'model-inline-icon', escape: escapeHtml })
              || escapeHtml(modelName);
            const requests = parseInt(m.requests || 0);
            const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : '🥉';
            return `<div class="stats-insight-item">
              <span class="stats-insight-rank">${medal}</span>
              <span class="stats-insight-name">${modelDisplay}</span>
              <span class="stats-insight-value">${requests.toLocaleString()} ${t('次')}</span>
            </div>`;
          }).join(''));
        } else {
          setHTML(topModelsContainer, '<div class="stats-insight-empty">' + t('暂无数据') + '</div>');
        }
      }

      // 高峰时段
      const peakHoursContainer = document.getElementById('peakHoursList');
      if (peakHoursContainer) {
        if (d.hourly && d.hourly.length > 0) {
          const sortedHours = [...d.hourly].sort((a, b) => parseInt(b.requests || 0) - parseInt(a.requests || 0));
          const top3Hours = sortedHours.slice(0, 3);
          setHTML(peakHoursContainer, top3Hours.map((h, i) => {
            const hour = parseInt(h.hour);
            const requests = parseInt(h.requests || 0);
            const timeRange = `${hour}:00 - ${hour + 1}:00`;
            return `<div class="stats-insight-item">
              <span class="stats-insight-rank">${i === 0 ? '<span data-fluent-icon="trophy-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : i === 1 ? '<span data-fluent-icon="flash-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="data-bar-vertical-16-regular" data-fluent-size="16" aria-hidden="true"></span>'}</span>
              <span class="stats-insight-name">${timeRange}</span>
              <span class="stats-insight-value">${requests.toLocaleString()} ${t('次')}</span>
            </div>`;
          }).join(''));
        } else {
          setHTML(peakHoursContainer, '<div class="stats-insight-empty">' + t('暂无数据') + '</div>');
        }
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
            <span class="stats-insight-name">${t('最近 7 天')}</span>
            <span class="stats-insight-value">${recent7Cost.toFixed(4)} ${t('积分')}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">📅</span>
            <span class="stats-insight-name">${t('前 7 天')}</span>
            <span class="stats-insight-value">${prev7Cost.toFixed(4)} ${t('积分')}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">${isUp ? '📈' : '📉'}</span>
            <span class="stats-insight-name">${t('环比变化')}</span>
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
            <span class="stats-insight-name">${t('日均请求')}</span>
            <span class="stats-insight-value">${Math.round(totalReqs / days).toLocaleString()}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">🎯</span>
            <span class="stats-insight-name">${t('平均 Token/请求')}</span>
            <span class="stats-insight-value">${totalReqs > 0 ? this._formatBigNumber(Math.round(totalTokens / totalReqs)) : 0}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">💵</span>
            <span class="stats-insight-name">${t('日均积分')}</span>
            <span class="stats-insight-value">${(totalCost / days).toFixed(4)} ${t('积分')}</span>
          </div>
          <div class="stats-insight-item">
            <span class="stats-insight-rank">⏱️</span>
            <span class="stats-insight-name">${t('平均延迟')}</span>
            <span class="stats-insight-value">${Math.round(avgLatency)}ms</span>
          </div>`);
      }
    },

    _getChartColors() {
      if (this._chartColorsCache) return this._chartColorsCache;
      const style = getComputedStyle(document.documentElement);
      this._chartColorsCache = {
        text: style.getPropertyValue('--muted-foreground').trim() || readCssVar('--text-muted-soft', '#94a3b8'),
        border: style.getPropertyValue('--border').trim() || 'rgba(148,163,184,0.1)'
      };
      return this._chartColorsCache;
    },

    _statsStyleFor(scope) {
      if (!this._statsStyleCache || typeof WeakMap !== 'function') return getComputedStyle(scope);
      let style = this._statsStyleCache.get(scope);
      if (!style) {
        style = getComputedStyle(scope);
        this._statsStyleCache.set(scope, style);
      }
      return style;
    },

    _destroyChart(name) {
      if (this[name]) { this[name].destroy(); this[name] = null; }
    },

    _upsertChart(storeKey, canvasEl, type, data, options) {
      if (!canvasEl || typeof Chart === 'undefined') return null;
      // canvas 不认识 var(--x)，先按图表所在页面解析颜色；Liquid Glass 页再套玻璃图表外观
      const scope = canvasEl.closest?.('.page') || document.documentElement;
      const style = this._statsStyleFor(scope);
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
          existing.destroy();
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
