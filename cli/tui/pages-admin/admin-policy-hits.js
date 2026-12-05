'use strict';
const { formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policy-hits', label: '命中记录', description: '搜索成员或策略、按客户端/决策/时间范围查看最近命中记录。最多显示最近 100 条。',
      async load(api) {
        const filters = runtime.policyHitFilters || { range: '24h' };
        runtime.policyHitFilters = filters;
        const rangeHours = { '24h': 24, '7d': 168, '30d': 720 }[filters.range];
        const query = { limit: 100, ...(filters.q ? { q: filters.q } : {}), ...(filters.request_source ? { request_source: filters.request_source } : {}), ...(filters.decision ? { decision: filters.decision } : {}), ...(rangeHours ? { from: new Date(Date.now() - rangeHours * 3600000).toISOString() } : {}) };
        const [data, clientData] = await Promise.all([
          api('/api/admin/policy-hits', { query }),
          api('/api/admin/policy-clients', { query: { range: '7d' } }).catch(() => ({ items: [] })),
        ]);
        const items = array(data.items);
        const clients = array(clientData.items);
        const rows = items.map(item => ({ label: display(`#${item.id}`, item.policy_name || (item.reason === 'member_suspended' ? '成员暂停' : `策略 ${item.policy_id}`), item.username || `用户 ${item.user_id || '未知'}`, item.request_source || '未知客户端', item.requested_model || '未知模型'), detail: display(`时间：${formatTime(item.created_at)}`, `IP：${item.ip || '未知'}`, `动作：${item.action || '未知'} · 结果：${item.decision === 'block' ? '拦截' : '放行'}`, item.reason && `原因：${item.reason}`), run: async ctx => {
          const choice = await ctx.choose(`策略命中 · #${item.id}`, [{ label: '查看详情', value: 'detail' }]);
          if (choice === 'detail') {
            let hit = item;
            try { hit = await api(`/api/admin/policy-hits/${encodeURIComponent(item.id)}`) || item; }
            catch (error) { await ctx.show('命中详情读取失败', error.message || '无法读取完整命中记录。'); return; }
            const matched = hit.matched_conditions && Object.keys(hit.matched_conditions).length ? JSON.stringify(hit.matched_conditions) : '';
            const metadata = hit.metadata && Object.keys(hit.metadata).length ? JSON.stringify(hit.metadata) : '';
            const details = [
              `命中编号：${hit.id}`, `时间：${formatTime(hit.created_at)}`,
              `成员：${hit.username || (hit.user_id ? `用户 ${hit.user_id}` : '未知')}`,
              `策略：${hit.policy_name || (hit.reason === 'member_suspended' ? '成员暂停' : hit.policy_id || '未知')}${hit.policy_version ? ` · v${hit.policy_version}` : ''}`,
              `作用域：${hit.scope_type || '全局'}${hit.scope_id ? ` · 对象编号 ${hit.scope_id}` : ''}${hit.team_id ? ` · Team ${hit.team_id}` : ''}`,
              `效果/动作：${hit.effect || '未知'} / ${hit.action || '未知'}`,
              `决策结果：${hit.decision === 'block' ? '拦截' : hit.decision === 'allow' ? '放行' : hit.decision || '未知'}`,
              `状态码：${hit.status_code ?? '—'} · 评估耗时：${hit.eval_ms == null ? '未知' : `${hit.eval_ms} 毫秒`}`,
              `客户端：${hit.request_source || '未知'}${hit.request_semantics ? ` · ${hit.request_semantics}` : ''}${hit.protocol ? ` · ${hit.protocol}` : ''}`,
              `请求模型：${hit.requested_model || '未知'}${hit.resolved_model ? ` → ${hit.resolved_model}` : ''}${hit.provider_id ? ` · 供应商 ${hit.provider_id}` : ''}`,
              `API Key 编号：${hit.api_key_id ?? '未知'}`,
              `网络：${hit.ip || 'IP 未知'}${hit.method ? ` · ${hit.method}` : ''}${hit.path ? ` ${hit.path}` : ''}`,
              hit.user_agent ? `User-Agent：${hit.user_agent}` : '',
              `原因：${hit.reason === 'member_suspended' ? '成员暂停' : hit.reason || '未提供'}`,
              hit.request_id ? `请求编号：${hit.request_id}` : '',
              matched ? `匹配条件：${matched}` : '',
              metadata ? `元数据：${metadata}` : '',
            ].filter(Boolean).join('\n');
            await ctx.show(`策略命中详情 · #${hit.id}`, details);
          }
        } }));
        return { pageToolbar: true, sections: [{ title: '策略命中记录', description: `共 ${data.total || items.length} 条 · 最多显示 ${query.limit} 条`, rows: rows.length ? rows : [{ label: '没有匹配的策略命中记录。' }] }], actions: [
          { label: `搜索成员或策略${filters.q ? `：${filters.q}` : ''}`, toolbar: 'page', run: async ctx => { const value = await ctx.ask('搜索成员用户名或策略名称', { defaultValue: filters.q || '' }); if (value === null) return; runtime.policyHitFilters = { ...runtime.policyHitFilters, q: String(value).trim() }; await ctx.refresh(); } },
          { label: '筛选客户端', toolbar: 'page', run: async ctx => { const value = await ctx.choose('客户端', [{ label: '全部客户端', value: '' }, ...clients.map(item => ({ label: item.label || item.request_source, value: item.request_source }))]); if (value !== null) { runtime.policyHitFilters = { ...runtime.policyHitFilters, request_source: value }; await ctx.refresh(); } } },
          { label: '筛选拦截/放行', toolbar: 'page', run: async ctx => { const value = await ctx.choose('命中结果', [{ label: '全部结果', value: '' }, { label: '拦截', value: 'block' }, { label: '放行/观察', value: 'allow' }]); if (value !== null) { runtime.policyHitFilters = { ...runtime.policyHitFilters, decision: value }; await ctx.refresh(); } } },
          { label: '筛选时间范围', toolbar: 'page', run: async ctx => { const value = await ctx.choose('时间范围', [{ label: '最近 24 小时', value: '24h' }, { label: '最近 7 天', value: '7d' }, { label: '最近 30 天', value: '30d' }, { label: '全部', value: 'all' }]); if (value !== null) { runtime.policyHitFilters = { ...runtime.policyHitFilters, range: value }; await ctx.refresh(); } } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
