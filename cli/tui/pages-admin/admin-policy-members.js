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
        const totalPages = Math.max(1, Math.ceil(Number(data && data.total || members.length) / 50));
        return { sections: [{ title: '策略成员', description: `第 ${data.page || page} 页 · 共 ${data.total || members.length} 位成员 · ${status || '全部状态'}`, rows: members.map(member => {
          const suspended = Boolean(member.suspended_at && (!member.suspended_until || new Date(member.suspended_until) > new Date()));
          return { label: display(member.username, member.email, member.team_name, suspended ? '暂停中' : '正常', member.policy_bypass ? '豁免' : ''), detail: display(`角色 ${member.team_role || 'member'}`, `${member.policy_count || 0} 条成员策略`, `${member.hits_24h || 0} 次/24h 命中`, member.suspended_until && `暂停至 ${formatTime(member.suspended_until)}`), run: async ctx => {
            const choice = await ctx.choose(`成员 · ${member.username}`, [
              { label: '查看详情', value: 'detail' },
              ...(member.team_id ? [{ label: '修改 团队 角色', value: 'role' }] : []),
              { label: suspended ? '恢复成员' : '暂停成员', value: 'suspension' },
              { label: '离岗停用（永久暂停并禁用全部 Key）', value: 'offboard' },
              { label: member.policy_bypass ? '关闭策略豁免' : '开启策略豁免', value: 'bypass' },
              { label: '查看生效策略', value: 'effective' },
            ]);
            if (choice === 'detail') {
              const loginEvents = await api('/api/admin/policy-login-events', { query: { user_id: member.id, limit: 30 } }).then(value => array(value), () => []);
              await ctx.show(`成员详情 · ${member.username}`, [
                `用户名：${member.username || '未知'}`, `邮箱：${member.email || '未知'}`, `Team：${member.team_name || (member.team_id ? `Team ${member.team_id}` : '未分配')}`,
                `管理员：${member.is_admin ? '是' : '否'}`, `团队角色：${member.team_role || 'member'}`, `成员策略数：${Number(member.policy_count || 0)} 条`,
                `近 24 小时策略命中：${Number(member.hits_24h || 0)} 次`, `最后一次命中：${member.last_hit_at ? formatTime(member.last_hit_at) : '无记录'}`,
                `策略豁免：${member.policy_bypass ? '已开启' : '未开启'}`, member.policy_bypass_until && `豁免到期：${formatTime(member.policy_bypass_until)}`,
                `账号状态：${suspended ? `暂停中${member.suspended_reason ? ` · ${member.suspended_reason}` : ''}` : '正常'}`, member.suspended_until && `暂停至：${formatTime(member.suspended_until)}`,
                '',
                `最近登录事件（${loginEvents.length} 条）：`,
                ...(loginEvents.length ? loginEvents.map(event => `${formatTime(event.created_at)} · ${event.success ? '成功' : '失败'} · ${event.ip_address || 'IP 未知'}${event.user_agent ? ` · ${String(event.user_agent).slice(0, 60)}` : ''}${event.reason ? ` · ${event.reason}` : ''}`) : ['暂无登录事件。']),
              ].filter(Boolean).join('\n'));
            }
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
              const values = await ctx.form('暂停成员', [{ name: 'duration_seconds', label: '暂停秒数（≥60，留空永久）' }, { name: 'reason', label: '暂停原因' }, { name: 'scope', label: '范围', value: 'all', options: [{ value: 'all', label: '全部访问' }, { value: 'api', label: '仅 API 请求' }] }, { name: 'notify', label: '通知该成员', type: 'boolean', value: true }]);
              if (!values || !await ctx.confirm('确认暂停成员', `${member.username}\n范围 ${values.scope}\n时长 ${values.duration_seconds || '永久'}\n原因 ${values.reason || '未填写'}\n通知成员：${values.notify ? '是' : '否'}`)) return;
              await api(`/api/admin/policy-members/${member.id}/suspend`, { method: 'POST', body: { ...(values.duration_seconds ? { duration_seconds: Number(values.duration_seconds) } : {}), reason: values.reason || '', scope: values.scope, notify: values.notify === true } }); ctx.notify('成员已暂停。'); await ctx.refresh();
            }
            if (choice === 'offboard') {
              const reason = await ctx.ask('离岗原因（可选）', { defaultValue: '离岗/离职停用', description: '将永久暂停该成员并禁用其全部 API Key，且不可撤销。' });
              if (reason === null) return;
              const finalReason = String(reason).trim() || '离岗/离职停用';
              if (!await ctx.confirm('离岗停用成员', `${member.username}\n原因：${finalReason}\n该操作会永久暂停成员并禁用其全部 API Key，不可撤销。`)) return;
              const result = await api(`/api/admin/policy-members/${encodeURIComponent(member.id)}/offboard`, { method: 'POST', body: { reason: finalReason } });
              ctx.notify(`已离岗停用${result.disabled_keys ? `，禁用 ${result.disabled_keys} 个 Key` : ''}。`); await ctx.refresh();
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
          { label: '批量操作本页成员', disabled: !members.length, run: async ctx => {
            const operation = await ctx.choose('批量成员操作', [
              { label: '暂停本页成员（24 小时）', value: 'suspend' },
              { label: '恢复本页成员', value: 'resume' },
              { label: '离岗停用本页成员（永久暂停并禁用全部 Key）', value: 'offboard' },
            ], { description: `将处理本页 ${members.length} 位成员。` });
            if (!operation) return;
            const ids = members.map(member => member.id);
            if (!await ctx.confirm('批量成员操作', `操作：${({ suspend: '暂停 24 小时', resume: '恢复', offboard: '离岗停用' })[operation]}\n成员数量：${ids.length}${operation === 'offboard' ? '\n离岗将永久暂停成员并禁用其全部 API Key，此操作不可撤销。' : ''}`)) return;
            const result = await api('/api/admin/policy-members/bulk', { method: 'POST', body: { ids, operation, ...(operation === 'suspend' ? { duration_seconds: 86400 } : {}), reason: '批量操作' } });
            const failures = array(result.results).filter(item => !item.ok).length;
            ctx.notify(failures ? `批量操作完成，${failures} 位成员失败。` : `已批量处理 ${ids.length} 位成员。`);
            if (failures) await ctx.show('批量成员操作结果', array(result.results).filter(item => !item.ok).map(item => `用户 #${item.id || item.user_id || '未知'}：${item.error || '失败'}`).join('\n'));
            await ctx.refresh();
          } },
          { label: '上一页', disabled: page <= 1, run: async ctx => { runtime.policyMemberPage = Math.max(1, page - 1); await ctx.refresh(); } },
          { label: '下一页', disabled: page >= totalPages, run: async ctx => { runtime.policyMemberPage = Math.min(totalPages, page + 1); await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
