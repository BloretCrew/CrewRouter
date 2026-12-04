'use strict';
const { text, sparklineSpans, kpiCard, verticalBarChartRows, formatBigNumber, formatCost, formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'projects', label: '项目工作', description: '按工作区查看 AI 请求次数、Token 用量和费用。',
      async load(api) {
        const days = runtime.projectDays || 30;
        const source = runtime.projectSource || '';
        const clientLabels = { claude_code: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', grok: 'Grok', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness', unknown: '未知/其他' };
        const customRange = runtime.projectCustomRange || null;
        const rangeLabel = customRange ? `${customRange.start} 至 ${customRange.end}` : `最近 ${days} 天`;
        const query = customRange ? { start: customRange.start, end: customRange.end, ...(source ? { request_source: source } : {}) } : { days, ...(source ? { request_source: source } : {}) };
        const data = await api('/api/user/project-stats', { query });
        const summary = data.summary || {};
        const projects = array(data.projects);
        const analysisStatus = summary.analysis_status || {};
        const selectedClient = source ? (clientLabels[source] || source) : '';
        const formatClients = sources => Object.keys(sources || {}).map(client => clientLabels[client] || client).join('、') || '未标记客户端';
        const syncDescription = analysisStatus.enabled === false ? '后台项目整理功能未启用' : analysisStatus.last_error ? `最近一次整理失败：${analysisStatus.last_error}` : Number(analysisStatus.pending_requests || 0) ? `后台还有 ${Number(analysisStatus.pending_requests).toLocaleString()} 条记录待整理` : `已同步 · 最近更新 ${analysisStatus.last_scanned_at ? formatTime(analysisStatus.last_scanned_at) : '时间未知'}`;
        const dailyReqSpark = sparklineSpans(array(data.daily).slice(-14).map(item => item.requests), 'sage');
        const recentProjectRows = projects.slice(0, 4).map((item, index) => {
          const runProject = async ctx => {
            const workspace = String(item.workspace_path || '');
            if (!workspace) { await ctx.show('工作区路径不可用', '此项目没有记录工作区路径。'); return; }
            const shellPath = `'${workspace.replace(/'/g, `'\\''`)}'`;
            await ctx.show('工作区路径', `项目：${workspace}\n切换目录命令：cd -- ${shellPath}\n\n请使用终端的复制快捷键复制命令或路径；CLI 不会调用系统剪贴板。`);
          };
          return {
            label: display(`#${index + 1}`, item.workspace_path),
            detail: display(`${Number(item.requests || 0).toLocaleString()} 次请求`, `${formatBigNumber(item.tokens)} Token`, item.last_activity && formatTime(item.last_activity)),
            card: {
              label: item.workspace_path || `#${index + 1}`,
              borderFg: index === 0 ? 'rose' : 'sage',
              titleSpans: [
                { text: `#${index + 1} `, fg: index === 0 ? 'rose' : 'amber', bold: true },
                { text: item.workspace_path || '未知工作区', fg: 'fg', bold: true },
              ],
              lines: [
                { spans: [
                  { text: `${Number(item.requests || 0).toLocaleString()} 次`, fg: 'rose' },
                  { text: ` · ${formatBigNumber(item.tokens)} Token`, fg: 'fg' },
                  ...(item.cost ? [{ text: ` · ${formatCost(item.cost)} 积分`, fg: 'amber' }] : []),
                ] },
                { spans: [
                  { text: item.last_activity ? `最近 ${formatTime(item.last_activity)}` : '最近未知', fg: 'dim' },
                  { text: '  [ Enter 查看路径 ]', fg: 'rose' },
                ] },
              ],
              run: runProject,
            },
            run: runProject,
          };
        });
        return { sections: [
          { title: '项目工作摘要', toolbar: true, actionLayout: 'chips', description: `时间范围：${rangeLabel}${selectedClient ? ` · 客户端 ${selectedClient}` : ''}`, cards: [
            kpiCard({ label: '活跃项目', icon: '▣', value: text(summary.projects, '0'), detail: '个工作区', borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '活跃天数', icon: '◷', value: text(summary.active_days, '0'), detail: '天', borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: 'AI 请求次数', icon: '◆', value: text(summary.requests, '0'), detail: '次调用', borderFg: 'rose', valueFg: 'rose', extraLines: [{ spans: dailyReqSpark }] }),
            kpiCard({ label: 'Token 用量', icon: '◈', value: formatBigNumber(summary.tokens), detail: '总投入', borderFg: 'amber', valueFg: 'amber' }),
            kpiCard({ label: '最近活动', icon: '●', value: summary.last_activity ? formatTime(summary.last_activity) : '—', detail: '最后一次工作', borderFg: 'line', valueFg: 'fg' }),
          ], rows: [
            { label: syncDescription, spans: [{ text: '● ', fg: analysisStatus.last_error ? 'danger' : 'sage' }, { text: syncDescription, fg: 'dim' }] },
            ...(array(data.daily).length >= 2 ? verticalBarChartRows(array(data.daily).slice(-14), { height: 4, valueKey: 'requests', labelKey: item => String(item.date || '').slice(5), fg: 'sage', barWidth: 2, gap: 1, maxItems: 14 }) : []),
          ] },
          { title: '每日活动', description: '按日期查看 AI 请求和活跃工作区数量。', tableMinWidth: 60, columns: [{ key: 'date', label: '日期', ratio: 0.45 }, { key: 'requests', label: '请求数', ratio: 0.3 }, { key: 'projects', label: '活跃项目数', ratio: 0.25 }], rows: array(data.daily).slice(-30).map(item => ({ label: item.date || '未知日期', cellColors: { date: 'fg', requests: 'rose', projects: 'sage' }, cells: { date: item.date || '未知日期', requests: `${Number(item.requests || 0).toLocaleString()} 次`, projects: `${Number(item.projects || 0)} 个` } })) },
          { title: '最近活跃项目', description: '按最近活动排序，选择卡片查看切换目录命令。', hideRows: true, cardPickTitle: '选择工作区', cards: recentProjectRows.length ? recentProjectRows.map(row => row.card) : [{ label: '暂无活跃项目', detail: '当前筛选条件下没有记录。', borderFg: 'line' }], rows: recentProjectRows },
          { title: '项目工作台', tableMinWidth: 68, columns: [
            { key: 'workspace', label: '工作区', ratio: 0.28 }, { key: 'requests', label: '请求', ratio: 0.12 }, { key: 'tokens', label: 'Token', ratio: 0.13 },
            { key: 'active_days', label: '活跃天数', ratio: 0.11 }, { key: 'last_activity', label: '最近活动', ratio: 0.14 }, { key: 'sources', label: '客户端', ratio: 0.12 }, { key: 'cost', label: '费用（积分）', ratio: 0.1 },
          ], rows: projects.length ? projects.map(item => ({ label: item.workspace_path || '未知工作区', cellColors: { workspace: 'fg', requests: 'rose', tokens: 'fg', active_days: 'sage', last_activity: 'dim', sources: 'dim', cost: 'amber' }, cells: {
            workspace: item.workspace_path || '未知工作区', requests: `${Number(item.requests || 0).toLocaleString()} 次`, tokens: `${formatBigNumber(item.tokens)} Token`,
            active_days: `${Number(item.active_days || 0)} 天`, last_activity: item.last_activity ? formatTime(item.last_activity) : '—', sources: formatClients(item.sources), cost: `${formatCost(item.cost)} 积分`,
          } })) : [{ label: '暂无项目活动。' }] },
        ], pageToolbar: true, pageToolbarLayout: 'chips', actions: [
          { label: '选择时间范围', toolbar: 'page', run: async ctx => { const range = await ctx.choose('项目统计时间范围', [...[7, 30, 90, 180, 365].map(value => ({ label: value === 365 ? '最近 1 年' : `最近 ${value} 天`, value })), { label: '自定义日期范围', value: 'custom' }]); if (range === null) return; if (range !== 'custom') { runtime.projectDays = range; runtime.projectCustomRange = null; await ctx.refresh(); return; } const dates = await ctx.form('自定义日期范围', [{ name: 'start', label: '开始日期（YYYY-MM-DD）' }, { name: 'end', label: '结束日期（YYYY-MM-DD）' }]); if (!dates) return; const validDate = value => { const valueText = String(value || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(valueText)) return false; const parsed = new Date(`${valueText}T00:00:00Z`); return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === valueText; }; if (!validDate(dates.start) || !validDate(dates.end) || dates.start > dates.end) { await ctx.show('日期范围无效', '请输入有效日期，并确认结束日期不早于开始日期。'); return; } runtime.projectCustomRange = { start: dates.start, end: dates.end }; await ctx.refresh(); } },
          { label: '筛选客户端', toolbar: 'page', run: async ctx => { const options = [['', '全部客户端'], ['claude_code', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode'], ['grok', 'Grok'], ['qwen_code', 'Qwen Code'], ['hermes', 'Hermes'], ['openclaw', 'OpenClaw'], ['deepseek_harness', 'DeepSeek Harness'], ['unknown', '未知/其他']]; const value = await ctx.choose('客户端来源', options.map(([id, label]) => ({ label, value: id }))); if (value !== null) { runtime.projectSource = value; await ctx.refresh(); } } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    });
