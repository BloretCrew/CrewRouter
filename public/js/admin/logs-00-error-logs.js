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
          <table class="admin-log-table error-logs-table">
            <colgroup>
              <col class="col-time">
              <col class="col-user">
              <col class="col-model">
              <col class="col-provider">
              <col class="col-status">
              <col class="col-type">
              <col class="col-message">
              <col class="col-latency">
              <col class="col-action">
            </colgroup>
            <thead>
              <tr>
                <th>${t('时间')}</th>
                <th>${t('用户')}</th>
                <th>${t('模型')}</th>
                <th>${t('供应商')}</th>
                <th>${t('状态码')}</th>
                <th>${t('类型')}</th>
                <th>${t('错误信息')}</th>
                <th>${t('延迟')}</th>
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
                const modelLabel = log.model_name || log.model_id || '-';
                const modelHtml = window.ModelIcon?.modelDisplayHtml?.(log, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
                return `
                <tr style="cursor:pointer;" onclick="adminApp.showErrorDetail(${idx})">
                  <td style="white-space:nowrap;">${CRTime.formatTime(log.created_at)}</td>
                  <td class="cell-ellipsis" title="${escapeHtml(log.username || '')}">${escapeHtml(log.username || String(log.user_id || '-'))}</td>
                  <td class="cell-model">${modelHtml}${finalTag}</td>
                  <td class="cell-ellipsis" title="${escapeHtml(log.provider_name || String(log.provider_id || ''))}">${renderProviderNameTag(log.provider_name || log.provider_id) || '<span class="model-provider-missing">-</span>'}</td>
                  <td>${statusBadge(log.status_code)}</td>
                  <td class="cell-ellipsis" style="font-size:12px;" title="${escapeHtml(log.error_type || '')}">${escapeHtml(log.error_type || '-')}</td>
                  <td class="cell-ellipsis" title="${escapeHtml(msg)}">${escapeHtml(shortMsg || '-')}</td>
                  <td style="white-space:nowrap;">${log.latency_ms != null ? log.latency_ms + 'ms' : '-'}</td>
                  <td style="white-space:nowrap;"><button class="blora-button" onclick="event.stopPropagation();adminApp.showErrorDetail(${idx})" data-variant="secondary" data-size="sm">${t('详情')}</button></td>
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
        [t('模型'), window.ModelIcon?.modelDisplayHtml?.(log, log.model_name || log.model_id || '-', { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(log.model_name || log.model_id || '-')],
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

    showErrorSource(source) {
      const apiPane = document.getElementById('errorSourceApiPane');
      const agentPane = document.getElementById('errorSourceAgentPane');
      const apiBtn = document.getElementById('errorSourceApiBtn');
      const agentBtn = document.getElementById('errorSourceAgentBtn');
      if (!apiPane || !agentPane) return;
      this._errorSource = source === 'agent' ? 'agent' : 'api';
      const isAgent = this._errorSource === 'agent';
      apiPane.hidden = isAgent;
      agentPane.hidden = !isAgent;
      if (apiBtn) apiBtn.dataset.variant = isAgent ? 'ghost' : 'primary';
      if (agentBtn) agentBtn.dataset.variant = isAgent ? 'primary' : 'ghost';
      if (isAgent) this.loadAgentErrorReports(this.agentReportsPage || 1);
    },

    async loadAgentErrorReports(page = 1) {
      this.agentReportsPage = Math.max(page, 1);
      const seq = this._agentReportsLoadSeq = (this._agentReportsLoadSeq || 0) + 1;
      const listEl = document.getElementById('agentReportsList');
      if (listEl) setHTML(listEl, pageLoadingHtml(t('加载上报记录...'), { compact: true }));
      try {
        const response = await fetch(`/api/admin/agent-error-reports?page=${this.agentReportsPage}&limit=50`);
        if (!response.ok) throw new Error(t('加载失败'));
        const data = await response.json();
        if (seq !== this._agentReportsLoadSeq) return;
        this._agentReportsCache = data.reports || [];
        const totalPages = Math.ceil(data.total / (data.limit || 50)) || 1;
        const countEl = document.getElementById('agentReportsCount');
        const pageInfoEl = document.getElementById('agentReportsPageInfo');
        const prevBtn = document.getElementById('agentReportsPrevBtn');
        const nextBtn = document.getElementById('agentReportsNextBtn');
        if (pageInfoEl) pageInfoEl.textContent = `${t('共')}${data.total}${t('条记录')} · ${t('第')}${data.page} / ${totalPages}${t('页')}`;
        if (prevBtn) prevBtn.disabled = data.page <= 1;
        if (nextBtn) nextBtn.disabled = data.page >= totalPages;

        if (!this._agentReportsCache.length) {
          setHTML(listEl, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无上报记录') + '</p>');
          return;
        }

        setHTML(listEl, `
          <table class="admin-log-table agent-reports-table">
            <colgroup>
              <col class="col-time">
              <col class="col-user">
              <col class="col-agent-type">
              <col class="col-tool">
              <col class="col-message">
              <col class="col-session">
              <col class="col-action">
            </colgroup>
            <thead>
              <tr>
                <th>${t('时间')}</th>
                <th>${t('用户')}</th>
                <th>${t('类型')}</th>
                <th>${t('失败工具')}</th>
                <th>${t('报错信息')}</th>
                <th>${t('会话')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${this._agentReportsCache.map((report, idx) => {
                const msg = (report.error_message || '').replace(/\s+/g, ' ').trim();
                const shortMsg = msg.length > 70 ? msg.slice(0, 70) + '…' : msg;
                const transcriptCount = Array.isArray(report.transcript) ? report.transcript.length : (report.message_count || 0);
                const isConversation = report.report_type === 'conversation';
                const sourceId = report.thread_id != null ? report.thread_id
                  : (report.conversation_id != null ? report.conversation_id : null);
                const meta = report.metadata && typeof report.metadata === 'object' ? report.metadata : {};
                const conversationSummary = [meta.title, meta.model].filter(Boolean).join(' · ') || msg;
                const summary = isConversation ? conversationSummary : msg;
                const shortSummary = summary.length > 70 ? summary.slice(0, 70) + '…' : summary;
                return `
                <tr style="cursor:pointer;" onclick="adminApp.showAgentReportDetail(${idx})">
                  <td style="white-space:nowrap;">${CRTime.formatTime(report.created_at)}</td>
                  <td class="cell-ellipsis" title="${escapeHtml(report.username || '')}">${escapeHtml(report.username || String(report.user_id || '-'))}</td>
                  <td class="cell-ellipsis" style="font-size:12px;">${escapeHtml(isConversation ? t('完整会话报告') : t('工具失败'))}</td>
                  <td class="cell-ellipsis" style="font-size:12px;" title="${escapeHtml(isConversation ? (meta.source || '') : (report.tool_name || ''))}">${escapeHtml(isConversation ? (meta.source || '-') : (report.tool_name || '-'))}</td>
                  <td class="cell-ellipsis" title="${escapeHtml(summary)}">${escapeHtml(shortSummary || '-')}</td>
                  <td style="white-space:nowrap;">${sourceId != null ? `#${sourceId} · ` : ''}${transcriptCount} ${t('条消息')}</td>
                  <td><button class="blora-button" onclick="event.stopPropagation();adminApp.showAgentReportDetail(${idx})" data-variant="secondary" data-size="sm">${t('详情')}</button></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        `);
      } catch (error) {
        if (seq !== this._agentReportsLoadSeq) return;
        setHTML(listEl, `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    agentReportPlainText(report) {
      const isConversation = report.report_type === 'conversation';
      const sourceId = report.thread_id != null ? report.thread_id
        : (report.conversation_id != null ? report.conversation_id : null);
      const metadata = report.metadata && typeof report.metadata === 'object' ? report.metadata : {};
      const lines = [
        `${t('时间')}: ${CRTime.formatTime(report.created_at)}`,
        `${t('用户')}: ${report.username || report.user_id || '-'}`,
        `${t('报告类型')}: ${isConversation ? t('完整会话报告') : t('工具失败')}`,
        `${t('会话 ID')}: ${sourceId != null ? `#${sourceId}${metadata.source ? ` (${metadata.source})` : ''}` : '-'}`,
        `${t('失败工具')}: ${report.tool_name || '-'}`,
        `${t('报错信息')}:`,
        report.error_message || '-'
      ];
      if (metadata.title) lines.push(`${t('标题')}: ${metadata.title}`);
      if (metadata.model) lines.push(`${t('模型')}: ${metadata.model}`);
      if (metadata.system_prompt) lines.push(`${t('系统提示词')}: ${metadata.system_prompt}`);
      lines.push('', `--- ${t('完整会话')} ---`);
      const transcript = Array.isArray(report.transcript) ? report.transcript : [];
      const roleLabel = { user: t('用户'), assistant: t('助手'), tool: t('工具'), system: t('系统'), reasoning: t('思考'), recap: t('复核') };
      for (const entry of transcript) {
        const label = roleLabel[entry.role] || entry.role || '-';
        lines.push('');
        lines.push(`[${label}]${entry.tool_name ? ` ${entry.tool_name}` : ''}`);
        if (entry.reasoning) lines.push(`${t('思考过程')}: ${entry.reasoning}`);
        if (entry.tool_calls) {
          const meta = entry.tool_calls;
          if (meta.status) lines.push(`${t('状态')}: ${meta.status}`);
          if (meta.error) lines.push(`${t('报错')}: ${meta.error}`);
          if (meta.arguments) lines.push(`${t('参数')}: ${meta.arguments}`);
        }
        if (Array.isArray(entry.attachments) && entry.attachments.length) {
          lines.push(`${t('附件')}: ${entry.attachments.map(item => `${item.filename || item.kind || ''} (${item.mime || ''}, ${item.byte_size || 0}B)`).join(', ')}`);
        }
        lines.push(String(entry.content || ''));
      }
      return lines.join('\n');
    },

    async copyAgentReportText(idx) {
      const report = this._agentReportsCache[idx];
      if (!report) return;
      const button = document.getElementById('agentReportCopyBtn');
      try {
        await navigator.clipboard.writeText(this.agentReportPlainText(report));
        if (button) button.textContent = t('已复制');
      } catch (_) {
        const area = document.createElement('textarea');
        area.value = this.agentReportPlainText(report);
        document.body.appendChild(area);
        area.select();
        try { document.execCommand('copy'); if (button) button.textContent = t('已复制'); } catch (_) { /* ignore */ }
        area.remove();
      }
      setTimeout(() => { if (button) button.textContent = t('复制全部'); }, 2000);
    },

    showAgentReportDetail(idx) {
      const report = this._agentReportsCache[idx];
      if (!report) return;

      const transcript = Array.isArray(report.transcript) ? report.transcript : [];
      const roleLabel = { user: t('用户'), assistant: t('助手'), tool: t('工具'), system: t('系统'), reasoning: t('思考'), recap: t('复核') };
      const statusTone = (status) => status === 'failed' ? 'var(--destructive)' : status === 'succeeded' ? 'var(--status-success, #259566)' : 'var(--muted-foreground)';
      const preStyle = 'white-space:pre-wrap;word-break:break-word;max-height:420px;overflow:auto;';
      const transcriptHtml = transcript.length ? transcript.map((entry) => {
        const label = roleLabel[entry.role] || entry.role || '-';
        const tone = entry.role === 'tool' && entry.tool_calls?.status ? statusTone(entry.tool_calls.status) : 'var(--muted-foreground)';
        const metaBits = [];
        if (entry.tool_calls?.status) metaBits.push(`<span style="color:${tone};font-weight:600;">${escapeHtml(entry.tool_calls.status)}</span>`);
        if (entry.tool_name) metaBits.push(escapeHtml(entry.tool_name));
        if (entry.connector_sequence != null) metaBits.push(`#${escapeHtml(String(entry.connector_sequence))}`);
        const attachments = Array.isArray(entry.attachments) && entry.attachments.length
          ? `<div style="font-size:12px;color:var(--muted-foreground);margin:4px 0;">${t('附件')}: ${entry.attachments.map(item => escapeHtml(`${item.filename || item.kind || '-'}${item.mime ? ` (${item.mime})` : ''}`)).join(' · ')}</div>`
          : '';
        const reasoning = entry.reasoning
          ? `<div style="font-size:12px;color:var(--muted-foreground);margin-top:4px;">${t('思考过程')}</div><pre class="error-detail-pre" style="${preStyle}">${escapeHtml(String(entry.reasoning))}</pre>`
          : '';
        const args = entry.tool_calls?.arguments
          ? `<div style="font-size:12px;color:var(--muted-foreground);margin-top:4px;">${t('参数')}</div><pre class="error-detail-pre" style="${preStyle}">${escapeHtml(String(entry.tool_calls.arguments))}</pre>`
          : '';
        return `<div style="margin-bottom:10px;">
          <div style="font-size:12px;color:var(--muted-foreground);margin-bottom:2px;">${escapeHtml(label)}${metaBits.length ? ' · ' + metaBits.join(' · ') : ''}</div>
          ${attachments}
          <pre class="error-detail-pre" style="${preStyle}">${escapeHtml(String(entry.content || ''))}${entry.tool_calls?.error ? `\n${t('报错')}: ${escapeHtml(String(entry.tool_calls.error))}` : ''}</pre>
          ${args}${reasoning}
        </div>`;
      }).join('') : `<p class="error-detail-empty">${t('没有会话内容')}</p>`;

      const isConversation = report.report_type === 'conversation';
      const sourceId = report.thread_id != null ? report.thread_id
        : (report.conversation_id != null ? report.conversation_id : null);
      const metadata = report.metadata && typeof report.metadata === 'object' ? report.metadata : {};
      const rows = [
        [t('时间'), CRTime.formatTime(report.created_at)],
        [t('用户'), escapeHtml(report.username || (report.user_id != null ? `ID: ${report.user_id}` : '-'))],
        [t('报告类型'), escapeHtml(isConversation ? t('完整会话报告') : t('工具失败'))],
        [t('会话 ID'), sourceId != null ? escapeHtml(`#${sourceId}${metadata.source ? ` (${metadata.source})` : ''}`) : '-'],
        [t('失败工具'), escapeHtml(report.tool_name || '-')],
        [t('调用 ID'), escapeHtml(report.tool_call_id || '-')],
        [t('会话消息数'), String(Array.isArray(report.transcript) ? report.transcript.length : (report.message_count || 0))]
      ];
      if (metadata.title) rows.push([t('标题'), escapeHtml(String(metadata.title))]);
      if (metadata.model) rows.push([t('模型'), escapeHtml(String(metadata.model))]);
      if (metadata.system_prompt) rows.push([t('系统提示词'), `<pre class="error-detail-pre" style="${preStyle}">${escapeHtml(String(metadata.system_prompt))}</pre>`]);
      if (metadata.temperature != null) rows.push(['Temperature', escapeHtml(String(metadata.temperature))]);
      if (metadata.max_tokens != null) rows.push(['Max Tokens', escapeHtml(String(metadata.max_tokens))]);

      const content = document.getElementById('errorDetailContent');
      const pageRows = [
        { id: 'overview', title: t('基本信息'), content: rows.map(([label, value]) => `
          <div class="error-detail-row"><span class="error-detail-label">${label}</span><span class="error-detail-value">${value}</span></div>`).join('') },
        { id: 'error', title: t('报错信息'), content: report.error_message ? `<pre class="error-detail-pre error-detail-pre--message">${escapeHtml(report.error_message)}</pre>` : `<p class="error-detail-empty">${t('没有报错信息')}</p>` },
        { id: 'transcript', title: t('完整会话'), content: `<div style="margin-bottom:10px;text-align:right;"><button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="agentReportCopyBtn" onclick="event.stopPropagation();adminApp.copyAgentReportText(${idx})">${t('复制全部')}</button></div>${transcriptHtml}` }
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
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
