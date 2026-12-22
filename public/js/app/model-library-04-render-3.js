// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
_renderModelUptimeSlot(modelId, modelName) {
      this._purgeStaleUptimeCache();
      const cached = this._uptimeCache && this._uptimeCache[modelId];
      const nameAttr = escapeHtml(modelName || modelId || '');
      const idAttr = escapeHtml(modelId || '');
      if (cached) {
        return this._renderModelUptimeCompact(modelId, modelName, cached);
      }
      const n = this._uptimeSlotCount || 96;
      return `<div class="model-uptime" data-uptime-model="${idAttr}" data-uptime-name="${nameAttr}" title="${t('加载调用状态...')}" onclick="if(event.target.closest('.ml-card-uptime-head')){event.stopPropagation();app.showModelUptimeDetailFromEl(this)}">
        <div class="model-uptime-spark">${Array(n).fill('<span class="model-uptime-bar none"></span>').join('')}</div>
        <span class="model-uptime-pct">—</span>
      </div>`;
    },

    // 在线率 → fill 变体；Outage / &lt;99% 破例用 ml-uptime-danger 覆盖（不用 Blora danger 变体）

    _libraryUptimeFillState(summary) {
      const label = summary?.label || '';
      if (label === 'Normal') return { variant: 'success', danger: false };
      if (label === 'Degraded') return { variant: 'info', danger: false };
      if (label === 'Outage') return { variant: '', danger: true };
      if (label === 'No data' || !summary || summary.uptime_pct == null) return { variant: 'neutral', danger: false };
      const pct = Number(summary.uptime_pct);
      if (!Number.isFinite(pct)) return { variant: 'neutral', danger: false };
      if (pct >= 99.5) return { variant: 'success', danger: false };
      if (pct >= 99.0) return { variant: 'info', danger: false };
      return { variant: '', danger: true };
    },

    // 控制台模型库：细进度条 + 右侧数值

    _renderLibraryUptime(modelId, modelName, summary, opts = {}) {
      // page2-step2b：在线率是 24h 时间线（每 15 分钟一格），不是单条进度条
      const pctNum = summary?.uptime_pct == null ? null : Number(summary.uptime_pct);
      const pct = pctNum == null || !Number.isFinite(pctNum) ? '—' : `${pctNum.toFixed(2)}%`;
      const n = this._uptimeSlotCount || 96;
      const spark = Array.isArray(summary?.spark) ? summary.spark.slice(-n) : [];
      let slots = spark.length < n ? Array(n - spark.length).fill('none').concat(spark) : spark;
      // 模型卡宽度有限：每 4 格（1 小时）合并成一格，取最差状态
      const group = opts.compact ? 4 : 1;
      if (group > 1) {
        const rank = { none: 0, ok: 1, degraded: 2, outage: 3 };
        const merged = [];
        for (let i = 0; i < slots.length; i += group) {
          const chunk = slots.slice(i, i + group);
          const real = chunk.filter(x => x && x !== 'none');
          merged.push(real.length ? real.reduce((a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a)) : 'none');
        }
        slots = merged;
      }
      const allowed = new Set(['ok', 'degraded', 'outage', 'none']);
      const slotMs = 15 * 60 * 1000;
      const end = Math.floor(Date.now() / slotMs) * slotMs;
      const label = { ok: t('正常'), degraded: t('降级'), outage: t('故障'), none: t('无数据') };
      const hhmm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const segs = slots.map((st, i) => {
        const k = allowed.has(st) ? st : 'none';
        const span = slotMs * group;
        const from = new Date(end + slotMs - (slots.length - i) * span);
        const to = new Date(from.getTime() + span);
        return `<span class="blora-tooltip ml-uptime-seg-wrap" tabindex="-1"><span class="ml-uptime-seg" data-status="${k}"></span><span class="blora-tooltip__bubble" role="tooltip">${hhmm(from)}–${hhmm(to)} · ${escapeHtml(label[k])}</span></span>`;
      }).join('');
      const { danger } = this._libraryUptimeFillState(summary);
      if (opts.card) {
        const label = escapeHtml(t('近 24 小时可用率'));
        return `<div role="button" tabindex="0" class="ml-model-uptime ml-card-uptime${danger ? ' is-danger' : ''}" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" aria-label="${label} ${escapeHtml(pct)}" title="${label}" onclick="if(event.target.closest('.ml-card-uptime-head')){event.stopPropagation();app.showModelUptimeDetailFromEl(this)}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();app.showModelUptimeDetailFromEl(this)}">
          <span class="ml-card-uptime-head"><span>${label}</span><strong class="ml-model-uptime-pct">${escapeHtml(pct)}</strong></span>
          <span class="ml-uptime-track" aria-hidden="true">${segs}</span>
        </button>`;
      }
      return `<div class="ml-model-uptime ml-uptime-timeline${danger ? ' is-danger' : ''}" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" onclick="if(event.target.closest('.ml-card-uptime-head')){event.stopPropagation();app.showModelUptimeDetailFromEl(this)}">
        <div class="ml-uptime-track" role="img" aria-label="${escapeHtml(t('近 24 小时调用状态'))} ${escapeHtml(pct)}">${segs}</div>
        <div class="ml-uptime-axis"><span>${escapeHtml(t('24 小时前'))}</span><span class="ml-uptime-axis-end">${!opts.compact && this._libraryIsDemo ? `<span class="blora-tag ml-demo-tag" data-variant="neutral">${t('示例数据')}</span>` : ''}<span>${escapeHtml(t('现在'))}</span></span></div>
        <span class="ml-uptime-meta"><span class="ml-model-uptime-pct">${escapeHtml(pct)}</span></span>
      </div>`;
    },

    _renderModelUptimeCompact(modelId, modelName, summary) {
      const spark = Array.isArray(summary?.spark) ? summary.spark : [];
      const n = this._uptimeSlotCount || 96;
      const bars = spark.length ? spark.slice(-n) : Array(n).fill('none');
      const barHtml = bars
        .map(s => `<span class="model-uptime-bar ${escapeHtml(s || 'none')}"></span>`)
        .join('');
      const pct = summary?.uptime_pct == null ? '—' : `${Number(summary.uptime_pct).toFixed(2)}%`;
      const label = summary?.label || 'No data';
      let checkClass = 'muted';
      if (label === 'Normal') checkClass = '';
      else if (label === 'Degraded') checkClass = 'warn';
      else if (label === 'Outage') checkClass = 'bad';
      const checkSvg = label === 'No data'
        ? ''
        : `<span class="model-uptime-check ${checkClass}" title="${escapeHtml(label)}">${this._libIcon('checkmark', 10)}</span>`;
      return `<div class="model-uptime" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" onclick="if(event.target.closest('.ml-card-uptime-head')){event.stopPropagation();app.showModelUptimeDetailFromEl(this)}">
        <div class="model-uptime-spark">${barHtml}</div>
        <span class="model-uptime-pct">${escapeHtml(pct)}</span>
        ${checkSvg}
      </div>`;
    },

    showModelUptimeDetailFromEl(el) {
      if (!el) return;
      const modelId = el.getAttribute('data-uptime-model') || '';
      const modelName = el.getAttribute('data-uptime-name') || modelId;
      const model = this._getLibraryModelInfoLookup?.()?.get(String(modelId || ''))?.model || null;
      return this.showModelUptimeDetail(modelId, model || modelName);
    },

    async _loadModelUptimeForIds(modelIds) {
      const ids = [...new Set((modelIds || []).filter(Boolean).map(String))];
      if (!ids.length) return;
      this._purgeStaleUptimeCache();
      if (!this._uptimeCache) this._uptimeCache = {};
      if (!this._uptimeRequests) this._uptimeRequests = new Map();
      const missing = ids.filter(id => !this._uptimeCache[id]);
      if (!missing.length) {
        this._applyUptimeCacheToDom(ids);
        return;
      }
      const batchSize = 50;
      for (let i = 0; i < missing.length; i += batchSize) {
        const requested = missing.slice(i, i + batchSize);
        const batch = requested.filter(id => !this._uptimeRequests.has(id));
        if (!batch.length) {
          await Promise.all(requested.map(id => this._uptimeRequests.get(id)).filter(Boolean));
          continue;
        }
        const request = (async () => {
          try {
            const res = await fetch(`/api/user/models/uptime?ids=${encodeURIComponent(batch.join(','))}&days=${this._uptimeDays}`);
            if (!res.ok) return;
            const data = await res.json();
            const items = data.items || {};
            for (const id of batch) {
              this._uptimeCache[id] = items[id] || {
                uptime_pct: null, label: 'No data', total_success: 0, total_fail: 0, spark: []
              };
            }
            this._uptimeCacheFetchedAt = Date.now();
          } catch (e) {
            console.warn(t('[uptime] 批量加载失败'), e);
          } finally {
            for (const id of batch) this._uptimeRequests.delete(id);
          }
        })();
        for (const id of batch) this._uptimeRequests.set(id, request);
        await request;
      }
      this._applyUptimeCacheToDom(ids);
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
