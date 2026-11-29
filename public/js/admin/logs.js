// public/js/admin/logs.js — 29 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _buildErrorLogFilterParams() {
      const userQ = (document.getElementById('errorLogUserFilter')?.value || '').trim();
      const modelQ = (document.getElementById('errorLogModelFilter')?.value || '').trim();
      const providerQ = (document.getElementById('errorLogProviderFilter')?.value || '').trim();
      const statusCode = (document.getElementById('errorLogStatusFilter')?.value || '').trim();
      const errorType = (document.getElementById('errorLogTypeFilter')?.value || '').trim();
      const startDate = document.getElementById('errorLogStartDate')?.value || '';
      const endDate = document.getElementById('errorLogEndDate')?.value || '';
      const finalOnly = document.getElementById('errorLogFinalOnly')?.checked;

      const params = new URLSearchParams();
      if (userQ) {
        if (/^\d+$/.test(userQ)) params.append('user_id', userQ);
        else params.append('user_q', userQ);
      }
      if (modelQ) params.append('model_q', modelQ);
      if (providerQ) params.append('provider_q', providerQ);
      if (statusCode) params.append('status_code', statusCode);
      if (errorType) params.append('error_type', errorType);
      if (startDate) params.append('start_date', startDate);
      if (endDate) params.append('end_date', endDate);
      if (finalOnly) params.append('final_only', '1');
      return params;
    },

    async loadErrorLogs(page = 1) {
      this.errorLogPage = page;
      const seq = this._errorLogLoadSeq = (this._errorLogLoadSeq || 0) + 1;
      const errListEl = document.getElementById('errorLogsList');
      if (errListEl) setHTML(errListEl, pageLoadingHtml(t('加载错误记录...'), { compact: true }));
      const params = this._buildErrorLogFilterParams();
      params.set('page', String(this.errorLogPage));
      params.set('limit', String(this.errorLogLimit));

      try {
        const response = await fetch(`/api/admin/error-logs?${params}`);
        if (!response.ok) throw new Error(t('加载失败'));
        const data = await response.json();
        if (seq !== this._errorLogLoadSeq) return;

        this.errorLogTotal = data.total;
        this._errorLogCache = data.logs || [];
        const container = document.getElementById('errorLogsList');
        const countEl = document.getElementById('errorLogCount');
        const pageInfoEl = document.getElementById('errorLogPageInfo');
        const prevBtn = document.getElementById('errorLogPrevBtn');
        const nextBtn = document.getElementById('errorLogNextBtn');
        const retentionEl = document.getElementById('errorLogRetentionHint');

        const totalPages = Math.ceil(data.total / this.errorLogLimit) || 1;
        if (countEl) countEl.textContent = `${t('共')}${data.total}${t('条记录')}`;
        if (pageInfoEl) pageInfoEl.textContent = `${t('第')}${data.page} / ${totalPages}${t('页')}`;
        if (prevBtn) prevBtn.disabled = data.page <= 1;
        if (nextBtn) nextBtn.disabled = data.page >= totalPages;
        if (retentionEl) {
          const days = data.retention_days || 14;
          retentionEl.textContent = `${t('默认保留近')}${days}${t('天的错误记录，中间失败（队列回退）与最终返回客户端的错误均可筛选。')}`;
        }

        if (!data.logs || data.logs.length === 0) {
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无错误记录') + '</p>');
          return;
        }

        const statusBadge = (code) => {
          if (code == null) return '<span style="color:var(--muted-foreground);">-</span>';
          const c = parseInt(code, 10);
          let color = 'var(--muted-foreground)';
          if (c >= 500) color = 'var(--destructive)';
          else if (c >= 400) color = 'var(--warning)';
          return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:12px;font-weight:600;background:color-mix(in srgb, ${color} 15%, transparent);color:${color};">${c}</span>`;
        };

        setHTML(container, `
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>用户</th>
                <th>模型</th>
                <th>供应商</th>
                <th>状态码</th>
                <th>类型</th>
                <th>错误信息</th>
                <th>延迟</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${data.logs.map((log, idx) => {
                const msg = (log.error_message || '').replace(/\s+/g, ' ').trim();
                const shortMsg = msg.length > 80 ? msg.slice(0, 80) + '…' : msg;
                const finalTag = log.is_final
                  ? ''
                  : '<span style="margin-left:4px;font-size:10px;padding:1px 5px;border-radius:4px;background:var(--muted);color:var(--muted-foreground);">' + t('重试') + '</span>';
                return `
                <tr style="cursor:pointer;" onclick="adminApp.showErrorDetail(${idx})">
                  <td style="white-space:nowrap;">${CRTime.formatTime(log.created_at)}</td>
                  <td>${escapeHtml(log.username || String(log.user_id || '-'))}</td>
                  <td>${escapeHtml(log.model_name || log.model_id || '-')}${finalTag}</td>
                  <td>${renderProviderNameTag(log.provider_name || log.provider_id) || '<span class="model-provider-missing">-</span>'}</td>
                  <td>${statusBadge(log.status_code)}</td>
                  <td style="font-size:12px;">${escapeHtml(log.error_type || '-')}</td>
                  <td style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(msg)}">${escapeHtml(shortMsg || '-')}</td>
                  <td style="white-space:nowrap;">${log.latency_ms != null ? log.latency_ms + 'ms' : '-'}</td>
                  <td><button class="blora-button" onclick="event.stopPropagation();adminApp.showErrorDetail(${idx})" data-variant="secondary" data-size="sm">详情</button></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        `);
      } catch (error) {
        if (seq !== this._errorLogLoadSeq) return;
        console.error(t('加载错误记录失败:'), error);
        setHTML(document.getElementById('errorLogsList'), `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    clearErrorLogFilters() {
      const ids = [
        'errorLogUserFilter', 'errorLogModelFilter', 'errorLogProviderFilter',
        'errorLogStatusFilter', 'errorLogTypeFilter', 'errorLogStartDate', 'errorLogEndDate'
      ];
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      const finalOnly = document.getElementById('errorLogFinalOnly');
      if (finalOnly) finalOnly.checked = true;
      this.loadErrorLogs(1);
    },

    showErrorDetail(idx) {
      const log = this._errorLogCache[idx];
      if (!log) return;

      const rows = [
        [t('时间'), CRTime.formatTime(log.created_at)],
        [t('用户'), escapeHtml(log.username || (log.user_id != null ? `ID: ${log.user_id}` : '-'))],
        [t('模型'), escapeHtml(log.model_name || log.model_id || '-')],
        [t('系列'), escapeHtml(log.series || '-')],
        [t('上游模型 ID'), escapeHtml(log.upstream_model_id || log.model_id || '-')],
        [t('供应商'), renderProviderNameTag(log.provider_name || log.provider_id) || '<span class="model-provider-missing">-</span>'],
        [t('请求类型'), escapeHtml(log.request_type || '-')],
        [t('状态码'), log.status_code != null ? String(log.status_code) : '-'],
        [t('错误类型'), escapeHtml(log.error_type || '-')],
        [t('是否最终错误'), log.is_final ? t('是（返回客户端）') : t('否（队列回退中间失败）')],
        [t('延迟'), log.latency_ms != null ? `${log.latency_ms}ms` : '-'],
        [t('IP 地址'), escapeHtml(log.ip_address || '-')],
        ['API Key', log.key_prefix
          ? `<code style="font-size:12px;">${escapeHtml(log.key_prefix)}****</code>${log.key_name ? ` <span style="color:var(--muted-foreground);font-size:11px;">(${escapeHtml(log.key_name)})</span>` : ''}`
          : '-'],
      ];

      let prettyResponse = '';
      if (log.error_body) {
        prettyResponse = log.error_body;
        try {
          prettyResponse = JSON.stringify(JSON.parse(log.error_body), null, 2);
        } catch { /* keep raw */ }
      }

      const content = document.getElementById('errorDetailContent');
      const pageRows = [
        { id: 'overview', title: t('基本信息'), content: rows.map(([label, value]) => `
          <div class="error-detail-row"><span class="error-detail-label">${label}</span><span class="error-detail-value">${value}</span></div>`).join('') },
        { id: 'error', title: t('错误信息'), content: log.error_message ? `<pre class="error-detail-pre error-detail-pre--message">${escapeHtml(log.error_message)}</pre>` : `<p class="error-detail-empty">${t('没有错误信息')}</p>` },
        { id: 'response', title: t('原始响应'), content: prettyResponse ? `<pre class="error-detail-pre error-detail-pre--body">${escapeHtml(prettyResponse)}</pre>` : `<p class="error-detail-empty">${t('没有原始响应')}</p>` }
      ];
      this._errorDetailPage = 0;
      setHTML(content, `
        <nav class="error-detail-tabs" role="tablist" aria-label="${t('错误详情分页')}">
          ${pageRows.map((page, index) => `<button type="button" class="blora-button" data-variant="${index === 0 ? 'primary' : 'ghost'}" role="tab" aria-selected="${index === 0}" aria-controls="errorDetailPage-${page.id}" onclick="adminApp.setErrorDetailPage(${index})">${escapeHtml(page.title)}</button>`).join('')}
        </nav>
        <div class="error-detail-page-status" id="errorDetailPageStatus" aria-live="polite">1 / ${pageRows.length}</div>
        ${pageRows.map((page, index) => `<section id="errorDetailPage-${page.id}" class="error-detail-page" role="tabpanel" ${index === 0 ? '' : 'hidden'}>${page.content}</section>`).join('')}
        <nav class="error-detail-pagination" aria-label="${t('错误详情分页操作')}">
          <button type="button" class="blora-button" data-variant="outline" id="errorDetailPrevious" onclick="adminApp.setErrorDetailPage(adminApp._errorDetailPage - 1)" disabled>${t('上一页')}</button>
          <span id="errorDetailPageCounter">1 / ${pageRows.length}</span>
          <button type="button" class="blora-button" data-variant="outline" id="errorDetailNext" onclick="adminApp.setErrorDetailPage(adminApp._errorDetailPage + 1)">${t('下一页')}</button>
        </nav>`);
      this._errorDetailPages = pageRows.map(page => page.id);

      const modal = document.getElementById('errorDetailModal');
      if (modal) {
        this.showModal('errorDetailModal');
      }
    },

    setErrorDetailPage(page) {
      const pages = this._errorDetailPages || [];
      if (!pages.length) return;
      this._errorDetailPage = Math.max(0, Math.min(pages.length - 1, Number(page) || 0));
      pages.forEach((id, index) => {
        const panel = document.getElementById(`errorDetailPage-${id}`);
        if (panel) panel.hidden = index !== this._errorDetailPage;
        const tab = document.querySelector(`#errorDetailContent [aria-controls="errorDetailPage-${id}"]`);
        if (tab) {
          tab.setAttribute('aria-selected', String(index === this._errorDetailPage));
          tab.dataset.variant = index === this._errorDetailPage ? 'primary' : 'ghost';
        }
      });
      const counter = document.getElementById('errorDetailPageCounter');
      const status = document.getElementById('errorDetailPageStatus');
      const label = `${this._errorDetailPage + 1} / ${pages.length}`;
      if (counter) counter.textContent = label;
      if (status) status.textContent = label;
      const previous = document.getElementById('errorDetailPrevious');
      const next = document.getElementById('errorDetailNext');
      if (previous) previous.disabled = this._errorDetailPage === 0;
      if (next) next.disabled = this._errorDetailPage === pages.length - 1;
      const body = document.querySelector('#errorDetailModal .modal-body');
      if (body) body.scrollTop = 0;
    },

    closeErrorDetailModal() {
      const modal = document.getElementById('errorDetailModal');
      if (modal) {
        modal.style.display = 'none';
        modal.classList.remove('active');
      }
    },

    _usageRequestTypeMeta(type) {
      const t = String(type || '').toLowerCase();
      const map = {
        chat: { label: 'Chat', color: 'var(--info)' },
        responses: { label: 'Responses', color: 'var(--purple)' },
        fusion: { label: 'Fusion', color: 'var(--warning)' },
        playground: { label: 'Playground', color: 'var(--success)' },
        imagine: { label: 'Imagine', color: 'var(--chart-2)' },
        agent_manage: { label: 'Agent Manage', color: 'var(--purple)' },
        gemini: { label: 'Gemini', color: 'var(--chart-2)' },
        interactions: { label: 'Interactions', color: 'var(--purple)' }
      };
      return map[t] || (t ? { label: type, color: 'var(--muted-foreground)' } : { label: '-', color: 'var(--muted-foreground)' });
    },

    _usageRequestTypeBadge(type) {
      const meta = this._usageRequestTypeMeta(type);
      if (meta.label === '-') return '<span style="color:var(--muted-foreground);">-</span>';
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${escapeHtml(meta.label)}</span>`;
    },

    _usageRequestSourceMeta(source, forCanvas = false) {
      const s = String(source || 'unknown').toLowerCase();
      const map = {
        grok: { label: 'Grok', color: 'var(--chart-2)' },
        codex: { label: 'Codex', color: 'var(--success)' },
        claude_code: { label: 'Claude Code', color: 'var(--warning)' },
        opencode: { label: 'OpenCode', color: 'var(--info)' },
        qwen_code: { label: 'Qwen Code', color: 'var(--chart-2)' },
        hermes: { label: 'Hermes', color: 'var(--pink)' },
        openclaw: { label: 'OpenClaw', color: 'var(--chart-1)' },
        deepseek_harness: { label: 'DeepSeek Harness', color: 'var(--brand-blue)' },
        unknown: { label: t('未知/其他'), color: 'var(--muted-foreground)' }
      };
      const meta = map[s] || map.unknown;
      if (!forCanvas) return meta;
      const fallback = { '--chart-1': '#0ea5e9', '--chart-2': '#a855f7', '--success': '#16a34a', '--warning': '#d97706', '--info': '#2563eb', '--pink': '#ec4899', '--brand-blue': '#2563eb', '--muted-foreground': '#64748b' };
      const color = meta.color.match(/^var\((--[\w-]+)\)$/);
      return { ...meta, color: color ? readCssVar(color[1], fallback[color[1]] || '#64748b') : meta.color };
    },

    _usageRequestSourceBadge(source) {
      const meta = this._usageRequestSourceMeta(source);
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${escapeHtml(meta.label)}</span>`;
    },

    _customInstructionsBadge(count) {
      const n = parseInt(count || 0, 10);
      if (!(n > 0)) return '';
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;margin-left:6px;background:color-mix(in srgb, var(--success) 15%, transparent);color:var(--status-success);" title="${n} ${t('个自定义提示词文件')}">📄 ${n}</span>`;
    },

    _customInstructionsSectionHtml(log) {
      const ci = log && log.plugin_meta && log.plugin_meta.customInstructions;
      if (!ci) return '';
      // 超大输入被跳过提取的情形
      if (!Array.isArray(ci)) {
        if (ci && ci.skipped === 'size') {
          return `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('自定义提示词')}</span><span style="font-size:13px;color:var(--muted-foreground);">${t('请求过大，已跳过提取')}</span></div>`;
        }
        return '';
      }
      if (!ci.length) return '';
      const blocks = ci.map((item, idx) => {
        const file = escapeHtml(String(item && item.file || t('未知')));
        const sourceLabel = this._customInstructionSourceLabel(item && item.source);
        const chars = parseInt(item && item.chars || 0, 10);
        const truncated = !!(item && item.truncated);
        const truncNote = truncated ? ` <span style="color:var(--warning);font-size:12px;">(${t('已截断')})</span>` : '';
        const detail = `<span style="font-size:12px;color:var(--muted-foreground);">${sourceLabel}</span> <span style="font-size:12px;color:var(--muted-foreground);">${chars.toLocaleString()} ${t('字符')}</span>${truncNote}`;
        const contentPre = `<pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:8px 0 0;max-height:220px;overflow-y:auto;${truncated ? 'display:none;' : ''}" data-custom-inst-content="${idx}">${escapeHtml(String(item && item.content || ''))}</pre>`;
        const toggleBtn = truncated ? `<button type="button" class="blora-button" data-custom-inst-toggle="${idx}" style="margin-top:8px;" data-variant="secondary" data-size="sm">${t('查看全部')}</button>` : '';
        return `<div style="margin:10px 0;padding:10px;border:1px solid var(--border);border-radius:8px;">
          <div style="font-size:13px;font-weight:600;word-break:break-all;">📄 ${file}</div>
          <div style="margin-top:2px;">${detail}</div>
          ${contentPre}${toggleBtn}
        </div>`;
      }).join('');
      return `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('自定义提示词')}</span><div>${blocks || t('无')}</div></div>`;
    },

    _customInstructionSourceLabel(source) {
      return ({
        claude_md: 'CLAUDE.md',
        agents_md: 'AGENTS.md',
        cursorrules: '.cursorrules',
        qwen_md: 'QWEN.md',
        soul_md: 'SOUL.md',
        other: t('其他'),
      })[source] || t('其他');
    },

    _formatUsageModelLabel(log) {
      return log.model_name
        || (log.request_type === 'fusion' ? 'Fusion' : null)
        || (log.model_id ? String(log.model_id) : null)
        || t('(未知)');
    },

    _formatUsageProviderLabel(log) {
      return log.provider_name || log.provider_id || '-';
    },

    async loadUsageLogs(page = 1) {
      this.usageLogPage = Math.max(1, page || 1);
      const seq = this._usageLogLoadSeq = (this._usageLogLoadSeq || 0) + 1;
      const usageListEl = document.getElementById('usageLogsList');
      if (usageListEl) setHTML(usageListEl, pageLoadingHtml(t('加载调用记录...'), { compact: true }));

      const params = this._buildUsageLogFilterParams();
      params.set('page', String(this.usageLogPage));
      params.set('limit', String(this.usageLogLimit));

      try {
        const response = await fetch(`/api/admin/usage-logs?${params}`);
        if (!response.ok) throw new Error(t('加载失败'));
        const data = await response.json();
        if (seq !== this._usageLogLoadSeq) return;

        this.usageLogTotal = data.total;
        this._usageLogCache = data.logs || [];
        const container = document.getElementById('usageLogsList');
        const countEl = document.getElementById('usageLogCount');
        const pageInfoEl = document.getElementById('usageLogPageInfo');
        const prevBtn = document.getElementById('usageLogPrevBtn');
        const nextBtn = document.getElementById('usageLogNextBtn');
        const totalPages = Math.ceil(data.total / this.usageLogLimit) || 1;

        if (countEl) countEl.textContent = `${t('共')}${data.total}${t('条记录')}`;
        if (pageInfoEl) pageInfoEl.textContent = `${t('第')}${data.page} / ${totalPages}${t('页')}`;
        if (prevBtn) prevBtn.disabled = data.page <= 1;
        if (nextBtn) nextBtn.disabled = data.page >= totalPages;

        if (!data.logs || data.logs.length === 0) {
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无调用记录') + '</p>');
          return;
        }

        setHTML(container, `
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>用户</th>
                <th>模型</th>
                <th>供应商</th>
                <th>类型</th>
                <th>客户端</th>
                <th>Token</th>
                <th>积分</th>
                <th>延迟</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${data.logs.map((log, idx) => {
                const promptTokens = parseInt(log.prompt_tokens || 0, 10);
                const completionTokens = parseInt(log.completion_tokens || 0, 10);
                const cachedTokens = parseInt(log.cached_tokens || 0, 10);
                const totalTokens = parseInt(log.tokens_used || 0, 10);
                const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
                const modelLabel = this._formatUsageModelLabel(log);
                const providerLabel = this._formatUsageProviderLabel(log);
                const costVal = parseFloat(log.cost || 0);
                const costDisplay = (costVal === 0 && totalTokens > 0)
                  ? '<span title="' + t('配额内免费') + '">0</span><span style="font-size:11px;color:var(--muted-foreground);margin-left:2px;">' + t('配额内') + '</span>'
                  : costVal.toFixed(6);
                const seriesLine = log.series
                  ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;">${escapeHtml(log.series)}</div>`
                  : '';
                const keyHint = log.key_prefix
                  ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;"><code style="font-size:11px;">${escapeHtml(log.key_prefix)}****</code>${log.key_name ? ` ${escapeHtml(log.key_name)}` : ''}</div>`
                  : '';
                const tokenSub = [
                  `${t('入')}${this._formatBigNumber(promptTokens)}`,
                  `${t('出')}${this._formatBigNumber(completionTokens)}`,
                  cachedTokens > 0 ? `${t('缓存')}${this._formatBigNumber(cachedTokens)} (${cacheRate}%)` : null
                ].filter(Boolean).join(' · ');
                return `
                <tr style="cursor:pointer;" data-usage-log-idx="${idx}" title="${t('点击查看详情')}">
                  <td style="white-space:nowrap;">${escapeHtml(CRTime.formatTime(log.created_at))}</td>
                  <td class="cell-clip-sm" title="${escapeHtml(log.username || String(log.user_id || ''))}">${escapeHtml(log.username || String(log.user_id || '-'))}</td>
                  <td style="white-space:normal;overflow-wrap:anywhere;" title="${escapeHtml(modelLabel)}">
                    <div style="font-weight:500;">${escapeHtml(modelLabel)}</div>
                    ${ModelIdentity.summary(log)}
                    ${seriesLine}
                    ${keyHint}
                  </td>
                  <td class="cell-clip-sm" title="${escapeHtml(providerLabel)}">
                    ${renderProviderNameTag(providerLabel) || '<span class="model-provider-missing">-</span>'}
                  </td>
                  <td>${this._usageRequestTypeBadge(log.request_type)}</td>
                  <td>${this._usageRequestSourceBadge(log.request_source)}${this._customInstructionsBadge(log.custom_instruction_count)}</td>
                  <td style="white-space:nowrap;">
                    <div style="font-variant-numeric:tabular-nums;" title="${totalTokens.toLocaleString()}">${this._formatBigNumber(totalTokens)}</div>
                    <div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;">${tokenSub}</div>
                  </td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${costDisplay}</td>
                  <td style="white-space:nowrap;">${log.latency_ms != null ? `${log.latency_ms}ms` : '<span style="color:var(--muted-foreground);">-</span>'}</td>
                  <td class="cell-actions"><button type="button" class="blora-button" data-usage-detail-idx="${idx}" data-variant="secondary" data-size="sm">详情</button></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        `);
        // 行点击 / 详情按钮查看详情（仅用数字 idx，避免 JSON 塞进 onclick）
        container.querySelectorAll('tr[data-usage-log-idx]').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            const i = parseInt(tr.getAttribute('data-usage-log-idx'), 10);
            const log = this._usageLogCache[i];
            if (log) this.showUsageDetail(log);
          });
        });
        container.querySelectorAll('button[data-usage-detail-idx]').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const i = parseInt(btn.getAttribute('data-usage-detail-idx'), 10);
            const log = this._usageLogCache[i];
            if (log) this.showUsageDetail(log);
          });
        });
      } catch (error) {
        if (seq !== this._usageLogLoadSeq) return;
        console.error(t('加载调用记录失败:'), error);
        setHTML(document.getElementById('usageLogsList'), `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    clearUsageLogFilters() {
      const ids = [
        'usageLogUserFilter', 'usageLogModelFilter', 'usageLogProviderFilter',
        'usageLogRequestTypeFilter', 'usageLogRequestSourceFilter',
        'usageLogStartDate', 'usageLogEndDate'
      ];
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      this.loadUsageLogs(1);
    },

    _buildUsageLogFilterParams() {
      const userQ = (document.getElementById('usageLogUserFilter')?.value || '').trim();
      const modelQ = (document.getElementById('usageLogModelFilter')?.value || '').trim();
      const providerQ = (document.getElementById('usageLogProviderFilter')?.value || '').trim();
      const requestType = (document.getElementById('usageLogRequestTypeFilter')?.value || '').trim();
      const requestSource = (document.getElementById('usageLogRequestSourceFilter')?.value || '').trim();
      const startDate = document.getElementById('usageLogStartDate')?.value || '';
      const endDate = document.getElementById('usageLogEndDate')?.value || '';
      const params = new URLSearchParams();
      if (userQ) {
        if (/^\d+$/.test(userQ)) params.append('user_id', userQ);
        else params.append('user_q', userQ);
      }
      if (modelQ) params.append('model_q', modelQ);
      if (providerQ) params.append('provider_q', providerQ);
      if (requestType) params.append('request_type', requestType);
      if (requestSource) params.append('request_source', requestSource);
      if (startDate) params.append('start_date', startDate);
      if (endDate) params.append('end_date', endDate);
      return params;
    },

    async exportUsageLogs() {
      const btn = document.getElementById('usageLogExportBtn');
      try {
        if (btn) setButtonLoading(btn, t('导出中...'));
        const params = this._buildUsageLogFilterParams();
        const res = await fetch(`/api/admin/usage-logs/export?${params.toString()}`);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `${t('导出失败 (')}${res.status})`);
        }
        const blob = await res.blob();
        const cd = res.headers.get('Content-Disposition') || '';
        const match = cd.match(/filename="?([^"]+)"?/i);
        const filename = match ? match[1] : `usage-logs-${Date.now()}.csv`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        this.showToast?.(t('导出成功'), 'success');
      } catch (error) {
        console.error(t('导出调用记录失败:'), error);
        alert(error.message || t('导出失败'));
      } finally {
        if (btn) clearButtonLoading(btn, t('导出 CSV'));
      }
    },

    // 用量聚合导出（export:usage 配套管理入口）：JSON 白名单字段，不含正文
    async exportUsageAggregate() {
      const btn = document.getElementById('usageAggregateExportBtn');
      try {
        const input = prompt(t('导出最近几天的用量聚合？（1-90 天）'), '7');
        if (input === null) return;
        const days = Math.min(Math.max(parseInt(input, 10) || 7, 1), 90);
        if (btn) setButtonLoading(btn, t('导出中...'));
        const res = await fetch(`/api/admin/export-usage?days=${days}&groupBy=model_id`);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `${t('导出失败 (')}${res.status})`);
        }
        const blob = await res.blob();
        const cd = res.headers.get('Content-Disposition') || '';
        const match = cd.match(/filename="?([^"]+)"?/i);
        const filename = match ? match[1] : `usage-export-${days}d-${Date.now()}.json`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        this.showToast?.(t('导出成功'), 'success');
      } catch (error) {
        console.error(t('导出用量聚合失败:'), error);
        alert(error.message || t('导出失败'));
      } finally {
        if (btn) clearButtonLoading(btn, t('导出用量聚合'));
      }
    },

    async showUsageDetail(log) {
      // 列表接口不再携带 messages / response 大字段，点开详情时按 id 拉取
      if (log && log.id != null && (log.messages === undefined && log.response === undefined)) {
        try {
          const modal = document.getElementById('usageDetailModal');
          const content = document.getElementById('usageDetailContent');
          if (modal && content) {
            setHTML(content, pageLoadingHtml(t('加载详情...'), { compact: true }));
            if (modal.show) modal.show();
        else modal.setAttribute('open', '');
          }
          const res = await fetch(`/api/admin/usage-logs/${log.id}`);
          if (!res.ok) throw new Error(`${t('加载详情失败 (')}${res.status})`);
          const data = await res.json();
          if (data.log) log = data.log;
        } catch (error) {
          console.error(t('加载用量详情失败:'), error);
          const content = document.getElementById('usageDetailContent');
          if (content) setHTML(content, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
          return;
        }
      }

      const promptTokens = parseInt(log.prompt_tokens || 0, 10);
      const cachedTokens = parseInt(log.cached_tokens || 0, 10);
      const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
      const cacheDisplay = cachedTokens > 0
        ? `<span title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="color:var(--success);font-size:12px;">(${cacheRate}${t('% 命中)')}</span>`
        : '0';

      const modelLabel = this._formatUsageModelLabel(log);
      const providerLabel = this._formatUsageProviderLabel(log);
      const typeMeta = this._usageRequestTypeMeta(log.request_type);
      const costVal = parseFloat(log.cost || 0);
      const tokensVal = parseInt(log.tokens_used || 0, 10);
      const costDisplay = (costVal === 0 && tokensVal > 0)
        ? t('0（配额内）')
        : costVal.toFixed(6);
      const rows = [
        [t('调用时间'), escapeHtml(CRTime.formatTime(log.created_at))],
        [t('用户'), escapeHtml(log.username || (log.user_id != null ? `ID: ${log.user_id}` : '-'))],
        [t('模型'), escapeHtml(modelLabel)],
        [t('系列'), escapeHtml(log.series || '-')],
        [t('上游模型 ID'), escapeHtml(log.upstream_model_id || log.model_id || '-')],
        [t('供应商'), renderProviderNameTag(providerLabel) || '<span class="model-provider-missing">-</span>'],
        [t('请求类型'), this._usageRequestTypeBadge(log.request_type) + (typeMeta.label !== '-' && log.request_type ? ` <span style="color:var(--muted-foreground);font-size:12px;">(${escapeHtml(String(log.request_type))})</span>` : '')],
        [t('客户端'), this._usageRequestSourceBadge(log.request_source) + (log.user_agent ? ` <span style="color:var(--muted-foreground);font-size:11px;word-break:break-all;">${escapeHtml(String(log.user_agent).slice(0, 120))}</span>` : '')],
        ['API Key', log.key_prefix
          ? `<code style="font-size:12px;">${escapeHtml(log.key_prefix)}****</code>${log.key_name ? ` <span style="color:var(--muted-foreground);font-size:11px;">(${escapeHtml(log.key_name)})</span>` : ''}`
          : '-'],
        [t('总 Token'), this._formatBigNumber(tokensVal)],
        [t('输入 Token'), this._formatBigNumber(promptTokens)],
        [t('输出 Token'), this._formatBigNumber(parseInt(log.completion_tokens || 0, 10))],
        [t('缓存命中 Token'), cacheDisplay],
        [t('积分'), costDisplay],
        [t('记录延迟（服务端）'), log.latency_ms != null ? `${log.latency_ms}ms` : '-'],
        [t('请求模式'), log.is_stream == null ? '-' : (log.is_stream ? t('流式') : t('非流式'))],
        [t('首字延迟（TTFT）'), this._latencyMs(log.ttft_ms)],
        [t('上游首字节'), this._latencyMs(log.upstream_first_byte_ms)],
        [t('生成耗时'), this._latencyMs(log.generation_ms)],
        [t('TPOT'), log.tpot_ms == null ? '-' : `${Number(log.tpot_ms).toFixed(1)}ms`],
        [t('输出速度'), log.output_tps == null ? '-' : `${Number(log.output_tps).toFixed(1)} t/s`],
        [t('端到端延迟'), this._latencyMs(log.e2e_ms)],
        [t('上游处理时间'), this._latencyMs(log.upstream_processing_ms)],
        [t('服务层级'), escapeHtml(log.service_tier || '-')],
        [t('限流状态'), escapeHtml(this._formatRateLimitSummary(log.rate_limit))],
        [t('IP 地址'), escapeHtml(log.ip_address || '-')],
      ];

      let messagesHtml = '';
      const analysis = log.message_analysis;
      if (analysis) {
        const observed = analysis.observed_fields || {};
        const values = analysis.values || {};
        const fieldRows = [
          [t('消息数量'), analysis.message_count],
          [t('元数据消息索引'), (analysis.metadata_message_indexes || []).join(', ') || '-'],
          [t('工作区路径'), values.workspace_path],
          [t('操作系统'), values.os_version],
          ['Shell', values.shell],
          [t('日期'), values.date],
          [t('Git/JJ 状态'), observed.git_status ? t('已读取') : t('未出现')],
          [t('项目布局'), observed.project_layout ? t('已读取') : t('未出现')],
        ];
        const blockRows = Object.entries(analysis.block_counts || {}).map(([name, count]) => `${escapeHtml(name)} × ${count}`).join('、') || '-';
        messagesHtml += `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('消息读取统计')}${'</span><div><div style="font-size:12px;margin-bottom:6px;">' + t('区块：')}${blockRows}</div>${fieldRows.map(([label, value]) => `<div style="display:flex;gap:8px;margin:3px 0;font-size:12px;"><span style="width:90px;color:var(--muted-foreground);">${escapeHtml(label)}</span><code style="white-space:pre-wrap;word-break:break-all;">${escapeHtml(value == null ? '-' : String(value))}</code></div>`).join('')}</div></div>`;
      }
      if (log.messages) {
        try {
          const msgs = typeof log.messages === 'string' ? JSON.parse(log.messages) : log.messages;
          const formatted = msgs.map(m => {
            const role = m.role === 'system' ? '🔧 System' : m.role === 'user' ? '👤 User' : '🤖 Assistant';
            const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2);
            return `<div style="margin-bottom:8px;"><div style="font-size:11px;color:var(--muted-foreground);margin-bottom:2px;">${role}</div><pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:200px;overflow-y:auto;">${escapeHtml(content)}</pre></div>`;
          }).join('');
          messagesHtml += `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('请求消息')}</span><div style="max-height:400px;overflow-y:auto;">${formatted}</div></div>`;
        } catch {
          messagesHtml = `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('请求消息')}</span><pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:400px;overflow-y:auto;">${escapeHtml(String(log.messages))}</pre></div>`;
        }
      }

      let responseHtml = '';
      if (log.response) {
        responseHtml = `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('AI 回复')}</span><pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:400px;overflow-y:auto;">${escapeHtml(log.response)}</pre></div>`;
      }

      const content = document.getElementById('usageDetailContent');
      setHTML(content, rows.map(([label, value]) => `
        <div class="error-detail-row"><span class="error-detail-label">${label}</span><span class="error-detail-value">${value}</span></div>
      `).join('') + ModelIdentity.detail(log) + this._customInstructionsSectionHtml(log) + messagesHtml + responseHtml);

      // 截断文件「查看全部」展开/收起
      const customRoot = document.getElementById('usageDetailContent');
      if (customRoot) {
        customRoot.querySelectorAll('button[data-custom-inst-toggle]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt(btn.getAttribute('data-custom-inst-toggle'), 10);
            const pre = customRoot.querySelector(`pre[data-custom-inst-content="${idx}"]`);
            if (!pre) return;
            const hidden = pre.style.display === 'none';
            pre.style.display = hidden ? '' : 'none';
            btn.textContent = hidden ? t('收起') : t('查看全部');
          });
        });
      }

      this.showModal('usageDetailModal');
    },

    // ==================== 用户组管理 ====================



















    formatDuration(hours) {
      if (!hours) return t('永久');
      if (hours < 24) return `${hours}${t('小时')}`;
      if (hours === 24) return t('1 天');
      if (hours % 24 === 0) {
        const days = hours / 24;
        if (days === 7) return t('1 周');
        if (days === 30) return t('1 月');
        return `${days}${t('天')}`;
      }
      return `${hours}${t('小时')}`;
    },

    formatRelativeTime(dateStr) {
      if (!dateStr) return '';
      const date = new Date(dateStr);
      if (Number.isNaN(date.getTime())) return '';
      const diff = Math.max(0, Date.now() - date.getTime());
      const seconds = Math.floor(diff / 1000);
      const minutes = Math.floor(seconds / 60);
      const hours = Math.floor(minutes / 60);
      const days = Math.floor(hours / 24);

      if (seconds < 60) return t('刚刚');
      if (minutes < 60) return `${minutes}${t('分钟前')}`;
      if (hours < 24) return `${hours}${t('小时前')}`;
      if (days < 30) return `${days}${t('天前')}`;
      return CRTime.formatDate(date);
    },

    async loadAdminAuditLogs(page = 1) {
      this._adminAuditLogPage = page;
      const seq = this._adminAuditLogLoadSeq = (this._adminAuditLogLoadSeq || 0) + 1;
      const listEl = document.getElementById('adminAuditLogsList');
      const paginationEl = document.getElementById('adminAuditLogsPagination');
      if (!listEl) return;
      setHTML(listEl, pageLoadingHtml(t('加载操作日志...'), { compact: true }));
      try {
        const q = (document.getElementById('adminAuditLogSearch')?.value || '').trim();
        const resourceType = document.getElementById('adminAuditLogResourceFilter')?.value || '';
        const params = new URLSearchParams({ page: String(page), limit: '50' });
        if (q) params.set('q', q);
        if (resourceType) params.set('resource_type', resourceType);
        const res = await fetch(`/api/admin/audit-logs?${params}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._adminAuditLogLoadSeq) return;
        const { items, total, limit } = data;
        if (!items.length) {
          setHTML(listEl, '<p class="api-key-sub-muted" style="text-align:center;padding:24px;">' + t('暂无操作日志') + '</p>');
          setHTML(paginationEl, '');
          return;
        }
        setHTML(listEl, items.map(log => `
          <div class="audit-log-row" style="display:flex;align-items:flex-start;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;">
            <div style="flex:1;min-width:0;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                <span class="blora-badge" data-variant="info">${escapeHtml(log.action)}</span>
                ${log.is_admin ? '<span class="blora-badge" data-variant="danger">' + t('管理员') + '</span>' : ''}
                <strong style="font-size:13px;">${escapeHtml(log.username || '-')}</strong>
                <span style="font-size:13px;color:var(--foreground);">${escapeHtml(log.description || '')}</span>
              </div>
              <div class="api-key-sub-muted" style="font-size:12px;">
                ${escapeHtml(log.resource_type || '-')}${log.resource_id ? ` #${escapeHtml(String(log.resource_id))}` : ''}
                ${log.ip_address ? ` · IP ${escapeHtml(log.ip_address)}` : ''}
                ${log.status ? ` · HTTP ${log.status}` : ''}
                ${log.duration_ms != null ? ` · ${log.duration_ms}ms` : ''}
              </div>
              ${log.details ? `<details style="margin-top:4px;"><summary style="font-size:12px;color:var(--muted-foreground);cursor:pointer;">详情</summary><pre style="font-size:12px;margin:4px 0 0;white-space:pre-wrap;word-break:break-all;">${escapeHtml(typeof log.details === 'string' ? log.details : JSON.stringify(log.details, null, 2))}</pre></details>` : ''}
            </div>
            <div style="font-size:12px;color:var(--muted-foreground);white-space:nowrap;" title="${escapeHtml(CRTime.formatTime(log.created_at))}">${escapeHtml(this.formatRelativeTime(log.created_at))}</div>
          </div>`).join(''));

        const totalPages = Math.ceil(total / limit);
        if (totalPages > 1) {
          setHTML(paginationEl, `
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" ${page <= 1 ? 'disabled' : ''} onclick="adminApp.loadAdminAuditLogs(${page - 1})">上一页</button>
            <span style="padding:0 8px;font-size:13px;">${page} / ${totalPages}</span>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" ${page >= totalPages ? 'disabled' : ''} onclick="adminApp.loadAdminAuditLogs(${page + 1})">下一页</button>`);
        } else {
          setHTML(paginationEl, '');
        }
      } catch (error) {
        if (seq !== this._adminAuditLogLoadSeq) return;
        setHTML(listEl, `<p style="color:var(--destructive);">${escapeHtml(error.message || t('加载失败'))}</p>`);
        setHTML(paginationEl, '');
      }
    },

    async loadAdminCustomPrompts(page = 1) {
      this.promptPage = Math.max(parseInt(page, 10) || 1, 1);
      const seq = this._adminPromptLoadSeq = (this._adminPromptLoadSeq || 0) + 1;
      const container = document.getElementById('adminPromptsList');
      if (!container) return;
      setHTML(container, pageLoadingHtml(t('加载提示词...'), { compact: true }));

      const search = (document.getElementById('adminPromptSearchInput')?.value || '').trim();
      const source = (document.getElementById('adminPromptSourceFilter')?.value || '').trim();
      const sort = (document.getElementById('adminPromptSortSelect')?.value || 'count').trim();
      const params = new URLSearchParams({ page: String(this.promptPage), pageSize: '20' });
      if (search) params.set('search', search);
      if (source) params.set('source', source);
      if (sort) params.set('sort', sort);

      try {
        const res = await fetch(`/api/admin/custom-instructions?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._adminPromptLoadSeq) return;

        const countEl = document.getElementById('adminPromptCount');
        const pageInfoEl = document.getElementById('adminPromptPageInfo');
        const prevBtn = document.getElementById('adminPromptPrevBtn');
        const nextBtn = document.getElementById('adminPromptNextBtn');
        const totalPages = Math.ceil((data.total || 0) / 20) || 1;

        if (countEl) countEl.textContent = `${t('共')}${data.total || 0}${t('条去重结果')}`;
        if (pageInfoEl) pageInfoEl.textContent = `${t('第')}${data.page} / ${totalPages}${t('页')}`;
        if (prevBtn) prevBtn.disabled = data.page <= 1;
        if (nextBtn) nextBtn.disabled = data.page >= totalPages;

        if (!data.items || data.items.length === 0) {
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无提示词记录') + '</p>');
          return;
        }
        this._promptsCache = data.items;

        setHTML(container, `
          <table>
            <thead>
              <tr>
                <th>${t('文件名')}</th>
                <th>${t('来源')}</th>
                <th>${t('字符数')}</th>
                <th>${t('出现次数')}</th>
                <th>${t('关联用户')}</th>
                <th>${t('首次出现')}</th>
                <th>${t('最近出现')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${data.items.map((item, idx) => `
                <tr style="cursor:pointer;" data-admin-prompt-idx="${idx}" title="${t('点击查看详情')}">
                  <td class="cell-clip" style="max-width:280px;">
                    <div style="font-weight:500;display:flex;align-items:center;gap:6px;">📄 ${escapeHtml(item.file || t('(未知文件)'))}${item.truncated ? `<span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}</div>
                    <div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.preview || '')}</div>
                  </td>
                  <td>${this._usageRequestSourceBadge(item.source)}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.chars, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.occurrence_count, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.user_count, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-size:12px;">${escapeHtml(CRTime.formatTime(item.first_seen))}</td>
                  <td style="white-space:nowrap;font-size:12px;">${escapeHtml(CRTime.formatTime(item.last_seen))}</td>
                  <td class="cell-actions"><button type="button" class="blora-button" data-admin-prompt-view-idx="${idx}" data-variant="secondary" data-size="sm">${t('查看内容')}</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `);

        container.querySelectorAll('tr[data-admin-prompt-idx]').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            const item = this._promptsCache[parseInt(tr.getAttribute('data-admin-prompt-idx'), 10)];
            if (item) this.showAdminPromptDetail(item.fingerprint);
          });
        });
        container.querySelectorAll('button[data-admin-prompt-view-idx]').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const item = this._promptsCache[parseInt(btn.getAttribute('data-admin-prompt-view-idx'), 10)];
            if (item) this.showAdminPromptDetail(item.fingerprint);
          });
        });
      } catch (error) {
        if (seq !== this._adminPromptLoadSeq) return;
        console.error(t('加载提示词失败:'), error);
        setHTML(container, `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    clearAdminPromptFilters() {
      for (const id of ['adminPromptSearchInput', 'adminPromptSourceFilter']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      const sortEl = document.getElementById('adminPromptSortSelect');
      if (sortEl) sortEl.value = 'count';
      this.loadAdminCustomPrompts(1);
    },

    async showAdminPromptDetail(fingerprint) {
      const modal = document.getElementById('adminPromptDetailModal');
      const body = document.getElementById('adminPromptDetailBody');
      if (!modal || !body) return;
      body.innerHTML = pageLoadingHtml(t('加载详情...'), { compact: true });
      this.showModal('adminPromptDetailModal');
      modal.classList.add('active');

      try {
        const res = await fetch(`/api/admin/custom-instructions/${encodeURIComponent(fingerprint)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));

        const titleEl = document.getElementById('adminPromptDetailTitle');
        if (titleEl) titleEl.textContent = `${t('提示词详情')} · ${data.file || t('(未知文件)')}`;

        const fmtTime = (v) => v ? CRTime.formatTime(v) : '-';
        const rows = [
          [t('文件名'), escapeHtml(data.file || t('(未知文件)'))],
          [t('客户端'), this._usageRequestSourceBadge(data.source)],
          [t('字符数'), (parseInt(data.chars, 10) || 0).toLocaleString()],
          [t('出现次数'), `${(parseInt(data.occurrence_count, 10) || 0).toLocaleString()}${data.truncated ? ` <span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}`],
          [t('关联用户'), (parseInt(data.user_count, 10) || 0).toLocaleString()],
          [t('注入位置'), (data.positions || []).length ? escapeHtml(data.positions.join(', ')) : '-'],
          [t('首次出现'), escapeHtml(fmtTime(data.first_seen))],
          [t('最近出现'), escapeHtml(fmtTime(data.last_seen))],
        ];

        const refs = Array.isArray(data.recent_refs) ? data.recent_refs : [];
        const overviewHtml = rows.map(([label, value]) => `
          <div class="prompt-detail-row"><span class="prompt-detail-label">${label}</span><span class="prompt-detail-value">${value}</span></div>
        `).join('');
        const refsHtml = refs.length ? `
          <h4 class="prompt-refs-heading">${t('最近引用记录')}（${t('最近')} ${refs.length} ${t('条')}）</h4>
          <div class="prompt-refs-scroll"><table class="prompt-refs-table">
            <colgroup><col class="prompt-ref-id"><col class="prompt-ref-time"><col class="prompt-ref-user"><col class="prompt-ref-model"><col class="prompt-ref-source"></colgroup>
            <thead><tr><th>${t('记录 ID')}</th><th>${t('时间')}</th><th>${t('用户')}</th><th>${t('模型')}</th><th>${t('客户端')}</th></tr></thead>
            <tbody>${refs.map(r => `
              <tr>
                <td><code>${escapeHtml(String(r.record_id))}</code></td>
                <td>${escapeHtml(fmtTime(r.created_at))}</td>
                <td>${escapeHtml(r.username || String(r.user_id ?? '-'))}</td>
                <td>${escapeHtml(r.model_id || '-')}</td>
                <td>${this._usageRequestSourceBadge(r.request_source)}</td>
              </tr>`).join('')}
            </tbody>
          </table></div>` : `<p class="prompt-detail-empty">${t('暂无引用记录')}</p>`;
        this._adminPromptDetailPage = 0;
        setHTML(body, `
          <nav class="prompt-detail-tabs" role="tablist" aria-label="${t('提示词详情分页')}">
            <button type="button" class="blora-button" data-variant="primary" role="tab" aria-selected="true" aria-controls="adminPromptPage-overview" onclick="adminApp.setAdminPromptDetailPage(0)">${t('概要')}</button>
            <button type="button" class="blora-button" data-variant="ghost" role="tab" aria-selected="false" aria-controls="adminPromptPage-content" onclick="adminApp.setAdminPromptDetailPage(1)">${t('完整内容')}</button>
            <button type="button" class="blora-button" data-variant="ghost" role="tab" aria-selected="false" aria-controls="adminPromptPage-refs" onclick="adminApp.setAdminPromptDetailPage(2)">${t('最近引用')}</button>
          </nav>
          <div class="prompt-detail-page-status" aria-live="polite"><span id="adminPromptDetailPageCounter">1 / 3</span></div>
          <section class="prompt-detail-page" id="adminPromptPage-overview" role="tabpanel">${overviewHtml}</section>
          <section class="prompt-detail-page" id="adminPromptPage-content" role="tabpanel" hidden>
            <pre id="adminPromptFullContent" class="prompt-detail-full-content">${escapeHtml(data.content || '')}</pre>
            <div class="prompt-detail-copy"><button type="button" class="blora-button" data-variant="outline" data-size="sm" onclick="adminApp.copyAdminPromptContent(this)">⧉ ${t('复制内容')}</button></div>
          </section>
          <section class="prompt-detail-page" id="adminPromptPage-refs" role="tabpanel" hidden>${refsHtml}</section>
          <nav class="prompt-detail-pagination" aria-label="${t('提示词详情分页操作')}" data-page="1">
            <button type="button" class="blora-button" data-variant="outline" id="adminPromptDetailPrev" onclick="adminApp.setAdminPromptDetailPage(adminApp._adminPromptDetailPage - 1)" disabled>${t('上一页')}</button>
            <span id="adminPromptDetailPageIndex">1 / 3</span>
            <button type="button" class="blora-button" data-variant="outline" id="adminPromptDetailNext" onclick="adminApp.setAdminPromptDetailPage(adminApp._adminPromptDetailPage + 1)">${t('下一页')}</button>
          </nav>
        `);
      } catch (error) {
        console.error(t('加载提示词详情失败:'), error);
        setHTML(body, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    setAdminPromptDetailPage(page) {
      this._adminPromptDetailPage = Math.max(0, Math.min(2, Number(page) || 0));
      const ids = ['overview', 'content', 'refs'];
      ids.forEach((id, index) => {
        const panel = document.getElementById(`adminPromptPage-${id}`);
        if (panel) panel.hidden = index !== this._adminPromptDetailPage;
        const tab = document.querySelector(`#adminPromptDetailBody [aria-controls="adminPromptPage-${id}"]`);
        if (tab) {
          tab.setAttribute('aria-selected', String(index === this._adminPromptDetailPage));
          tab.dataset.variant = index === this._adminPromptDetailPage ? 'primary' : 'ghost';
        }
      });
      const label = `${this._adminPromptDetailPage + 1} / ${ids.length}`;
      ['adminPromptDetailPageCounter', 'adminPromptDetailPageIndex'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = label;
      });
      const prev = document.getElementById('adminPromptDetailPrev');
      const next = document.getElementById('adminPromptDetailNext');
      if (prev) prev.disabled = this._adminPromptDetailPage === 0;
      if (next) next.disabled = this._adminPromptDetailPage === ids.length - 1;
      const body = document.querySelector('#adminPromptDetailModal .modal-body');
      if (body) body.scrollTop = 0;
    },

    copyAdminPromptContent(btn) {
      const text = document.getElementById('adminPromptFullContent')?.textContent || '';
      const done = () => {
        if (!btn) return;
        const original = btn.innerHTML;
        btn.innerHTML = `✓ ${t('已复制')}`;
        setTimeout(() => { btn.innerHTML = original; }, 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => {});
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch { /* 忽略 */ }
        document.body.removeChild(ta);
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
