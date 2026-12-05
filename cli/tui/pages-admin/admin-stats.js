'use strict';
const { text, sparklineSpans, kpiCard, verticalBarChartRows, formatBigNumber, formatCost, formatTime, array, display, clientSourceLabel, fs, path } = require('./shared');
const { modelIdentityLines, customInstructionsText } = require('../pages-common');

async function saveExportFile(ctx, defaultName, description, fetchText) {
  const destination = String(await ctx.ask('导出文件保存路径', { defaultValue: path.resolve(process.cwd(), defaultName), description }) || '').trim();
  if (!destination) return;
  if (!path.isAbsolute(destination) || [...destination].some(character => { const code = character.charCodeAt(0); return code < 32 || code === 127; })) { await ctx.show('导出路径无效', '请提供不含控制字符的绝对文件路径。'); return; }
  const target = path.resolve(destination);
  let stat = null;
  try { stat = await fs.lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) { await ctx.show('无法导出到此路径', '目标必须是普通文件；为避免覆盖目录或符号链接，已取消导出。'); return; }
  if (stat && !await ctx.confirm('覆盖已有文件', `${target}\n现有文件将被替换，是否继续？`)) return;
  if (!await ctx.confirm('确认导出', `将写入：\n${target}`)) return;
  const content = await fetchText();
  if (content == null) return;
  if (stat) await fs.writeFile(target, content, { encoding: 'utf8', flag: 'w', mode: 0o600 });
  else { const handle = await fs.open(target, 'wx', 0o600); try { await handle.writeFile(content, 'utf8'); } finally { await handle.close(); } }
  await fs.chmod(target, 0o600).catch(() => {});
  ctx.notify(`已导出：${target}`);
}
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-stats', label: '统计信息', description: '管理员全局请求、成本与模型分析。',
      onTabChange(tab) { runtime.adminStatsTab = tab?.id || 'overview'; },
      loadOnTabChange: true,
      tabs: [
        { id: 'overview', label: '总览' }, { id: 'latency', label: '延迟与吞吐' }, { id: 'multi', label: '多维分析' },
        { id: 'daily', label: '每日统计' }, { id: 'models', label: '模型分析' }, { id: 'providers', label: '供应商分析' },
        { id: 'clients', label: '客户端' }, { id: 'members', label: '成员 / Team' }, { id: 'messages', label: '消息分析' }, { id: 'logs', label: '调用记录' },
      ],
      async load(api) {
        const formatAdminRateLimit = value => {
          if (!value || typeof value !== 'object') return '无';
          const headers = value.headers && typeof value.headers === 'object' ? value.headers : value;
          const findHeader = patterns => { const key = Object.keys(headers).find(name => patterns.some(pattern => pattern.test(name))); return key ? headers[key] : null; };
          const requests = findHeader([/requests?.*(remaining|left)/i, /(remaining|left).*requests?/i]);
          const tokens = findHeader([/tokens?.*(remaining|left)/i, /(remaining|left).*tokens?/i]);
          const reset = findHeader([/reset/i]);
          const values = [requests != null && `请求余量 ${requests}`, tokens != null && `Token 余量 ${tokens}`, (reset || value.retry_after) && `重置 ${reset || value.retry_after}`].filter(Boolean);
          return values.length ? values.join(' · ') : value.vendor ? `上游：${value.vendor} · 未返回标准限流头` : '上游未返回限流数据';
        };
        const days = runtime.adminStatsDays || 30;
        const modelSearch = String(runtime.adminStatsModelSearch || '').trim();
        const providerSearch = String(runtime.adminStatsProviderSearch || '').trim();
        const data = await api('/api/admin/stats', { query: { days, ...(runtime.adminStatsFilters || {}) } });
        const tab = runtime.adminStatsTab || 'overview';
        let providerQuota = null;
        let providerQuotaError = '';
        if (tab === 'overview') {
          try { providerQuota = await api('/api/admin/stats/provider-quota', { query: { days } }); }
          catch (error) { providerQuotaError = error.statusCode === 403 ? '当前账号无权查看供应商额度。' : (error.message || '供应商额度暂不可用。'); }
        }
        const daily = array(data && data.daily);
        const totalRequests = daily.reduce((sum, item) => sum + Number(item.requests || 0), 0);
        const totalTokens = daily.reduce((sum, item) => sum + Number(item.tokens || 0), 0);
        const totalCost = daily.reduce((sum, item) => sum + Number(item.cost || 0), 0);
        const dayCount = daily.length || 1;
        const activeModels = array(data && data.byModel).length;
        const activeProviders = array(data && data.byProvider).length;
        const modelPage = runtime.adminStatsModelPage || 1;
        const providerPage = runtime.adminStatsProviderPage || 1;
        let modelTotal = array(data && data.byModel).length;
        let providerTotal = array(data && data.byProvider).length;
        const pageSize = 50;
        const sourceSummary = data && data.sourceSummary || {};
        const shDay = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
        const todayKey = shDay(new Date());
        const yesterdayKey = shDay(new Date(Date.now() - 86400000));
        const todayStats = daily.find(item => item.date === todayKey) || {};
        const yesterdayStats = daily.find(item => item.date === yesterdayKey) || {};
        const trend = (current, previous) => previous > 0 ? `${current >= previous ? '+' : ''}${((current - previous) / previous * 100).toFixed(1)}%` : current > 0 ? '新增' : '持平';
        const sourceColumns = [
          { key: 'name', label: '客户端', ratio: 0.18 }, { key: 'requests', label: '请求数', ratio: 0.11 }, { key: 'share', label: '占比', ratio: 0.09 },
          { key: 'tokens', label: 'Token', ratio: 0.13 }, { key: 'prompt', label: 'Prompt', ratio: 0.12 }, { key: 'completion', label: 'Completion', ratio: 0.13 },
          { key: 'cached', label: '缓存', ratio: 0.1 }, { key: 'cost', label: '积分', ratio: 0.08 }, { key: 'latency', label: '平均延迟', ratio: 0.06 },
        ];
        const summaryCards = [
          kpiCard({ label: '总请求数', icon: '◆', value: totalRequests.toLocaleString(), detail: `日均 ${Math.round(totalRequests / dayCount).toLocaleString()} 次`, borderFg: 'rose', valueFg: 'rose', extraLines: [{ spans: sparklineSpans(daily.slice(-14).map(item => item.requests), 'rose') }] }),
          kpiCard({ label: '总 Token 消耗', icon: '◈', value: formatBigNumber(totalTokens), detail: `日均 ${formatBigNumber(Math.round(totalTokens / dayCount))} Token`, borderFg: 'line', valueFg: 'fg' }),
          kpiCard({ label: '总积分消耗', icon: '◎', value: `${totalCost.toFixed(2)} 积分`, detail: `日均 ${(totalCost / dayCount).toFixed(2)} 积分`, borderFg: 'amber', valueFg: 'amber', extraLines: [{ spans: sparklineSpans(daily.slice(-14).map(item => item.cost), 'amber') }] }),
          kpiCard({ label: '活跃模型', icon: '▤', value: activeModels.toLocaleString(), detail: `供应商 ${activeProviders}`, borderFg: 'sage', valueFg: 'sage' }),
        ];
        const nameColumns = [
          { key: 'name', label: '名称', ratio: 0.18 }, { key: 'requests', label: '请求数', ratio: 0.1 }, { key: 'requestShare', label: '请求占比', ratio: 0.09 },
          { key: 'tokens', label: 'Token 用量', ratio: 0.12 }, { key: 'cached', label: '缓存命中', ratio: 0.1 }, { key: 'cost', label: '费用（积分）', ratio: 0.11 },
          { key: 'costShare', label: '积分占比', ratio: 0.09 }, { key: 'avgTokens', label: '平均 Token/请求', ratio: 0.11 }, { key: 'latency', label: '平均响应时间', ratio: 0.1 },
        ];
        const totalOf = (items, key) => array(items).reduce((sum, item) => sum + Number(item[key] || 0), 0);
        const byRows = (items, name) => {
          const source = array(items);
          const requests = totalOf(source, 'requests');
          const tokens = totalOf(source, 'tokens');
          const cached = totalOf(source, 'cached_tokens');
          const cost = totalOf(source, 'cost');
          const rows = source.map(item => {
            const title = name(item);
            const itemRequests = Number(item.requests || 0);
            const itemTokens = Number(item.tokens || 0);
            const itemCached = Number(item.cached_tokens || 0);
            const itemCost = Number(item.cost || 0);
            return { label: title, cells: {
              name: title, requests: itemRequests.toLocaleString(), requestShare: `${requests ? (itemRequests / requests * 100).toFixed(1) : '0.0'}%`,
              tokens: formatBigNumber(itemTokens), cached: itemCached ? `${formatBigNumber(itemCached)} (${itemTokens ? (itemCached / itemTokens * 100).toFixed(1) : '0.0'}%)` : '—',
              cost: formatCost(itemCost), costShare: `${cost ? (itemCost / cost * 100).toFixed(1) : '0.0'}%`,
              avgTokens: itemRequests ? formatBigNumber(Math.round(itemTokens / itemRequests)) : '—', latency: item.avg_latency != null ? `${Math.round(item.avg_latency)} 毫秒` : '—',
            } };
          });
          rows.push({ label: '合计', cells: {
            name: '合计', requests: requests.toLocaleString(), requestShare: source.length ? '100%' : '—', tokens: formatBigNumber(tokens),
            cached: cached ? formatBigNumber(cached) : '—', cost: formatCost(cost), costShare: source.length ? '100%' : '—',
            avgTokens: requests ? formatBigNumber(Math.round(tokens / requests)) : '—', latency: '—',
          }, cellColors: { name: 'rose', requestShare: 'dim', costShare: 'dim' } });
          return rows;
        };
        const logPage = runtime.adminStatsLogPage || 1;
        let logTotal = 0;
        const sections = [];
        if (tab === 'overview') {
          const sourceCards = [
            kpiCard({ label: '客户端识别率', value: `${(Number(sourceSummary.identified_rate || 0) * 100).toFixed(1)}%`, detail: `已知 ${Number(sourceSummary.known_requests || 0).toLocaleString()} / 共 ${Number(sourceSummary.total_requests || 0).toLocaleString()} 次` }),
            kpiCard({ label: '活跃客户端', value: Number(sourceSummary.active_sources || 0), detail: '不含未知 / 其他' }),
            kpiCard({ label: '未知请求', value: Number(sourceSummary.unknown_requests || 0).toLocaleString(), detail: '历史或未识别请求' }),
          ];
          const todayCards = ['requests', 'tokens', 'cost'].map((key, index) => {
            const label = ['请求数', 'Token', '积分'][index];
            const current = Number(todayStats[key] || 0);
            const previous = Number(yesterdayStats[key] || 0);
            const value = key === 'tokens' ? formatBigNumber(current) : key === 'cost' ? formatCost(current) : current.toLocaleString();
            const oldValue = key === 'tokens' ? formatBigNumber(previous) : key === 'cost' ? formatCost(previous) : previous.toLocaleString();
            return kpiCard({ label: `今日${label}`, value, detail: `昨日 ${oldValue} · ${trend(current, previous)}`, borderFg: current > previous ? 'sage' : 'line' });
          });
          const sourceRows = array(data.bySource).map(item => {
            const reqs = Number(item.requests || 0);
            const tokens = Number(item.tokens || 0);
            const shareFraction = Number(item.share_requests || 0);
            const sharePercent = shareFraction <= 1 ? shareFraction * 100 : shareFraction;
            return { label: clientSourceLabel(item.request_source), cells: {
              name: clientSourceLabel(item.request_source), requests: reqs.toLocaleString(), share: `${sharePercent.toFixed(1)}%`,
              tokens: formatBigNumber(tokens), prompt: formatBigNumber(item.prompt_tokens), completion: formatBigNumber(item.completion_tokens),
              cached: formatBigNumber(item.cached_tokens), cost: formatCost(item.cost), latency: item.avg_latency == null ? '—' : `${Math.round(item.avg_latency)} ms`,
            } };
          });
          const quota = providerQuota || {};
          const quotaAccounts = array(quota.accounts);
          const quotaSummary = quota.summary || {};
          const quotaStatus = account => account.status === 'success' || account.status === 'ok' ? 'success' : account.status === 'partial' ? 'partial' : account.status === 'stale' || account.stale ? 'stale' : account.status === 'failed' || account.status === 'error' ? 'failed' : 'unknown';
          const quotaStatusCounts = Object.fromEntries(['success', 'partial', 'failed', 'stale', 'unknown'].map(status => [status, quotaAccounts.filter(account => quotaStatus(account) === status).length]));
          const quotaHistoryAction = { label: '查看额度历史', run: async ctx => {
            const response = await api('/api/admin/stats/provider-quota/history', { query: { page: 1, limit: 50, days } });
            const rows = array(response.items || response.rows || response.history);
            const lines = rows.map(item => `${formatTime(item.observed_at || item.created_at)} · ${item.provider_name || item.provider_id || '未知供应商'} · ${item.label || item.account_id || '额度账户'} · ${item.kind || '额度'} · ${item.remaining == null ? '剩余未知' : Number(item.remaining).toLocaleString()}${item.unit ? ` ${item.unit}` : ''} · ${item.status || '未知'}`);
            await ctx.show('供应商额度历史', lines.length ? lines.join('\n') : `最近 ${days} 天没有额度历史记录。`);
          } };
          const cycleStateLabels = { active: '进行中', complete: '完整周期', partial: '部分周期', pending_reconciliation: '待对账', exhausted_pending_reconciliation: '待对账', reset_before_exhaustion: '重置前未耗尽', adjusted: '额度调整', invalidated: '报告失效' };
          const cycleLabel = cycle => {
            const account = quotaAccounts.find(item => String(item.account_id) === String(cycle.account_id));
            return `${account?.provider_name || cycle.provider_name || '供应商'} · ${account?.label || cycle.account_label || cycle.account_id || '额度账户'} · ${cycleStateLabels[cycle.state] || cycle.state || '状态未知'}`;
          };
          const pickQuotaCycle = async ctx => {
            const response = await api('/api/admin/stats/provider-quota/cycles', { query: { page: 1, limit: 20, days } });
            const cycles = array(response.rows);
            if (!cycles.length) { await ctx.show('额度周期', `最近 ${days} 天没有额度周期记录。`); return null; }
            const picked = await ctx.choose('额度周期', cycles.map(cycle => ({ label: `${cycleLabel(cycle)} · ${formatTime(cycle.started_at)} – ${cycle.ended_at ? formatTime(cycle.ended_at) : '进行中'}`, value: cycle.id })), { description: `共 ${response.total || cycles.length} 个周期 · 显示最近 ${cycles.length} 个` });
            return picked === null ? null : cycles.find(cycle => String(cycle.id) === String(picked));
          };
          const readQuotaCycleReport = async (cycle, ctx, query = {}) => {
            try { return await api(`/api/admin/stats/provider-quota/cycles/${encodeURIComponent(cycle.id)}`, { query }); }
            catch (error) { await ctx.show('周期报告读取失败', error.message || '无法读取额度周期报告。'); return null; }
          };
          const cycleNumber = value => value == null || value === '' || !Number.isFinite(Number(value)) ? '—' : Number(value).toLocaleString();
          const quotaCyclesAction = { label: '查看额度周期', run: async ctx => {
            const cycle = await pickQuotaCycle(ctx);
            if (!cycle) return;
            const report = await readQuotaCycleReport(cycle, ctx, { days });
            if (!report) return;
            const summary = report.summary || {};
            const coverage = report.coverage || {};
            const quotaInfo = report.quota || {};
            await ctx.show(`额度周期报告 · ${cycleLabel(cycle)}`, [
              `周期开始：${formatTime(cycle.started_at)}`,
              `周期结束：${cycle.ended_at ? formatTime(cycle.ended_at) : '进行中'}`,
              `额度窗口：${cycle.window_key || cycle.unit || '未知'}`,
              `使用率：${cycle.start_percent == null ? '—' : `${Number(cycle.start_percent).toFixed(1)}%`} → ${cycle.end_percent == null ? '—' : `${Number(cycle.end_percent).toFixed(1)}%`}${quotaInfo.percent_change == null ? '' : `（变化 ${Number(quotaInfo.percent_change).toFixed(1)} 个百分点）`}`,
              `观测消耗：${cycleNumber(summary.observed_consumption ?? quotaInfo.observed_consumption)}`,
              `相关请求：${cycleNumber(summary.requests ?? summary.attempt_count ?? summary.attempts)}`,
              `Token：${formatBigNumber(summary.tokens ?? summary.total_tokens)} · 积分：${formatCost(summary.cost ?? summary.points)}`,
              `样本：${cycleNumber(coverage.sample_count ?? coverage.samples)} · 采样缺口：${cycleNumber(coverage.gap_count ?? coverage.gaps)}`,
              `成功：${cycleNumber(summary.success)} · 失败：${cycleNumber(summary.failed)} · 重试：${cycleNumber(summary.retries)}`,
              `平台请求覆盖：${coverage.platform_requests_complete ? '完整' : '未确认'} · 周期边界：${cycle.inferred ? '推断' : '观测'}`,
              '观测额度变化不是精确请求成本；平台外使用、采样缺口与重置会影响归因。',
            ].join('\n'));
          } };
          const quotaCycleExportAction = { label: '导出额度周期 JSON', run: async ctx => {
            const cycle = await pickQuotaCycle(ctx);
            if (!cycle) return;
            const report = await readQuotaCycleReport(cycle, ctx, { days });
            if (!report) return;
            const version = Number(report.report_version ?? report.cycle?.version);
            if (!Number.isSafeInteger(version) || version < 1) { await ctx.show('导出失败', '服务器未返回可绑定的报告版本，请刷新后重试。'); return; }
            await saveExportFile(ctx, 'quota-cycle.json', `额度周期报告与全部相关请求：${cycleLabel(cycle)}`, async () => {
              const collected = [];
              const seen = new Set();
              let total;
              for (let page = 1; total === undefined || collected.length < total; page += 1) {
                let data;
                try { data = await api(`/api/admin/stats/provider-quota/cycles/${encodeURIComponent(cycle.id)}/requests`, { query: { page, limit: 200, days, expected_version: version } }); }
                catch (error) { await ctx.show('导出失败', error.message || '读取周期请求失败，未写入文件。'); return null; }
                const rows = array(data && data.rows);
                if (page === 1) {
                  total = Number(data && data.total);
                  if (!Number.isSafeInteger(total) || total < 0 || total > 40000) { await ctx.show('导出范围过大', '单次导出最多 40000 条请求，请缩小日期范围。'); return null; }
                }
                const expected = Math.min(200, total - collected.length);
                if (Number(data && data.page) !== page || Number(data && data.limit) !== 200 || Number(data && data.total) !== total || rows.length !== expected) { await ctx.show('导出期间数据变化', '周期请求已变化，请重试。'); return null; }
                for (const row of rows) {
                  const id = row && (row.attempt_id || row.snapshot?.id);
                  if (id && seen.has(id)) { await ctx.show('导出期间数据变化', '周期请求出现重复记录，请重试。'); return null; }
                  if (id) seen.add(id);
                  collected.push(row);
                }
              }
              return JSON.stringify({ ...report, requests: { rows: collected, total, page: 1, limit: total }, export_paged: false, export_complete: true }, null, 2);
            });
          } };
          sections.push({ title: '统计概览', toolbar: true, actionLayout: 'chips', cards: summaryCards });
          sections.push({ title: '客户端识别', cards: sourceCards, rows: [{ label: `已识别 ${Number(sourceSummary.known_requests || 0).toLocaleString()} / ${Number(sourceSummary.total_requests || 0).toLocaleString()} 个请求` }] });
          sections.push({ title: '今日与昨日', cards: todayCards });
          sections.push({ title: '客户端用量明细', tableMinWidth: 70, columns: sourceColumns, rows: sourceRows.length ? sourceRows : [{ label: '暂无客户端来源数据。' }] });
          sections.push({ title: '各客户端请求趋势', tableMinWidth: 55, columns: [
            { key: 'date', label: '日期', ratio: 0.2 }, { key: 'source', label: '客户端', ratio: 0.18 }, { key: 'requests', label: '请求数', ratio: 0.2 }, { key: 'tokens', label: 'Token', ratio: 0.22 }, { key: 'cost', label: '积分', ratio: 0.2 },
          ], rows: array(data.dailyBySource).map(item => ({ label: `${item.date || '未知日期'} · ${clientSourceLabel(item.request_source)}`, cells: { date: item.date || '未知日期', source: clientSourceLabel(item.request_source), requests: Number(item.requests || 0).toLocaleString(), tokens: formatBigNumber(item.tokens), cost: formatCost(item.cost) } })) });
          const quotaGroups = array(quota.groups);
          const quotaRows = quotaAccounts.map(account => {
            const windowQuota = account.kind === 'window' || account.unit === 'percent';
            return {
              label: `${account.provider_name || account.provider_id || '未知供应商'} · ${account.label || account.account_id || '额度账户'} · ${windowQuota ? '周期额度' : account.kind === 'status' ? '状态' : '余额额度'}${account.window_key ? ` · ${account.window_key}` : ''}`,
              detail: [account.unit && account.unit !== 'unknown' && `单位 ${account.unit}`, windowQuota && account.used_percent != null && `已用 ${Number(account.used_percent).toFixed(1)}%`, !windowQuota && account.remaining != null && `剩余 ${Number(account.remaining).toLocaleString()}`, account.used != null && `已用 ${Number(account.used).toLocaleString()}`, account.total != null && `总额 ${Number(account.total).toLocaleString()}`, account.resets_at && `重置 ${formatTime(account.resets_at)}`, `状态 ${account.stale && account.status !== 'stale' ? `${account.status || '正常'} / 已过期` : account.status || '状态未提供'}`, account.observed_at && `观测 ${formatTime(account.observed_at)}`].filter(Boolean).join(' · '),
            };
          });
          sections.push({ title: '供应商额度', cards: [
            kpiCard({ label: '额度账户', value: Number(quotaSummary.accounts ?? quotaAccounts.length), detail: `${Number(quotaSummary.providers || 0)} 个供应商` }),
            kpiCard({ label: '正常', value: providerQuotaError ? '—' : quotaStatusCounts.success, detail: providerQuotaError ? '状态不可用' : '最近查询成功', valueFg: 'sage' }),
            kpiCard({ label: '部分成功', value: providerQuotaError ? '—' : quotaStatusCounts.partial, detail: providerQuotaError ? '状态不可用' : '部分数据可用', valueFg: 'amber' }),
            kpiCard({ label: '查询失败', value: providerQuotaError ? '—' : quotaStatusCounts.failed, detail: providerQuotaError ? '状态不可用' : '未取得有效额度', valueFg: 'danger' }),
            kpiCard({ label: '已过期', value: providerQuotaError ? '—' : quotaStatusCounts.stale, detail: providerQuotaError ? '状态不可用' : '历史观测已过期', valueFg: 'amber' }),
          ], rows: [
            ...(providerQuotaError ? [{ label: providerQuotaError }] : []),
            ...quotaGroups.map(group => ({ label: `${group.provider_name || group.provider_id || '未知供应商'} · ${group.label || group.name || '额度汇总'}`, detail: `${group.accounts || group.account_count || 0} 个账户 · ${group.aggregatable ? '可汇总' : '不可直接汇总'}${group.observed_consumption != null ? ` · 观测消耗 ${Number(group.observed_consumption).toLocaleString()}` : ''}` })),
            ...quotaRows,
            ...array(quota.coverage?.caveats).map(caveat => ({ label: `统计口径：${caveat}` })),
            ...(!quotaRows.length && !providerQuotaError ? [{ label: '当前没有供应商额度观测数据。' }] : []),
          ], actions: [quotaHistoryAction, quotaCyclesAction, quotaCycleExportAction] });
        }
        if (tab === 'daily') {
          const dailyChart = verticalBarChartRows(daily.slice(-20), { height: 5, valueKey: 'requests', labelKey: item => String(item.date || '').slice(5), fg: 'rose', barWidth: 2, gap: 1, maxItems: 20 });
          if (dailyChart.length) sections.push({ title: '每日请求趋势图', description: `最近 ${Math.min(20, daily.length)} 天请求量柱状图`, rows: dailyChart });
          sections.push({ title: '每日用量', toolbar: true, tableMinWidth: 60, columns: [
            { key: 'date', label: '日期', ratio: 0.18 }, { key: 'requests', label: '请求数', ratio: 0.14 }, { key: 'tokens', label: 'Token 用量', ratio: 0.2 },
            { key: 'cached', label: '缓存命中', ratio: 0.18 }, { key: 'cost', label: '费用（积分）', ratio: 0.15 }, { key: 'avgTokens', label: '平均 Token/请求', ratio: 0.15 },
          ], rows: daily.map(item => { const tokens = Number(item.tokens || 0); const cached = Number(item.cached_tokens || 0); const requests = Number(item.requests || 0); return { label: item.date || '未知日期', cells: {
            date: item.date || '未知日期', requests: requests.toLocaleString(), tokens: formatBigNumber(tokens), cached: cached ? `${formatBigNumber(cached)} (${tokens ? (cached / tokens * 100).toFixed(1) : '0.0'}%)` : '—', cost: formatCost(item.cost), avgTokens: requests ? formatBigNumber(Math.round(tokens / requests)) : '—',
          } }; }) });
        }
        if (tab === 'models') {
          const keyword = modelSearch.toLowerCase();
          const modelItems = array(data.byModel).filter(item => !keyword || [item.model_name, item.model_id].some(value => String(value || '').toLowerCase().includes(keyword)));
          const rows = byRows(modelItems, item => item.model_name || item.model_id || '未知模型');
          modelTotal = Math.max(0, rows.length - 1);
          sections.push({ title: '按模型', description: `第 ${modelPage} 页 · 共 ${modelTotal} 个模型`, toolbar: true, tableMinWidth: 64, columns: nameColumns, rows: rows.slice(0, -1).slice((modelPage - 1) * pageSize, modelPage * pageSize).concat(rows.at(-1) ? [rows.at(-1)] : []) });
        }
        if (tab === 'providers') {
          const keyword = providerSearch.toLowerCase();
          const providerItems = array(data.byProvider).filter(item => !keyword || [item.provider, item.provider_name, item.provider_id].some(value => String(value || '').toLowerCase().includes(keyword)));
          const rows = byRows(providerItems, item => item.provider_name || item.provider_id || '未知供应商');
          providerTotal = Math.max(0, rows.length - 1);
          sections.push({ title: '按供应商', description: `第 ${providerPage} 页 · 共 ${providerTotal} 个供应商`, toolbar: true, tableMinWidth: 64, columns: nameColumns, rows: rows.slice(0, -1).slice((providerPage - 1) * pageSize, providerPage * pageSize).concat(rows.at(-1) ? [rows.at(-1)] : []) });
        }
        if (tab === 'clients') sections.push({ title: '按客户端来源', toolbar: true, tableMinWidth: 64, columns: sourceColumns, rows: sourceRows.length ? sourceRows : [{ label: '暂无客户端来源数据。' }] });
        if (tab === 'clients') sections.push({ title: '客户端 × 模型', tableMinWidth: 65, columns: [
          { key: 'source', label: '客户端', ratio: 0.18 }, { key: 'model', label: '模型', ratio: 0.32 }, { key: 'requests', label: '请求数', ratio: 0.16 }, { key: 'tokens', label: 'Token', ratio: 0.17 }, { key: 'cost', label: '积分', ratio: 0.17 },
        ], rows: array(data.bySourceModel).map(item => ({ label: `${clientSourceLabel(item.request_source)} · ${item.model_name || item.model_id || '未知模型'}`, cells: { source: clientSourceLabel(item.request_source), model: item.model_name || item.model_id || '未知模型', requests: Number(item.requests || 0).toLocaleString(), tokens: formatBigNumber(item.tokens), cost: formatCost(item.cost) } })) });
        if (tab === 'users') sections.push({ title: '按用户', toolbar: true, tableMinWidth: 64, columns: nameColumns, rows: byRows(data.byUser, item => item.user_name || item.username || `用户 ${item.user_id}`) });
        if (tab === 'teams' || tab === 'members') sections.push({ title: '按成员与 Team', toolbar: true, tableMinWidth: 64, columns: [
          { key: 'name', label: '成员', ratio: 0.27 }, { key: 'team', label: 'Team', ratio: 0.2 }, { key: 'requests', label: '请求数', ratio: 0.16 },
          { key: 'tokens', label: 'Token 用量', ratio: 0.17 }, { key: 'cost', label: '费用（积分）', ratio: 0.2 },
        ], rows: [...array(data.byUser).slice(0, 50).map(item => ({ label: item.username || item.user_name || `用户 ${item.user_id}`, cells: { name: item.username || item.user_name || `用户 ${item.user_id}`, team: item.team_name || '未分配 Team', requests: `${Number(item.requests || 0).toLocaleString()} 次`, tokens: `${formatBigNumber(item.tokens)} Token`, cost: `${formatCost(item.cost)} 积分` } })), ...array(data.byTeam).slice(0, 50).map(item => ({ label: `Team · ${item.team_name || item.team_id}`, cells: { name: '—', team: item.team_name || `Team ${item.team_id}`, requests: `${Number(item.requests || 0).toLocaleString()} 次`, tokens: `${formatBigNumber(item.tokens)} Token`, cost: `${formatCost(item.cost)} 积分` } }))] });
        if (tab === 'multi') {
          const quotaQuery = runtime.adminStatsQuotaQuery || null;
          const multi = await api('/api/admin/stats/multi', { query: quotaQuery ? { days, ...quotaQuery, data_source: 'quota' } : { days, data_source: 'association', ...(runtime.adminStatsMultiFilters || {}) } });
          const multiDimensionFilters = runtime.adminStatsMultiFilters || {};
          const relations = multi.relationships || {};
          const summary = multi.summary || {};
          const quotaMode = multi.data_source === 'quota' || Boolean(quotaQuery);
          const multiDimensionQuery = runtime.adminStatsDimensionQuery || null;
          let multiDimensionResult = null;
          let multiDimensionError = '';
          if (multiDimensionQuery) {
            try { multiDimensionResult = await api('/api/admin/stats/multi-dimension', { query: { ...multiDimensionQuery, ...Object.fromEntries(['user_id', 'team_id', 'model_id', 'provider_id', 'request_source', 'workspace_path'].filter(key => multiDimensionFilters[key]).map(key => [key, multiDimensionFilters[key]])) } }); }
            catch (error) { multiDimensionError = error.message || '当前实例暂不支持此维度分析'; }
          }
          const relationRows = ['user_project', 'user_model', 'team_model', 'project_source', 'model_provider'].flatMap(key => array(relations[key]).slice(0, 20).map(item => ({
            label: `${key.replace(/_/g, ' → ')} · ${item.left || '未知'} → ${item.right || '未知'}`,
            detail: `${Number(item.requests || 0).toLocaleString()} 次请求 · ${formatBigNumber(item.tokens)} Token · ${formatCost(item.cost)} 积分`,
          })));
          if (quotaMode) {
            const quotaRows = array(multi.rows).map(row => {
              const amount = row.value == null ? '未知' : `${Number(row.value).toLocaleString('zh-CN', { maximumFractionDigits: 6 })}${row.unit && row.unit !== 'unknown' ? ` ${row.unit}` : ''}`;
              const dimensionLabel = array(row.labels).filter(Boolean).join(' · ') || '未分类';
              const dimensionKeys = Array.isArray(multi.dimensions) ? multi.dimensions : String(quotaQuery?.dimensions || 'provider').split(',');
              const dimensionValue = key => { const index = dimensionKeys.indexOf(key); return index >= 0 ? row.values?.[index] : undefined; };
              const snapshot = array(multi.provider_quota?.accounts).find(account =>
                (dimensionValue('provider') === undefined || String(dimensionValue('provider')) === String(account.provider_id)) &&
                (dimensionValue('account') === undefined || String(dimensionValue('account')) === String(account.account_id)) &&
                (dimensionValue('kind') === undefined || String(dimensionValue('kind')) === String(account.kind)) &&
                (dimensionValue('unit') === undefined || String(dimensionValue('unit')) === String(account.unit)) &&
                (dimensionValue('window') === undefined || String(dimensionValue('window')) === String(account.window_key))
              );
              const kindLabel = row.kind === 'balance' ? '余额额度' : row.kind === 'window' ? '周期额度' : row.kind === 'status' ? '状态额度' : row.kind || '额度';
              const referenceTotal = row.total ?? snapshot?.total;
              const referenceUsed = row.used ?? snapshot?.used;
              const referenceRemaining = row.remaining ?? snapshot?.remaining;
              const percent = row.kind === 'window' || row.unit === 'percent' ? Number(row.value) : Number(referenceTotal) > 0 && referenceUsed != null ? Number(referenceUsed) / Number(referenceTotal) * 100 : null;
              const bar = Number.isFinite(percent) ? `使用率 ${Math.max(0, Math.min(100, percent)).toFixed(1)}% [${'█'.repeat(Math.round(Math.max(0, Math.min(100, percent)) / 10))}${'░'.repeat(10 - Math.round(Math.max(0, Math.min(100, percent)) / 10))}]` : '';
              const reference = referenceTotal != null || referenceUsed != null || referenceRemaining != null ? `已用 ${referenceUsed == null ? '未知' : Number(referenceUsed).toLocaleString('zh-CN', { maximumFractionDigits: 4 })} / 总额 ${referenceTotal == null ? '未知' : Number(referenceTotal).toLocaleString('zh-CN', { maximumFractionDigits: 4 })} / 剩余 ${referenceRemaining == null ? '未知' : Number(referenceRemaining).toLocaleString('zh-CN', { maximumFractionDigits: 4 })}${row.unit && row.unit !== 'unknown' ? ` ${row.unit}` : snapshot?.unit ? ` ${snapshot.unit}` : ''}` : '';
              return { label: `${dimensionLabel} · ${kindLabel}${row.window_key ? ` · ${row.window_key}` : ''}`, detail: [
                `指标：${amount}`, reference, bar, row.status && `查询状态：${row.status}`, row.observed_at && `观测时间：${formatTime(row.observed_at)}`,
                row.quality?.cached && '使用缓存快照', row.quality?.legacy && '旧格式数据', row.quality?.precision && `精度：${row.quality.precision}`,
                row.account_ids?.length > 1 && `${row.account_ids.length} 个账户`, row.coverage?.start && row.coverage?.end && `覆盖：${row.coverage.start} 至 ${row.coverage.end}`,
              ].filter(Boolean).join(' · ') };
            });
            const coverage = multi.coverage || multi.provider_quota?.coverage || {};
            const caveats = array(coverage.caveats);
            const quotaSnapshots = array(multi.provider_quota?.accounts).filter(account => account.kind !== 'status');
            const snapshotRows = quotaSnapshots.map(account => {
              const windowQuota = account.kind === 'window' || account.unit === 'percent';
              const percent = windowQuota ? Number(account.used_percent) : Number(account.total) > 0 && account.used != null ? Number(account.used) / Number(account.total) * 100 : null;
              const clamped = percent == null || !Number.isFinite(percent) ? null : Math.max(0, Math.min(100, percent));
              const bar = clamped == null ? '使用率未知' : `使用率 ${clamped.toFixed(1)}% [${'█'.repeat(Math.round(clamped / 10))}${'░'.repeat(10 - Math.round(clamped / 10))}]`;
              return { label: `${account.provider_name || account.provider_id || '未知供应商'} · ${account.label || `账户 ${account.account_id}`} · ${windowQuota ? '周期额度' : '余额额度'}${account.window_key ? ` · ${account.window_key}` : ''}`, detail: [
                `${windowQuota ? '周期使用率' : '额度余额'}：${account.remaining == null ? '未知' : Number(account.remaining).toLocaleString('zh-CN', { maximumFractionDigits: 6 })} / ${account.total == null ? '未知' : Number(account.total).toLocaleString('zh-CN', { maximumFractionDigits: 6 })}${account.unit && account.unit !== 'unknown' ? ` ${account.unit}` : ''}`,
                windowQuota && account.used_percent != null && `已用百分比：${Number(account.used_percent).toFixed(1)}%`, bar,
                `查询状态：${account.status || '未知'}`, account.observed_at && `最后观测：${formatTime(account.observed_at)}`,
                account.quality?.cached && '使用缓存快照', account.quality?.precision && `精度：${account.quality.precision}`,
              ].filter(Boolean).join(' · ') };
            });
            sections.push({ title: '供应商额度多维分析', cards: [
              { label: '供应商账户数', value: Number(multi.provider_quota?.summary?.accounts || 0) },
              { label: '数据覆盖', value: coverage.start && coverage.end ? `${coverage.start} 至 ${coverage.end}` : '未知' },
              { label: '历史采样', value: `${Number(coverage.samples || 0)} 条` },
            ], rows: [
              { label: `额度维度：${multi.dimensions || quotaQuery?.dimensions || 'provider'} · 指标：${multi.metric || quotaQuery?.metric || 'remaining'}` },
              ...quotaRows,
              { label: `账户额度参照：${snapshotRows.length} 个可用额度账户` },
              ...snapshotRows,
              ...caveats.map(caveat => ({ label: `统计说明：${caveat}` })),
              ...(multiDimensionResult ? array(multiDimensionResult.rows).map(row => ({ label: array(row.labels).join(' · ') || '未分类', detail: `${row.value ?? '未知'}${row.unit ? ` ${row.unit}` : ''} · ${row.status || '未知状态'}` })) : []),
              ...(!quotaRows.length ? [{ label: '当前条件下暂无额度观测数据。' }] : []),
            ] });
          } else {
            const combinations = array(multi.combinations);
            if (combinations.length) sections.push({ title: '关联组合明细', tableMinWidth: 72, columns: [
              { key: 'user', label: '成员', ratio: 0.14 }, { key: 'team', label: 'Team', ratio: 0.12 }, { key: 'project', label: '项目', ratio: 0.16 },
              { key: 'source', label: '客户端', ratio: 0.1 }, { key: 'model', label: '模型', ratio: 0.14 }, { key: 'provider', label: '供应商', ratio: 0.12 },
              { key: 'requests', label: '请求数', ratio: 0.07 }, { key: 'tokens', label: 'Token', ratio: 0.08 }, { key: 'cost', label: '积分', ratio: 0.07 },
            ], rows: combinations.slice(0, 100).map(item => ({ label: `${item.user_name || item.username || '—'} · ${item.model_name || '—'}`, cells: {
              user: item.user_name || item.username || '—', team: item.team_name || '—', project: item.workspace_path || '—', source: clientSourceLabel(item.request_source),
              model: item.model_name || item.model_id || '—', provider: item.provider_name || item.provider_id || '—', requests: Number(item.requests || 0).toLocaleString(),
              tokens: formatBigNumber(item.tokens), cost: formatCost(item.cost),
            } })) });
            sections.push({ title: '多维关联分析', cards: [
              { label: '总请求', value: Number(summary.requests || 0).toLocaleString() }, { label: '总 Token', value: `${formatBigNumber(summary.tokens)} Token` },
              { label: '总积分', value: `${formatCost(summary.cost)} 积分` }, { label: '活跃成员', value: summary.active_users || 0 },
              { label: '活跃项目', value: summary.active_projects || 0 }, { label: '模型 / 供应商', value: `${summary.active_models || 0} / ${summary.active_providers || 0}` },
            ], rows: [
              { label: multiDimensionQuery ? `自选维度：${multiDimensionQuery.dimensions} · 指标：${multiDimensionQuery.metric} · 数据源：${multiDimensionQuery.data_source}` : '可另选统计维度、指标与数据源，查看自定义组合。' },
              ...(multiDimensionError ? [{ label: `自选维度分析不可用：${multiDimensionError}` }] : multiDimensionResult ? [
                ...(() => {
                  const resultRows = array(multiDimensionResult.rows).slice(0, 30);
                  const metricValue = row => multiDimensionQuery.metric === 'requests' ? Number(row.requests || 0) : multiDimensionQuery.metric === 'tokens' ? Number(row.tokens || 0) : Number(row.cost || 0);
                  const maxValue = Math.max(0, ...resultRows.map(metricValue));
                  return resultRows.map(row => {
                    const value = metricValue(row);
                    const bar = maxValue > 0 ? `[${'█'.repeat(Math.round(value / maxValue * 16))}${'░'.repeat(16 - Math.round(value / maxValue * 16))}]` : '[░░░░░░░░░░░░░░░░]';
                    const amount = multiDimensionQuery.metric === 'requests' ? `${value.toLocaleString()} 次请求` : multiDimensionQuery.metric === 'tokens' ? `${formatBigNumber(value)} Token` : `${formatCost(value)} 积分`;
                    return { label: `${array(row.labels).join(' · ') || '未分类'} · ${amount}`, detail: `${bar} · ${Number(row.requests || 0).toLocaleString()} 次请求 · ${formatBigNumber(row.tokens)} Token · ${formatCost(row.cost)} 积分` };
                  });
                })(),
                ...(multiDimensionResult.quota_mode === 'member_estimate' ? [
                  { label: `成员额度估算：${array(multiDimensionResult.quota_estimates).length} 条 · 按同一供应商下的 ${multiDimensionQuery.metric} 占比估算，不是实际个人账单。` },
                  ...array(multiDimensionResult.quota_estimates).slice(0, 50).map(estimate => {
                    const pct = Math.max(0, Math.min(100, Number(estimate.estimated_percent || 0)));
                    const bar = `[${'█'.repeat(Math.round(pct / 10))}${'░'.repeat(10 - Math.round(pct / 10))}]`;
                    return {
                      label: `${array(estimate.category_labels).join(' · ') || estimate.user_name || '未知成员'} · ${estimate.provider_name || '未知供应商'} · ${estimate.kind === 'window' ? '周期额度' : '余额额度'}${estimate.window_key ? ` · ${estimate.window_key}` : ''}`,
                      detail: `估算使用 ${Number(estimate.estimated_value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 4 })} ${estimate.unit || '未知单位'} · ${pct.toFixed(1)}% ${bar} · 实际额度仅为供应商级参照`,
                    };
                  }),
                  ...(multiDimensionResult.quota_estimate_caveat ? [{ label: `估算范围说明：${multiDimensionResult.quota_estimate_caveat}` }] : []),
                ] : []),
              ] : relationRows.length ? relationRows : [{ label: '当前筛选范围内暂无关联数据。' }]),
              ...array(multi.caveats).map(caveat => ({ label: `统计说明：${caveat}` })),
            ] });
          }
        }
        if (tab === 'messages') {
          const messageFilters = runtime.adminStatsMessageFilters || {};
          const messageStats = await api('/api/admin/message-stats', { query: { days, ...messageFilters } });
          const summary = messageStats.summary || {};
          const messageCards = [
            ['requests', '请求数', ' 次'], ['analyzed_requests', '已分析请求数', ' 次'], ['total_messages', '消息总数', ' 条'],
            ['total_characters', '字符总数', ' 字符'], ['total_lines', '行数总计', ' 行'], ['total_tokens', 'Token 总量', ' Token'],
            ['total_cost', '费用', ' 积分'], ['active_days', '活跃天数', ' 天'], ['metadata_rate', '元数据覆盖率', '%'],
            ['workspace_rate', '工作区信息覆盖率', '%'], ['git_rate', 'Git 状态覆盖率', '%'],
          ].filter(([key]) => summary[key] != null).map(([key, label, suffix]) => ({ label, value: key.endsWith('_rate') ? `${(Number(summary[key]) * 100).toFixed(1)}%` : `${key === 'total_tokens' || key === 'total_characters' ? formatBigNumber(summary[key]) : Number(summary[key]).toLocaleString()}${suffix}` }));
          const messageRows = array(messageStats.by_block).map(item => ({ label: `区块：${String(item.block || '未知').replace(/_/g, ' ')}`, detail: `${Number(item.requests || 0).toLocaleString()} 次请求 · 出现 ${Number(item.occurrences || 0).toLocaleString()} 次 · ${formatBigNumber(item.tokens)} Token · ${formatCost(item.cost)} 积分` }));
          messageRows.push(...array(messageStats.by_source).map(item => ({ label: `客户端：${clientSourceLabel(item.request_source)}`, detail: `${Number(item.requests || 0).toLocaleString()} 次请求 · 平均消息 ${(Number(item.messages || 0) / Math.max(1, Number(item.requests || 0))).toFixed(1)} 条 · 平均字符 ${Math.round(Number(item.characters || 0) / Math.max(1, Number(item.requests || 0))).toLocaleString()} · ${formatBigNumber(item.tokens)} Token · Git ${(Number(item.git_requests || 0) / Math.max(1, Number(item.requests || 0)) * 100).toFixed(1)}%` })));
          sections.push({ title: '消息分析', cards: messageCards, rows: [
            { label: `筛选：${messageFilters.request_source ? clientSourceLabel(messageFilters.request_source) : '全部客户端'} · ${messageFilters.workspace_path || '全部工作区'} · ${messageFilters.block || '全部消息区块'}` },
            ...messageRows,
          ] });
          sections.push({ title: '工作区用量', tableMinWidth: 65, columns: [
            { key: 'workspace', label: '工作区', ratio: 0.34 }, { key: 'requests', label: '请求数', ratio: 0.14 }, { key: 'tokens', label: 'Token', ratio: 0.17 }, { key: 'cost', label: '积分', ratio: 0.15 }, { key: 'sources', label: '客户端来源', ratio: 0.2 },
          ], rows: array(messageStats.by_workspace).map(item => ({ label: item.workspace_path || '未知工作区', cells: {
            workspace: item.workspace_path || '未知工作区', requests: Number(item.requests || 0).toLocaleString(), tokens: formatBigNumber(item.tokens), cost: formatCost(item.cost),
            sources: Object.entries(item.sources || {}).map(([key, count]) => `${clientSourceLabel(key)} ${count}`).join('、') || '—',
          } })) });
        }
        if (tab === 'logs') {
          const filters = runtime.adminStatsLogFilters || {};
          const logs = await api('/api/admin/usage-logs', { query: { page: logPage, limit: 50, ...filters } });
          logTotal = Number(logs.total || 0);
          const logItems = array(logs.logs);
          const logColumns = [
            { key: 'time', label: '时间', ratio: 0.16 }, { key: 'user', label: '用户', ratio: 0.1 }, { key: 'model', label: '模型', ratio: 0.16 },
            { key: 'provider', label: '供应商', ratio: 0.11 }, { key: 'source', label: '客户端', ratio: 0.1 }, { key: 'type', label: '类型', ratio: 0.09 }, { key: 'tokens', label: 'Token', ratio: 0.11 },
            { key: 'cost', label: '积分', ratio: 0.1 }, { key: 'latency', label: '延迟', ratio: 0.08 }, { key: 'detail', label: '详情', ratio: 0.05 },
          ];
          sections.push({ title: '管理员调用记录', tableMinWidth: 68, columns: logColumns, description: `第 ${logs.page || logPage} 页 · 共 ${logs.total || 0} 条`, rows: logItems.length ? logItems.map(item => ({ label: formatTime(item.created_at), cells: {
            time: formatTime(item.created_at), user: item.username || `用户 ${item.user_id}`, model: item.model_name || item.model_id || '未知模型', provider: item.provider_name || '未知', source: clientSourceLabel(item.request_source), type: item.request_type || '未知',
            tokens: `${formatBigNumber(item.tokens_used)} Token`, cost: `${formatCost(item.cost)} 积分`, latency: item.latency_ms == null ? '—' : `${Math.round(Number(item.latency_ms))} 毫秒`, detail: 'Enter 查看',
          }, run: async ctx => {
            const response = await api(`/api/admin/usage-logs/${encodeURIComponent(item.id)}`);
            const log = response.log || item;
            const prompt = Number(log.prompt_tokens || 0); const cached = Number(log.cached_tokens || 0);
            const details = [
              `时间：${formatTime(log.created_at)}`, `用户：${log.username || `用户 ${log.user_id}`}`, `模型：${log.model_name || log.model_id || '未知'}`,
              ...modelIdentityLines(log),
              `上游模型 ID：${log.upstream_model_id || '未知'}`, `供应商：${log.provider_name || '未知'}`, `请求类型：${log.request_type || '未知'}`, `客户端：${log.request_source || '未知'}`,
              `API Key：${log.key_prefix ? `${log.key_prefix}****` : '未知'}${log.key_name ? `（${log.key_name}）` : ''}`,
              `总 Token：${formatBigNumber(log.tokens_used)}`, `输入 Token：${formatBigNumber(prompt)}`, `输出 Token：${formatBigNumber(log.completion_tokens)}`,
              `缓存命中：${formatBigNumber(cached)}${prompt ? `（${(cached / prompt * 100).toFixed(1)}%）` : ''}`, `积分：${formatCost(log.cost)}`,
              `记录延迟：${log.latency_ms == null ? '未知' : `${Math.round(Number(log.latency_ms))} 毫秒`}`, `请求模式：${log.is_stream == null ? '未知' : log.is_stream ? '流式' : '非流式'}`,
              `首字延迟：${log.ttft_ms == null ? '未知' : `${Math.round(Number(log.ttft_ms))} 毫秒`}`, `每输出 Token 耗时：${log.tpot_ms == null ? '未知' : `${Number(log.tpot_ms).toFixed(1)} 毫秒`}`,
              `输出速度：${log.output_tps == null ? '未知' : `${Number(log.output_tps).toFixed(1)} Token/秒`}`, `端到端延迟：${log.e2e_ms == null ? '未知' : `${Math.round(Number(log.e2e_ms))} 毫秒`}`,
              `服务层级：${log.service_tier || '未知'}`, `限流状态：${formatAdminRateLimit(log.rate_limit)}`, `IP 地址：${log.ip_address || '未知'}`,
            ];
            const analysis = log.message_analysis;
            if (analysis) {
              details.push('', `消息分析：${Number(analysis.message_count || 0)} 条消息`);
              const values = analysis.values || {};
              for (const [key, label] of [['workspace_path', '工作区路径'], ['os_version', '操作系统版本'], ['shell', 'Shell 类型'], ['date', '客户端日期']]) if (values[key]) details.push(`${label}：${values[key]}`);
              const observed = analysis.observed_fields || {};
              if (observed.git_status) details.push('Git 状态：请求包含此区块');
              if (observed.project_layout) details.push('项目结构：请求包含此区块');
              if (analysis.block_counts && Object.keys(analysis.block_counts).length) details.push(`消息区块：${Object.entries(analysis.block_counts).map(([key, count]) => `${key.replace(/_/g, ' ')} ${count} 次`).join('、')}`);
            }
            const customInstructions = customInstructionsText(log);
            if (customInstructions) details.push('', '自定义提示词：', customInstructions);
            if (log.messages) details.push('', '请求消息：', typeof log.messages === 'string' ? log.messages : JSON.stringify(log.messages, null, 2));
            if (log.response) details.push('', 'AI 回复：', String(log.response));
            await ctx.show(`调用记录 · ${log.model_name || log.model_id || log.id}`, details.join('\n'));
          } })) : [{ label: '当前筛选范围暂无调用记录。' }] });
        }
        if (tab === 'latency') {
          const latency = await api('/api/admin/stats/latency', { query: { days, ...(runtime.adminStatsFilters || {}) } });
          const summary = latency.summary || {};
          const percentile = (group, key) => group && group[key] != null ? Number(group[key]) : null;
          const ms = value => value == null ? '—' : `${Math.round(value)} ms`;
          const percent = value => value == null ? '—' : `${(Number(value) * 100).toFixed(1)}%`;
          const tpsThresholds = summary.tpsThresholds || {};
          const thresholdText = tpsThresholds.ge50 == null ? '—' : [50, 80, 90, 100].map(value => `≥${value}：${percent(tpsThresholds[`ge${value}`])}`).join(' · ');
          const latencyModelRows = array(latency.byModel).map(item => ({ label: item.name || item.id || '未知模型', cells: {
            name: item.name || item.id || '未知模型', requests: Number(item.requests || 0).toLocaleString(), measured: Number(item.measuredRequests || 0).toLocaleString(),
            ttft50: ms(percentile(item.ttft, 'p50')), ttft75: ms(percentile(item.ttft, 'p75')), ttft95: ms(percentile(item.ttft, 'p95')), ttft99: ms(percentile(item.ttft, 'p99')),
            tpot: item.tpot?.p50 == null ? '—' : `${Number(item.tpot.p50).toFixed(1)} ms`, tps: item.outputTps?.p50 == null ? '—' : `${Number(item.outputTps.p50).toFixed(1)} t/s`, e2e: ms(percentile(item.e2e, 'p95')), cache: percent(item.cacheHitRate),
          } }));
          const latencyProviderRows = array(latency.byProvider).map(item => ({ label: item.name || item.id || '未知供应商', cells: {
            name: item.name || item.id || '未知供应商', requests: Number(item.requests || 0).toLocaleString(), measured: Number(item.measuredRequests || 0).toLocaleString(),
            ttft50: ms(percentile(item.ttft, 'p50')), ttft95: ms(percentile(item.ttft, 'p95')), tps: item.outputTps?.p50 == null ? '—' : `${Number(item.outputTps.p50).toFixed(1)} t/s`,
            e2e: ms(percentile(item.e2e, 'p95')), cache: percent(item.cacheHitRate),
          } }));
          const rateLimitRows = array(latency.rateLimits).map(item => {
            const fields = item.rateLimit?.headers || item.rateLimit || {};
            const findHeader = patterns => { const key = Object.keys(fields).find(name => patterns.some(pattern => pattern.test(name))); return key ? fields[key] : null; };
            const requests = findHeader([/requests?.*(remaining|left)/i, /(remaining|left).*requests?/i]);
            const tokens = findHeader([/tokens?.*(remaining|left)/i, /(remaining|left).*tokens?/i]);
            const reset = findHeader([/reset/i]) || item.rateLimit?.retry_after;
            return { label: item.providerName || item.providerId || '未知供应商', cells: {
              provider: item.providerName || item.providerId || '未知供应商', observed: item.observedAt ? formatTime(item.observedAt) : '—',
              requests: requests == null ? '—' : String(requests), tokens: tokens == null ? '—' : String(tokens), reset: reset == null ? '—' : String(reset), tier: item.serviceTier || '—',
            } };
          });
          const window = latency.window || {};
          const latencyRows = [
            ...(window.start && window.end ? [{ label: `统计范围：${window.start} 至 ${window.end} · 时区 ${window.timezone || 'Asia/Shanghai'}` }] : []),
            ...(window.clipped ? [{ label: `请求范围超过 ${window.maxDays || 90} 天，已限制为最近 ${window.maxDays || 90} 天。` }] : []),
            { label: `限流状态：${latency.rateLimitNote || (rateLimitRows.length ? `${rateLimitRows.length} 个供应商返回上游限流信息。` : '上游未返回限流数据。')}` },
            ...array(latency.daily).map(item => ({ label: display(item.date, `${item.requests || 0} 次请求`, `完整响应 P95 ${ms(percentile(item.e2e, 'p95'))}`, `首字延迟 P95 ${ms(percentile(item.ttft, 'p95'))}`, `输出速度 P50 ${item.outputTps?.p50 == null ? '—' : `${Number(item.outputTps.p50).toFixed(1)} t/s`}`) })),
          ];
          sections.push({ title: '响应速度与首字延迟', toolbar: true, cards: [
            { label: 'TTFT P50', value: ms(percentile(summary.ttft, 'p50')) },
            { label: 'TTFT P95', value: ms(percentile(summary.ttft, 'p95')) },
            { label: '输出速度 P50', value: summary.outputTps?.p50 == null ? '—' : `${Number(summary.outputTps.p50).toFixed(1)} t/s` },
            { label: 'TPOT P50', value: summary.tpot?.p50 == null ? '—' : `${Number(summary.tpot.p50).toFixed(1)} ms` },
            { label: 'E2E P95', value: ms(percentile(summary.e2e, 'p95')) },
            { label: '缓存命中率', value: percent(summary.cacheHitRate) },
            { label: '上游处理时间均值', value: ms(summary.upstreamProcessingAvg) },
            { label: '吞吐达标率', value: thresholdText },
            { label: '已测量请求', value: `${Number(summary.measuredRequests || 0).toLocaleString()} / ${Number(summary.requests || 0).toLocaleString()}`, detail: `覆盖率 ${percent(summary.coverage)}` },
          ], rows: latencyRows });
          if (latencyModelRows.length) sections.push({ title: '按模型延迟', tableMinWidth: 80, columns: [
            { key: 'name', label: '模型', ratio: 0.17 }, { key: 'requests', label: '请求数', ratio: 0.08 }, { key: 'measured', label: '已测量', ratio: 0.07 },
            { key: 'ttft50', label: 'TTFT P50', ratio: 0.08 }, { key: 'ttft75', label: 'P75', ratio: 0.07 }, { key: 'ttft95', label: 'P95', ratio: 0.08 }, { key: 'ttft99', label: 'P99', ratio: 0.08 },
            { key: 'tpot', label: 'TPOT P50', ratio: 0.08 }, { key: 'tps', label: '输出 t/s', ratio: 0.08 }, { key: 'e2e', label: 'E2E P95', ratio: 0.08 }, { key: 'cache', label: '缓存率', ratio: 0.08 },
          ], rows: latencyModelRows });
          if (latencyProviderRows.length) sections.push({ title: '按供应商延迟', tableMinWidth: 70, columns: [
            { key: 'name', label: '供应商', ratio: 0.22 }, { key: 'requests', label: '请求数', ratio: 0.13 }, { key: 'measured', label: '已测量', ratio: 0.12 },
            { key: 'ttft50', label: 'TTFT P50', ratio: 0.13 }, { key: 'ttft95', label: 'TTFT P95', ratio: 0.13 }, { key: 'tps', label: '输出 t/s', ratio: 0.1 }, { key: 'e2e', label: 'E2E P95', ratio: 0.1 }, { key: 'cache', label: '缓存率', ratio: 0.07 },
          ], rows: latencyProviderRows });
          if (rateLimitRows.length) sections.push({ title: '最近上游限流状态', tableMinWidth: 60, columns: [
            { key: 'provider', label: '供应商', ratio: 0.25 }, { key: 'observed', label: '观测时间', ratio: 0.2 }, { key: 'requests', label: '请求余量', ratio: 0.15 },
            { key: 'tokens', label: 'Token 余量', ratio: 0.15 }, { key: 'reset', label: '重置', ratio: 0.15 }, { key: 'tier', label: '层级', ratio: 0.1 },
          ], rows: rateLimitRows });
        }
        return { sections, pageToolbar: true, actions: [
          ...[7, 30, 90, 180, 365].map(value => ({ label: value === 365 ? '最近 1 年' : `最近 ${value} 天`, toolbar: true, run: async ctx => { runtime.adminStatsDays = value; if (runtime.adminStatsQuotaQuery) runtime.adminStatsQuotaQuery = { ...runtime.adminStatsQuotaQuery, days: value }; if (runtime.adminStatsDimensionQuery) runtime.adminStatsDimensionQuery = { ...runtime.adminStatsDimensionQuery, days: value }; await ctx.refresh(); } })),
          ...(tab === 'multi' ? [{ label: '筛选额度统计', toolbar: 'page', disabled: !runtime.adminStatsQuotaQuery, run: async ctx => {
            const current = runtime.adminStatsQuotaFilters || {};
            const options = await api('/api/admin/stats/multi/filters');
            const filters = [
              ['provider_id', '供应商', [...new Map(array(options.providers).map(item => [String(item.id), item])).values()]],
              ['user_id', '成员', array(options.users)], ['team_id', 'Team', array(options.teams)], ['model_id', '模型', array(options.models)],
              ['request_source', '客户端', array(options.sources)], ['workspace_path', '项目', array(options.projects)],
            ];
            const key = await ctx.choose('选择额度筛选条件', [
              ...filters.map(([field, label]) => ({ label: `${label}${current[field] ? ' · 已筛选' : ''}`, value: field })),
              ...[['account_id', '账户编号'], ['kind', '额度类型'], ['unit', '计量单位'], ['window_key', '周期窗口'], ['status', '查询状态']].map(([field, label]) => ({ label: `${label}${current[field] ? ' · 已筛选' : ''}`, value: field })),
              { label: '清除额度筛选', value: '__clear__' },
            ]);
            if (!key) return;
            if (key === '__clear__') { runtime.adminStatsQuotaFilters = {}; if (runtime.adminStatsQuotaQuery) { runtime.adminStatsQuotaQuery = { dimensions: runtime.adminStatsQuotaQuery.dimensions, metric: runtime.adminStatsQuotaQuery.metric, data_source: 'quota', days }; } await ctx.refresh(); return; }
            const source = filters.find(([field]) => field === key);
            let value;
            if (source) {
              const [, label, rows] = source;
              value = await ctx.choose(label, [{ label: `全部${label}`, value: '' }, ...rows.map(item => ({ label: item.name || item.label || String(item.id), value: item.id }))]);
            } else {
              const choices = key === 'kind' ? [{ label: '余额额度', value: 'balance' }, { label: '周期额度', value: 'window' }, { label: '状态额度', value: 'status' }]
                : key === 'status' ? ['success', 'partial', 'failed', 'stale'].map(item => ({ label: item, value: item }))
                  : key === 'unit' ? ['requests', 'tokens', 'credits', 'percent', 'USD', 'unknown'].map(item => ({ label: item, value: item }))
                    : null;
              value = choices ? await ctx.choose('额度筛选值', [{ label: '全部', value: '' }, ...choices]) : await ctx.ask({ account_id: '额度账户 ID', window_key: '周期窗口名称' }[key] || '筛选值', { defaultValue: current[key] || '' });
            }
            if (value === null) return;
            const next = { ...current };
            if (value) next[key] = String(value); else delete next[key];
            runtime.adminStatsQuotaFilters = next;
            if (runtime.adminStatsQuotaQuery) runtime.adminStatsQuotaQuery = { ...runtime.adminStatsQuotaQuery, ...next, days };
            await ctx.refresh();
          } }, { label: '查询供应商额度维度', toolbar: 'page', run: async ctx => {
            const dimensionOptions = [['provider', '供应商'], ['account', '额度账户'], ['kind', '额度类型'], ['unit', '计量单位'], ['window', '周期窗口'], ['date', '日期']];
            const dimensions = [];
            while (dimensions.length < dimensionOptions.length) {
              const remaining = dimensionOptions.filter(([value]) => !dimensions.includes(value));
              const selected = await ctx.choose(`额度维度（已选 ${dimensions.length} 项）`, [...remaining.map(([value, label]) => ({ label: `添加：${label}`, value })), { label: '完成维度选择', value: '__done__' }]);
              if (!selected || selected === '__done__') break;
              dimensions.push(selected);
            }
            if (!dimensions.length) return;
            const metricOptions = [
              ['total', '总额度'], ['used', '已用额度'], ['remaining', '剩余额度'], ['used_percent', '已用百分比'],
              ['observed_consumption', '观测到的消耗'], ['percent_change', '相对变化百分比'],
            ];
            const metric = await ctx.choose('额度统计指标', metricOptions.map(([value, label]) => ({ label, value })));
            if (!metric) return;
            if (['used_percent', 'percent_change'].includes(metric) && !dimensions.includes('account')) { await ctx.show('维度组合无效', '使用率和相对变化指标必须包含“额度账户”维度。'); return; }
            const confirmed = await ctx.confirm('查询供应商额度维度', `维度：${dimensions.map(value => dimensionOptions.find(([key]) => key === value)?.[1] || value).join('、')}\n指标：${metricOptions.find(([value]) => value === metric)?.[1] || metric}\n范围：最近 ${days} 天\n额度是独立上游账户观测值，不应与请求消费金额直接相加。`);
            if (!confirmed) return;
            const query = { dimensions: dimensions.join(','), metric, data_source: 'quota', days, ...(runtime.adminStatsQuotaFilters || {}) };
            runtime.adminStatsQuotaQuery = query;
            runtime.adminStatsDimensionQuery = null;
            await ctx.refresh();
          } }, { label: '退出额度统计', toolbar: 'page', run: async ctx => { runtime.adminStatsQuotaQuery = null; runtime.adminStatsQuotaFilters = {}; await ctx.refresh(); } }, { label: '选择维度与指标', toolbar: 'page', run: async ctx => {
            const dimensionOptions = [
              { label: '成员', value: 'user' }, { label: 'Team', value: 'team' }, { label: '项目', value: 'project' },
              { label: '客户端', value: 'source' }, { label: '模型', value: 'model' }, { label: '供应商', value: 'provider' }, { label: 'API Key', value: 'key' },
            ];
            const dimensions = [];
            while (dimensions.length < dimensionOptions.length) {
              const remaining = dimensionOptions.filter(option => !dimensions.includes(option.value));
              const selected = await ctx.choose(`统计维度（已选 ${dimensions.length} 项）`, [...remaining.map(option => ({ ...option, label: `添加：${option.label}` })), { label: '完成维度选择', value: '__done__' }]);
              if (!selected || selected === '__done__') break;
              dimensions.push(selected);
            }
            if (!dimensions.length) return;
            const source = await ctx.choose('分析数据源', [{ label: '请求用量', value: 'usage' }, { label: '关联分析', value: 'association' }, { label: '供应商额度（将另选额度维度）', value: 'quota' }], { description: '请求用量与关联分析使用上方所选维度；额度数据源会改为选择额度账户、单位和窗口等专属维度。' });
            if (!source) return;
            if (source === 'quota') {
              const quotaDimensionOptions = [['provider', '供应商'], ['account', '额度账户'], ['kind', '额度类型'], ['unit', '单位'], ['window', '额度窗口'], ['date', '日期']];
              const quotaDimensions = [];
              while (quotaDimensions.length < quotaDimensionOptions.length) {
                const remaining = quotaDimensionOptions.filter(([value]) => !quotaDimensions.includes(value));
                const selected = await ctx.choose(`额度维度（已选 ${quotaDimensions.length} 项）`, [...remaining.map(([value, label]) => ({ label: `添加：${label}`, value })), { label: '完成维度选择', value: '__done__' }]);
                if (!selected || selected === '__done__') break;
                quotaDimensions.push(selected);
              }
              if (!quotaDimensions.length) return;
              const metricOptions = [['total', '总额度'], ['used', '已用额度'], ['remaining', '剩余额度'], ['used_percent', '已用百分比'], ['observed_consumption', '观测消耗'], ['percent_change', '使用率变化（百分点）']];
              const metric = await ctx.choose('额度统计指标', metricOptions.map(([value, label]) => ({ label, value })));
              if (!metric) return;
              if (['used_percent', 'percent_change'].includes(metric) && !quotaDimensions.includes('account')) { await ctx.show('维度组合无效', '使用率和变化率指标必须包含额度账户维度。'); return; }
              runtime.adminStatsQuotaQuery = { dimensions: quotaDimensions.join(','), metric, data_source: 'quota', days, ...(runtime.adminStatsQuotaFilters || {}) };
              runtime.adminStatsDimensionQuery = null;
              await ctx.refresh();
              return;
            }
            const metric = await ctx.choose('统计指标', [{ label: '请求数', value: 'requests' }, { label: 'Token 用量', value: 'tokens' }, { label: '消费积分', value: 'cost' }]);
            if (!metric) return;
            const includeQuota = await ctx.choose('是否叠加供应商额度参照', [{ label: '否，仅展示请求统计', value: false }, { label: '是，叠加供应商额度上下文', value: true }]);
            if (includeQuota === null) return;
            const quotaMode = includeQuota && dimensions.includes('user')
              ? await ctx.choose('成员额度展示方式', [{ label: '仅展示供应商级额度参照', value: 'reference' }, { label: '按供应商内成员请求占比估算', value: 'member_estimate' }])
              : 'reference';
            if (quotaMode === null) return;
            runtime.adminStatsDimensionQuery = { dimensions: dimensions.join(','), metric, data_source: source, days, ...(includeQuota ? { include_quota: 'true' } : {}), ...(quotaMode === 'member_estimate' ? { quota_mode: 'member_estimate' } : {}) };
            runtime.adminStatsQuotaQuery = null;
            await ctx.refresh();
          } }, { label: '清除自选维度', toolbar: 'page', run: async ctx => { runtime.adminStatsDimensionQuery = null; await ctx.refresh(); } }, { label: '筛选关联分析', toolbar: 'page', run: async ctx => {
            const options = await api('/api/admin/stats/multi/filters');
            const filters = runtime.adminStatsMultiFilters || {};
            const dimensions = [['user_id', '成员', 'users'], ['team_id', 'Team', 'teams'], ['model_id', '模型', 'models'], ['provider_id', '供应商', 'providers'], ['request_source', '客户端', 'sources'], ['workspace_path', '项目', 'projects']];
            const dimension = await ctx.choose('选择筛选条件', dimensions.map(([key, label]) => ({ label: `${label}${filters[key] ? ' · 已筛选' : ''}`, value: key })));
            if (!dimension) return;
            const [key, label, optionKey] = dimensions.find(([candidate]) => candidate === dimension);
            const rows = array(options[optionKey]);
            const value = await ctx.choose(`${label}筛选`, [{ label: `全部${label}`, value: '' }, ...rows.map(row => ({ label: row.name || row.id, value: row.id }))]);
            if (value === null) return;
            const next = { ...filters };
            if (value) next[key] = value; else delete next[key];
            runtime.adminStatsMultiFilters = next; await ctx.refresh();
          } }, { label: '清除关联筛选', toolbar: 'page', run: async ctx => { runtime.adminStatsMultiFilters = {}; await ctx.refresh(); } }] : []),
          ...(tab === 'models' ? [
            { label: '模型上一页', toolbar: 'page', disabled: modelPage <= 1, run: async ctx => { runtime.adminStatsModelPage = Math.max(1, modelPage - 1); await ctx.refresh(); } },
            { label: '模型下一页', toolbar: 'page', disabled: modelPage * pageSize >= modelTotal, run: async ctx => { runtime.adminStatsModelPage = modelPage + 1; await ctx.refresh(); } },
          ] : []),
          ...(tab === 'providers' ? [
            { label: '供应商上一页', toolbar: 'page', disabled: providerPage <= 1, run: async ctx => { runtime.adminStatsProviderPage = Math.max(1, providerPage - 1); await ctx.refresh(); } },
            { label: '供应商下一页', toolbar: 'page', disabled: providerPage * pageSize >= providerTotal, run: async ctx => { runtime.adminStatsProviderPage = providerPage + 1; await ctx.refresh(); } },
          ] : []),
          ...(tab === 'messages' ? [
            { label: '筛选消息分析', toolbar: 'page', run: async ctx => {
              const current = runtime.adminStatsMessageFilters || {};
              const dimension = await ctx.choose('选择消息筛选条件', [
                { label: `客户端${current.request_source ? ` · ${clientSourceLabel(current.request_source)}` : ''}`, value: 'request_source' },
                { label: `工作区${current.workspace_path ? ` · ${current.workspace_path}` : ''}`, value: 'workspace_path' },
                { label: `消息区块${current.block ? ` · ${current.block}` : ''}`, value: 'block' },
              ]);
              if (!dimension) return;
              const options = dimension === 'request_source'
                ? [['', '全部客户端'], ...['grok', 'codex', 'claude_code', 'opencode', 'qwen_code', 'hermes', 'openclaw', 'deepseek_harness', 'unknown'].map(value => [value, clientSourceLabel(value)])]
                : dimension === 'block'
                  ? [['', '全部区块'], ...['user_info', 'git_status', 'jj_status', 'project_layout', 'environment_context', 'system-reminder'].map(value => [value, value])]
                  : null;
              const value = options
                ? await ctx.choose(dimension === 'block' ? '选择消息区块' : '选择客户端', options.map(([value, label]) => ({ label, value })))
                : await ctx.ask('工作区路径（留空清除筛选）', { defaultValue: current.workspace_path || '' });
              if (value === null) return;
              const next = { ...current };
              if (value) next[dimension] = String(value).trim(); else delete next[dimension];
              runtime.adminStatsMessageFilters = next;
              await ctx.refresh();
            } },
            { label: '清除消息分析筛选', toolbar: 'page', disabled: !Object.keys(runtime.adminStatsMessageFilters || {}).length, run: async ctx => { runtime.adminStatsMessageFilters = {}; await ctx.refresh(); } },
          ] : []),
          ...(tab === 'logs' ? [
            { label: '筛选调用记录', toolbar: 'page', run: async ctx => {
              const current = runtime.adminStatsLogFilters || {};
              const model = await ctx.ask('模型名称或 ID（留空不过滤）', { defaultValue: current.model_q || '' }); if (model === null) return;
              const user = await ctx.ask('用户名或用户 ID（留空不过滤）', { defaultValue: current.user_id || current.user_q || '' }); if (user === null) return;
              const provider = await ctx.ask('供应商名称或 ID（留空不过滤）', { defaultValue: current.provider_q || '' }); if (provider === null) return;
              const requestType = await ctx.choose('请求类型', [{ label: '全部', value: '' }, ...['chat', 'responses', 'fusion', 'playground', 'imagine', 'agent_manage', 'gemini', 'interactions'].map(value => ({ label: value, value }))]); if (requestType === null) return;
              const source = await ctx.choose('客户端', [{ label: '全部', value: '' }, ...['grok', 'codex', 'claude_code', 'opencode', 'qwen_code', 'hermes', 'openclaw', 'deepseek_harness', 'unknown'].map(value => ({ label: clientSourceLabel(value), value }))]); if (source === null) return;
              const userValue = String(user || '').trim();
              const userFilter = /^\d+$/.test(userValue) ? { user_id: userValue } : userValue ? { user_q: userValue } : {};
              const next = { ...(model ? { model_q: String(model).trim() } : {}), ...userFilter, ...(provider ? { provider_q: String(provider).trim() } : {}), ...(requestType ? { request_type: requestType } : {}), ...(source ? { request_source: source } : {}) };
              runtime.adminStatsLogFilters = next; runtime.adminStatsLogPage = 1; await ctx.refresh();
            } },
            { label: '搜索调用记录日期', toolbar: 'page', run: async ctx => {
              const values = await ctx.form('调用记录日期范围', [{ name: 'start_date', label: '开始日期（YYYY-MM-DD）', value: runtime.adminStatsLogFilters?.start_date || '' }, { name: 'end_date', label: '结束日期（YYYY-MM-DD）', value: runtime.adminStatsLogFilters?.end_date || '' }]);
              if (!values) return;
              const next = { ...(runtime.adminStatsLogFilters || {}) };
              if (values.start_date) next.start_date = values.start_date; else delete next.start_date;
              if (values.end_date) next.end_date = values.end_date; else delete next.end_date;
              const validDate = value => !value || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value);
              if (!validDate(next.start_date) || !validDate(next.end_date) || next.start_date && next.end_date && next.start_date > next.end_date) { await ctx.show('日期范围无效', '请使用真实存在的 YYYY-MM-DD 日期，且结束日期不能早于开始日期。'); return; }
              runtime.adminStatsLogFilters = next; runtime.adminStatsLogPage = 1; await ctx.refresh();
            } },
            { label: '清除调用记录筛选', toolbar: 'page', run: async ctx => { runtime.adminStatsLogFilters = {}; runtime.adminStatsLogPage = 1; await ctx.refresh(); } },
            { label: '导出调用记录 CSV', tab: 'logs', toolbar: 'page', run: async ctx => {
              await saveExportFile(ctx, 'admin-usage-logs.csv', '按当前筛选导出最多 50000 条调用记录。', async () => {
                const response = await api('/api/admin/usage-logs/export', { query: { ...(runtime.adminStatsLogFilters || {}), limit: 50000 }, raw: true, maxBytes: 64 * 1024 * 1024 });
                if (Number(response.statusCode || 0) < 200 || Number(response.statusCode || 0) >= 300) { await ctx.show('导出失败', `CSV 导出失败（HTTP ${response.statusCode || '未知'}），未写入文件。`); return null; }
                const contentType = String(response.headers?.['content-type'] || '');
                if (!contentType.toLowerCase().includes('text/csv')) { await ctx.show('导出失败', '服务器未返回 CSV 文件，已取消写入。'); return null; }
                const csv = String(response.text || '');
                if (!csv || csv.trimStart().startsWith('{')) { await ctx.show('导出失败', '服务器返回的 CSV 内容无效，已取消写入。'); return null; }
                return csv;
              });
            } },
            { label: '导出用量聚合 JSON', tab: 'logs', toolbar: 'page', run: async ctx => {
              const groupBy = await ctx.choose('聚合维度', [{ label: '按模型聚合', value: 'model_id' }, { label: '按日期聚合', value: 'day' }], { description: '导出近 1-90 天的字段白名单聚合数据，不含消息与凭证。' });
              if (groupBy === null) return;
              await saveExportFile(ctx, 'usage-export.json', `聚合范围：近 ${Math.min(Math.max(days, 1), 90)} 天 · ${groupBy === 'day' ? '按日期' : '按模型'}。`, async () => {
                const response = await api('/api/admin/export-usage', { query: { days: Math.min(Math.max(days, 1), 90), groupBy }, raw: true });
                if (Number(response.statusCode || 0) < 200 || Number(response.statusCode || 0) >= 300) { await ctx.show('导出失败', `聚合导出失败（HTTP ${response.statusCode || '未知'}），未写入文件。`); return null; }
                const body = String(response.text || '');
                try { JSON.parse(body); } catch (_) { await ctx.show('导出失败', '服务器返回的聚合内容不是有效 JSON，已取消写入。'); return null; }
                return body;
              });
            } },
            { label: '调用记录上一页', toolbar: 'page', disabled: (runtime.adminStatsLogPage || 1) <= 1, run: async ctx => { runtime.adminStatsLogPage = Math.max(1, (runtime.adminStatsLogPage || 1) - 1); await ctx.refresh(); } },
            { label: '调用记录下一页', toolbar: 'page', disabled: logPage * 50 >= logTotal, run: async ctx => { runtime.adminStatsLogPage = logPage + 1; await ctx.refresh(); } },
          ] : []),
          ...(tab === 'models' ? [
            { label: modelSearch ? `清除模型搜索：${modelSearch}` : '搜索模型统计', tab: 'models', toolbar: 'page', run: async ctx => { runtime.adminStatsModelSearch = modelSearch ? '' : String(await ctx.ask('模型名称或 ID', { defaultValue: '' }) || '').trim(); runtime.adminStatsModelPage = 1; await ctx.refresh(); } },
          ] : []),
          ...(tab === 'providers' ? [
            { label: providerSearch ? `清除供应商搜索：${providerSearch}` : '搜索供应商统计', tab: 'providers', toolbar: 'page', run: async ctx => { runtime.adminStatsProviderSearch = providerSearch ? '' : String(await ctx.ask('供应商名称或 ID', { defaultValue: '' }) || '').trim(); runtime.adminStatsProviderPage = 1; await ctx.refresh(); } },
          ] : []),
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
