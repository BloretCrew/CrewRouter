'use strict';
const { formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policy-approvals', label: '策略审批', description: '处理待审批的策略请求。',
      async load(api) {
        const data = await api('/api/admin/policy-approvals', { query: { page: 1, limit: 100, status: runtime.approvalStatus || 'pending' } });
        const items = array(data && data.items);
        return { sections: [{ title: '审批中心', description: `${items.length} 条 · ${runtime.approvalStatus || '全部状态'}`, rows: items.map(item => ({ label: display(item.kind === 'request' ? '运行时放行' : '策略变更', item.policy_name || item.policy_id, item.requested_by_name, item.status), detail: display(item.preview?.model && `模型：${item.preview.model}`, item.preview?.provider && `供应商：${item.preview.provider}`, item.preview?.reason && `原因：${item.preview.reason}`, item.preview?.action && `请求动作：${item.preview.action}`, formatTime(item.created_at)), run: async ctx => {
          const decision = await ctx.choose(`审批 · #${item.id}`, [{ label: '查看详情', value: 'detail' }, ...(item.status === 'pending' ? [{ label: '通过', value: 'approve' }, { label: '驳回', value: 'reject' }] : [])]);
          const preview = item.preview || {};
          if (decision === 'detail') { await ctx.show(`审批详情 · #${item.id}`, [
            `审批编号：${item.id}`, `申请类型：${item.kind === 'request' ? '运行时访问申请' : '策略变更申请'}`, `策略：${item.policy_name || `策略 ${item.policy_id || '未指定'}`}`,
            `申请人：${item.requested_by_name || '未知'}`, `状态：${item.status || '未知'}`, `申请时间：${formatTime(item.created_at)}`,
            preview.model && `模型：${preview.model}`, preview.provider && `供应商：${preview.provider}`, preview.reason && `申请原因：${preview.reason}`, preview.action && `请求动作：${preview.action}`,
            preview.team_id && `Team 编号：${preview.team_id}`, preview.user_id && `成员编号：${preview.user_id}`,
          ].filter(Boolean).join('\\n')); return; }
          if (!decision) return;
          if (!await ctx.confirm(decision === 'approve' ? '通过审批' : '驳回审批', `${item.policy_name || item.kind}\n申请人 ${item.requested_by_name || '未知'}\n申请原因：${preview.reason || '未提供'}`)) return;
          await api(`/api/admin/policy-approvals/${item.id}/decide`, { method: 'POST', body: { decision } }); ctx.notify(decision === 'approve' ? '审批已通过。' : '审批已驳回。'); await ctx.refresh();
        } })) }], actions: [
          ...[['pending', '待审批'], ['', '全部审批']].map(([value, label]) => ({ label, run: async ctx => { runtime.approvalStatus = value; await ctx.refresh(); } })),
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
