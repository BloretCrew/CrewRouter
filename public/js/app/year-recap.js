// public/js/app/year-recap.js — 模型库顶部年度回顾卡（Liquid Glass / 晶液）
// 学习 Codex 的年度回顾（Year Recap）：把一年里最值得回看的数字做成一张卡片。
// 数据只取用户在本实例的 /api/user/stats 年度聚合，不设账号、季节或最低用量门槛；
// 这一年只要有过请求就会显示。
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _yearRecapReviewYear(now = new Date()) {
      const year = now.getFullYear();
      // 十二月展示当年（临近结束的年度）；其余月份展示最近一个已结束的年度。
      return now.getMonth() === 11 ? year : year - 1;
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
        topSource,
        peakHour
      };
    },

    _yearRecapBuild(year, data) {
      const summary = this._yearRecapStats(data);
      return summary ? { year, summary } : null;
    },

    _yearRecapPersona(summary) {
      if (!summary) return '';
      const peakHour = summary.peakHour?.hour;
      if (peakHour != null && (peakHour >= 22 || peakHour <= 4)) return t('深宵筑梦者');
      if (summary.streak >= 30) return t('全勤选手');
      if (summary.topModel && summary.models.length > 1
        && summary.topModel.requests / summary.requests >= 0.7) return t('专一选手');
      if (summary.activeDays >= 100) return t('日常搭子');
      if (summary.requests >= 1000) return t('高产创作者');
      return t('持续创作者');
    },

    async loadYearRecapCard(options = {}) {
      const host = document.getElementById('yearRecapCard');
      if (!host) return;
      const year = this._yearRecapReviewYear();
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
            <button type="button" class="yr-link" onclick="app.navigateTo('stats')">
              <span>${esc(t('查看完整统计'))}</span>
              ${icon('arrow-right-16-regular', 16)}
            </button>
          </div>
        </div>`;
      if (typeof setHTML === 'function') setHTML(host, html);
      else host.innerHTML = html;
      host.hidden = false;
      host.dataset.year = String(year);
      window.CrewRouterLiquid?.requestScan?.(host);
    }
  });

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('i18n:ready', () => {
      const app = window.app;
      if (app && app._yearRecapCache && typeof app._renderYearRecapCard === 'function') {
        app._renderYearRecapCard(app._yearRecapCache);
      }
    });
  }
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
