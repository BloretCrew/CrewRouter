(function (parts) {
  'use strict';
  Object.assign(parts, {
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
        blora_agent: { label: 'Blora Agent', color: '#7c5cff' },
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
      const icon = window.harnessIconHtml(source);
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${icon ? icon + ' ' : ''}${escapeHtml(meta.label)}</span>`;
    },

    _customInstructionsBadge(count) {
      const n = parseInt(count || 0, 10);
      if (!(n > 0)) return '';
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;margin-left:6px;background:color-mix(in srgb, var(--success) 15%, transparent);color:var(--status-success);" title="${n} ${t('个自定义提示词文件')}"><span data-fluent-icon="document-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${n}</span>`;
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
          <div style="font-size:13px;font-weight:600;word-break:break-all;"><span data-fluent-icon="document-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${file}</div>
          <div style="margin-top:2px;">${detail}</div>
          ${contentPre}${toggleBtn}
        </div>`;
      }).join('');
      return `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('自定义提示词')}</span><div>${blocks || t('无')}</div></div>`;
    },

    _maskingSectionHtml(log) {
      const mask = log && log.plugin_meta && log.plugin_meta.masking;
      if (!mask || mask.enabled !== true) return '';
      const parts = [];
      if (mask.masked > 0) parts.push(`${mask.masked} ${t('处已脱敏')}`);
      if (mask.warn > 0) parts.push(`${mask.warn} ${t('处仅提醒')}`);
      if (mask.restored > 0) parts.push(`${mask.restored} ${t('处已还原')}`);
      if (mask.unresolved > 0) parts.push(`${mask.unresolved} ${t('处未能还原')}`);
      const kinds = Object.entries(mask.kinds || {}).map(([kind, info]) => {
        const head = info && info.head ? `${escapeHtml(info.head)}…` : '—';
        const len = info && info.len ? `${info.len}` : '?';
        return `<div style="font-size:12px;margin:2px 0;"><code>${escapeHtml(kind)}</code> ×${(info.masked || 0) + (info.warn || 0) + (info.block || 0)} <span style="color:var(--muted-foreground);">(${t('首字符')} ${head}, ${t('共')} ${len} ${t('个字符')})</span></div>`;
      }).join('');
      const summary = parts.join('，') || t('已脱敏');
      return `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('隐私脱敏')}</span><div><div style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;background:color-mix(in srgb, var(--success) 15%, transparent);color:var(--status-success);margin-bottom:4px;">${t('已脱敏')}</div> <span style="font-size:12px;color:var(--muted-foreground);">${escapeHtml(summary)}</span>${kinds ? `<div style="margin-top:4px;">${kinds}</div>` : ''}</div></div>`;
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
          <table class="usage-logs-table">
            <colgroup><col class="usage-col-time"><col class="usage-col-user"><col class="usage-col-model"><col class="usage-col-provider"><col class="usage-col-type"><col class="usage-col-source"><col class="usage-col-tokens"><col class="usage-col-cost"><col class="usage-col-latency"><col class="usage-col-actions"></colgroup>
            <thead>
              <tr>
                <th>${t('时间')}</th>
                <th>${t('用户')}</th>
                <th>${t('模型')}</th>
                <th>${t('供应商')}</th>
                <th>${t('类型')}</th>
                <th>${t('客户端')}</th>
                <th>Token</th>
                <th>${t('积分')}</th>
                <th>${t('延迟')}</th>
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
                const modelHtml = window.ModelIcon?.modelDisplayHtml?.(log, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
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
                    <div style="font-weight:500;">${modelHtml}</div>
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
                  <td class="cell-actions"><button type="button" class="blora-button" data-usage-detail-idx="${idx}" data-variant="secondary" data-size="sm">${t('详情')}</button></td>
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
      const modelHtml = window.ModelIcon?.modelDisplayHtml?.(log, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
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
        [t('模型'), modelHtml],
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
      `).join('') + ModelIdentity.detail(log) + this._maskingSectionHtml(log) + this._customInstructionsSectionHtml(log) + messagesHtml + responseHtml);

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
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
