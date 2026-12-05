'use strict';
const { formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policy-exceptions', label: '策略例外与申诉', description: '查看并撤销策略豁免，审核成员策略申诉。批准申诉将自动创建 24 小时豁免。',
      async load(api) {
        const [exemptions, appeals] = await Promise.all([
          api('/api/admin/policy-exemptions', { query: { limit: 100 } }),
          api('/api/admin/policy-appeals', { query: { limit: 100 } }),
        ]);
        const exceptionRows = array(exemptions.items).map(item => ({ label: display(`#${item.id}`, item.policy_name || (item.policy_id ? `策略 ${item.policy_id}` : '所有策略'), item.username || `${item.subject_type} ${item.subject_id}`, item.status), detail: display(`原因：${item.reason || '未填写'}`, `到期：${item.ends_at ? formatTime(item.ends_at) : '不自动到期'}`, `已用/上限：${item.used_count || 0}/${item.max_uses || '不限'}`, `创建：${formatTime(item.created_at)}`), run: async ctx => {
          if (item.status !== 'active') { await ctx.show(`豁免详情 · #${item.id}`, `状态：${item.status}\\n主体：${item.username || `${item.subject_type} ${item.subject_id}`}\\n原因：${item.reason || '未填写'}\\n到期：${item.ends_at ? formatTime(item.ends_at) : '不自动到期'}`); return; }
          if (!await ctx.confirm('撤销策略豁免', `撤销 #${item.id}？主体将恢复接受相关策略检查。\\n${item.username || `${item.subject_type} ${item.subject_id}`} · ${item.policy_name || '所有策略'}`)) return;
          await api(`/api/admin/policy-exemptions/${encodeURIComponent(item.id)}`, { method: 'DELETE' }); ctx.notify('策略豁免已撤销。'); await ctx.refresh();
        } }));
        const appealRows = array(appeals.items).map(item => ({ label: display(`#${item.id}`, item.username || `用户 ${item.user_id}`, item.policy_name || `策略 ${item.policy_id || '未指定'}`, item.status), detail: display(`申诉原因：${item.reason || '未填写'}`, item.hit_reason && `命中原因：${item.hit_reason}`, item.hit_action && `命中动作：${item.hit_action}`, `提交时间：${formatTime(item.created_at)}`, item.sla_due_at && `SLA 截止：${formatTime(item.sla_due_at)}${item.status === 'pending' && new Date(item.sla_due_at).getTime() < Date.now() ? '（已超时）' : ''}`), run: async ctx => {
          const choice = await ctx.choose(`策略申诉 · #${item.id}`, [{ label: '查看详情', value: 'detail' }, ...(item.status === 'pending' ? [{ label: '批准并创建 24 小时豁免', value: 'approve' }, { label: '驳回申诉', value: 'reject' }] : [])]);
          if (choice === 'detail') { await ctx.show(`申诉详情 · #${item.id}`, [`成员：${item.username || `用户 ${item.user_id}`}`, `策略：${item.policy_name || `策略 ${item.policy_id || '未指定'}`}`, `状态：${item.status}`, item.sla_due_at && `SLA 截止：${formatTime(item.sla_due_at)}${item.status === 'pending' && new Date(item.sla_due_at).getTime() < Date.now() ? '（已超时）' : ''}`, `申诉原因：${item.reason || '未填写'}`, `命中原因：${item.hit_reason || '无'}`, `处理结果：${item.resolution || '尚未处理'}`, `提交时间：${formatTime(item.created_at)}`, item.resolved_at && `处理时间：${formatTime(item.resolved_at)}`].filter(Boolean).join('\\n')); return; }
          if (!choice) return;
          if (!await ctx.confirm(choice === 'approve' ? '批准申诉并创建豁免' : '驳回申诉', `${item.username || `用户 ${item.user_id}`} · ${item.policy_name || '策略申诉'}\\n${choice === 'approve' ? '网页默认会自动创建 24 小时豁免。' : '驳回后成员仍受原策略约束。'}`)) return;
          await api(`/api/admin/policy-appeals/${encodeURIComponent(item.id)}/decide`, { method: 'POST', body: { decision: choice } });
          ctx.notify(choice === 'approve' ? '申诉已批准并创建限期豁免。' : '申诉已驳回。'); await ctx.refresh();
        } }));
        return { pageToolbar: true, sections: [
          { title: '策略例外', description: `${exceptionRows.length} 条 · 网页列表最多显示最近 100 条`, rows: exceptionRows.length ? exceptionRows : [{ label: '暂无策略豁免。' }] },
          { title: '成员申诉', description: `${appealRows.length} 条 · 网页列表最多显示最近 100 条`, rows: appealRows.length ? appealRows : [{ label: '暂无成员申诉。' }] },
        ], actions: [
          { label: '创建策略豁免', toolbar: 'page', run: async ctx => {
            const values = await ctx.form('创建策略豁免', [
              { name: 'subject_type', label: '主体类型', value: 'user', options: [{ label: '成员', value: 'user' }, { label: 'Team', value: 'team' }, { label: 'API Key', value: 'api_key' }] },
              { name: 'subject_id', label: '主体编号（必填）' },
              { name: 'policy_id', label: '策略编号（留空表示所有策略）' },
              { name: 'hours', label: '有效小时数（留空表示永久）' },
              { name: 'max_uses', label: '最大使用次数（留空表示不限）' },
              { name: 'reason', label: '豁免原因' },
            ]);
            if (!values || !String(values.subject_id || '').trim()) return;
            const subjectId = Number(values.subject_id);
            const hours = values.hours ? Number(values.hours) : null;
            const maxUses = values.max_uses ? Number(values.max_uses) : null;
            if (!Number.isInteger(subjectId) || subjectId < 1 || hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 87600) || maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) { await ctx.show('豁免参数无效', '主体编号须为正整数；时长须为 1 到 87600 小时；使用次数须为正整数。'); return; }
            const subjectLabel = { user: '成员', team: 'Team', api_key: 'API Key' }[values.subject_type];
            const policyId = values.policy_id ? Number(values.policy_id) : null;
            if (policyId !== null && (!Number.isInteger(policyId) || policyId < 1)) { await ctx.show('策略编号无效', '策略编号须为正整数，留空表示豁免所有策略。'); return; }
            if (!await ctx.confirm('确认创建策略豁免', `${subjectLabel} #${subjectId}\n策略编号：${policyId || '所有策略'}\n时长：${hours ? `${hours} 小时` : '永久'}\n最大使用次数：${maxUses || '不限'}\n原因：${values.reason || '未填写'}\n豁免生效期间将绕过匹配策略。`)) return;
            const body = { subject_type: values.subject_type, subject_id: subjectId, policy_id: policyId, ends_at: hours ? new Date(Date.now() + hours * 3600000).toISOString() : null, max_uses: maxUses, reason: values.reason || '' };
            await api('/api/admin/policy-exemptions', { method: 'POST', body });
            ctx.notify('策略豁免已创建。'); await ctx.refresh();
          } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
