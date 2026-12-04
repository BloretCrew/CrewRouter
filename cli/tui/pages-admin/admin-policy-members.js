'use strict';
const { formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policy-members', label: '策略成员', description: '搜索成员、查看状态并管理暂停/豁免。',
      async load(api) {
        const query = runtime.policyMemberQuery || '';
        const status = runtime.policyMemberStatus || '';
        const page = runtime.policyMemberPage || 1;
        const data = await api('/api/admin/policy-members', { query: { q: query, status, page, limit: 50 } });
        const members = array(data && data.items);
        return { sections: [{ title: '策略成员', description: `第 ${data.page || page} 页 · 共 ${data.total || members.length} 位成员 · ${status || '全部状态'}`, rows: members.map(member => {
          const suspended = Boolean(member.suspended_at && (!member.suspended_until || new Date(member.suspended_until) > new Date()));
          return { label: display(member.username, member.email, member.team_name, suspended ? '暂停中' : '正常', member.policy_bypass ? '豁免' : ''), detail: display(`角色 ${member.team_role || 'member'}`, `${member.policy_count || 0} 条成员策略`, `${member.hits_24h || 0} 次/24h 命中`, member.suspended_until && `暂停至 ${formatTime(member.suspended_until)}`), run: async ctx => {
            const choice = await ctx.choose(`成员 · ${member.username}`, [
              { label: '查看详情', value: 'detail' },
              ...(member.team_id ? [{ label: '修改 团队 角色', value: 'role' }] : []),
              { label: suspended ? '恢复成员' : '暂停成员', value: 'suspension' },
              { label: member.policy_bypass ? '关闭策略豁免' : '开启策略豁免', value: 'bypass' },
              { label: '查看生效策略', value: 'effective' },
            ]);
            if (choice === 'detail') await ctx.show(`成员详情 · ${member.username}`, [
              `用户名：${member.username || '未知'}`, `邮箱：${member.email || '未知'}`, `Team：${member.team_name || (member.team_id ? `Team ${member.team_id}` : '未分配')}`,
              `管理员：${member.is_admin ? '是' : '否'}`, `团队角色：${member.team_role || 'member'}`, `成员策略数：${Number(member.policy_count || 0)} 条`,
              `近 24 小时策略命中：${Number(member.hits_24h || 0)} 次`, `最后一次命中：${member.last_hit_at ? formatTime(member.last_hit_at) : '无记录'}`,
              `策略豁免：${member.policy_bypass ? '已开启' : '未开启'}`, member.policy_bypass_until && `豁免到期：${formatTime(member.policy_bypass_until)}`,
              `账号状态：${suspended ? `暂停中${member.suspended_reason ? ` · ${member.suspended_reason}` : ''}` : '正常'}`, member.suspended_until && `暂停至：${formatTime(member.suspended_until)}`,
            ].filter(Boolean).join('\n'));
            if (choice === 'role') {
              const role = await ctx.choose('团队 角色', ['owner', 'admin', 'member', 'viewer'].map(value => ({ label: value, value })));
              if (!role || !await ctx.confirm('更新成员角色', `${member.username}\n${member.team_name}: ${role}`)) return;
              await api(`/api/admin/policy-members/${member.id}/role`, { method: 'POST', body: { team_id: member.team_id, role } });
              ctx.notify('团队 角色已更新。'); await ctx.refresh();
            }
            if (choice === 'suspension' && suspended) {
              if (!await ctx.confirm('恢复成员', `恢复 ${member.username} 的访问权限？`)) return;
              await api(`/api/admin/policy-members/${member.id}/resume`, { method: 'POST', body: {} }); ctx.notify('成员已恢复。'); await ctx.refresh();
            } else if (choice === 'suspension') {
              const values = await ctx.form('暂停成员', [{ name: 'duration_seconds', label: '暂停秒数（≥60，留空永久）' }, { name: 'reason', label: '暂停原因' }, { name: 'scope', label: '范围', value: 'all', options: ['all', 'api'] }]);
              if (!values || !await ctx.confirm('确认暂停成员', `${member.username}\n范围 ${values.scope}\n时长 ${values.duration_seconds || '永久'}\n原因 ${values.reason || '未填写'}`)) return;
              await api(`/api/admin/policy-members/${member.id}/suspend`, { method: 'POST', body: { ...(values.duration_seconds ? { duration_seconds: Number(values.duration_seconds) } : {}), reason: values.reason || '', scope: values.scope } }); ctx.notify('成员已暂停。'); await ctx.refresh();
            }
            if (choice === 'bypass') {
              const enabled = !member.policy_bypass;
              if (!await ctx.confirm(enabled ? '开启策略豁免' : '关闭策略豁免', `${member.username}\n${enabled ? '该成员将绕过策略检查。' : '策略检查将恢复。'}`)) return;
              await api(`/api/admin/policy-members/${member.id}/bypass`, { method: 'POST', body: { enabled } }); ctx.notify(enabled ? '策略豁免已开启。' : '策略豁免已关闭。'); await ctx.refresh();
            }
            if (choice === 'effective') {
              const result = await api('/api/admin/policies/effective', { query: { user_id: member.id } });
              const effective = array(result.policies || result.items);
              await ctx.show(`生效策略 · ${member.username}`, [
                `执行模式：${result.settings?.enforcement_mode || result.enforcement_mode || '未知'}`,
                `当前暂停：${result.suspension?.suspended ? '是' : '否'}`,
                `生效策略：${effective.length} 条`,
                ...effective.map(policy => `${policy.name || `策略 ${policy.id}`} · ${policy.effect || '未知效果'} / ${policy.action || '未知动作'} · ${policy.enabled === false ? '停用' : '启用'}${policy.description ? `\n  ${policy.description}` : ''}`),
                ...array(result.exemptions).map(exemption => `豁免：${exemption.policy_name || '所有策略'} · ${exemption.status || '有效'} · ${exemption.ends_at ? `到期 ${formatTime(exemption.ends_at)}` : '无到期时间'}`),
              ].join('\n'));
            }
          } };
        }) }], actions: [
          { label: '搜索成员', run: async ctx => { runtime.policyMemberQuery = String(await ctx.ask('用户名或邮箱', { defaultValue: query }) || '').trim(); runtime.policyMemberPage = 1; await ctx.refresh(); } },
          ...[['', '全部状态'], ['active', '正常成员'], ['suspended', '暂停成员']].map(([value, label]) => ({ label, run: async ctx => { runtime.policyMemberStatus = value; runtime.policyMemberPage = 1; await ctx.refresh(); } })),
          { label: '上一页', run: async ctx => { runtime.policyMemberPage = Math.max(1, page - 1); await ctx.refresh(); } },
          { label: '下一页', run: async ctx => { runtime.policyMemberPage = page + 1; await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
