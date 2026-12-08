'use strict';

const { kpiCard, itemsOf, array, display, formatTime, modelMultiplierLabel, modelMultiplierValue } = require('./shared');
const { progressSpans, uptimeSpans } = require('../graphics');

module.exports = (runtime, adminOnly) => (adminOnly({
  id: 'admin-model-library',
  label: '模型库管理',
  description: '',
  async load(api) {
    const teamId = runtime.adminMLTeamId || '';
    const filters = runtime.adminMLFilters || { q: '', provider: '', series: '', tag: '', test: '', systemEnabled: '', teamEnabled: '', sort: 'name' };
    const page = runtime.adminMLPage || 1;
    const expandedProvider = runtime.adminMLProvider || '';
    const modelPage = runtime.adminMLModelPage || 1;
    const selected = new Set(runtime.adminMLSelectedIds || []);

    const modelQuery = (extra = {}) => ({
      mode: 'models',
      view: 'models',
      ...(teamId ? { teamId } : {}),
      ...(filters.q ? { q: filters.q } : {}),
      ...(filters.provider ? { provider: filters.provider } : {}),
      ...(filters.series ? { series: filters.series } : {}),
      ...(filters.tag ? { tag: filters.tag } : {}),
      ...(filters.test ? { test: filters.test } : {}),
      ...(filters.systemEnabled ? { systemEnabled: filters.systemEnabled } : {}),
      ...(teamId && filters.teamEnabled ? { teamEnabled: filters.teamEnabled } : {}),
      ...(filters.sort ? { sort: filters.sort } : {}),
      ...extra,
    });

    const collectFilteredModelIds = async () => {
      const ids = [];
      for (let collectPage = 1; ; collectPage++) {
        const data = await api('/api/admin/model-library', { query: modelQuery({ page: collectPage, limit: 200 }) });
        const pageItems = array(data.items || data.models);
        ids.push(...pageItems.map(model => String(model.model_id ?? model.id ?? '')));
        const total = Number(data.total ?? ids.length);
        if (!pageItems.length || ids.length >= total || pageItems.length < 200) break;
      }
      return [...new Set(ids.filter(Boolean))];
    };

    const setModelsEnabled = async (ctx, ids, enabled) => {
      if (!ids.length) { await ctx.show('批量操作没有目标', '当前选择或筛选结果为空。'); return; }
      const label = teamId ? 'TEAM 授权' : '系统启用';
      if (!await ctx.confirm(`${enabled ? '开启' : '关闭'} ${ids.length} 个模型`, `将${enabled ? '开启' : '关闭'} ${ids.length} 个模型的${label}${!teamId && !enabled ? '；关闭后可能清除没有其他 TEAM 授权的 Key 当前模型绑定' : ''}。`)) return;
      const result = teamId
        ? await api(`/api/admin/teams/${encodeURIComponent(teamId)}/models/batch`, { method: 'POST', body: { modelIds: ids, enabled } })
        : await api('/api/admin/models/batch-update', { method: 'POST', body: { ids, enabled } });
      runtime.adminMLSelectedIds = [];
      ctx.notify(`已${enabled ? '开启' : '关闭'} ${result.updated ?? ids.length} 个模型的${label}${result.cleared_keys ? `，清理 ${result.cleared_keys} 个 Key 绑定` : ''}。`);
      await ctx.refresh();
    };

    const query = {
      mode: 'providers',
      view: 'providers',
      page,
      limit: 20,
      ...(teamId ? { teamId } : {}),
      ...(filters.q ? { q: filters.q } : {}),
      ...(filters.provider ? { provider: filters.provider } : {}),
      ...(filters.series ? { series: filters.series } : {}),
      ...(filters.tag ? { tag: filters.tag } : {}),
      ...(filters.test ? { test: filters.test } : {}),
      ...(filters.systemEnabled ? { systemEnabled: filters.systemEnabled } : {}),
      ...(teamId && filters.teamEnabled ? { teamEnabled: filters.teamEnabled } : {}),
      ...(filters.sort && filters.sort !== 'name' ? { sort: filters.sort } : {}),
    };

    const [teamsRes, dirRes, quotaRes, modelsRes] = await Promise.allSettled([
      api('/api/admin/teams'),
      api('/api/admin/model-library', { query }),
      api('/api/admin/stats/provider-quota'),
      expandedProvider
        ? api('/api/admin/model-library', {
            query: {
              mode: 'models',
              view: 'models',
              provider: expandedProvider,
              page: modelPage,
              limit: 24,
              ...(teamId ? { teamId } : {}),
              ...(filters.q ? { q: filters.q } : {}),
              ...(filters.series ? { series: filters.series } : {}),
              ...(filters.test ? { test: filters.test } : {}),
              ...(filters.systemEnabled ? { systemEnabled: filters.systemEnabled } : {}),
              ...(teamId && filters.teamEnabled ? { teamEnabled: filters.teamEnabled } : {}),
              ...(filters.sort ? { sort: filters.sort } : {}),
            },
          })
        : Promise.resolve(null),
    ]);

    const teams = teamsRes.status === 'fulfilled' ? itemsOf(teamsRes.value) : [];
    const dirPayload = dirRes.status === 'fulfilled' ? dirRes.value : {};
    const providers = array(dirPayload?.items || dirPayload?.providers);
    const totalProviders = Number(dirPayload?.total ?? providers.length);
    const stats = dirPayload?.stats || {};
    const totalModels = stats.model_count ?? stats.total_models ?? stats.models ?? '—';
    const providerOptions = array(dirPayload?.provider_options || dirPayload?.providers || providers);
    const seriesOptions = array(dirPayload?.series).map(item => (typeof item === 'string' ? item : item?.name ?? item?.series)).filter(Boolean);
    const tagMap = new Map();
    providerOptions.forEach(p => array(p.tags).forEach(t => tagMap.set(String(t.id), t.name)));

    const currentTeam = teams.find(t => String(t.id ?? t.team_id) === String(teamId));
    const visibleTeams = teams.filter(t => !t.is_personal).slice(0, 5);
    if (currentTeam && !visibleTeams.includes(currentTeam)) visibleTeams.push(currentTeam);

    const teamChips = [
      {
        label: `${!teamId ? '● ' : '○ '}全部模型`,
        active: !teamId,
        run: async ctx => {
          runtime.adminMLTeamId = '';
          runtime.adminMLProvider = '';
          runtime.adminMLPage = 1;
          runtime.adminMLModelPage = 1;
          await ctx.refresh();
        },
      },
      ...visibleTeams.map(t => {
        const id = String(t.id ?? t.team_id);
        const on = id === String(teamId);
        return {
          label: `${on ? '● ' : '○ '}${t.name ?? t.team_name}`,
          active: on,
          run: async ctx => {
            runtime.adminMLTeamId = id;
            runtime.adminMLProvider = '';
            runtime.adminMLPage = 1;
            runtime.adminMLModelPage = 1;
            await ctx.refresh();
          },
        };
      }),
      ...(teams.length > visibleTeams.length ? [{
        label: `更多 TEAM (${teams.length})`,
        run: async ctx => {
          const choice = await ctx.choose('选择 TEAM', [
            { label: '全部模型（系统全局）', value: '' },
            ...teams.map(t => ({
              label: `${t.name ?? t.team_name}${t.is_personal ? ' [个人]' : ''} · ${t.member_count ?? 0} 成员`,
              value: String(t.id ?? t.team_id),
            })),
          ]);
          if (choice === null) return;
          runtime.adminMLTeamId = choice;
          runtime.adminMLProvider = '';
          runtime.adminMLPage = 1;
          runtime.adminMLModelPage = 1;
          await ctx.refresh();
        },
      }] : []),
    ];

    const quotaAccounts = quotaRes.status === 'fulfilled'
      ? array(quotaRes.value?.accounts || quotaRes.value?.providers)
      : [];
    const quotaCards = quotaAccounts.slice(0, 6).map(acc => {
      const pct = acc.used_percent != null ? Number(acc.used_percent) : (Number(acc.total) > 0 && acc.used != null ? (Number(acc.used) / Number(acc.total)) * 100 : null);
      const isErr = ['failed', 'error'].includes(acc.status);
      const stateFg = isErr ? 'danger' : acc.status === 'stale' || acc.status === 'partial' ? 'amber' : 'sage';
      return {
        label: acc.provider_name || acc.label || acc.name || '供应商',
        borderFg: isErr ? 'danger' : 'line',
        titleSpans: [
          { text: isErr ? '✗ ' : '● ', fg: stateFg, bold: true },
          { text: acc.provider_name || acc.name || '供应商', fg: 'fg', bold: true },
          ...(acc.label ? [{ text: ` · ${acc.label}`, fg: 'dim' }] : []),
        ],
        lines: [
          ...(pct != null
            ? [{ spans: [{ text: '额度 ', fg: 'fg' }, ...progressSpans(pct, 10)] }]
            : [{ spans: [{ text: `剩余：${acc.remaining ?? '—'} / ${acc.total ?? '—'}${acc.unit ? ` ${acc.unit}` : ''}`, fg: 'fg' }] }]),
          ...(acc.last_valid_at ? [{ spans: [{ text: `观测：${formatTime(acc.last_valid_at)}`, fg: 'mute' }] }] : []),
        ],
        run: async ctx => {
          await ctx.show(`供应商额度 · ${acc.provider_name || acc.name || '供应商'}`, [
            `账户：${acc.label || acc.account_id || '—'}`,
            `状态：${acc.status || '正常'}`,
            `已用 / 总额：${acc.used ?? '—'} / ${acc.total ?? '—'}${acc.unit ? ` ${acc.unit}` : ''}`,
            `剩余：${acc.remaining ?? '—'}`,
            acc.last_valid_at && `最后有效观测：${formatTime(acc.last_valid_at)}`,
          ].filter(Boolean).join('\n'));
        },
      };
    });

    const fmtPrice = value => {
      if (value === undefined || value === null || value === '') return '—';
      const num = Number(value);
      return Number.isFinite(num) ? String(parseFloat(num.toFixed(6))) : String(value);
    };

    const providerIdOf = p => String(p.provider_id ?? p.id ?? p.provider ?? '');
    const providerCards = providers.map(p => {
      const pid = providerIdOf(p);
      const name = p.provider_name || p.name || pid;
      const isExpanded = String(expandedProvider) === pid;
      const count = p.model_count ?? p.total_models ?? p.visible_model_count ?? 0;
      const enabledCount = p.enabled_count ?? p.system_enabled_count;
      const tested = Number(p.test_summary?.tested || 0);
      const success = Number(p.test_summary?.success || 0);
      const testFg = tested === 0 ? 'mute' : success === tested ? 'sage' : success > 0 ? 'amber' : 'danger';
      const tagNames = array(p.tags).map(t => `[${t.name}]`).join(' ');
      return {
        label: name,
        active: isExpanded,
        borderFg: p.enabled === false ? 'danger' : isExpanded ? 'rose' : 'line',
        titleSpans: [
          { text: isExpanded ? '▾ ' : '▸ ', fg: isExpanded ? 'rose' : 'dim', bold: true },
          { text: name, fg: isExpanded ? 'rose' : 'fg', bold: true },
          { text: `  ${enabledCount != null ? `${enabledCount}/${count}` : count}`, fg: 'dim' },
        ],
        lines: [
          { spans: [
            { text: p.enabled === false ? '系统已停用' : '系统已启用', fg: p.enabled === false ? 'danger' : 'sage' },
            ...(p.format ? [{ text: ` · ${p.format}`, fg: 'dim' }] : []),
          ] },
          { spans: [
            { text: tested ? `✓ ${success}/${tested} 通过` : '○ 未测试', fg: testFg },
            ...(p.test_summary?.avg_latency_ms ? [{ text: ` · ${Math.round(Number(p.test_summary.avg_latency_ms))}ms`, fg: 'mute' }] : []),
          ] },
          ...(tagNames ? [{ spans: [{ text: tagNames, fg: 'rose' }] }] : []),
        ],
        run: async ctx => {
          const action = await ctx.choose(`供应商 · ${name}`, [
            { label: isExpanded ? '收起模型目录' : '展开模型目录', value: 'expand' },
            { label: p.enabled === false ? '启用供应商' : '停用供应商', value: 'toggle' },
            { label: '同步上游模型', value: 'sync' },
            { label: '测试连通性', value: 'ping' },
            { label: '查询额度', value: 'quota' },
            { label: '前往供应商编辑', value: 'edit' },
            { label: '模型归因（网页）', value: 'trace-provider' },
            { label: '前往 TEAM 管理', value: 'teams' },
          ], { description: `${pid}${p.base_url ? ` · ${p.base_url}` : ''}` });
          if (!action) return;
          if (action === 'expand') {
            runtime.adminMLProvider = isExpanded ? '' : pid;
            runtime.adminMLModelPage = 1;
            await ctx.refresh();
          } else if (action === 'toggle') {
            const enabled = p.enabled === false;
            if (!await ctx.confirm(enabled ? '启用供应商' : '停用供应商', `${name}\n停用后该供应商下模型可能不可用。`)) return;
            await api(`/api/admin/providers/${encodeURIComponent(pid)}/toggle-enabled`, { method: 'POST', body: { enabled } });
            ctx.notify(`供应商已${enabled ? '启用' : '停用'}。`);
            await ctx.refresh();
          } else if (action === 'sync') {
            const fetched = await api(`/api/admin/providers/${encodeURIComponent(pid)}/fetch-models`);
            const models = array(fetched.models);
            if (!models.length) { await ctx.show('上游没有模型', '该供应商上游未返回任何模型。'); return; }
            const existingById = fetched.existingById || {};
            const upstreamIds = new Set(models.map(model => model.id));
            const enabledIds = models.filter(model => !existingById[model.id] || existingById[model.id].enabled).map(model => model.id);
            for (const model of array(fetched.existingModels)) if (model.enabled && !upstreamIds.has(model.id)) enabledIds.push(model.id);
            if (!await ctx.confirm('同步上游模型', `上游 ${models.length} 个模型，将启用 ${enabledIds.length} 个；已下架但本地仍启用的模型会保留。`)) return;
            const result = await api(`/api/admin/providers/${encodeURIComponent(pid)}/sync-models`, { method: 'POST', body: { enabledModelIds: enabledIds } });
            await ctx.show('模型同步完成', `新增 ${result.added || 0} 个 · 启用 ${result.enabled || 0} 个 · 停用 ${result.disabled || 0} 个。`);
            await ctx.refresh();
          } else if (action === 'ping') {
            ctx.notify('正在检测连通性…');
            const result = await api(`/api/admin/providers/${encodeURIComponent(pid)}/ping`);
            await ctx.show('连通性检测', result && result.ok
              ? `成功 · 响应时间 ${result.latency_ms != null ? `${result.latency_ms} 毫秒` : '未知'}${result.note ? `\n${result.note}` : ''}`
              : `失败：${result && result.error ? result.error : '未知错误'}`);
          } else if (action === 'quota') {
            ctx.notify('正在查询额度…');
            const result = await api(`/api/admin/providers/${encodeURIComponent(pid)}/check-quota`);
            const quota = result.aggregated || result.quota || {};
            const lines = [
              result.keyCount != null && `Key 数：${result.keyCount}`,
              quota.kind === 'balance' ? `余额：${quota.remaining ?? '—'}${quota.currency ? ` ${quota.currency}` : ''}` : quota.used_percent != null ? `已用：${quota.used_percent}%` : '',
              quota.total != null && `总额：${quota.total}`,
              quota.used != null && `已用：${quota.used}`,
              quota.remaining != null && `剩余：${quota.remaining}`,
              quota.resets_at && `重置时间：${formatTime(quota.resets_at)}`,
              ...array(result.keys).slice(0, 5).map((key, index) => `Key ${key.index ?? index + 1}：${key.ok === false ? `失败 · ${key.error || '未知错误'}` : key.quota?.used_percent != null ? `已用 ${key.quota.used_percent}%` : '查询成功'}`),
            ].filter(Boolean);
            await ctx.show('供应商额度', lines.join('\n') || '未返回额度数据。');
          } else if (action === 'edit') {
            await ctx.navigate('providers');
          } else if (action === 'trace-provider') {
            const url = `${runtime.client.baseUrl}/admin#adminModelLibrary`;
            const opened = require('../../lib/context').openBrowser(url);
            await ctx.show('供应商模型归因（网页）', opened
              ? `已在浏览器打开管理端模型库，请在 ${name} 的“模型归因”面板中选择目标模型。`
              : `供应商模型归因需要在网页端操作，请打开：\n${url}\n在 ${name} 的“模型归因”面板中选择目标模型。`);
          } else if (action === 'teams') {
            await ctx.navigate('admin-teams');
          }
        },
      };
    });

    const modelsPayload = modelsRes.status === 'fulfilled' ? modelsRes.value : null;
    const expandedModels = array(modelsPayload?.items || modelsPayload?.models);
    const expandedTotal = Number(modelsPayload?.total ?? expandedModels.length);
    const expandedPages = Math.max(1, Math.ceil(expandedTotal / 24));

    const uptimeIds = expandedModels.map(model => String(model.model_id ?? model.id ?? '')).filter(Boolean).slice(0, 200);
    let uptimeMap = {};
    if (uptimeIds.length) {
      const uptimeCache = runtime.adminMLUptimeCache;
      if (uptimeCache && Date.now() - uptimeCache.fetchedAt < 60000 && uptimeIds.every(id => uptimeCache.items[id] !== undefined)) {
        uptimeMap = uptimeCache.items;
      } else {
        const uptimeData = await api('/api/admin/models/uptime', { query: { ids: uptimeIds.join(','), days: 1 } }).catch(() => null);
        uptimeMap = uptimeData?.items || {};
        runtime.adminMLUptimeCache = { fetchedAt: Date.now(), items: uptimeMap };
      }
    }

    const modelCards = expandedModels.map(m => {
      const mid = String(m.model_id ?? m.id ?? '');
      const name = m.alias || m.name || mid;
      const sysOn = m.enabled !== false;
      const teamOn = m.team_enabled === true;
      const testSpan = m.test_ok === true
        ? { text: `✓ ${m.test_latency_ms || 0}ms${m.test_tokens_per_second != null ? ` · ${Number(m.test_tokens_per_second).toFixed(1)} t/s` : ''}`, fg: 'sage', bold: true }
        : m.test_ok === false
          ? { text: '✗ 测试失败', fg: 'danger', bold: true }
          : { text: '○ 未测试', fg: 'mute' };
      return {
        label: name,
        borderFg: !sysOn ? 'danger' : 'line',
        titleSpans: [
          ...(selected.has(mid) ? [{ text: '✓ ', fg: 'sage', bold: true }] : []),
          { text: name, fg: sysOn ? 'fg' : 'dim', bold: true },
          { text: sysOn ? '  [系统开]' : '  [系统关]', fg: sysOn ? 'sage' : 'danger' },
          ...(teamId ? [{ text: teamOn ? ' [TEAM开]' : ' [TEAM关]', fg: teamOn ? 'rose' : 'mute' }] : []),
        ],
        lines: [
          { spans: [testSpan, ...(m.series ? [{ text: `  [${m.series}]`, fg: 'dim' }] : []), { text: `  ${modelMultiplierValue(m.model_multiplier)}`, fg: 'amber' }] },
          { spans: [{ text: '24h ', fg: 'dim' }, ...uptimeSpans(uptimeMap[mid], 18)] },
          { spans: [{ text: `输入价：${fmtPrice(m.input_price_per_1k_tokens)} · 输出：${fmtPrice(m.output_price_per_1k_tokens)} /1K`, fg: 'fg' }] },
        ],
        run: async ctx => {
          const choices = [
            { label: selected.has(mid) ? '取消批量选择' : '加入批量选择', value: 'select' },
            { label: sysOn ? '停用系统模型' : '启用系统模型', value: 'toggle-sys' },
            ...(teamId ? [{ label: teamOn ? '取消此 TEAM 授权' : '授权给此 TEAM', value: 'toggle-team' }] : []),
            { label: '测试模型', value: 'test' },
            { label: '查看 24h 调用状态', value: 'uptime' },
            { label: '模型归因（网页）', value: 'trace' },
            { label: '查看详情', value: 'detail' },
            { label: '前往模型管理编辑', value: 'models' },
          ];
          const action = await ctx.choose(`模型 · ${name}`, choices);
          if (!action) return;
          if (action === 'select') {
            if (selected.has(mid)) selected.delete(mid); else selected.add(mid);
            runtime.adminMLSelectedIds = [...selected];
            await ctx.refresh();
          } else if (action === 'toggle-sys') {
            await api(`/api/admin/models/${encodeURIComponent(mid)}`, { method: 'PUT', body: { enabled: !sysOn } });
            ctx.notify(`系统模型已${sysOn ? '停用' : '启用'}。`);
            await ctx.refresh();
          } else if (action === 'toggle-team' && teamId) {
            await api(`/api/admin/teams/${encodeURIComponent(teamId)}/models/${encodeURIComponent(mid)}`, { method: 'PUT', body: { enabled: !teamOn } });
            ctx.notify(`TEAM 授权已${teamOn ? '取消' : '开启'}。`);
            await ctx.refresh();
          } else if (action === 'test') {
            const res = await api(`/api/admin/models/${encodeURIComponent(mid)}/test`, { method: 'POST', body: {} });
            await ctx.show('模型测试结果', res.ok ? `测试通过 · ${Math.round(Number(res.latency_ms || 0))} ms` : `测试失败：${res.error || '未知错误'}`);
            await ctx.refresh();
          } else if (action === 'detail') {
            const summary = uptimeMap[mid];
            await ctx.show(`模型详情 · ${name}`, [
              `模型 ID：${mid}`,
              `上游 ID：${m.upstream_model_id || m.name || mid}`,
              `供应商：${m.provider_name || m.provider || '—'}`,
              `系列：${m.series || '—'}`,
              `系统状态：${sysOn ? '已启用' : '已停用'}`,
              ...(teamId ? [`TEAM 授权：${teamOn ? '已授权' : '未授权'}`] : []),
              `计费倍率：${modelMultiplierLabel(m.model_multiplier)}`,
              `输入价：${fmtPrice(m.input_price_per_1k_tokens)} · 输出价：${fmtPrice(m.output_price_per_1k_tokens)} /1K`,
              `24h 在线率：${summary?.uptime_pct == null ? '暂无数据' : `${Number(summary.uptime_pct).toFixed(2)}%`}${summary?.label ? ` (${summary.label})` : ''} · 成功 ${summary?.total_success ?? 0} / 失败 ${summary?.total_fail ?? 0}`,
            ].join('\n'));
          } else if (action === 'uptime') {
            const detail = await api(`/api/admin/models/${encodeURIComponent(mid)}/uptime`, { query: { days: 1 } });
            const bar = uptimeSpans(detail, 48).map(span => span.text).join('');
            await ctx.show(`24h 调用状态 · ${name}`, [
              `模型：${name}`,
              `近 24 小时可用率：${detail.uptime_pct == null ? '暂无数据' : `${Number(detail.uptime_pct).toFixed(2)}%`} (${detail.label || 'No data'})`,
              `时间线：${bar}`,
              `成功请求：${detail.total_success ?? 0} · 失败请求：${detail.total_fail ?? 0}`,
              detail.granularity ? `聚合粒度：${detail.granularity}` : '',
            ].filter(Boolean).join('\n'));
            return;
          } else if (action === 'trace') {
            const url = `${runtime.client.baseUrl}/admin#adminModelLibrary`;
            const opened = require('../../lib/context').openBrowser(url);
            await ctx.show('模型归因（网页）', opened
              ? `已在浏览器打开管理端模型库，请在 ${name} 的“模型归因”面板中发起指纹检测。`
              : `模型归因需要在网页端操作，请打开：\n${url}\n在 ${name} 的“模型归因”面板中发起检测。`);
          } else if (action === 'models') {
            await ctx.navigate('admin-models');
          }
        },
      };
    });

    const hasAdvanced = Boolean(
      runtime.adminMLMoreFilters
      || filters.series
      || filters.tag
      || filters.test
      || filters.systemEnabled
      || (teamId && filters.teamEnabled)
      || (filters.sort && filters.sort !== 'name')
    );

    const filterActions = [
      {
        label: filters.provider ? `供应商：${providerOptions.find(p => providerIdOf(p) === filters.provider)?.provider_name || filters.provider}` : '全部供应商 ⌄',
        active: Boolean(filters.provider),
        run: async ctx => {
          const choice = await ctx.choose('筛选供应商', [
            { label: '全部供应商', value: '' },
            ...providerOptions.map(p => ({ label: p.provider_name ?? p.name ?? providerIdOf(p), value: providerIdOf(p) })),
          ]);
          if (choice !== null) {
            runtime.adminMLFilters = { ...filters, provider: choice };
            runtime.adminMLPage = 1;
            await ctx.refresh();
          }
        },
      },
      {
        label: filters.q ? `🔍 ${filters.q}` : '🔍 搜索模型、别名或供应商...',
        active: Boolean(filters.q),
        run: async ctx => {
          const q = await ctx.ask('搜索模型、别名或供应商', { defaultValue: filters.q || '' });
          if (q !== null) {
            runtime.adminMLFilters = { ...filters, q: String(q).trim() };
            runtime.adminMLPage = 1;
            await ctx.refresh();
          }
        },
      },
      {
        label: hasAdvanced ? '⚙ 收起筛选' : '⚙ 更多筛选',
        active: Boolean(runtime.adminMLMoreFilters),
        run: async ctx => {
          runtime.adminMLMoreFilters = !runtime.adminMLMoreFilters;
          await ctx.refresh();
        },
      },
      ...(hasAdvanced ? [
        {
          label: `系列：${filters.series || '全部'}`,
          active: Boolean(filters.series),
          run: async ctx => {
            const v = await ctx.choose('模型系列', [{ label: '全部系列', value: '' }, ...seriesOptions.map(s => ({ label: s, value: s }))]);
            if (v !== null) { runtime.adminMLFilters = { ...filters, series: v }; runtime.adminMLPage = 1; await ctx.refresh(); }
          },
        },
        {
          label: `标签：${tagMap.get(filters.tag) || '全部'}`,
          active: Boolean(filters.tag),
          run: async ctx => {
            const v = await ctx.choose('供应商标签', [{ label: '全部标签', value: '' }, ...[...tagMap].map(([id, name]) => ({ label: name, value: id }))]);
            if (v !== null) { runtime.adminMLFilters = { ...filters, tag: v }; runtime.adminMLPage = 1; await ctx.refresh(); }
          },
        },
        {
          label: `测试：${({ pass: '通过', fail: '失败', untested: '未测试' })[filters.test] || '全部'}`,
          active: Boolean(filters.test),
          run: async ctx => {
            const v = await ctx.choose('测试结果', [{ label: '全部结果', value: '' }, { label: '测试成功', value: 'pass' }, { label: '测试失败', value: 'fail' }, { label: '未测试', value: 'untested' }]);
            if (v !== null) { runtime.adminMLFilters = { ...filters, test: v }; runtime.adminMLPage = 1; await ctx.refresh(); }
          },
        },
        {
          label: `系统：${({ true: '已启用', false: '已停用' })[filters.systemEnabled] || '全部'}`,
          active: Boolean(filters.systemEnabled),
          run: async ctx => {
            const v = await ctx.choose('系统状态', [{ label: '全部', value: '' }, { label: '系统已启用', value: 'true' }, { label: '系统已停用', value: 'false' }]);
            if (v !== null) { runtime.adminMLFilters = { ...filters, systemEnabled: v }; runtime.adminMLPage = 1; await ctx.refresh(); }
          },
        },
        ...(teamId ? [{
          label: `TEAM：${({ true: '已授权', false: '未授权' })[filters.teamEnabled] || '全部'}`,
          active: Boolean(filters.teamEnabled),
          run: async ctx => {
            const v = await ctx.choose('TEAM 授权', [{ label: '全部', value: '' }, { label: '已授权', value: 'true' }, { label: '未授权', value: 'false' }]);
            if (v !== null) { runtime.adminMLFilters = { ...filters, teamEnabled: v }; runtime.adminMLPage = 1; await ctx.refresh(); }
          },
        }] : []),
        {
          label: `排序：${({ name: '名称', newest: '最新', price_asc: '价格↑', price_desc: '价格↓', name_desc: '名称↓', test_latency: '延迟', test_speed: '速度' })[filters.sort] || '名称'}`,
          active: Boolean(filters.sort && filters.sort !== 'name'),
          run: async ctx => {
            const v = await ctx.choose('排序', [
              { label: '名称排序', value: 'name' }, { label: '最新添加', value: 'newest' },
              { label: '价格从低到高', value: 'price_asc' }, { label: '价格从高到低', value: 'price_desc' },
              { label: '名称倒序', value: 'name_desc' }, { label: '测试延迟', value: 'test_latency' }, { label: '测试速度', value: 'test_speed' },
            ]);
            if (v !== null) { runtime.adminMLFilters = { ...filters, sort: v }; runtime.adminMLPage = 1; await ctx.refresh(); }
          },
        },
        {
          label: '清空筛选',
          run: async ctx => {
            runtime.adminMLFilters = { q: '', provider: '', series: '', tag: '', test: '', systemEnabled: '', teamEnabled: '', sort: 'name' };
            runtime.adminMLPage = 1;
            await ctx.refresh();
          },
        },
      ] : []),
    ];

    const scopeRow = currentTeam
      ? `${currentTeam.name ?? currentTeam.team_name} · ${currentTeam.member_count ?? 0} 成员 · 开关控制 TEAM 授权`
      : '全部模型 · 开关控制系统启用状态，影响所有 TEAM';

    const sections = [
      {
        title: '范围',
        rows: [{ label: scopeRow, spans: [{ text: currentTeam ? `${currentTeam.name ?? currentTeam.team_name}` : '全部模型', fg: 'rose', bold: true }, { text: currentTeam ? ` · ${currentTeam.member_count ?? 0} 成员 · 开关控制 TEAM 授权` : ' · 开关控制系统启用状态，影响所有 TEAM', fg: 'dim' }] }],
        actionLayout: 'chips',
        actionsAfterRows: true,
        actions: teamChips,
      },
      ...(quotaCards.length ? [{
        title: '供应商额度',
        cardColumns: 3,
        fixedCardColumns: true,
        cards: quotaCards,
        actionLayout: 'chips',
        actions: [{ label: '↻ 刷新额度', run: async ctx => {
          const list = array(await api('/api/admin/providers'));
          const targets = list.filter(provider => provider.quota_enabled === true);
          if (!targets.length) { await ctx.show('没有启用额度查询的供应商', '请先在供应商管理中为供应商开启额度查询。'); return; }
          if (!await ctx.confirm('刷新供应商额度', `将逐个查询 ${targets.length} 个已启用额度查询的供应商，可能需要一些时间。`)) return;
          const failures = [];
          for (const provider of targets) {
            try { await api(`/api/admin/providers/${encodeURIComponent(provider.id)}/check-quota`); }
            catch (error) { failures.push(`${provider.name || provider.id}：${error.message || '查询失败'}`); }
          }
          ctx.notify(`额度刷新完成：成功 ${targets.length - failures.length}，失败 ${failures.length}。`);
          if (failures.length) await ctx.show('部分供应商额度刷新失败', failures.join('\n'));
          await ctx.refresh();
        } }],
      }] : []),
      {
        title: '搜索与筛选',
        description: `${totalProviders} 个供应商 · ${totalModels} 个模型`,
        actionLayout: 'chips',
        actions: filterActions,
      },
      {
        title: '供应商目录',
        cardColumns: 2,
        cards: providerCards.length ? providerCards : undefined,
        rows: providerCards.length ? [] : [{ label: dirRes.status === 'rejected' ? dirRes.reason.message : '没有符合条件的供应商。' }],
        actionLayout: 'chips',
        actions: totalProviders > 20 ? [
          { label: '上一页', disabled: page <= 1, run: async ctx => { runtime.adminMLPage = Math.max(1, page - 1); await ctx.refresh(); } },
          { label: '下一页', disabled: page * 20 >= totalProviders, run: async ctx => { runtime.adminMLPage = page + 1; await ctx.refresh(); } },
        ] : [],
      },
      ...(expandedProvider ? [{
        title: `${providerOptions.find(p => providerIdOf(p) === String(expandedProvider))?.provider_name || expandedProvider} · 模型目录`,
        description: `第 ${modelPage}/${expandedPages} 页 · 共 ${expandedTotal} 个模型`,
        cardColumns: 2,
        cards: modelCards.length ? modelCards : undefined,
        rows: modelCards.length ? [] : [{ label: '该供应商下暂无符合条件的模型。' }],
        actionLayout: 'chips',
        actions: [
          { label: '上一页', disabled: modelPage <= 1, run: async ctx => { runtime.adminMLModelPage = Math.max(1, modelPage - 1); await ctx.refresh(); } },
          { label: '下一页', disabled: modelPage >= expandedPages, run: async ctx => { runtime.adminMLModelPage = modelPage + 1; await ctx.refresh(); } },
          { label: '收起', run: async ctx => { runtime.adminMLProvider = ''; await ctx.refresh(); } },
        ],
      }] : []),
    ];

    return {
      pageToolbar: true,
      pageToolbarLayout: 'chips',
      pageToolbarLabel: '快捷管理',
      sections,
      actions: [
        { label: '供应商管理', toolbar: 'page', run: ctx => ctx.navigate('providers') },
        { label: '模型管理', toolbar: 'page', run: ctx => ctx.navigate('admin-models') },
        { label: `批量操作${selected.size ? `（已选 ${selected.size}）` : ''}`, toolbar: 'page', run: async ctx => {
          const operation = await ctx.choose('模型批量操作', [
            { label: '选择已加载模型', value: 'select-loaded' },
            { label: '清空选择', value: 'clear' },
            { label: teamId ? '授权选中模型给当前 TEAM' : '启用选中模型', value: 'enable' },
            { label: teamId ? '取消选中模型的 TEAM 授权' : '关闭选中模型', value: 'disable' },
            { label: '测试选中模型', value: 'test' },
            { label: '启用当前筛选匹配的全部模型', value: 'enable-filtered' },
            { label: '关闭当前筛选匹配的全部模型', value: 'disable-filtered' },
          ], { description: selected.size ? `已选择 ${selected.size} 个模型（跨分页保留）` : '尚未选择模型' });
          if (!operation) return;
          if (operation === 'select-loaded') {
            const ids = expandedModels.map(model => String(model.model_id ?? model.id ?? '')).filter(Boolean);
            if (!ids.length) { await ctx.show('没有可选择的模型', '请先展开供应商模型目录。'); return; }
            for (const id of ids) selected.add(id);
            runtime.adminMLSelectedIds = [...selected];
            ctx.notify(`已选择 ${ids.length} 个已加载模型。`);
            await ctx.refresh();
            return;
          }
          if (operation === 'clear') { runtime.adminMLSelectedIds = []; ctx.notify('已清空选择。'); await ctx.refresh(); return; }
          if (operation === 'enable' || operation === 'disable') { await setModelsEnabled(ctx, [...selected], operation === 'enable'); return; }
          if (operation === 'test') {
            const ids = [...selected];
            if (!ids.length) { await ctx.show('没有选中的模型', '请先选择要测试的模型。'); return; }
            if (!await ctx.confirm('测试选中模型', `将对 ${ids.length} 个模型发起真实测试请求。继续？`)) return;
            ctx.notify(`正在测试 ${ids.length} 个模型…`);
            const result = await api('/api/admin/models/test-batch', { method: 'POST', body: { modelIds: ids } });
            const results = array(result.results);
            const passed = results.filter(item => item.ok).length;
            const failures = results.filter(item => !item.ok).slice(0, 5);
            await ctx.show('批量测试结果', `共 ${results.length} 个 · 通过 ${passed} 个 · 失败 ${results.length - passed} 个${failures.length ? `\n${failures.map(item => `失败：${item.modelId || item.id || '未知'} · ${String(item.error || '未知错误').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}` : ''}`);
            await ctx.refresh();
            return;
          }
          if (operation === 'enable-filtered' || operation === 'disable-filtered') {
            const ids = await collectFilteredModelIds();
            await setModelsEnabled(ctx, ids, operation === 'enable-filtered');
          }
        } },
        { label: 'TEAM 管理', toolbar: 'page', run: ctx => ctx.navigate('admin-teams') },
        { label: '创建 TEAM', toolbar: 'page', run: async ctx => {
          const values = await ctx.form('创建团队', [{ name: 'name', label: 'TEAM 名称' }, { name: 'description', label: '描述（可选）' }]);
          if (!values || !String(values.name || '').trim()) return;
          await api('/api/admin/teams', { method: 'POST', body: { name: values.name.trim(), description: String(values.description || '').trim() } });
          ctx.notify('TEAM 已创建。');
          await ctx.refresh();
        } },
        { label: '刷新', run: ctx => ctx.refresh() },
      ],
    };
  },
}));
