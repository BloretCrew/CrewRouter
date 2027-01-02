/* Feature: usage-logs — 调用记录（挂载于统计页 #statsTabLogs 子页签，双 scope 共用）
 *
 * 差异声明（scopes 配置）：
 * - team: 增加用户/供应商筛选条件，表格显示用户、供应商、延迟与详情列，详情含消息分析统计与自定义提示词片段。
 * - personal: 只展示本人的模型、系列、客户端、API Key、Token、缓存命中与积分，详情字段与 team 同源。
 */
(function (global) {
  'use strict';

  global.CrewFeatures.define('usage-logs', {
    manifest: {
      id: 'usage-logs',
      routes: ['statsTabLogs'],
      scopes: ['personal', 'team'],
      mountId: { personal: 'statsTabLogs', team: 'statsTabLogs' },
      bridge: [
        'loadUsageLogs', 'clearUsageLogFilters', 'exportUsageLogs', 'exportUsageAggregate',
        'showUsageDetail', '_buildUsageLogFilterParams', '_usageRequestTypeBadge', '_usageRequestTypeMeta',
        '_usageRequestSourceBadge'
      ],
      bridgeProps: ['usageLogPage', 'usageLogTotal', '_usageLogCache']
    },

    create(ctx) {
      const { ui } = ctx;
      const esc = ui.esc;
      const t = ctx.t;
      const PAGE_SIZE = 50;

      let page = 1;
      let total = 0;
      let cache = [];
      let loadSeq = 0;
      let rootEl = null;
      let bound = false;

      const $ = id => document.getElementById(id);
      const bigNum = n => {
        const num = Number(n) || 0;
        if (num >= 1e9) return (num / 1e9).toFixed(2) + 'B';
        if (num >= 1e6) return (num / 1e6).toFixed(2) + 'M';
        if (num >= 1e3) return (num / 1e3).toFixed(1) + 'K';
        return num.toLocaleString();
      };
      const fmtTime = v => (global.CRTime ? global.CRTime.formatTime(v) : String(v || '-'));
      const fmtLatency = v => (v == null || !Number.isFinite(Number(v)) ? '-' : `${Math.round(Number(v)).toLocaleString('zh-CN')}ms`);

      function typeMeta(type) {
        const k = String(type || '').toLowerCase();
        const map = {
          chat: { label: 'Chat', color: 'var(--info)' },
          responses: { label: 'Responses', color: 'var(--purple)' },
          fusion: { label: 'Fusion', color: 'var(--warning)' },
          playground: { label: 'Playground', color: 'var(--success)' },
          imagine: { label: 'Imagine', color: 'var(--chart-2)' },
          agent_manage: { label: 'Agent Manage', color: 'var(--purple)' }
        };
        return map[k] || (type ? { label: String(type), color: 'var(--muted-foreground)' } : { label: '-', color: 'var(--muted-foreground)' });
      }

      function typeBadge(type) {
        const meta = typeMeta(type);
        if (meta.label === '-') return `<span style="color:var(--muted-foreground);">-</span>`;
        return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${esc(meta.label)}</span>`;
      }

      function rateLimitSummary(rateLimit) {
        if (!rateLimit) return '-';
        if (typeof rateLimit === 'string') {
          try { rateLimit = JSON.parse(rateLimit); } catch (_) { return '-'; }
        }
        const entries = Object.entries(rateLimit.headers || {});
        const read = (frags, excl = []) => entries.find(([key, val]) => {
          const k = key.toLowerCase();
          return frags.every(f => k.includes(f)) && !excl.some(f => k.includes(f)) && val != null;
        })?.[1] ?? null;
        const pair = (r, l, reset) => {
          if (r == null && l == null) return '-';
          return `${r != null ? r : '-'} / ${l != null ? l : '-'}${reset ? `（${reset}）` : ''}`;
        };
        const parts = [
          pair(read(['requests', 'remaining']), read(['requests', 'limit']), read(['requests', 'reset'])),
          pair(read(['token', 'remaining'], ['input', 'output']), read(['token', 'limit'], ['input', 'output']), read(['token', 'reset'], ['input', 'output']))
        ];
        const out = [];
        if (parts[0] !== '-') out.push(`${t('请求')} ${parts[0]}`);
        if (parts[1] !== '-') out.push(`Token ${parts[1]}`);
        if (rateLimit.retry_after) out.push(`Retry-After ${rateLimit.retry_after}`);
        return out.length ? out.join(' · ') : t('已采集响应头（无标准限流字段）');
      }

      function maskingSectionHtml(log) {
        const mask = log?.plugin_meta?.masking;
        if (!mask || mask.enabled !== true) return '';
        const parts = [];
        if (mask.masked > 0) parts.push(`${mask.masked} ${t('处已脱敏')}`);
        if (mask.warn > 0) parts.push(`${mask.warn} ${t('处仅提醒')}`);
        if (mask.restored > 0) parts.push(`${mask.restored} ${t('处已还原')}`);
        if (mask.unresolved > 0) parts.push(`${mask.unresolved} ${t('处未能还原')}`);
        const kinds = Object.entries(mask.kinds || {}).map(([kind, info]) => {
          const head = info?.head ? `${esc(info.head)}…` : '—';
          const len = info?.len ? info.len : '?';
          return `<div style="font-size:12px;margin:2px 0;"><code>${esc(kind)}</code> ×${(info.masked || 0) + (info.warn || 0) + (info.block || 0)} <span style="color:var(--muted-foreground);">(${t('首字符')} ${head}, ${t('共')} ${len} ${t('个字符')})</span></div>`;
        }).join('');
        return `<div class="detail-row"><span class="detail-label">${t('隐私脱敏')}</span><div><div style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;background:color-mix(in srgb, var(--success) 15%, transparent);color:var(--status-success);margin-bottom:4px;">${t('已脱敏')}</div> <span style="font-size:12px;color:var(--muted-foreground);">${esc(parts.join('，') || t('已脱敏'))}</span>${kinds ? `<div style="margin-top:4px;">${kinds}</div>` : ''}</div></div>`;
      }

      function ciSourceLabel(source) {
        return ({ claude_md: 'CLAUDE.md', agents_md: 'AGENTS.md', cursorrules: '.cursorrules', qwen_md: 'QWEN.md', soul_md: 'SOUL.md' })[source] || t('其他');
      }

      function customInstructionsSectionHtml(log) {
        const ci = log?.plugin_meta?.customInstructions;
        if (!ci) return '';
        if (!Array.isArray(ci)) {
          return ci.skipped === 'size'
            ? `<div class="detail-row"><span class="detail-label">${t('自定义提示词')}</span><span style="color:var(--muted-foreground);font-size:13px;">${t('请求过大，已跳过提取')}</span></div>` : '';
        }
        if (!ci.length) return '';
        const blocks = ci.map((item, idx) => {
          const truncated = !!item.truncated;
          return `<div style="margin:10px 0;padding:10px;border:1px solid var(--border);border-radius:8px;">
            <div style="font-size:13px;font-weight:600;word-break:break-all;">${esc(item.file || t('未知'))}</div>
            <div style="margin-top:2px;font-size:12px;color:var(--muted-foreground);">${esc(ciSourceLabel(item.source))} · ${(parseInt(item.chars, 10) || 0).toLocaleString()} ${t('字符')}${truncated ? ` <span style="color:var(--warning);">(${t('已截断')})</span>` : ''}</div>
            <pre style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:8px 0 0;max-height:220px;overflow-y:auto;${truncated ? 'display:none;' : ''}" data-ci-content="${idx}">${esc(item.content || '')}</pre>
            ${truncated ? `<button type="button" class="blora-button" data-ci-toggle="${idx}" style="margin-top:8px;" data-variant="secondary" data-size="sm">${t('查看全部')}</button>` : ''}
          </div>`;
        }).join('');
        return `<div class="detail-row"><span class="detail-label">${t('自定义提示词')}</span><div>${blocks}</div></div>`;
      }

      function buildMarkup() {
        const host = $('statsTabLogs');
        if (!host) return null;
        const appExpr = ctx.isTeam ? 'adminApp' : 'app';
        const selStyle = (min, extra = '') => `style="min-width:${min}px;${extra}"`;
        host.innerHTML = `
          ${ctx.isTeam ? `<p style="font-size:13px;color:var(--muted-foreground);margin:0 0 12px;">${t('查看 API 调用明细，支持按用户、模型、供应商、类型与日期筛选。点击行可查看完整详情。')}</p>` : ''}
          <div class="admin-filter-bar cr-log-filters" style="margin-bottom:16px;">
            ${ctx.isTeam ? `<input type="text" id="usageLogUserFilter" class="input" placeholder="${t('用户 ID 或用户名...')}" data-i18n-placeholder="用户 ID 或用户名..." ${selStyle(140)}>` : ''}
            <input type="text" id="usageLogModelFilter" class="blora-input input" placeholder="${t('模型名称...')}" data-i18n-placeholder="模型名称..." ${selStyle(140)}>
            ${ctx.isTeam ? `<input type="text" id="usageLogProviderFilter" class="input" placeholder="${t('供应商...')}" data-i18n-placeholder="供应商..." ${selStyle(120)}>` : ''}
            <blora-select id="usageLogRequestTypeFilter" placeholder="${t('全部类型')}" data-i18n-placeholder="全部类型" ${selStyle(130)}>
              ${[['', '全部类型'], ['chat', 'chat'], ['responses', 'responses'], ['fusion', 'fusion'], ['playground', 'playground'], ['imagine', 'Imagine'], ['agent_manage', 'Agent Manage']].map(([v, l]) => `<blora-option value="${v}">${esc(t(l))}</blora-option>`).join('')}
            </blora-select>
            <blora-select id="usageLogRequestSourceFilter" placeholder="${t('全部客户端')}" data-i18n-placeholder="全部客户端" title="${t('客户端来源')}" data-i18n-title="客户端来源" ${selStyle(140)}>
              ${[['', '全部客户端'], ['grok', 'Grok'], ['codex', 'Codex'], ['claude_code', 'Claude Code'], ['opencode', 'OpenCode'], ['qwen_code', 'Qwen Code'], ['hermes', 'Hermes'], ['openclaw', 'OpenClaw'], ['deepseek_harness', 'DeepSeek'], ['unknown', '未知/其他']].map(([v, l]) => `<blora-option value="${v}">${esc(t(l))}</blora-option>`).join('')}
            </blora-select>
            <blora-select id="usageLogPurposeFilter" placeholder="${t('全部用途')}" data-i18n-placeholder="全部用途" title="${t('请求用途（request_semantics）')}" data-i18n-title="请求用途（request_semantics）" ${selStyle(140)}>
              ${[['', '全部用途'], ['primary', '正常对话'], ['compaction', '上下文压缩'], ['review', '审查'], ['subagent', '子代理'], ['title', '会话标题'], ['plan', '计划'], ['heartbeat', '心跳/探活'], ['retry', '重试'], ['other_automation', '其他自动化']].map(([v, l]) => `<blora-option value="${v}">${esc(t(l))}</blora-option>`).join('')}
            </blora-select>
            ${ctx.isTeam ? `<label class="m-switch-row" style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--muted-foreground);white-space:nowrap;cursor:pointer;"><input type="checkbox" id="usageLogIncludeInternal"><span>${esc(t('包含内部调用'))}</span></label>` : ''}
            <input type="date" id="usageLogStartDate" class="blora-input input" title="${t('开始日期')}" data-i18n-title="开始日期">
            <input type="date" id="usageLogEndDate" class="blora-input input" title="${t('结束日期')}" data-i18n-title="结束日期">
            <button type="button" class="blora-button" onclick="${appExpr}.loadUsageLogs(${ctx.isTeam ? '1' : ''})" data-variant="primary"><span data-i18n="查询">${t('查询')}</span></button>
            <button type="button" class="blora-button" onclick="${appExpr}.clearUsageLogFilters()" data-variant="secondary"><span data-i18n="清除">${t('清除')}</span></button>
            <button type="button" class="blora-button" id="usageLogExportBtn" onclick="${appExpr}.exportUsageLogs()" title="${t('按当前筛选条件导出 CSV（最多 5 万条）')}" data-i18n-title="按当前筛选条件导出 CSV（最多 5 万条）" data-variant="secondary"><span data-i18n="导出 CSV">${t('导出 CSV')}</span></button>
            ${ctx.isTeam ? `<button type="button" class="blora-button" id="usageAggregateExportBtn" onclick="adminApp.exportUsageAggregate()" data-variant="secondary"><span data-i18n="导出用量聚合">${t('导出用量聚合')}</span></button>` : ''}
            <span id="usageLogCount" class="filter-info"></span>
          </div>
          <div id="usageLogsList" class="models-table"></div>
          <div class="usage-log-pager" style="display:flex;justify-content:center;align-items:center;gap:8px;margin-top:16px;">
            <button type="button" id="usageLogPrevBtn" class="blora-button" onclick="${appExpr}.loadUsageLogs(${appExpr}.usageLogPage - 1)" disabled data-variant="secondary"><span data-i18n="上一页">${t('上一页')}</span></button>
            <span id="usageLogPageInfo" style="padding: 8px 12px; color: var(--muted-foreground);"></span>
            <button type="button" id="usageLogNextBtn" class="blora-button" onclick="${appExpr}.loadUsageLogs(${appExpr}.usageLogPage + 1)" data-variant="secondary"><span data-i18n="下一页">${t('下一页')}</span></button>
          </div>`;
        if (global.I18N?.applyDom) global.I18N.applyDom(host);
        global.CrewRouterLiquid?.scan?.(host);
        return host;
      }

      function filterValues() {
        return {
          user_id: undefined,
          model_q: ($('usageLogModelFilter')?.value || '').trim(),
          provider_q: ctx.isTeam ? ($('usageLogProviderFilter')?.value || '').trim() : '',
          request_type: ($('usageLogRequestTypeFilter')?.value || '').trim(),
          request_source: ($('usageLogRequestSourceFilter')?.value || '').trim(),
          purpose: ($('usageLogPurposeFilter')?.value || '').trim(),
          ...($('usageLogIncludeInternal')?.checked ? { include_internal: '1' } : {}),
          start_date: $('usageLogStartDate')?.value || '',
          end_date: $('usageLogEndDate')?.value || '',
          ...(ctx.isTeam ? (() => {
            const u = ($('usageLogUserFilter')?.value || '').trim();
            if (!u) return {};
            return /^\d+$/.test(u) ? { user_id: u } : { user_q: u };
          })() : {})
        };
      }

      function buildFilterParams() {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(filterValues())) {
          if (v != null && String(v).trim() !== '') params.set(k, v);
        }
        return params;
      }

      async function loadUsageLogs(nextPage) {
        page = Math.max(1, parseInt(nextPage, 10) || 1);
        const seq = ++loadSeq;
        const container = $('usageLogsList');
        if (!container) return;
        ui.setHtml(container, ui.loadingHtml(t('加载调用记录...')));

        try {
          const data = await ctx.api.usageLogs.list({ page, pageSize: PAGE_SIZE, filters: filterValues() });
          if (seq !== loadSeq) return;
          total = data.total;
          cache = data.items;
          page = data.page;
          const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

          if ($('usageLogCount')) $('usageLogCount').textContent = `${t('共')}${total}${t('条记录')}`;
          if ($('usageLogPageInfo')) $('usageLogPageInfo').textContent = `${t('第')}${page} / ${totalPages}${t('页')}`;
          if ($('usageLogPrevBtn')) $('usageLogPrevBtn').disabled = page <= 1;
          if ($('usageLogNextBtn')) $('usageLogNextBtn').disabled = page >= totalPages;

          if (!data.items.length) {
            ui.setHtml(container, `<p style="text-align:center;color:var(--muted-foreground);padding:40px;">${t('暂无调用记录')}</p>`);
            return;
          }

          const costDisplay = log => {
            const costVal = parseFloat(log.cost || 0);
            const tokensVal = parseInt(log.tokens_used || 0, 10);
            if (costVal === 0 && tokensVal > 0) {
              return ctx.isTeam
                ? `<span title="${t('配额内免费')}">0</span><span style="font-size:11px;color:var(--muted-foreground);margin-left:2px;">${t('配额内')}</span>`
                : t('0（配额内）');
            }
            return costVal.toFixed(6);
          };

          const modelLabel = log => log.model_name || (log.request_type === 'fusion' ? 'Fusion' : null) || (log.model_id ? String(log.model_id) : null) || t('(未知)');
          const modelHtml = log => global.ModelIcon?.modelDisplayHtml?.(log, modelLabel(log), { className: 'model-inline-icon', escape: esc }) || esc(modelLabel(log));

          // OAuth 请求归属：账户级 OAuth 按请求模型路由，历史 token 仍可能带 api_key_id，
          // 展示时以 OAuth 客户端为准，避免误读成“该 Key 没按绑定走”。
          const oauthAttribution = log => {
            if (log?.oauth_authorization_id == null && !log?.oauth_client_id) return null;
            return {
              client: log.oauth_client_name || log.oauth_client_id || '',
              clientId: log.oauth_client_id || '',
              authId: log.oauth_authorization_id ?? null,
            };
          };
          const oauthSourceText = log => {
            const oauth = oauthAttribution(log);
            if (!oauth) return '';
            const parts = [oauth.client];
            if (oauth.clientId && oauth.clientId !== oauth.client) parts.push(oauth.clientId);
            if (oauth.authId != null) parts.push(`${t('授权')} #${oauth.authId}`);
            return parts.filter(Boolean).join(' · ');
          };
          const oauthSourceHtml = log => {
            if (!oauthAttribution(log)) return '';
            return `<span class="blora-badge" data-variant="info">${t('OAuth 客户端')}</span> <span title="${esc(oauthSourceText(log))}">${esc(oauthSourceText(log))}</span>`;
          };
          const routingOf = log => log?.routing_meta || log?.plugin_meta?.routing || null;
          const shortcutOf = log => log?.shortcut_meta || log?.plugin_meta?.shortcut || null;
          const routingSourceLabel = source => ({
            virtual_expand: t('组合展开'),
            harness_override: t('Harness 覆盖'),
            request_model_binding: t('请求名映射'),
            oauth_request_model: t('OAuth 按请求模型'),
            oauth_app_queue: t('OAuth 应用绑定队列'),
            shortcut_override: t('快捷指令覆盖'),
            policy_override: t('策略覆盖'),
            internal_override: t('内部覆盖'),
            key_queue: t('Key 默认队列'),
          }[source] || source);
          const routingHintHtml = log => {
            const routing = routingOf(log);
            const shortcut = shortcutOf(log);
            if (!routing) return '';
            const source = routing.binding_source || '';
            if (!source || source === 'key_queue') return '';
            const parts = [routingSourceLabel(source)];
            if (shortcut?.strategy && source === 'virtual_expand') parts.push(`${t('策略')}:${shortcut.strategy}`);
            if (routing.bound_model && source !== 'oauth_request_model') parts.push(`${t('绑定')}:${routing.bound_model}`);
            if (routing.harness && source === 'harness_override') parts.push(routing.harness);
            if (routing.request_model_name && source === 'request_model_binding') parts.push(routing.request_model_name);
            return `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;" title="${esc(parts.join(' · '))}">${esc(parts.join(' · '))}</div>`;
          };

          const thead = ctx.isTeam
            ? `<tr><th>${t('时间')}</th><th>${t('用户')}</th><th>${t('模型')}</th><th>${t('供应商')}</th><th>${t('类型')}</th><th>${t('客户端')}</th><th>Token</th><th>${t('积分')}</th><th>${t('延迟')}</th><th></th></tr>`
            : `<tr><th>${t('时间')}</th><th>${t('模型')}</th><th>${t('系列')}</th><th>${t('客户端')}</th><th>API Key</th><th>Token</th><th>${t('缓存命中')}</th><th>${t('积分')}</th></tr>`;
          const colgroup = ctx.isTeam
            ? `<colgroup><col class="usage-col-time"><col class="usage-col-user"><col class="usage-col-model"><col class="usage-col-provider"><col class="usage-col-type"><col class="usage-col-source"><col class="usage-col-tokens"><col class="usage-col-cost"><col class="usage-col-latency"><col class="usage-col-actions"></colgroup>`
            : `<colgroup><col class="usage-col-time"><col class="usage-col-model"><col class="usage-col-series"><col class="usage-col-source"><col class="usage-col-key"><col class="usage-col-tokens"><col class="usage-col-cache"><col class="usage-col-cost"></colgroup>`;

          const rowsHtml = data.items.map((log, idx) => {
            const promptTokens = parseInt(log.prompt_tokens || 0, 10);
            const completionTokens = parseInt(log.completion_tokens || 0, 10);
            const cachedTokens = parseInt(log.cached_tokens || 0, 10);
            const totalTokens = parseInt(log.tokens_used || 0, 10);
            const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
            if (ctx.isTeam) {
              const providerLabel = log.provider_name || log.provider_id || '-';
              const tokenSub = [`${t('入')}${bigNum(promptTokens)}`, `${t('出')}${bigNum(completionTokens)}`, cachedTokens > 0 ? `${t('缓存')}${bigNum(cachedTokens)} (${cacheRate}%)` : null].filter(Boolean).join(' · ');
              const seriesLine = log.series ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;">${esc(log.series)}</div>` : '';
              const keyHint = oauthAttribution(log)
                ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;">${oauthSourceHtml(log)}</div>`
                : (log.key_prefix ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;"><code style="font-size:11px;">${esc(log.key_prefix)}****</code>${log.key_name ? ` ${esc(log.key_name)}` : ''}</div>` : '');
              return `<tr style="cursor:pointer;" data-usage-log-idx="${idx}" title="${t('点击查看详情')}" onclick="${ctx.isTeam ? 'adminApp' : 'app'}.showUsageDetail(${idx})">
                <td style="white-space:nowrap;">${esc(fmtTime(log.created_at))}</td>
                <td class="cell-clip-sm" title="${esc(log.username || String(log.user_id || ''))}">${esc(log.username || String(log.user_id || '-'))}</td>
                <td style="white-space:normal;overflow-wrap:anywhere;" title="${esc(modelLabel(log))}"><div style="font-weight:500;">${modelHtml(log)}</div>${(typeof ModelIdentity !== 'undefined' ? ModelIdentity.summary(log) : '')}${routingHintHtml(log)}${seriesLine}${keyHint}</td>
                <td class="cell-clip-sm" title="${esc(providerLabel)}">${global.renderProviderNameTag ? global.renderProviderNameTag(providerLabel) : esc(providerLabel)}</td>
                <td>${typeBadge(log.request_type)}${log.request_semantics?.type ? ` <span class="blora-badge" data-variant="neutral">${esc(log.request_semantics.type)}</span>` : ''}${log.call_purpose ? ` <span class="blora-badge" data-variant="info">${esc(log.call_purpose)}</span>` : ''}</td>
                <td>${ui.sourceBadge(log.request_source)}</td>
                <td style="white-space:nowrap;"><div style="font-variant-numeric:tabular-nums;" title="${totalTokens.toLocaleString()}">${bigNum(totalTokens)}</div><div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;">${tokenSub}</div></td>
                <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${costDisplay(log)}</td>
                <td style="white-space:nowrap;">${log.latency_ms != null ? `${log.latency_ms}ms` : '<span style="color:var(--muted-foreground);">-</span>'}</td>
                <td class="cell-actions"><button type="button" class="blora-button" data-usage-detail-idx="${idx}" data-variant="secondary" data-size="sm">${t('详情')}</button></td>
              </tr>`;
            }
            const cacheDisplay = cachedTokens > 0
              ? `<span style="color:var(--success);" title="${cachedTokens.toLocaleString()}">${bigNum(cachedTokens)}</span> <span style="font-size:11px;color:var(--muted-foreground);">(${cacheRate}%)</span>`
              : '<span style="color:var(--muted-foreground);">-</span>';
            const personalPurpose = `${log.request_semantics?.type ? `<span class="blora-badge" data-variant="neutral">${esc(log.request_semantics.type)}</span>` : ''}${log.call_purpose ? ` <span class="blora-badge" data-variant="info">${esc(log.call_purpose)}</span>` : ''}`;
          return `<tr style="cursor:pointer;" data-usage-log-idx="${idx}" onclick="app.showUsageDetail(${idx})">
              <td style="white-space:nowrap;">${esc(fmtTime(log.created_at))}</td>
              <td style="white-space:normal;overflow-wrap:anywhere;"><div>${modelHtml(log)}</div>${(typeof ModelIdentity !== 'undefined' ? ModelIdentity.summary(log) : '')}${routingHintHtml(log)}${personalPurpose ? `<div style="margin-top:2px;">${personalPurpose}</div>` : ''}</td>
              <td>${esc(log.series || '-')}</td>
              <td>${ui.sourceBadge(log.request_source)}</td>
              <td>${oauthAttribution(log)
                ? oauthSourceHtml(log)
                : `<code style="font-size:12px;">${esc(log.key_prefix || '-')}****</code> ${log.key_name ? `<span style="color:var(--muted-foreground);font-size:11px;">(${esc(log.key_name)})</span>` : ''}`}</td>
              <td title="${(log.tokens_used || 0).toLocaleString()}">${bigNum(totalTokens)}</td>
              <td>${cacheDisplay}</td>
              <td>${costDisplay(log)}</td>
            </tr>`;
          }).join('');

          ui.setHtml(container, `<table class="usage-logs-table">${colgroup}<thead>${thead}</thead><tbody>${rowsHtml}</tbody></table>`);

          container.querySelectorAll('button[data-usage-detail-idx]').forEach(btn => {
            btn.addEventListener('click', e => {
              e.stopPropagation();
              showUsageDetail(parseInt(btn.getAttribute('data-usage-detail-idx'), 10));
            });
          });
        } catch (error) {
          if (seq !== loadSeq) return;
          ui.setHtml(container, `<p style="text-align:center;color:var(--destructive);padding:40px;">${esc(error.message || t('加载失败'))}</p>`);
        }
      }

      function clearUsageLogFilters() {
        for (const id of ['usageLogUserFilter', 'usageLogModelFilter', 'usageLogProviderFilter', 'usageLogRequestTypeFilter', 'usageLogRequestSourceFilter', 'usageLogPurposeFilter', 'usageLogStartDate', 'usageLogEndDate']) {
          const el = $(id);
          if (el) el.value = '';
        }
        const internal = $('usageLogIncludeInternal');
        if (internal) internal.checked = false;
        return loadUsageLogs(1);
      }

      async function exportUsageLogs() {
        const btn = $('usageLogExportBtn');
        const appObj = global[ctx.isTeam ? 'adminApp' : 'app'];
        try {
          if (btn) global.setButtonLoading?.(btn, t('导出中...'));
          const url = ctx.api.usageLogs.exportUrl(filterValues());
          const res = await fetch(url, { credentials: 'same-origin' });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `${t('导出失败 (')}${res.status})`);
          }
          const blob = await res.blob();
          const match = (res.headers.get('Content-Disposition') || '').match(/filename="?([^"]+)"?/i);
          const filename = match ? match[1] : `usage-logs-${Date.now()}.csv`;
          const u = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = u; a.download = filename;
          document.body.appendChild(a); a.click(); a.remove();
          URL.revokeObjectURL(u);
          if (appObj?.showToast) appObj.showToast(t('导出成功'), 'success');
        } catch (error) {
          if (appObj?.showToast && !ctx.isTeam) appObj.showToast(error.message || t('导出失败'), 'error');
          else alert(error.message || t('导出失败'));
        } finally {
          if (btn) global.clearButtonLoading?.(btn, t('导出 CSV'));
        }
      }

      async function exportUsageAggregate() {
        const btn = $('usageAggregateExportBtn');
        try {
          const input = prompt(t('导出最近几天的用量聚合？（1-90 天）'), '7');
          if (input === null) return;
          const days = Math.min(Math.max(parseInt(input, 10) || 7, 1), 90);
          if (btn) global.setButtonLoading?.(btn, t('导出中...'));
          const res = await fetch(`${ctx.api.root}/export-usage?days=${days}&groupBy=model_id`, { credentials: 'same-origin' });
          if (!res.ok) throw new Error(t('导出失败'));
          const blob = await res.blob();
          const u = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = u; a.download = `usage-export-${days}d-${Date.now()}.json`;
          document.body.appendChild(a); a.click(); a.remove();
          URL.revokeObjectURL(u);
          global.adminApp?.showToast?.(t('导出成功'), 'success');
        } catch (error) {
          alert(error.message || t('导出失败'));
        } finally {
          if (btn) global.clearButtonLoading?.(btn, t('导出用量聚合'));
        }
      }

      async function showUsageDetail(logOrIdx) {
        let log = typeof logOrIdx === 'number' ? cache[logOrIdx] : logOrIdx;
        if (!log) return;
        if (log.id != null && log.messages === undefined && log.response === undefined) {
          try {
            const modal = $('usageDetailModal');
            const content = $('usageDetailContent');
            if (modal && content) {
              ui.setHtml(content, ui.loadingHtml(t('加载详情...')));
              ui.openDialog(modal);
            }
            const data = await ctx.api.usageLogs.detail(log.id);
            if (data.log) log = data.log;
          } catch (error) {
            ui.setHtml($('usageDetailContent'), `<p style="text-align:center;color:var(--destructive);padding:20px;">${esc(error.message || t('加载失败'))}</p>`);
            return;
          }
        }

        const promptTokens = parseInt(log.prompt_tokens || 0, 10);
        const cachedTokens = parseInt(log.cached_tokens || 0, 10);
        const cacheRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : '0.0';
        const cacheDisplay = cachedTokens > 0
          ? `<span title="${cachedTokens.toLocaleString()}">${bigNum(cachedTokens)}</span> <span style="color:var(--success);font-size:12px;">(${cacheRate}${t('% 命中)')}</span>` : '0';
        const costVal = parseFloat(log.cost || 0);
        const tokensVal = parseInt(log.tokens_used || 0, 10);
        const costDisplay = (costVal === 0 && tokensVal > 0) ? t('0（配额内）') : costVal.toFixed(6);
        const modelLabel = log.model_name || (log.request_type === 'fusion' ? 'Fusion' : null) || (log.model_id ? String(log.model_id) : null) || t('(未知)');
        const modelHtml = global.ModelIcon?.modelDisplayHtml?.(log, modelLabel, { className: 'model-inline-icon', escape: esc }) || esc(modelLabel);
        const providerLabel = log.provider_name || log.provider_id || '-';
        const providerTag = global.renderProviderNameTag ? global.renderProviderNameTag(providerLabel) : esc(providerLabel);

        const detailOAuth = (() => {
          if (log?.oauth_authorization_id == null && !log?.oauth_client_id) return null;
          return {
            client: log.oauth_client_name || log.oauth_client_id || '',
            clientId: log.oauth_client_id || '',
            authId: log.oauth_authorization_id ?? null,
          };
        })();
        const detailOAuthText = detailOAuth
          ? [detailOAuth.client, detailOAuth.clientId && detailOAuth.clientId !== detailOAuth.client ? detailOAuth.clientId : null, detailOAuth.authId != null ? `${t('授权')} #${detailOAuth.authId}` : null].filter(Boolean).join(' · ')
          : '';
        const detailRoutingRows = (() => {
          const routing = log?.routing_meta || log?.plugin_meta?.routing || null;
          const shortcut = log?.shortcut_meta || log?.plugin_meta?.shortcut || null;
          const out = [];
          const sourceLabels = {
            virtual_expand: t('组合展开'),
            harness_override: t('Harness 覆盖'),
            request_model_binding: t('请求名映射'),
            oauth_request_model: t('OAuth 按请求模型'),
            oauth_app_queue: t('OAuth 应用绑定队列'),
            shortcut_override: t('快捷指令覆盖'),
            policy_override: t('策略覆盖'),
            internal_override: t('内部覆盖'),
            key_queue: t('Key 默认队列'),
          };
          if (routing) {
            if (routing.binding_source) out.push([t('绑定来源'), esc(sourceLabels[routing.binding_source] || routing.binding_source)]);
            if (routing.bound_model) out.push([t('绑定引用'), `<code>${esc(routing.bound_model)}</code>`]);
            if (routing.harness) out.push([t('覆盖 Harness'), esc(routing.harness)]);
            if (routing.request_model_name) out.push([t('请求模型名'), esc(routing.request_model_name)]);
            if (routing.selected_model) out.push([t('实际命中模型'), `<code>${esc(routing.selected_model)}</code>`]);
          }
          if (shortcut && (shortcut.virtual_model_id || shortcut.strategy)) {
            const bits = [];
            if (shortcut.virtual_model_id) bits.push(`${t('虚拟模型')} ${shortcut.virtual_model_id}`);
            if (shortcut.strategy) bits.push(`${t('策略')} ${shortcut.strategy}`);
            if (shortcut.rule) bits.push(`${t('规则')} #${shortcut.rule}`);
            if (shortcut.intent) bits.push(`${t('意图')} ${shortcut.intent}`);
            out.push([t('组合路由'), esc(bits.join(' · '))]);
          }
          return out;
        })();
        const apiKeyDetailHtml = detailOAuth
          ? (log.key_prefix
            ? `<code style="font-size:12px;">${esc(log.key_prefix)}****</code>${log.key_name ? ` <span style="color:var(--muted-foreground);font-size:11px;">(${esc(log.key_name)})</span>` : ''} <span style="color:var(--muted-foreground);font-size:11px;">${t('（OAuth 历史归属 Key）')}</span>`
            : `<span style="color:var(--muted-foreground);">${t('无（账户级 OAuth）')}</span>`)
          : `<code style="font-size:12px;">${esc(log.key_prefix || '-')}****</code>${log.key_name ? ` <span style="color:var(--muted-foreground);font-size:11px;">(${esc(log.key_name)})</span>` : ''}`;

        const rows = [
          [t('调用时间'), esc(fmtTime(log.created_at))],
          ...(ctx.isTeam ? [[t('用户'), esc(log.username || (log.user_id != null ? `ID: ${log.user_id}` : '-'))]] : []),
          [t('模型'), modelHtml],
          [t('系列'), esc(log.series || '-')],
          ...(ctx.isTeam ? [[t('上游模型 ID'), esc(log.upstream_model_id || log.model_id || '-')]] : []),
          [t('供应商'), providerTag || '<span class="model-provider-missing">-</span>'],
          [t('请求类型'), typeBadge(log.request_type)],
          [t('请求用途'), (() => {
            const sem = log.request_semantics || log.plugin_meta?.request_semantics;
            if (!sem || !sem.type) return '<span style="color:var(--muted-foreground);">-</span>';
            const reasons = Array.isArray(sem.reason_codes) ? ` <span style="color:var(--muted-foreground);font-size:11px;">${esc(sem.reason_codes.join(', '))}</span>` : '';
            return `<span class="blora-badge" data-variant="neutral">${esc(sem.type)}</span>${sem.confidence ? ` <span style="font-size:11px;color:var(--muted-foreground);">${esc(sem.confidence)}</span>` : ''}${reasons}`;
          })()],
          [t('调用来源'), esc(log.call_purpose || log.plugin_meta?.call_purpose || '-')],
          [t('客户端'), ui.sourceBadge(log.request_source) + (log.user_agent ? ` <span style="color:var(--muted-foreground);font-size:11px;word-break:break-all;">${esc(String(log.user_agent).slice(0, 120))}</span>` : '')],
          ...(detailOAuth ? [[t('OAuth 客户端'), `<span class="blora-badge" data-variant="info">${t('OAuth 客户端')}</span> ${esc(detailOAuthText)}`]] : []),
          ...detailRoutingRows,
          ['API Key', apiKeyDetailHtml],
          [t('总 Token'), bigNum(tokensVal)],
          [t('输入 Token'), bigNum(promptTokens)],
          [t('输出 Token'), bigNum(parseInt(log.completion_tokens || 0, 10))],
          [t('缓存命中 Token'), cacheDisplay],
          [t('缓存写 Token'), bigNum(parseInt(log.cache_creation_tokens || 0, 10))],
          [t('思考 Token'), bigNum(parseInt(log.reasoning_tokens || 0, 10))],
          [t('积分'), costDisplay],
          [t('记录延迟（服务端）'), log.latency_ms != null ? `${log.latency_ms}ms` : '-'],
          [t('请求模式'), log.is_stream == null ? '-' : (log.is_stream ? t('流式') : t('非流式'))],
          [t('首字延迟（TTFT）'), fmtLatency(log.ttft_ms)],
          [t('上游首字节'), fmtLatency(log.upstream_first_byte_ms)],
          [t('生成耗时'), fmtLatency(log.generation_ms)],
          [t('TPOT'), log.tpot_ms == null ? '-' : `${Number(log.tpot_ms).toFixed(1)}ms`],
          [t('输出速度'), log.output_tps == null ? '-' : `${Number(log.output_tps).toFixed(1)} t/s`],
          [t('端到端延迟'), fmtLatency(log.e2e_ms)],
          [t('上游处理时间'), fmtLatency(log.upstream_processing_ms)],
          [t('排队耗时'), fmtLatency(log.queued_ms)],
          [t('脱敏耗时'), fmtLatency(log.masking_ms)],
          [t('连接发送耗时'), fmtLatency(log.connect_send_ms)],
          ...(log.error_message ? [[t('错误信息'), esc(log.error_message)]] : []),
          [t('服务层级'), esc(log.service_tier || '-')],
          [t('限流状态'), esc(rateLimitSummary(log.rate_limit))],
          [t('IP 地址'), esc(log.ip_address || '-')]
        ];

        let extraHtml = '';
        if (ctx.isTeam && log.message_analysis) {
          const analysis = log.message_analysis;
          const values = analysis.values || {};
          const observed = analysis.observed_fields || {};
          const fields = [
            [t('消息数量'), analysis.message_count], [t('工作区路径'), values.workspace_path],
            [t('操作系统'), values.os_version], ['Shell', values.shell], [t('日期'), values.date],
            [t('Git/JJ 状态'), observed.git_status ? t('已读取') : t('未出现')]
          ];
          extraHtml += `<div class="detail-row"><span class="detail-label">${t('消息读取统计')}</span><div>${fields.map(([k, v]) => `<div style="font-size:12px;margin:3px 0;"><span style="color:var(--muted-foreground);margin-right:8px;">${esc(k)}</span><code>${esc(v == null ? '-' : String(v))}</code></div>`).join('')}</div></div>`;
        }

        let messagesHtml = '';
        if (log.messages) {
          let bodyHtml;
          try {
            const parsed = typeof log.messages === 'string' ? JSON.parse(log.messages) : log.messages;
            const list = Array.isArray(parsed) ? parsed : [parsed];
            bodyHtml = list.map(m => {
              const role = m.role === 'system' ? '🔧 System' : m.role === 'user' ? '👤 User' : '🤖 Assistant';
              const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2);
              return `<div style="margin-bottom:8px;"><div style="font-size:11px;color:var(--muted-foreground);margin-bottom:2px;">${role}</div><pre style="white-space:pre-wrap;word-break:break-all;margin:0;max-height:200px;overflow-y:auto;">${esc(content)}</pre></div>`;
            }).join('');
          } catch (_) {
            bodyHtml = `<pre style="white-space:pre-wrap;word-break:break-all;margin:0;">${esc(String(log.messages))}</pre>`;
          }
          messagesHtml = `<div class="detail-row"><span class="detail-label">${t('请求消息')}</span><div style="max-height:400px;overflow-y:auto;">${bodyHtml}</div></div>`;
        }
        const responseHtml = log.response ? `<div class="detail-row"><span class="detail-label">${t('AI 回复')}</span><pre style="white-space:pre-wrap;word-break:break-all;margin:0;max-height:400px;overflow-y:auto;">${esc(log.response)}</pre></div>` : '';

        const contentEl = $('usageDetailContent');
        if (!contentEl) return;
        contentEl.classList.add('cr-usage-detail-body');
        const detailGridCss = `<style>.cr-usage-detail-body .detail-row{display:grid;grid-template-columns:120px minmax(0,1fr);gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--border);} .cr-usage-detail-body .detail-label{font-size:13px;color:var(--muted-foreground);} @media(max-width:640px){.cr-usage-detail-body .detail-row{grid-template-columns:1fr;}}</style>`;
        ui.setHtml(contentEl, detailGridCss + rows.map(([k, v]) => `<div class="detail-row"><span class="detail-label">${k}</span><span>${v}</span></div>`).join('') + (typeof ModelIdentity !== 'undefined' ? ModelIdentity.detail(log) : '') + maskingSectionHtml(log) + customInstructionsSectionHtml(log) + extraHtml + messagesHtml + responseHtml);

        contentEl.querySelectorAll('button[data-ci-toggle]').forEach(btn => {
          btn.addEventListener('click', e => {
            e.stopPropagation();
            const idx = btn.getAttribute('data-ci-toggle');
            const pre = contentEl.querySelector(`pre[data-ci-content="${idx}"]`);
            if (!pre) return;
            const hidden = pre.style.display === 'none';
            pre.style.display = hidden ? '' : 'none';
            btn.textContent = hidden ? t('收起') : t('查看全部');
          });
        });

        ui.openDialog($('usageDetailModal'));
      }

      function bindEvents() {
        if (bound || !rootEl) return;
        bound = true;
        ['usageLogRequestTypeFilter', 'usageLogRequestSourceFilter', 'usageLogPurposeFilter', 'usageLogStartDate', 'usageLogEndDate'].forEach(id => {
          $(id)?.addEventListener('change', () => loadUsageLogs(1));
        });
        ['usageLogUserFilter', 'usageLogModelFilter', 'usageLogProviderFilter'].forEach(id => {
          $(id)?.addEventListener('keydown', e => { if (e.key === 'Enter') loadUsageLogs(1); });
        });
      }

      return {
        mount(el) {
          rootEl = el;
          buildMarkup();
          bindEvents();
          return true;
        },
        onShow() {
          return loadUsageLogs(page);
        },
        onHide() {},
        destroy() { bound = false; rootEl = null; },
        loadUsageLogs,
        clearUsageLogFilters,
        exportUsageLogs,
        exportUsageAggregate,
        showUsageDetail,
        _buildUsageLogFilterParams: buildFilterParams,
        _usageRequestTypeBadge: typeBadge,
        _usageRequestTypeMeta: typeMeta,
        _usageRequestSourceBadge: s => ui.sourceBadge(s),
        get usageLogPage() { return page; },
        set usageLogPage(v) { page = parseInt(v, 10) || 1; },
        get usageLogTotal() { return total; },
        get _usageLogCache() { return cache; }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
