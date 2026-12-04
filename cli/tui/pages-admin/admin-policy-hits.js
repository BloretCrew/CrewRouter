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
            const details = [`命中编号：${item.id}`, `时间：${formatTime(item.created_at)}`, `成员：${item.username || item.user_id || '未知'}`, `策略：${item.policy_name || (item.reason === 'member_suspended' ? '成员暂停' : item.policy_id || '未知')}`, `客户端：${item.request_source || '未知'}`, `模型：${item.requested_model || '未知'}`, `IP 地址：${item.ip || '未知'}`, `执行动作：${item.action || '未知'}`, `决策结果：${item.decision === 'block' ? '拦截' : item.decision === 'allow' ? '放行' : item.decision || '未知'}`, `原因：${item.reason || '未提供'}`].join('\\n');
            await ctx.show(`策略命中详情 · #${item.id}`, details);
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
