// public/js/admin/gateway-console.js — 管理端网关运行台（自身网关状态、Key 用量、最近请求、模型暴露与路由统计）
(function (parts) {
  'use strict';
  const esc = value => (typeof escapeHtml === 'function' ? escapeHtml(value == null ? '' : String(value)) : String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const fmtMs = value => (value == null || !Number.isFinite(Number(value)) ? '-' : `${Math.round(Number(value)).toLocaleString('zh-CN')}ms`);
  const fmtNum = value => Number(value || 0).toLocaleString('zh-CN');
  const statusBadge = status => {
    const cls = status === 'success' ? 'ok' : status === 'rejected' ? 'warn' : status === 'failed' || status === 'timeout' ? 'danger' : '';
    return `<span class="gc-badge ${cls}">${esc(status || '-')}</span>`;
  };
  const httpBadge = code => {
    const n = Number(code);
    if (!Number.isFinite(n) || !n) return '<span class="gc-muted">-</span>';
    const cls = n >= 500 ? 'danger' : n >= 400 ? 'warn' : 'ok';
    return `<span class="gc-badge ${cls}">${n}</span>`;
  };

  Object.assign(parts, {
    _gatewayConsoleQuery() {
      const val = id => String(document.getElementById(id)?.value || '').trim();
      const params = new URLSearchParams();
      if (val('gatewayConsoleFilterUser')) params.set('user', val('gatewayConsoleFilterUser'));
      if (val('gatewayConsoleFilterModel')) params.set('model', val('gatewayConsoleFilterModel'));
      if (val('gatewayConsoleFilterProvider')) params.set('provider', val('gatewayConsoleFilterProvider'));
      if (val('gatewayConsoleFilterStatus')) params.set('status', val('gatewayConsoleFilterStatus'));
      if (val('gatewayConsoleFilterRetried')) params.set('retried', val('gatewayConsoleFilterRetried'));
      return params;
    },

    clearGatewayConsoleFilters() {
      ['gatewayConsoleFilterUser', 'gatewayConsoleFilterModel', 'gatewayConsoleFilterProvider'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      ['gatewayConsoleFilterStatus', 'gatewayConsoleFilterRetried'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      return this.loadGatewayConsole();
    },

    async loadGatewayConsole() {
      const statusEl = document.getElementById('gatewayConsoleStatus');
      if (!statusEl) return;
      statusEl.setAttribute('aria-busy', 'true');
      const seq = this._gatewayConsoleSeq = (this._gatewayConsoleSeq || 0) + 1;
      try {
        const query = this._gatewayConsoleQuery();
        const [overviewRes, keysRes, requestsRes, modelsRes, statsRes] = await Promise.all([
          fetch('/api/admin/gateway-console/overview', { credentials: 'same-origin' }),
          fetch('/api/admin/gateway-console/key-usage', { credentials: 'same-origin' }),
          fetch(`/api/admin/gateway-console/requests?${query.toString()}`, { credentials: 'same-origin' }),
          fetch('/api/admin/gateway-console/models', { credentials: 'same-origin' }),
          fetch('/api/admin/gateway-console/route-stats?days=7', { credentials: 'same-origin' }),
        ]);
        if (seq !== this._gatewayConsoleSeq) return;
        const [overview, keys, requests, models, stats] = await Promise.all([
          overviewRes.ok ? overviewRes.json() : null,
          keysRes.ok ? keysRes.json() : null,
          requestsRes.ok ? requestsRes.json() : null,
          modelsRes.ok ? modelsRes.json() : null,
          statsRes.ok ? statsRes.json() : null,
        ]);
        if (seq !== this._gatewayConsoleSeq) return;
        this._gatewayConsoleRequestsCache = requests?.items || [];
        this._renderGatewayConsoleOverview(overview);
        this._renderGatewayConsoleKeys(keys);
        this._renderGatewayConsoleRequests(requests);
        this._renderGatewayConsoleModels(models);
        this._renderGatewayConsoleRouteStats(stats);
      } catch (error) {
        if (seq !== this._gatewayConsoleSeq) return;
        if (statusEl) statusEl.innerHTML = `<div class="gc-empty">${esc(error.message || '加载失败')}</div>`;
      } finally {
        if (seq === this._gatewayConsoleSeq) statusEl.setAttribute('aria-busy', 'false');
      }
    },

    _renderGatewayConsoleOverview(overview) {
      const el = document.getElementById('gatewayConsoleStatus');
      if (!el) return;
      if (!overview) { el.innerHTML = '<div class="gc-empty">状态暂不可用</div>'; return; }
      const card = (label, value, sub) => `<div class="gc-stat"><div class="gc-stat-label">${esc(label)}</div><div class="gc-stat-value">${esc(value)}</div><div class="gc-stat-sub">${esc(sub || '')}</div></div>`;
      const lastAt = overview.requests?.lastRequestAt ? CRTime.formatTime(overview.requests.lastRequestAt) : '暂无请求';
      el.innerHTML = [
        card('网关状态', '运行中', `数据库 ${overview.database || '-'} · 本实例视角`),
        card('活跃请求', fmtNum(overview.activeRequests), `启动以来峰值 ${fmtNum(overview.peakRequests)}`),
        card('最近请求', lastAt, `近 24h ${fmtNum(overview.requests?.last24h)} 次`),
        card('请求失败 24h', fmtNum(overview.requests?.failed24h), `累计追踪 ${fmtNum(overview.requests?.total)} 次`),
        card('模型', `${fmtNum(overview.models?.enabled)} / ${fmtNum(overview.models?.total)}`, '已启用 / 总数'),
        card('供应商', `${fmtNum(overview.providers?.enabled)} / ${fmtNum(overview.providers?.total)}`, '已启用 / 总数'),
        card('API Key', `${fmtNum(overview.apiKeys?.enabled)} / ${fmtNum(overview.apiKeys?.total)}`, '已启用 / 总数'),
      ].join('');
    },

    _renderGatewayConsoleKeys(keys) {
      const el = document.getElementById('gatewayConsoleKeys');
      const countEl = document.getElementById('gatewayConsoleKeyCount');
      if (!el) return;
      const items = keys?.items || [];
      if (countEl) countEl.textContent = `${items.length} 个 Key`;
      if (!items.length) { el.innerHTML = '<div class="gc-empty">暂无 API Key</div>'; return; }
      const limitText = key => {
        if (!Array.isArray(key.limits) || !key.limits.length) return '-';
        return key.limits.map(limit => `${limit.window} ${limit.metric}: ${fmtNum(limit.used)}/${fmtNum(limit.limitValue)}`).join('<br>');
      };
      const govText = key => {
        const parts = [];
        if (key.governance?.maxConcurrency) parts.push(`并发 ${key.governance.maxConcurrency}`);
        if (key.governance?.noQueue) parts.push('不排队');
        if (key.governance?.maxSessions) parts.push(`会话 ${key.governance.maxSessions}`);
        return parts.length ? parts.join(' · ') : '-';
      };
      el.innerHTML = `<table class="gc-table">
        <thead><tr><th>Key</th><th>用户</th><th>今日</th><th>本月</th><th>限额</th><th>并发/会话</th></tr></thead>
        <tbody>${items.map(key => `<tr>
          <td><div><code>${esc(key.keyPrefix || '-')}****</code></div><div class="gc-muted">${esc(key.name || '')}${key.enabled === false ? ' · 已禁用' : ''}</div></td>
          <td>${esc(key.username || (key.userId != null ? `ID ${key.userId}` : '-'))}</td>
          <td>${fmtNum(key.today?.tokens)} tok<br><span class="gc-muted">${fmtNum(key.today?.requests)} 次 · ${Number(key.today?.cost || 0).toFixed(4)} 积分</span></td>
          <td>${fmtNum(key.month?.tokens)} tok<br><span class="gc-muted">${fmtNum(key.month?.requests)} 次 · ${Number(key.month?.cost || 0).toFixed(4)} 积分</span></td>
          <td>${limitText(key)}</td>
          <td>${esc(govText(key))}</td>
        </tr>`).join('')}</tbody></table>`;
    },

    _renderGatewayConsoleRequests(data) {
      const el = document.getElementById('gatewayConsoleRequests');
      const countEl = document.getElementById('gatewayConsoleRequestCount');
      if (!el) return;
      const items = data?.items || [];
      if (countEl) countEl.textContent = `${items.length} 条`;
      if (!items.length) { el.innerHTML = '<div class="gc-empty">暂无请求记录</div>'; return; }
      el.innerHTML = `<table class="gc-table">
        <thead><tr><th>时间</th><th>用户 / Key</th><th>模型</th><th>协议</th><th>状态</th><th>耗时</th><th>TTFT</th><th>尝试</th><th>错误</th></tr></thead>
        <tbody>${items.map((item, idx) => {
          const retried = Number(item.retryCount || 0) > 0;
          return `<tr class="gc-clickable" onclick="adminApp.showGatewayRequestDetail('${esc(item.traceUid)}')">
            <td style="white-space:nowrap;">${CRTime.formatTime(item.createdAt || item.startedAt)}</td>
            <td>${esc(item.username || (item.userId != null ? `ID ${item.userId}` : '-'))}<div class="gc-muted">${esc(item.keyPrefix ? `${item.keyPrefix}****` : '-')}</div></td>
            <td><div class="gc-ellipsis" title="${esc(item.requestedModel || '')}">${esc(item.requestedModel || '-')}</div><div class="gc-muted gc-ellipsis" title="${esc(item.selectedModel || '')}">→ ${esc(item.selectedModel || '-')}</div></td>
            <td>${esc(item.requestType || '-')}</td>
            <td>${statusBadge(item.status)} ${httpBadge(item.httpStatus)}${retried ? ' <span class="gc-badge warn">重试</span>' : ''}</td>
            <td>${fmtMs(item.totalMs)}</td>
            <td>${fmtMs(item.ttftMs)}</td>
            <td>${fmtNum(item.attemptCount)}${retried ? `<span class="gc-muted"> (回退 ${item.retryCount})</span>` : ''}</td>
            <td><span class="gc-ellipsis gc-muted" title="${esc(item.errorMessage || '')}">${esc(item.errorMessage || '-')}</span></td>
          </tr>`;
        }).join('')}</tbody></table>`;
    },

    _renderGatewayConsoleModels(data) {
      const el = document.getElementById('gatewayConsoleModels');
      const countEl = document.getElementById('gatewayConsoleModelCount');
      if (!el) return;
      const items = data?.items || [];
      if (countEl) countEl.textContent = `${items.length} 个模型`;
      if (!items.length) { el.innerHTML = '<div class="gc-empty">暂无已启用模型</div>'; return; }
      el.innerHTML = `<table class="gc-table">
        <thead><tr><th>模型</th><th>供应商</th><th>协议端点</th><th>上下文窗口</th><th>类型</th></tr></thead>
        <tbody>${items.map(model => `<tr>
          <td><div>${esc(model.name || model.id)}</div><div class="gc-muted">${esc(model.id)}</div></td>
          <td>${esc(model.providerName || model.providerId || '-')}${model.gatewayName ? `<div class="gc-muted">网关: ${esc(model.gatewayName)}</div>` : ''}</td>
          <td>${(model.endpoints || []).map(endpoint => `<span class="gc-badge info">${esc(endpoint.format || 'openai')}${endpoint.label ? ` · ${esc(endpoint.label)}` : ''}</span>`).join(' ') || '-'}</td>
          <td>${model.contextWindow ? `${fmtNum(model.contextWindow)}` : '<span class="gc-muted">未知</span>'}</td>
          <td>${esc(model.modelKind || model.outputKind || '-')}</td>
        </tr>`).join('')}</tbody></table>`;
    },

    _renderGatewayConsoleRouteStats(stats) {
      const el = document.getElementById('gatewayConsoleRouteStats');
      const hint = document.getElementById('gatewayConsoleRouteStatsHint');
      if (!el) return;
      if (!stats) { el.innerHTML = '<div class="gc-empty">暂无统计</div>'; return; }
      const totals = stats.totals || {};
      if (hint) hint.textContent = `近 ${stats.days || 7} 天`;
      const models = stats.byModel || [];
      const providers = stats.byProvider || [];
      el.innerHTML = `
        <div class="gc-muted" style="margin-bottom:8px;">请求 ${fmtNum(totals.requests)} · 成功 ${fmtNum(totals.success)} · 失败 ${fmtNum(totals.failed)} · 发生回退 ${fmtNum(totals.retriedRequests)} · 平均尝试 ${Number(totals.avgAttempts || 0).toFixed(2)} 次 · 平均耗时 ${fmtMs(totals.avgTotalMs)}</div>
        <table class="gc-table">
          <thead><tr><th>最终模型</th><th>请求</th><th>回退请求</th><th>失败</th><th>平均尝试</th><th>平均耗时</th></tr></thead>
          <tbody>${models.map(row => `<tr><td>${esc(row.model)}</td><td>${fmtNum(row.requests)}</td><td>${fmtNum(row.retried)}</td><td>${fmtNum(row.failed)}</td><td>${Number(row.avgAttempts || 0).toFixed(2)}</td><td>${fmtMs(row.avgTotalMs)}</td></tr>`).join('') || '<tr><td colspan="6" class="gc-empty">暂无模型回退统计</td></tr>'}</tbody>
        </table>
        <table class="gc-table" style="margin-top:12px;">
          <thead><tr><th>供应商</th><th>尝试</th><th>回退</th><th>429</th><th>失败</th></tr></thead>
          <tbody>${providers.map(row => `<tr><td>${esc(row.provider)}</td><td>${fmtNum(row.attempts)}</td><td>${fmtNum(row.retried)}</td><td>${fmtNum(row.rate_limited)}</td><td>${fmtNum(row.failed)}</td></tr>`).join('') || '<tr><td colspan="5" class="gc-empty">暂无供应商统计</td></tr>'}</tbody>
        </table>`;
    },

    async showGatewayRequestDetail(traceUid) {
      if (!traceUid) return;
      const modal = document.getElementById('gatewayRequestDetailModal');
      const body = document.getElementById('gatewayRequestDetailBody');
      if (!modal || !body) return;
      body.innerHTML = '<div class="gc-empty">加载请求详情...</div>';
      this.showModal('gatewayRequestDetailModal');
      try {
        const res = await fetch(`/api/admin/gateway-console/requests/${encodeURIComponent(traceUid)}`, { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '加载失败');
        this._renderGatewayRequestDetail(data);
      } catch (error) {
        body.innerHTML = `<div class="gc-empty">${esc(error.message || '加载失败')}</div>`;
      }
    },

    _renderGatewayRequestDetail(data) {
      const body = document.getElementById('gatewayRequestDetailBody');
      if (!body) return;
      const trace = data.trace || {};
      const attempts = trace.attempts || [];
      const usage = data.usage || null;
      const key = data.apiKey || {};
      const user = data.user || {};
      const timeline = attempts.map(attempt => {
        const meta = [];
        if (attempt.stage) meta.push(`阶段 ${attempt.stage}`);
        if (attempt.modelId) meta.push(`模型 ${attempt.modelId}`);
        if (attempt.upstreamModel && attempt.upstreamModel !== attempt.modelId) meta.push(`上游 ${attempt.upstreamModel}`);
        if (attempt.providerId) meta.push(`供应商 ${attempt.providerId}`);
        if (attempt.endpointLabel || attempt.endpointHost) meta.push(`端点 ${[attempt.endpointLabel, attempt.endpointHost].filter(Boolean).join(' @ ')}`);
        if (attempt.credentialFingerprint) meta.push(`Key 指纹 ${String(attempt.credentialFingerprint).slice(0, 8)}…`);
        if (attempt.startedAt) meta.push(`开始 ${CRTime.formatTime(attempt.startedAt)}`);
        if (attempt.durationMs != null) meta.push(`耗时 ${fmtMs(attempt.durationMs)}`);
        if (attempt.ttftMs != null) meta.push(`TTFT ${fmtMs(attempt.ttftMs)}`);
        return `<div class="gc-attempt">
          <div class="gc-attempt-head">#${esc(attempt.attemptNo)} ${statusBadge(attempt.status)} ${httpBadge(attempt.httpStatus)}${attempt.retryable ? ' <span class="gc-badge info">可重试</span>' : ''}${attempt.retried ? ' <span class="gc-badge warn">已回退</span>' : ''}${attempt.isFinal ? ' <span class="gc-badge ok">最终</span>' : ''}</div>
          ${meta.length ? `<div class="gc-attempt-meta">${meta.map(esc).join('')}</div>` : ''}
          ${attempt.errorMessage ? `<div class="gc-muted" style="margin-top:5px;word-break:break-word;">${esc(attempt.errorCode ? `${attempt.errorCode}: ` : '')}${esc(attempt.errorMessage)}</div>` : ''}
        </div>`;
      }).join('') || '<div class="gc-empty">暂无尝试记录</div>';
      const row = (k, v) => `<div class="gc-k">${esc(k)}</div><div>${v ?? '-'}</div>`;
      body.innerHTML = `
        <div class="gc-detail-grid">
          ${row('Trace ID', `<code>${esc(trace.traceUid || '-')}</code>`)}
          ${row('请求时间', trace.startedAt ? CRTime.formatTime(trace.startedAt) : '-')}
          ${row('用户 / Key', `${esc(user.username || (user.id != null ? `ID ${user.id}` : '-'))}${key.id ? ` · <code>${esc(key.prefix || '')}****</code>` : ''}`)}
          ${row('协议', esc(trace.requestType || '-'))}
          ${row('请求模型', esc(trace.requestedModel || '-'))}
          ${row('模型队列', (trace.modelQueue || []).length ? trace.modelQueue.map(esc).join(' → ') : '-')}
          ${row('最终模型', esc(trace.selectedModel || '-'))}
          ${row('最终供应商', esc(trace.providerId || '-'))}
          ${row('最终状态', `${statusBadge(trace.status)} ${httpBadge(trace.httpStatus)}`)}
          ${row('耗时 / TTFT', `${fmtMs(trace.totalMs)} / ${fmtMs(trace.ttftMs)}`)}
          ${row('最终错误', trace.errorCode || trace.errorMessage ? `<span>${esc(trace.errorCode || '')} ${esc(trace.errorMessage || '')}</span>` : '-')}
          ${row('关联调用', usage ? `<a href="/console#stats" target="_blank">#${esc(usage.id)}</a> · ${fmtNum(usage.tokens_used)} tok · ${fmtMs(usage.latency_ms)}` : '<span class="gc-muted">无</span>')}
        </div>
        <h4 style="margin:12px 0 4px;">尝试时间线</h4>
        <div class="gc-timeline">${timeline}</div>
        ${usage ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;"><button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="adminApp.loadGatewayRequestContent('${esc(trace.traceUid)}','request')">按需加载请求正文</button><button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="adminApp.loadGatewayRequestContent('${esc(trace.traceUid)}','response')">按需加载响应正文</button></div><div id="gatewayRequestContent"></div>` : ''}`;
    },

    async loadGatewayRequestContent(traceUid, kind) {
      const box = document.getElementById('gatewayRequestContent');
      if (!box) return;
      box.innerHTML = '<div class="gc-muted">加载中...</div>';
      try {
        const res = await fetch(`/api/admin/gateway-console/requests/${encodeURIComponent(traceUid)}/content`, { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '加载失败');
        if (data.hidden) { box.innerHTML = '<div class="gc-empty">正文已隐藏</div>'; return; }
        const raw = kind === 'response' ? data.responseBody : data.requestBody;
        let pretty;
        if (raw == null) pretty = '(无正文)';
        else if (typeof raw === 'string') { try { pretty = JSON.stringify(JSON.parse(raw), null, 2); } catch (_) { pretty = raw; } }
        else pretty = JSON.stringify(raw, null, 2);
        box.innerHTML = `<h4 style="margin:8px 0 4px;">${kind === 'response' ? '响应正文' : '请求正文'}</h4><pre class="gc-body-pre">${esc(pretty)}</pre>`;
      } catch (error) {
        box.innerHTML = `<div class="gc-empty">${esc(error.message || '加载失败')}</div>`;
      }
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
