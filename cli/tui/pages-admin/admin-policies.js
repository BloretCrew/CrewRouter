'use strict';
const { kpiCard, formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policies', label: '策略管理', description: '管理员策略概览和策略列表。',
      async load(api) {
        const [overview, health, list] = await Promise.allSettled([
          api('/api/admin/policies/overview'), api('/api/admin/policies/health'),
          api('/api/admin/policies', { query: { page: runtime.adminPolicyPage || 1, limit: 30, ...(runtime.adminPolicyFilters || {}) } }),
        ]);
        const overviewData = overview.status === 'fulfilled' ? overview.value : {};
        const healthData = health.status === 'fulfilled' ? health.value : {};
        const result = list.status === 'fulfilled' ? list.value : {};
        const items = array(result.items);
        return {
          pageToolbar: true,
          pageToolbarLayout: 'chips',
          pageToolbarLabel: '策略中心导航',
          sections: [
          { title: '策略概览', cardColumns: 4, fixedCardColumns: true, cards: [
            kpiCard({ label: '策略总数', value: Number(overviewData.policies?.total || 0), borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '已启用', value: Number(overviewData.policies?.enabled || 0), borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '阻止策略', value: Number(overviewData.policies?.deny || 0), borderFg: 'danger', valueFg: 'danger' }),
            kpiCard({ label: '允许策略', value: Number(overviewData.policies?.allow || 0), borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '近 24 小时命中', value: Number(overviewData.hits?.last_24h || 0), borderFg: 'amber', valueFg: 'amber' }),
            kpiCard({ label: '近 24 小时拦截', value: Number(overviewData.hits?.blocked_24h || 0), borderFg: Number(overviewData.hits?.blocked_24h || 0) ? 'danger' : 'line', valueFg: Number(overviewData.hits?.blocked_24h || 0) ? 'danger' : 'fg' }),
            kpiCard({ label: '待处理审批', value: Number(overviewData.pending?.approvals || 0), borderFg: Number(overviewData.pending?.approvals || 0) ? 'amber' : 'line', valueFg: Number(overviewData.pending?.approvals || 0) ? 'amber' : 'fg' }),
            kpiCard({ label: '待处理申诉', value: Number(overviewData.pending?.appeals || 0), borderFg: Number(overviewData.pending?.appeals || 0) ? 'rose' : 'line', valueFg: Number(overviewData.pending?.appeals || 0) ? 'rose' : 'fg' }),
          ], rows: [...array(overviewData.top_policies).map(item => ({ label: `高频策略：${item.policy_name || `策略 ${item.policy_id}`}`, detail: `近 24 小时 ${Number(item.hits || 0)} 次命中` })), ...array(overviewData.top_clients).map(item => ({ label: `高频客户端：${item.label || item.request_source || '未知'}`, detail: `近 24 小时 ${Number(item.hits || 0)} 次命中` })), ...array(healthData.items?.expiring).map(item => ({ label: `即将到期：${item.name || `策略 ${item.id}`}`, detail: `到期：${formatTime(item.ends_at)}` })), ...array(healthData.items?.zero_hits).map(item => ({ label: `近 30 天无命中：${item.name || `策略 ${item.id}`}`, detail: `${item.scope_type || '未知作用域'} · ${item.enabled ? '已启用' : '已停用'}` })), ...array(healthData.items?.orphans).map(item => ({ label: `失效作用域：${item.name || `策略 ${item.id}`}`, detail: item.orphan_team ? '关联 Team 不存在' : item.orphan_member ? '关联成员不存在' : '作用域异常' })), ...(overview.status === 'rejected' ? [{ label: `概览暂不可用：${overview.reason.message}` }] : []), ...(health.status === 'rejected' ? [{ label: `策略健康暂不可用：${health.reason.message}` }] : [])] },
          { title: '策略列表', tableMinWidth: 64, columns: [
            { key: 'name', label: '策略名称', ratio: 0.28 },
            { key: 'scope', label: '作用域', ratio: 0.16 },
            { key: 'action', label: '效果/动作', ratio: 0.24 },
            { key: 'hits', label: '24h 命中', ratio: 0.16 },
            { key: 'status', label: '状态', ratio: 0.16 },
          ], description: `第 ${result.page || runtime.adminPolicyPage || 1} 页 · 共 ${result.total || 0} 条`, rows: items.length ? items.map(item => ({
            label: display(item.name, item.scope_type, item.effect, item.action, item.enabled ? '启用' : '停用'),
            detail: display(item.description, `优先级 ${item.priority}`, `24小时命中 ${item.hits_24h || 0}`),
            hideDetail: true,
            cellColors: {
              name: 'fg',
              scope: 'dim',
              action: item.effect === 'deny' ? 'danger' : 'amber',
              hits: 'rose',
              status: item.enabled === false ? 'danger' : 'sage',
            },
            cells: {
              name: item.name || `策略 ${item.id}`,
              scope: item.scope_type || '全局',
              action: `${item.effect || '—'} / ${item.action || '—'}`,
              hits: `${Number(item.hits_24h || 0).toLocaleString()} 次`,
              status: item.enabled === false ? '已停用' : '已启用',
            },
            run: async ctx => {
              const detail = await api(`/api/admin/policies/${item.id}`);
              const policy = detail.policy || detail;
              const enabled = policy.enabled !== false && item.enabled !== false;
              const choice = await ctx.choose(`策略 · ${policy.name || item.name}`, [
                { label: '查看详情', value: 'detail' },
                { label: enabled ? '停用策略' : '启用策略', value: 'toggle' },
                { label: '删除策略', value: 'delete' },
              ]);
              if (choice === 'detail') {
                await ctx.show(`策略详情 · ${item.name}`, [`策略名称：${policy.name || item.name}`, `说明：${policy.description || '无'}`, `作用域：${policy.scope_type || item.scope_type}${policy.scope_id ? ` · 对象编号 ${policy.scope_id}` : ''}`, `效果与动作：${policy.effect || item.effect || '未知'} / ${policy.action || item.action || '未知'}`, `状态：${policy.status || '未知'} · ${enabled ? '已启用' : '已停用'}`, `优先级：${policy.priority ?? '未设置'}`, `近 24 小时命中：${policy.hits_24h ?? item.hits_24h ?? 0} 次`, `条件摘要：${Object.entries(policy.conditions || {}).map(([key, value]) => `${key.replace(/_/g, ' ')}：${Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value)}`).join('；') || '无额外条件'}`, policy.starts_at && `开始时间：${formatTime(policy.starts_at)}`, policy.ends_at && `结束时间：${formatTime(policy.ends_at)}`, policy.message_template && `命中提示：${policy.message_template}`].filter(Boolean).join('\n'));
              } else if (choice === 'toggle') {
                if (!await ctx.confirm(enabled ? '停用策略' : '启用策略', `${policy.name || item.name}`)) return;
                await api(`/api/admin/policies/${item.id}`, { method: 'PUT', body: { enabled: !enabled } });
                ctx.notify(`策略已${enabled ? '停用' : '启用'}。`);
                await ctx.refresh();
              } else if (choice === 'delete') {
                if (!await ctx.confirm('删除策略', `确认删除「${policy.name || item.name}」？`)) return;
                await api(`/api/admin/policies/${item.id}`, { method: 'DELETE' });
                ctx.notify('策略已删除。');
                await ctx.refresh();
              }
            },
          })) : [{ label: '暂无策略。' }] },
        ], actions: [
          { label: '成员状态', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-members') },
          { label: '审批队列', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-approvals') },
          { label: '命中记录', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-hits') },
          { label: '豁免与申诉', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-exceptions') },
          { label: '客户端管控', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-clients') },
          { label: '通知渠道', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-notifications') },
          { label: '策略设置', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-settings') },
          { label: '搜索策略', toolbar: true, run: async ctx => { runtime.adminPolicyFilters = { ...(runtime.adminPolicyFilters || {}), q: String(await ctx.ask('策略名称或说明') || '').trim() }; runtime.adminPolicyPage = 1; await ctx.refresh(); } },
          { label: '上一页', toolbar: true, disabled: (result.page || runtime.adminPolicyPage || 1) <= 1, run: async ctx => { runtime.adminPolicyPage = Math.max(1, (runtime.adminPolicyPage || 1) - 1); await ctx.refresh(); } },
          { label: '下一页', toolbar: true, run: async ctx => { runtime.adminPolicyPage = (runtime.adminPolicyPage || 1) + 1; await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
