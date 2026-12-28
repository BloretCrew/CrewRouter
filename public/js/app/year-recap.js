// public/js/app/year-recap.js — 统计信息页顶部年度回顾卡（Liquid Glass / 晶液）
// 学习 Codex 的年度回顾（Year Recap）：把一年里最值得回看的数字做成一张卡片。
// 数据只取用户在本实例的 /api/user/stats 年度聚合，不设账号、季节或最低用量门槛；
// 这一年只要有过请求就会显示。
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _yearRecapReviewYear(now = new Date()) {
      const year = now.getFullYear();
      const month = now.getMonth();
      const day = now.getDate();
      // 年度回顾在每年十二月开启，并于次年一月十日结束；其余时间隐藏。
      if (month === 11) return year;
      if (month === 0 && day <= 10) return year - 1;
      return null;
    },

    _yearRecapStats(data) {
      const asNumber = (value) => {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : 0;
      };
      const parseDate = (value) => {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
        if (!match) return null;
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
        return {
          key: `${match[1]}-${match[2]}-${match[3]}`,
          dayNumber: Math.floor(date.getTime() / 86400000),
          weekday: date.getUTCDay(),
          month
        };
      };
      const dailyByDate = new Map();
      for (const row of Array.isArray(data?.daily) ? data.daily : []) {
        const parsed = parseDate(row?.date);
        if (!parsed) continue;
        const requests = asNumber(row.requests);
        if (!requests) continue;
        dailyByDate.set(parsed.key, {
          ...parsed,
          requests,
          tokens: asNumber(row.tokens),
          promptTokens: asNumber(row.prompt_tokens),
          cachedTokens: asNumber(row.cached_tokens)
        });
      }
      const daily = [...dailyByDate.values()].sort((left, right) => left.key.localeCompare(right.key));
      if (!daily.length) return null;

      const rawSummary = data?.summary || {};
      let requests = asNumber(rawSummary.total_requests);
      let tokens = asNumber(rawSummary.total_tokens);
      let promptTokens = asNumber(rawSummary.total_prompt_tokens);
      let cachedTokens = asNumber(rawSummary.total_cached_tokens);
      if (!requests) requests = daily.reduce((sum, row) => sum + row.requests, 0);
      if (!tokens) tokens = daily.reduce((sum, row) => sum + row.tokens, 0);
      if (!promptTokens) promptTokens = daily.reduce((sum, row) => sum + row.promptTokens, 0);
      if (!cachedTokens) cachedTokens = daily.reduce((sum, row) => sum + row.cachedTokens, 0);
      if (requests <= 0) return null;

      let streak = 0;
      let currentStreak = 0;
      let previousDay = null;
      const weekdayRequests = Array(7).fill(0);
      const monthRequests = Array(12).fill(0);
      for (const row of daily) {
        currentStreak = previousDay !== null && row.dayNumber === previousDay + 1 ? currentStreak + 1 : 1;
        if (currentStreak > streak) streak = currentStreak;
        previousDay = row.dayNumber;
        weekdayRequests[row.weekday] += row.requests;
        monthRequests[row.month - 1] += row.requests;
      }
      const maxWeekdayRequests = Math.max(...weekdayRequests);
      const busiestWeekday = maxWeekdayRequests > 0 && weekdayRequests.filter((count) => count === maxWeekdayRequests).length === 1
        ? weekdayRequests.indexOf(maxWeekdayRequests)
        : null;

      const models = (Array.isArray(data?.byModel) ? data.byModel : [])
        .map((row) => ({ ...row, requests: asNumber(row.requests), tokens: asNumber(row.tokens) }))
        .filter((row) => row.requests > 0)
        .sort((left, right) => right.requests - left.requests
          || String(left.model_id || '').localeCompare(String(right.model_id || '')));
      const topModel = models[0] || null;
      const runnerUpModel = models[1] || null;
      const topModelName = topModel
        ? (String(topModel.model_name || topModel.model_id || '').trim() || t('未知模型'))
        : '';

      const rawSources = Array.isArray(data?.bySource)
        ? data.bySource
        : (Array.isArray(data?.sources) ? data.sources : []);
      const sources = rawSources
        .map((row) => ({ request_source: String(row.request_source || 'unknown'), requests: asNumber(row.requests) }))
        .filter((row) => row.requests > 0)
        .sort((left, right) => right.requests - left.requests
          || left.request_source.localeCompare(right.request_source));
      const topSource = sources[0] || null;

      const hourly = (Array.isArray(data?.hourly) ? data.hourly : [])
        .map((row) => {
          const hour = Number(row.hour);
          if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
          return { hour, requests: asNumber(row.requests) };
        })
        .filter((row) => row && row.requests > 0)
        .sort((left, right) => right.requests - left.requests || left.hour - right.hour);
      const peakHour = hourly[0] || null;
      const hourlyByHour = hourly.slice().sort((left, right) => left.hour - right.hour);
      const cacheRate = promptTokens > 0 ? cachedTokens / promptTokens * 100 : null;

      return {
        requests,
        tokens,
        promptTokens,
        cachedTokens,
        cacheRate,
        activeDays: daily.length,
        streak,
        weekdayRequests,
        busiestWeekday,
        monthRequests,
        models,
        topModel,
        runnerUpModel,
        topModelName,
        sources,
        topSource,
        peakHour,
        hourlyByHour
      };
    },

    _yearRecapBuild(year, data) {
      const summary = this._yearRecapStats(data);
      return summary ? { year, summary } : null;
    },

    _yearRecapPersona(summary) {
      if (!summary) return '';
      const peakHour = summary.peakHour?.hour;
      if (peakHour != null && (peakHour >= 22 || peakHour <= 4)) return t('夜间为主');
      if (summary.streak >= 30) return t('连续 30 天');
      if (summary.topModel && summary.models.length > 1
        && summary.topModel.requests / summary.requests >= 0.7) return t('70% 请求用同一模型');
      if (summary.activeDays >= 100) return t('活跃 100 天');
      if (summary.requests >= 1000) return t('1000 次请求');
      return t('持续使用');
    },

    async loadYearRecapCard(options = {}) {
      const host = document.getElementById('yearRecapCard');
      if (!host) return;
      const year = this._yearRecapReviewYear();
      if (!year) {
        this._yearRecapCache = null;
        host.hidden = true;
        if (typeof setHTML === 'function') setHTML(host, '');
        else host.innerHTML = '';
        this.closeYearRecapViewer?.();
        return;
      }
      const cache = this._yearRecapCache;
      if (!options.force && cache && cache.year === year && Date.now() - cache.fetchedAt < 5 * 60 * 1000) {
        this._renderYearRecapCard(cache);
        return;
      }
      if (this._yearRecapPending) {
        await this._yearRecapPending;
        return;
      }
      const pending = (async () => {
        const seq = (this._yearRecapLoadSeq = (this._yearRecapLoadSeq || 0) + 1);
        try {
          const res = await fetch(`/api/user/stats?start=${year}-01-01&end=${year}-12-31`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (seq !== this._yearRecapLoadSeq) return;
          const recap = this._yearRecapBuild(year, data);
          this._yearRecapCache = { year, fetchedAt: Date.now(), recap };
          this._renderYearRecapCard(this._yearRecapCache);
        } catch (error) {
          console.warn(t('加载年度回顾失败:'), error);
          if (this._yearRecapCache?.year === year) this._renderYearRecapCard(this._yearRecapCache);
          else if (!host.hidden) host.hidden = true;
        }
      })();
      this._yearRecapPending = pending;
      try {
        await pending;
      } finally {
        if (this._yearRecapPending === pending) this._yearRecapPending = null;
      }
    },

    _renderYearRecapCard(cache) {
      const host = document.getElementById('yearRecapCard');
      if (!host) return;
      const recap = cache?.recap;
      if (!recap) {
        host.hidden = true;
        if (typeof setHTML === 'function') setHTML(host, '');
        else host.innerHTML = '';
        this.closeYearRecapViewer?.();
        return;
      }
      const year = cache.year;
      const summary = recap.summary;
      const fmtInt = (value) => Number(value || 0).toLocaleString();
      const formatBig = (value) => (typeof this._formatBigNumber === 'function' ? this._formatBigNumber(value) : fmtInt(value));
      const esc = (value) => escapeHtml(String(value ?? ''));
      const icon = (name, size = 20) => `<span data-fluent-icon="${name}" data-fluent-size="${size}" aria-hidden="true"></span>`;
      const weekdayLabel = summary.busiestWeekday == null
        ? ''
        : [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')][summary.busiestWeekday];
      const persona = this._yearRecapPersona(summary);
      const topModel = summary.topModel;
      const topModelName = summary.topModelName || t('未知模型');
      const runnerUp = summary.runnerUpModel;
      const runnerUpName = runnerUp
        ? (String(runnerUp.model_name || runnerUp.model_id || '').trim() || t('未知模型'))
        : '';
      const topSource = summary.topSource;
      const sourceMeta = topSource
        ? (typeof this._usageRequestSourceMeta === 'function'
            ? this._usageRequestSourceMeta(topSource.request_source)
            : { label: topSource.request_source })
        : null;

      const tile = ({ tone = 'accent', glyph = '', label = '', value = '', sub = '', title = '', subTitle = '', extraClass = '' }) => `
        <div class="yr-tile${extraClass ? ` ${extraClass}` : ''}" data-tone="${tone}">
          <div class="yr-tile-head">
            <span class="yr-tile-icon" aria-hidden="true">${glyph}</span>
            <span class="yr-tile-label">${esc(label)}</span>
          </div>
          <div class="yr-tile-value"${title ? ` title="${esc(title)}"` : ''}>${value}</div>
          ${sub ? `<div class="yr-tile-sub"${subTitle ? ` title="${esc(subTitle)}"` : ''}>${sub}</div>` : ''}
        </div>`;

      const tiles = [];
      const requestSub = weekdayLabel
        ? t('最忙的{weekday}', { weekday: weekdayLabel })
        : t('共 {days} 个活跃日', { days: fmtInt(summary.activeDays) });
      tiles.push(tile({
        tone: 'orange',
        glyph: icon('flash-20-regular'),
        label: t('请求总数'),
        value: esc(fmtInt(summary.requests)),
        sub: esc(requestSub)
      }));

      tiles.push(tile({
        tone: 'teal',
        glyph: icon('cube-20-regular'),
        label: t('累计 Token'),
        value: `<span title="${esc(fmtInt(summary.tokens))}">${esc(formatBig(summary.tokens))}</span>`,
        sub: summary.cacheRate != null ? esc(t('缓存命中 {rate}%', { rate: summary.cacheRate.toFixed(1) })) : ''
      }));

      const rhythmSubParts = [];
      if (summary.streak > 1) rhythmSubParts.push(t('最长连续 {days} 天', { days: fmtInt(summary.streak) }));
      if (weekdayLabel) rhythmSubParts.push(t('最常出现在{weekday}', { weekday: weekdayLabel }));
      tiles.push(tile({
        tone: 'purple',
        glyph: icon('pulse-20-regular'),
        label: t('活跃节奏'),
        value: esc(t('{days} 天', { days: fmtInt(summary.activeDays) })),
        sub: rhythmSubParts.length ? esc(rhythmSubParts.join(' · ')) : ''
      }));

      if (topModel) {
        const modelIcon = window.ModelIcon?.modelIconHtml?.(topModel, { className: 'yr-model-icon', escape: escapeHtml })
          || icon('sparkle-20-filled', 18);
        const modelSubParts = [t('{count} 次请求', { count: fmtInt(topModel.requests) })];
        if (runnerUpName) modelSubParts.push(t('亚军 {model}', { model: runnerUpName }));
        const modelSub = modelSubParts.join(' · ');
        tiles.push(tile({
          tone: 'green',
          glyph: icon('sparkle-20-filled'),
          label: t('最爱模型'),
          value: `<span class="yr-model-name">${modelIcon}<span class="yr-model-text">${esc(topModelName)}</span></span>`,
          sub: esc(modelSub),
          title: topModelName,
          subTitle: modelSub,
          extraClass: 'yr-tile--model'
        }));
      }

      if (topSource && sourceMeta) {
        const sourceIcon = typeof this._harnessIconHtml === 'function'
          ? this._harnessIconHtml(topSource.request_source, 18)
          : icon('desktop-20-regular');
        tiles.push(tile({
          tone: 'pink',
          glyph: sourceIcon,
          label: t('常用客户端'),
          value: esc(sourceMeta.label || topSource.request_source),
          sub: esc(t('{count} 次请求', { count: fmtInt(topSource.requests) }))
        }));
      }

      if (summary.peakHour) {
        tiles.push(tile({
          tone: 'accent',
          glyph: icon('clock-20-regular'),
          label: t('最活跃时段'),
          value: esc(`${String(summary.peakHour.hour).padStart(2, '0')}:00`),
          sub: esc(t('{count} 次请求', { count: fmtInt(summary.peakHour.requests) }))
        }));
      }

      const monthMax = Math.max(0, ...summary.monthRequests);
      const peakMonthIndex = monthMax > 0 ? summary.monthRequests.indexOf(monthMax) : -1;
      const monthBars = summary.monthRequests.map((count, index) => {
        const month = index + 1;
        const percent = monthMax > 0 && count > 0 ? Math.max(8, Math.round(count / monthMax * 100)) : 0;
        const barTitle = t('{month} 月 · {count} 次请求', { month, count: fmtInt(count) });
        return `<span class="yr-month" title="${esc(barTitle)}">
          <span class="yr-month-track"><span class="yr-month-bar" style="--yr-month-fill:${percent}%"></span></span>
          <span class="yr-month-label" aria-hidden="true">${month}</span>
        </span>`;
      }).join('');

      const leadText = t('今年你发出了 {requests} 次请求，累计 {tokens} Token，最常使用 {model}。', {
        requests: fmtInt(summary.requests),
        tokens: formatBig(summary.tokens),
        model: topModelName
      });
      const monthsMeta = peakMonthIndex >= 0
        ? t('峰值 {month} 月 · {count} 次请求', { month: peakMonthIndex + 1, count: fmtInt(monthMax) })
        : '';

      const html = `
        <div class="yr-aurora" aria-hidden="true">
          <span class="yr-orb yr-orb--a"></span>
          <span class="yr-orb yr-orb--b"></span>
          <span class="yr-orb yr-orb--c"></span>
        </div>
        <div class="yr-year-mark" aria-hidden="true">${esc(year)}</div>
        <div class="yr-content">
          <div class="yr-head">
            <div class="yr-heading">
              <p class="yr-eyebrow">
                <span class="yr-sparkle" aria-hidden="true">${icon('sparkle-20-filled', 14)}</span>
                <span>${esc(t('年度回顾 · {year}', { year }))}</span>
              </p>
              <h2 class="yr-title" id="yearRecapTitle">${esc(t('你的 {year} 年度回顾', { year }))}</h2>
              <p class="yr-lead">${esc(leadText)}</p>
            </div>
            <div class="yr-badge">
              <span class="yr-badge-icon" aria-hidden="true">${icon('trophy-20-regular', 18)}</span>
              <span class="yr-badge-body">
                <span class="yr-badge-label">${esc(t('年度称号'))}</span>
                <strong class="yr-badge-value">${esc(persona)}</strong>
              </span>
            </div>
          </div>
          <div class="yr-grid" style="--yr-tile-cols:${Math.max(1, Math.min(6, tiles.length))}">${tiles.join('')}</div>
          <div class="yr-months-wrap">
            <div class="yr-months-head">
              <span class="yr-months-title">${esc(t('月度请求分布'))}</span>
              ${monthsMeta ? `<span class="yr-months-meta">${esc(monthsMeta)}</span>` : ''}
            </div>
            <div class="yr-months" role="img" aria-label="${esc(t('{year} 年各月请求分布', { year }))}">${monthBars}</div>
          </div>
          <div class="yr-foot">
            <span class="yr-foot-note">${esc(t('基于本实例 {year} 年的用量统计', { year }))}</span>
            <span class="yr-foot-actions">
              <button type="button" class="yr-open" data-yr-open="1">
                <span class="yr-open-icon" aria-hidden="true">${icon('sparkle-20-filled', 15)}</span>
                <span>${esc(t('开始回顾'))}</span>
                ${icon('arrow-right-16-regular', 16)}
              </button>
              <button type="button" class="yr-link" onclick="app.navigateTo('stats')">
                <span>${esc(t('查看完整统计'))}</span>
                ${icon('arrow-right-16-regular', 16)}
              </button>
            </span>
          </div>
        </div>`;
      if (typeof setHTML === 'function') setHTML(host, html);
      else host.innerHTML = html;
      host.hidden = false;
      host.dataset.year = String(year);
      const openBtn = host.querySelector('.yr-open');
      if (openBtn) openBtn.addEventListener('click', () => this.openYearRecapViewer(cache));
      window.CrewRouterLiquid?.requestScan?.(host);
    },

    _yearRecapBuildSlides(cache) {
      const year = cache.year;
      const s = cache?.recap?.summary || cache?.summary || {};
      const fmtInt = (value) => Number(value || 0).toLocaleString();
      const formatBig = (value) => (typeof this._formatBigNumber === 'function' ? this._formatBigNumber(value) : fmtInt(value));
      const esc = (value) => escapeHtml(String(value ?? ''));
      const icon = (name, size = 20) => `<span data-fluent-icon="${name}" data-fluent-size="${size}" aria-hidden="true"></span>`;
      const persona = this._yearRecapPersona(s);
      const topModelName = s.topModelName || t('未知模型');
      const leadText = t('今年你发出了 {requests} 次请求，累计 {tokens} Token，最常使用 {model}。', {
        requests: fmtInt(s.requests),
        tokens: formatBig(s.tokens),
        model: topModelName
      });
      const modelIconHtml = (row, className) => (window.ModelIcon?.modelIconHtml?.(row, { className, escape: escapeHtml }) || icon('sparkle-20-filled', 18));
      const sourceMeta = (source) => (typeof this._usageRequestSourceMeta === 'function'
        ? this._usageRequestSourceMeta(source)
        : { label: source, color: 'var(--lg-accent)' });
      const sourceIcon = (source, size) => (typeof this._harnessIconHtml === 'function'
        ? this._harnessIconHtml(source, size)
        : icon('desktop-20-regular', size));
      const slides = [];

      slides.push({
        id: 'cover',
        html: `
          <span class="yr-slide-cover-mark" aria-hidden="true">${esc(year)}</span>
          <p class="yr-slide-kicker"><span class="yr-slide-kicker-icon" aria-hidden="true">${icon('sparkle-20-filled', 14)}</span><span>${esc(t('年度回顾 · {year}', { year }))}</span></p>
          <h2 class="yr-slide-title">${esc(t('你的 {year} 年度回顾', { year }))}</h2>
          <p class="yr-slide-lead">${esc(leadText)}</p>
          <div class="yr-slide-persona">
            <span class="yr-slide-persona-icon" aria-hidden="true">${icon('trophy-20-regular', 20)}</span>
            <span class="yr-slide-persona-body">
              <span class="yr-slide-persona-label">${esc(t('年度称号'))}</span>
              <strong>${esc(persona)}</strong>
            </span>
          </div>
          <p class="yr-slide-hint">${esc(t('轻触「下一页」或按 → 键，一页页回看你的 {year}。', { year }))}</p>`
      });

      const avgPerDay = s.activeDays > 0 ? s.requests / s.activeDays : 0;
      const avgLabel = avgPerDay >= 10 ? fmtInt(Math.round(avgPerDay)) : avgPerDay.toFixed(1);
      const streakSub = s.streak > 1 ? t('最长连续 {days} 天', { days: fmtInt(s.streak) }) : '';
      slides.push({
        id: 'numbers',
        html: `
          <p class="yr-slide-kicker">${esc(t('年度回顾 · {year}', { year }))}</p>
          <h2 class="yr-slide-title">${esc(t('这一年，你发出了 {requests} 次请求', { requests: fmtInt(s.requests) }))}</h2>
          <div class="yr-slide-stats">
            <div class="yr-slide-stat" data-tone="orange">
              <span class="yr-slide-stat-icon" aria-hidden="true">${icon('flash-20-regular')}</span>
              <span class="yr-slide-stat-label">${esc(t('请求总数'))}</span>
              <strong class="yr-slide-stat-value">${esc(fmtInt(s.requests))}</strong>
              <span class="yr-slide-stat-sub">${esc(t('平均每个活跃日 {count} 次请求', { count: avgLabel }))}</span>
            </div>
            <div class="yr-slide-stat" data-tone="teal">
              <span class="yr-slide-stat-icon" aria-hidden="true">${icon('cube-20-regular')}</span>
              <span class="yr-slide-stat-label">${esc(t('累计 Token'))}</span>
              <strong class="yr-slide-stat-value" title="${esc(fmtInt(s.tokens))}">${esc(formatBig(s.tokens))}</strong>
              ${s.cacheRate != null ? `<span class="yr-slide-stat-sub">${esc(t('缓存命中 {rate}%', { rate: s.cacheRate.toFixed(1) }))}</span>` : ''}
            </div>
            <div class="yr-slide-stat" data-tone="purple">
              <span class="yr-slide-stat-icon" aria-hidden="true">${icon('pulse-20-regular')}</span>
              <span class="yr-slide-stat-label">${esc(t('活跃节奏'))}</span>
              <strong class="yr-slide-stat-value">${esc(t('{days} 天', { days: fmtInt(s.activeDays) }))}</strong>
              ${streakSub ? `<span class="yr-slide-stat-sub">${esc(streakSub)}</span>` : ''}
            </div>
          </div>`
      });

      const weekdayLabels = [t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六'), t('周日')];
      const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
      const weekdayMax = Math.max(0, ...s.weekdayRequests);
      const weekdayBars = weekdayOrder.map((weekday, index) => {
        const count = s.weekdayRequests[weekday] || 0;
        const percent = weekdayMax > 0 && count > 0 ? Math.max(6, Math.round(count / weekdayMax * 100)) : 0;
        const label = weekdayLabels[index];
        return `<span class="yr-slide-weekday" title="${esc(t('{weekday} · {count} 次请求', { weekday: label, count: fmtInt(count) }))}">
          <span class="yr-slide-weekday-track"><span class="yr-slide-weekday-bar" style="--yr-slide-fill:${percent}%;--yr-slide-i:${index}"></span></span>
          <span class="yr-slide-weekday-label">${esc(label)}</span>
        </span>`;
      }).join('');
      const rhythmFacts = [];
      if (s.streak > 1) rhythmFacts.push(t('最长连续 {days} 天', { days: fmtInt(s.streak) }));
      if (s.busiestWeekday != null) {
        const busiestLabel = [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')][s.busiestWeekday];
        rhythmFacts.push(t('最常出现在{weekday}', { weekday: busiestLabel }));
      }
      slides.push({
        id: 'rhythm',
        html: `
          <p class="yr-slide-kicker">${esc(t('活跃节奏'))}</p>
          <h2 class="yr-slide-title">${esc(t('你活跃了 {days} 天', { days: fmtInt(s.activeDays) }))}</h2>
          ${rhythmFacts.length ? `<p class="yr-slide-lead">${esc(rhythmFacts.join(' · '))}</p>` : ''}
          <div class="yr-slide-weekdays" role="img" aria-label="${esc(t('星期请求分布'))}">${weekdayBars}</div>`
      });

      if (s.topModel) {
        const top = s.topModel;
        const share = s.requests > 0 ? Math.round(top.requests / s.requests * 100) : 0;
        const modelRows = s.models.slice(0, 3).map((row, index) => {
          const name = String(row.model_name || row.model_id || '').trim() || t('未知模型');
          const percent = top.requests > 0 ? Math.max(8, Math.round(row.requests / top.requests * 100)) : 0;
          return `<div class="yr-slide-bar-row" data-rank="${index + 1}">
            <span class="yr-slide-bar-icon" aria-hidden="true">${modelIconHtml(row, 'yr-slide-model-icon')}</span>
            <span class="yr-slide-bar-main">
              <span class="yr-slide-bar-head">
                <span class="yr-slide-bar-name" title="${esc(name)}">${esc(name)}</span>
                <span class="yr-slide-bar-value">${esc(t('{count} 次请求', { count: fmtInt(row.requests) }))}</span>
              </span>
              <span class="yr-slide-bar-track"><span class="yr-slide-bar-fill" style="--yr-slide-fill:${percent}%;--yr-slide-i:${index}"></span></span>
            </span>
          </div>`;
        }).join('');
        const runnerUp = s.runnerUpModel;
        const runnerUpName = runnerUp ? (String(runnerUp.model_name || runnerUp.model_id || '').trim() || t('未知模型')) : '';
        const modelLeadParts = [t('占全年请求的 {percent}%', { percent: share })];
        if (runnerUpName) modelLeadParts.push(t('亚军 {model}', { model: runnerUpName }));
        slides.push({
          id: 'model',
          html: `
            <p class="yr-slide-kicker">${esc(t('最爱模型'))}</p>
            <div class="yr-slide-model-hero">
              <span class="yr-slide-model-avatar" aria-hidden="true">${modelIconHtml(top, 'yr-slide-model-hero-icon')}</span>
              <div class="yr-slide-model-copy">
                <h2 class="yr-slide-title">${esc(topModelName)}</h2>
                <p class="yr-slide-lead">${esc(modelLeadParts.join(' · '))}</p>
              </div>
            </div>
            <div class="yr-slide-bars">${modelRows}</div>`
        });
      }

      if (s.topSource) {
        const topSource = s.topSource;
        const topMeta = sourceMeta(topSource.request_source);
        const sourceRows = (s.sources || []).slice(0, 5).map((row, index) => {
          const meta = sourceMeta(row.request_source);
          const percent = topSource.requests > 0 ? Math.max(8, Math.round(row.requests / topSource.requests * 100)) : 0;
          return `<div class="yr-slide-bar-row">
            <span class="yr-slide-bar-icon" aria-hidden="true">${sourceIcon(row.request_source, 18)}</span>
            <span class="yr-slide-bar-main">
              <span class="yr-slide-bar-head">
                <span class="yr-slide-bar-name" title="${esc(meta.label || row.request_source)}">${esc(meta.label || row.request_source)}</span>
                <span class="yr-slide-bar-value">${esc(t('{count} 次请求', { count: fmtInt(row.requests) }))}</span>
              </span>
              <span class="yr-slide-bar-track"><span class="yr-slide-bar-fill" style="--yr-slide-fill:${percent}%;--yr-slide-i:${index}"></span></span>
            </span>
          </div>`;
        }).join('');
        slides.push({
          id: 'source',
          html: `
            <p class="yr-slide-kicker">${esc(t('常用客户端'))}</p>
            <div class="yr-slide-model-hero">
              <span class="yr-slide-model-avatar" aria-hidden="true">${sourceIcon(topSource.request_source, 32)}</span>
              <div class="yr-slide-model-copy">
                <h2 class="yr-slide-title">${esc(topMeta.label || topSource.request_source)}</h2>
                <p class="yr-slide-lead">${esc(t('{count} 次请求', { count: fmtInt(topSource.requests) }))}</p>
              </div>
            </div>
            <div class="yr-slide-bars">${sourceRows}</div>`
        });
      }

      if (s.peakHour) {
        const hourlyRows = Array.isArray(s.hourlyByHour) ? s.hourlyByHour : [];
        const hourMax = Math.max(s.peakHour.requests, ...hourlyRows.map((row) => row.requests));
        const hourBars = Array.from({ length: 24 }, (_, hour) => {
          const row = hourlyRows.find((item) => item.hour === hour);
          const count = row ? row.requests : 0;
          const percent = hourMax > 0 && count > 0 ? Math.max(6, Math.round(count / hourMax * 100)) : 0;
          const label = hour % 6 === 0 ? String(hour).padStart(2, '0') : '';
          return `<span class="yr-slide-hour" title="${esc(t('{hour} 点 · {count} 次请求', { hour, count: fmtInt(count) }))}">
            <span class="yr-slide-hour-track"><span class="yr-slide-hour-bar${hour === s.peakHour.hour ? ' is-peak' : ''}" style="--yr-slide-fill:${percent}%;--yr-slide-i:${hour}"></span></span>
            <span class="yr-slide-hour-label" aria-hidden="true">${esc(label)}</span>
          </span>`;
        }).join('');
        slides.push({
          id: 'hour',
          html: `
            <p class="yr-slide-kicker">${esc(t('最活跃时段'))}</p>
            <h2 class="yr-slide-title">${esc(`${String(s.peakHour.hour).padStart(2, '0')}:00`)}</h2>
            <p class="yr-slide-lead">${esc(t('此时段共 {count} 次请求', { count: fmtInt(s.peakHour.requests) }))}</p>
            <div class="yr-slide-hours" role="img" aria-label="${esc(t('最活跃时段'))}">${hourBars}</div>`
        });
      }

      const monthMax = Math.max(0, ...s.monthRequests);
      const peakMonthIndex = monthMax > 0 ? s.monthRequests.indexOf(monthMax) : -1;
      const monthBars = s.monthRequests.map((count, index) => {
        const month = index + 1;
        const percent = monthMax > 0 && count > 0 ? Math.max(6, Math.round(count / monthMax * 100)) : 0;
        return `<span class="yr-slide-month" title="${esc(t('{month} 月 · {count} 次请求', { month, count: fmtInt(count) }))}">
          <span class="yr-slide-month-track"><span class="yr-slide-month-bar" style="--yr-slide-fill:${percent}%;--yr-slide-i:${index}"></span></span>
          <span class="yr-slide-month-label" aria-hidden="true">${month}</span>
        </span>`;
      }).join('');
      const monthsMeta = peakMonthIndex >= 0
        ? t('峰值 {month} 月 · {count} 次请求', { month: peakMonthIndex + 1, count: fmtInt(monthMax) })
        : '';
      slides.push({
        id: 'months',
        html: `
          <p class="yr-slide-kicker">${esc(t('月度请求分布'))}</p>
          ${monthsMeta ? `<p class="yr-slide-lead">${esc(monthsMeta)}</p>` : ''}
          <div class="yr-slide-months" role="img" aria-label="${esc(t('{year} 年各月请求分布', { year }))}">${monthBars}</div>`
      });

      slides.push({
        id: 'farewell',
        html: `
          <p class="yr-slide-kicker"><span class="yr-slide-kicker-icon" aria-hidden="true">${icon('sparkle-20-filled', 14)}</span><span>${esc(t('年度回顾 · {year}', { year }))}</span></p>
          <h2 class="yr-slide-title">${esc(t('你的 {year} 年度回顾', { year }))}</h2>
          <p class="yr-slide-lead">${esc(t('{year} 年：{persona}。', { year, persona }))}</p>
          <p class="yr-slide-lead">${esc(leadText)}</p>
          <div class="yr-slide-actions">
            <button type="button" class="yr-viewer-cta" data-yr-action="stats"><span>${esc(t('查看完整统计'))}</span></button>
            <button type="button" class="yr-viewer-cta yr-viewer-cta--primary" data-yr-action="close"><span>${esc(t('完成'))}</span></button>
          </div>`
      });

      return slides;
    },

    _renderYearRecapViewer() {
      const viewer = document.getElementById('yearRecapViewer');
      const state = this._yearRecapViewer;
      if (!viewer || !state) return;
      const { cache, slides } = state;
      const year = cache.year;
      const total = slides.length;
      if (!total) return;
      const index = Math.max(0, Math.min(total - 1, Number.isFinite(state.index) ? state.index : 0));
      state.index = index;
      const esc = (value) => escapeHtml(String(value ?? ''));
      const icon = (name, size = 20) => `<span data-fluent-icon="${name}" data-fluent-size="${size}" aria-hidden="true"></span>`;
      const slidesHtml = slides.map((slide, slideIndex) => {
        const active = slideIndex === index;
        return `<section class="yr-slide yr-slide--${esc(slide.id)}${active ? ' is-active' : ''}" data-yr-slide="${esc(slide.id)}"${active ? '' : ' aria-hidden="true"'}>${slide.html}</section>`;
      }).join('');
      const dotsHtml = slides.map((slide, slideIndex) => {
        const active = slideIndex === index;
        return `<button type="button" class="yr-dot${active ? ' is-active' : ''}" data-yr-action="go" data-yr-index="${slideIndex}" aria-label="${esc(t('第 {index} 页', { index: slideIndex + 1 }))}"${active ? ' aria-current="step"' : ''}></button>`;
      }).join('');
      const last = index === total - 1;
      const html = `
        <div class="yr-viewer-scrim" aria-hidden="true"></div>
        <div class="yr-viewer-panel" data-liquid-panel tabindex="-1">
          <div class="yr-viewer-aurora" aria-hidden="true">
            <span class="yr-viewer-orb yr-viewer-orb--a"></span>
            <span class="yr-viewer-orb yr-viewer-orb--b"></span>
            <span class="yr-viewer-orb yr-viewer-orb--c"></span>
          </div>
          <header class="yr-viewer-head">
            <span class="yr-viewer-brand">
              <span class="yr-viewer-brand-icon" aria-hidden="true">${icon('sparkle-20-filled', 14)}</span>
              <span>${esc(t('年度回顾 · {year}', { year }))}</span>
            </span>
            <span class="yr-viewer-count" aria-live="polite">${index + 1} / ${total}</span>
            <button type="button" class="yr-viewer-close" data-yr-action="close" aria-label="${esc(t('关闭'))}">${icon('dismiss-20-regular', 20)}</button>
          </header>
          <div class="yr-viewer-progress" aria-hidden="true"><span style="--yr-progress:${Math.round((index + 1) / total * 100)}%"></span></div>
          <div class="yr-viewer-stage">${slidesHtml}</div>
          <footer class="yr-viewer-foot">
            <button type="button" class="yr-viewer-nav" data-yr-action="prev"${index === 0 ? ' disabled' : ''}>${icon('chevron-left-16-regular', 16)}<span>${esc(t('上一页'))}</span></button>
            <div class="yr-viewer-dots" role="group" aria-label="${esc(t('回顾页码'))}">${dotsHtml}</div>
            <button type="button" class="yr-viewer-nav yr-viewer-nav--next" data-yr-action="next">${last ? `<span>${esc(t('完成'))}</span>${icon('checkmark-16-regular', 16)}` : `<span>${esc(t('下一页'))}</span>${icon('chevron-right-16-regular', 16)}`}</button>
          </footer>
        </div>`;
      if (typeof setHTML === 'function') setHTML(viewer, html);
      else viewer.innerHTML = html;
      viewer.setAttribute('aria-label', t('你的 {year} 年度回顾', { year }));
      viewer.dataset.year = String(year);
      if (!viewer.dataset.dir) viewer.dataset.dir = 'next';
    },

    _showYearRecapSlide(index) {
      const viewer = document.getElementById('yearRecapViewer');
      const state = this._yearRecapViewer;
      if (!viewer || !state) return;
      const total = state.slides.length;
      if (!total) return;
      const previous = Number.isFinite(state.index) ? state.index : 0;
      const next = Math.max(0, Math.min(total - 1, Number.isFinite(index) ? index : 0));
      viewer.dataset.dir = next < previous ? 'prev' : 'next';
      state.index = next;
      const slides = [...viewer.querySelectorAll('.yr-slide')];
      slides.forEach((slide, slideIndex) => {
        const active = slideIndex === next;
        slide.classList.toggle('is-active', active);
        if (active) slide.removeAttribute('aria-hidden');
        else slide.setAttribute('aria-hidden', 'true');
      });
      const dots = [...viewer.querySelectorAll('.yr-dot')];
      dots.forEach((dot, dotIndex) => {
        const active = dotIndex === next;
        dot.classList.toggle('is-active', active);
        if (active) dot.setAttribute('aria-current', 'step');
        else dot.removeAttribute('aria-current');
      });
      const count = viewer.querySelector('.yr-viewer-count');
      if (count) count.textContent = `${next + 1} / ${total}`;
      const progress = viewer.querySelector('.yr-viewer-progress > span');
      if (progress) progress.style.setProperty('--yr-progress', `${Math.round((next + 1) / total * 100)}%`);
      const prev = viewer.querySelector('[data-yr-action="prev"]');
      if (prev) prev.disabled = next === 0;
      const nextBtn = viewer.querySelector('[data-yr-action="next"]');
      if (nextBtn) {
        const last = next === total - 1;
        const label = nextBtn.querySelector('span');
        if (label) label.textContent = last ? t('完成') : t('下一页');
        const iconHost = nextBtn.querySelector('[data-fluent-icon]');
        if (iconHost) iconHost.setAttribute('data-fluent-icon', last ? 'checkmark-16-regular' : 'chevron-right-16-regular');
      }
    },

    _yearRecapStep(delta) {
      const state = this._yearRecapViewer;
      if (!state) return;
      const total = state.slides.length;
      const next = state.index + delta;
      if (next < 0 || next >= total) return;
      this._showYearRecapSlide(next);
    },

    _handleYearRecapViewerKeydown(event) {
      const state = this._yearRecapViewer;
      const viewer = document.getElementById('yearRecapViewer');
      if (!state || !viewer || viewer.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        this.closeYearRecapViewer();
        return;
      }
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        this._yearRecapStep(1);
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        this._yearRecapStep(-1);
      }
    },

    _bindYearRecapViewer(viewer) {
      viewer.onclick = (event) => {
        const target = event.target;
        if (target === viewer || target?.classList?.contains?.('yr-viewer-scrim')) {
          this.closeYearRecapViewer();
          return;
        }
        const actionEl = target?.closest?.('[data-yr-action]');
        if (!actionEl || !viewer.contains(actionEl)) return;
        const action = actionEl.dataset.yrAction;
        if (action === 'close') {
          this.closeYearRecapViewer();
        } else if (action === 'stats') {
          this.closeYearRecapViewer();
          this.navigateTo?.('stats');
        } else if (action === 'prev') {
          this._yearRecapStep(-1);
        } else if (action === 'next') {
          const state = this._yearRecapViewer;
          if (!state) return;
          if (state.index >= state.slides.length - 1) this.closeYearRecapViewer();
          else this._showYearRecapSlide(state.index + 1);
        } else if (action === 'go') {
          this._showYearRecapSlide(Number(actionEl.dataset.yrIndex));
        }
      };
      viewer.ontouchstart = (event) => {
        this._yearRecapTouchX = event.touches?.[0]?.clientX ?? null;
      };
      viewer.ontouchend = (event) => {
        const startX = this._yearRecapTouchX;
        this._yearRecapTouchX = null;
        const endX = event.changedTouches?.[0]?.clientX;
        if (startX == null || endX == null) return;
        const delta = endX - startX;
        if (Math.abs(delta) < 48) return;
        this._yearRecapStep(delta < 0 ? 1 : -1);
      };
    },

    _lockYearRecapScroll() {
      if (this._yearRecapScrollLock) return;
      const html = document.documentElement;
      const body = document.body;
      if (!html || !body) return;
      this._yearRecapScrollLock = {
        htmlOverflow: html.style.overflow,
        bodyOverflow: body.style.overflow
      };
      html.style.overflow = 'hidden';
      body.style.overflow = 'hidden';
    },

    _unlockYearRecapScroll() {
      const lock = this._yearRecapScrollLock;
      this._yearRecapScrollLock = null;
      if (!lock) return;
      const html = document.documentElement;
      const body = document.body;
      if (html) html.style.overflow = lock.htmlOverflow || '';
      if (body) body.style.overflow = lock.bodyOverflow || '';
    },

    openYearRecapViewer(cache) {
      const recap = cache?.recap;
      if (!recap) return;
      let viewer = document.getElementById('yearRecapViewer');
      if (!viewer) {
        viewer = document.createElement('div');
        viewer.id = 'yearRecapViewer';
        viewer.className = 'yr-viewer';
        viewer.hidden = true;
        viewer.setAttribute('role', 'dialog');
        viewer.setAttribute('aria-modal', 'true');
        document.body.appendChild(viewer);
      }
      const alreadyOpen = !!(this._yearRecapViewer && !viewer.hidden);
      const previousFocus = alreadyOpen ? this._yearRecapViewer.previousFocus : document.activeElement;
      const slides = this._yearRecapBuildSlides(cache);
      if (!slides.length) return;
      this._yearRecapViewer = { cache, slides, index: 0, previousFocus };
      viewer.dataset.dir = 'next';
      this._bindYearRecapViewer(viewer);
      this._renderYearRecapViewer();
      viewer.hidden = false;
      viewer.classList.add('is-open');
      if (!alreadyOpen) this._lockYearRecapScroll();
      if (!this._yearRecapKeydownHandler) {
        this._yearRecapKeydownHandler = (event) => this._handleYearRecapViewerKeydown(event);
      }
      document.addEventListener('keydown', this._yearRecapKeydownHandler, true);
      window.CrewRouterLiquid?.requestScan?.(viewer);
      const panel = viewer.querySelector('.yr-viewer-panel');
      if (panel && typeof panel.focus === 'function') {
        try { panel.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
      }
    },

    closeYearRecapViewer() {
      const viewer = document.getElementById('yearRecapViewer');
      const state = this._yearRecapViewer;
      if (!viewer || !state) return;
      viewer.hidden = true;
      viewer.classList.remove('is-open');
      if (this._yearRecapKeydownHandler) {
        document.removeEventListener('keydown', this._yearRecapKeydownHandler, true);
      }
      this._unlockYearRecapScroll();
      this._yearRecapViewer = null;
      const focusTarget = state.previousFocus;
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
      }
    },
  });

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('i18n:ready', () => {
      const app = window.app;
      if (!app || !app._yearRecapCache) return;
      if (typeof app._renderYearRecapCard === 'function') app._renderYearRecapCard(app._yearRecapCache);
      const viewer = document.getElementById('yearRecapViewer');
      if (app._yearRecapViewer && viewer && !viewer.hidden && typeof app._yearRecapBuildSlides === 'function') {
        const previousIndex = app._yearRecapViewer.index;
        app._yearRecapViewer.slides = app._yearRecapBuildSlides(app._yearRecapViewer.cache);
        app._yearRecapViewer.index = Math.max(0, Math.min(previousIndex, app._yearRecapViewer.slides.length - 1));
        if (typeof app._renderYearRecapViewer === 'function') app._renderYearRecapViewer();
      }
    });
  }
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
