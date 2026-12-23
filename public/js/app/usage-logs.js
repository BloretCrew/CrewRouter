// public/js/app/usage-logs.js — 12 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _usageRequestSourceMeta(source) {
      const s = String(source || 'unknown').toLowerCase();
      const map = {
        grok: {
          label: 'Grok',
          color: 'var(--chart-2)'
        },
        codex: {
          label: 'Codex',
          color: 'var(--success)'
        },
        claude_code: {
          label: 'Claude Code',
          color: 'var(--warning)'
        },
        opencode: {
          label: 'OpenCode',
          color: 'var(--info)'
        },
        qwen_code: {
          label: 'Qwen Code',
          color: 'var(--chart-2)'
        },
        hermes: {
          label: 'Hermes',
          color: 'var(--pink)'
        },
        openclaw: {
          label: 'OpenClaw',
          color: 'var(--chart-1)'
        },
        deepseek_harness: {
          label: 'DeepSeek Harness',
          color: 'var(--brand-blue)'
        },
        blora_agent: { label: 'Blora Agent', color: '#7c5cff' },
        unknown: { label: t('未知/其他'), color: 'var(--muted-foreground)' }
      };
      return map[s] || map.unknown;
    },

    _libraryHarnessList() {
      return [
        { id: 'claude_code', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
        { id: 'grok', label: 'Grok' },
        { id: 'opencode', label: 'OpenCode' },
        { id: 'qwen_code', label: 'Qwen Code' },
        { id: 'hermes', label: 'Hermes' },
        { id: 'openclaw', label: 'OpenClaw' },
        { id: 'deepseek_harness', label: 'DeepSeek Harness' },
        { id: 'blora_agent', label: 'Blora Agent' },
      ];
    },

    _harnessLabel(harnessId) {
      if (!harnessId || harnessId === 'default') return t('全部工具（默认）');
      return this._usageRequestSourceMeta(harnessId).label;
    },

    _harnessIconHtml(source, size = 14) {
      const icon = typeof window.harnessIconHtml === 'function' ? window.harnessIconHtml(source, size) : '';
      if (icon) return icon;
      const meta = this._usageRequestSourceMeta(source);
      const diameter = Math.max(6, size / 2);
      return `<span class="library-key-bubble-dot" style="background:${meta.color};width:${diameter}px;height:${diameter}px;"></span>`;
    },

    _getKeyHarnessBinding(key, harnessId) {
      if (!key || !harnessId) return null;
      const list = Array.isArray(key.harness_models) ? key.harness_models : [];
      return list.find(h => String(h.harness) === String(harnessId)) || null;
    },

    _usageRequestSourceBadge(source) {
      const meta = this._usageRequestSourceMeta(source);
      const icon = typeof window.harnessIconHtml === 'function' ? window.harnessIconHtml(source) : '';
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${icon ? icon + ' ' : ''}${escapeHtml(meta.label)}</span>`;
    },

    _buildUsageLogFilterParams() {
      const modelQ = (document.getElementById('usageLogModelFilter')?.value || '').trim();
      const requestType = (document.getElementById('usageLogRequestTypeFilter')?.value || '').trim();
      const requestSource = (document.getElementById('usageLogRequestSourceFilter')?.value || '').trim();
      const startDate = document.getElementById('usageLogStartDate')?.value || '';
      const endDate = document.getElementById('usageLogEndDate')?.value || '';
      const params = new URLSearchParams();
      if (modelQ) params.append('model_q', modelQ);
      if (requestType) params.append('request_type', requestType);
      if (requestSource) params.append('request_source', requestSource);
      if (startDate) params.append('start_date', startDate);
      if (endDate) params.append('end_date', endDate);
      return params;
    },

    async loadUsageLogs(page = 1) {
      this.usageLogPage = Math.max(1, page || 1);
      const seq = this._usageLogsLoadSeq = (this._usageLogsLoadSeq || 0) + 1;
      const params = this._buildUsageLogFilterParams();
      params.set('page', String(this.usageLogPage));
      params.set('limit', String(this.usageLogLimit));

      const container = document.getElementById('usageLogsList');
      if (!container) return;
      setHTML(container, pageLoadingHtml(t('加载调用记录...'), { compact: true }));

      try {
        const response = await fetch(`/api/user/usage-logs?${params}`);
        if (!response.ok) throw new Error(t('加载失败'));
        const data = await response.json();
        if (seq !== this._usageLogsLoadSeq) return;

        this.usageLogTotal = data.total;
        this._usageLogsCache = data.logs || [];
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
            <colgroup><col class="usage-col-time"><col class="usage-col-model"><col class="usage-col-series"><col class="usage-col-source"><col class="usage-col-key"><col class="usage-col-tokens"><col class="usage-col-cache"><col class="usage-col-cost"></colgroup>
            <thead>
              <tr>
                <th>${t('时间')}</th>
                <th>${t('模型')}</th>
                <th>${t('系列')}</th>
                <th>${t('客户端')}</th>
                <th>API Key</th>
                <th>Token</th>
                <th>${t('缓存命中')}</th>
                <th>${t('积分')}</th>
              </tr>
            </thead>
            <tbody>
              ${data.logs.map((log, idx) => {
                const promptTokens = parseInt(log.prompt_tokens || 0, 10);
                const cachedTokens = parseInt(log.cached_tokens || 0, 10);
                const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
                const cacheDisplay = cachedTokens > 0
                  ? `<span style="color:var(--success);" title="${cachedTokens.toLocaleString()}">${this._formatBigNumber(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span>`
                  : '<span style="color:var(--muted-foreground);">-</span>';
                const modelLabel = log.model_name
                  || (log.request_type === 'fusion' ? 'Fusion' : null)
                  || (log.model_id ? String(log.model_id) : null)
                  || t('(未知)');
                const modelHtml = window.ModelIcon?.modelDisplayHtml?.(log, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
                const costVal = parseFloat(log.cost || 0);
                const tokensVal = parseInt(log.tokens_used || 0, 10);
                const costDisplay = (costVal === 0 && tokensVal > 0)
                  ? t('0（配额内）')
                  : costVal.toFixed(6);
                return `
                <tr style="cursor:pointer;" onclick="app.showUsageDetail(${idx})">
                  <td style="white-space:nowrap;">${escapeHtml(CRTime.formatTime(log.created_at))}</td>
                  <td style="white-space:normal;overflow-wrap:anywhere;"><div>${modelHtml}</div>${ModelIdentity.summary(log)}</td>
                  <td>${escapeHtml(log.series || '-')}</td>
                  <td>${this._usageRequestSourceBadge(log.request_source)}</td>
                  <td><code style="font-size:12px;">${escapeHtml(log.key_prefix || '-')}****</code> ${log.key_name ? `<span style="color:var(--muted-foreground);font-size:11px;">(${escapeHtml(log.key_name)})</span>` : ''}</td>
                  <td title="${(log.tokens_used || 0).toLocaleString()}">${this._formatBigNumber(parseInt(log.tokens_used || 0, 10))}</td>
                  <td>${cacheDisplay}</td>
                  <td>${costDisplay}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        `);
      } catch (error) {
        if (seq !== this._usageLogsLoadSeq) return;
        console.error(t('加载调用记录失败:'), error);
        setHTML(container, `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))} <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.loadUsageLogs(${this.usageLogPage})">${t('重试')}</button></p>`);
      }
    },

    clearUsageLogFilters() {
      const modelEl = document.getElementById('usageLogModelFilter');
      const typeEl = document.getElementById('usageLogRequestTypeFilter');
      const sourceEl = document.getElementById('usageLogRequestSourceFilter');
      const startEl = document.getElementById('usageLogStartDate');
      const endEl = document.getElementById('usageLogEndDate');
      if (modelEl) modelEl.value = '';
      if (typeEl) typeEl.value = '';
      if (sourceEl) sourceEl.value = '';
      if (startEl) startEl.value = '';
      if (endEl) endEl.value = '';
      this.loadUsageLogs(1);
    },

    async exportUsageLogs() {
      const btn = document.getElementById('usageLogExportBtn');
      try {
        if (btn) setButtonLoading(btn, t('导出中...'));
        const params = this._buildUsageLogFilterParams();
        const res = await fetch(`/api/user/usage-logs/export?${params.toString()}`);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `${t('导出失败 (')}${res.status})`);
        }
        const blob = await res.blob();
        const cd = res.headers.get('Content-Disposition') || '';
        const match = cd.match(/filename="?([^"]+)"?/i);
        const filename = match ? match[1] : `my-usage-logs-${Date.now()}.csv`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        this.showToast(t('导出成功'), 'success');
      } catch (error) {
        console.error(t('导出调用记录失败:'), error);
        this.showToast(error.message || t('导出失败'), 'error');
      } finally {
        if (btn) clearButtonLoading(btn, t('导出 CSV'));
      }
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

    async showUsageDetail(idx) {
      let log = this._usageLogsCache[idx];
      if (!log) return;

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
          const res = await fetch(`/api/user/usage-logs/${log.id}`);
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

      const modelLabel = log.model_name
        || (log.request_type === 'fusion' ? 'Fusion' : null)
        || (log.model_id ? String(log.model_id) : null)
        || t('(未知)');
      const modelHtml = window.ModelIcon?.modelDisplayHtml?.(log, modelLabel, { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(modelLabel);
      const costVal = parseFloat(log.cost || 0);
      const tokensVal = parseInt(log.tokens_used || 0, 10);
      const costDisplay = (costVal === 0 && tokensVal > 0)
        ? t('0（配额内）')
        : costVal.toFixed(6);
      const rows = [
        [t('调用时间'), escapeHtml(CRTime.formatTime(log.created_at))],
        [t('模型'), modelHtml],
        [t('系列'), escapeHtml(log.series || '-')],
        [t('供应商'), renderProviderNameTag(log.provider_name) || '<span class="model-provider-missing">-</span>'],
        [t('请求类型'), escapeHtml(log.request_type || '-')],
        [t('客户端'), this._usageRequestSourceBadge(log.request_source) + (log.user_agent ? ` <span style="color:var(--muted-foreground);font-size:11px;word-break:break-all;">${escapeHtml(String(log.user_agent).slice(0, 120))}</span>` : '')],
        ['API Key', `<code style="font-size:12px;">${escapeHtml(log.key_prefix || '-')}****</code>${log.key_name ? ` <span style="color:var(--muted-foreground);font-size:11px;">(${escapeHtml(log.key_name)})</span>` : ''}`],
        [t('总 Token'), this._formatBigNumber(parseInt(log.tokens_used || 0, 10))],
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
      if (log.messages) {
        try {
          const msgs = typeof log.messages === 'string' ? JSON.parse(log.messages) : log.messages;
          const formatted = (Array.isArray(msgs) ? msgs : [msgs]).map(m => {
            const role = m.role === 'system' ? '🔧 System' : m.role === 'user' ? '👤 User' : '🤖 Assistant';
            const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2);
            return `<div style="margin-bottom:8px;"><div style="font-size:11px;color:var(--muted-foreground);margin-bottom:2px;">${role}</div><pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:200px;overflow-y:auto;">${escapeHtml(content)}</pre></div>`;
          }).join('');
          messagesHtml = `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('请求消息')}</span><div style="max-height:400px;overflow-y:auto;">${formatted}</div></div>`;
        } catch {
          messagesHtml = `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('请求消息')}</span><pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:400px;overflow-y:auto;">${escapeHtml(String(log.messages))}</pre></div>`;
        }
      }

      let responseHtml = '';
      if (log.response) {
        responseHtml = `<div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);"><span style="color:var(--muted-foreground);font-size:13px;">${t('AI 回复')}</span><pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:400px;overflow-y:auto;">${escapeHtml(log.response)}</pre></div>`;
      }

      const content = document.getElementById('usageDetailContent');
      if (!content) return;
      setHTML(content, rows.map(([label, value]) => `
        <div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">
          <span style="color:var(--muted-foreground);font-size:13px;">${label}</span>
          <span style="font-size:14px;">${value}</span>
        </div>
      `).join('') + ModelIdentity.detail(log) + this._maskingSectionHtml(log) + messagesHtml + responseHtml);

      const modal = document.getElementById('usageDetailModal');
      if (modal) {
        this.showModal('usageDetailModal');
      }
    },

    formatRuleDuration(hours) {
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
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
