'use strict';
const { formatTime, array } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-invites', label: '邀请链接', description: '创建一次性注册链接；原始链接与 token 仅在生成时显示一次。',
      async load(api) {
        const invites = array(await api('/api/auth-invites'));
        const cachedLinks = runtime.generatedInviteLinks || {};
        const rows = invites.map(invite => {
          const status = { active: '有效', used: '已用完', expired: '已过期', revoked: '已撤销' }[invite.status] || '未知状态';
          const cached = cachedLinks[String(invite.id)];
          return { label: `邀请 #${invite.id} · ${status}`, cells: {
            id: `#${invite.id}`, status, usage: `${Number(invite.used_count || 0)} / ${Number(invite.max_uses || 1)}`, expires: invite.expires_at ? formatTime(invite.expires_at) : '—',
            team: invite.team_name || '未指定', creator: invite.created_by_name || '未知', created: invite.created_at ? formatTime(invite.created_at) : '—',
            last_used: invite.used_at ? `${invite.used_by_name || '用户'} · ${formatTime(invite.used_at)}` : '尚未使用', actions: invite.status === 'active' ? 'Enter 管理' : '查看详情',
          }, detail: `${invite.team_name ? `Team：${invite.team_name}` : '未指定 Team'} · 使用 ${Number(invite.used_count || 0)}/${Number(invite.max_uses || 1)} 次 · ${invite.expires_at ? `到期 ${formatTime(invite.expires_at)}` : '无到期时间'}`, run: async ctx => {
            const details = [
              `邀请编号：${invite.id}`, `状态：${status}`, `使用情况：${Number(invite.used_count || 0)} / ${Number(invite.max_uses || 1)} 次`,
              `有效期至：${formatTime(invite.expires_at)}`, `加入 Team：${invite.team_name || '未指定'}`,
              `创建人：${invite.created_by_name || '未知'}`, `创建时间：${formatTime(invite.created_at)}`,
              `最近使用者：${invite.used_by_name || '尚未使用'}`, invite.used_at && `使用时间：${formatTime(invite.used_at)}`,
              cached ? `本会话生成的链接：${cached.url || '未记录链接'}\ntoken：${cached.token || '未记录'}` : '原始 token 只在创建响应中出现；列表不会回显。',
            ].filter(Boolean).join('\\n');
            const actions = [{ label: '查看详情', value: 'detail' }, ...(cached ? [{ label: '再次显示本会话链接', value: 'link' }] : []), ...(invite.status === 'active' ? [{ label: '撤销邀请', value: 'revoke' }] : [])];
            const choice = await ctx.choose(`邀请链接 · #${invite.id}`, actions);
            if (choice === 'detail') await ctx.show(`邀请链接详情 · #${invite.id}`, details);
            if (choice === 'link' && cached) await ctx.show(`本会话邀请链接 · #${invite.id}`, `邀请链接：${cached.url || '未记录'}\ntoken：${cached.token || '未记录'}\n使用人数：${cached.maxUses ?? '未知'}\n生成时间：${cached.generatedAt ? formatTime(cached.generatedAt) : '未知'}`);
            if (choice === 'revoke') { if (!await ctx.confirm('撤销邀请链接', `撤销 #${invite.id}？该链接将立即无法注册，且此操作不可撤销。`)) return; await api(`/api/auth-invites/${encodeURIComponent(invite.id)}/revoke`, { method: 'POST', body: {} }); ctx.notify('邀请链接已撤销。'); await ctx.refresh(); }
          } };
        });
        return { sections: [{ title: '邀请链接', tableMinWidth: 64, description: `${invites.length} 条 · 列表不含原始 token`, columns: [
          { key: 'id', label: '编号', ratio: 0.06 }, { key: 'status', label: '状态', ratio: 0.1 }, { key: 'usage', label: '使用人数', ratio: 0.1 },
          { key: 'expires', label: '有效期', ratio: 0.15 }, { key: 'team', label: 'Team', ratio: 0.12 }, { key: 'creator', label: '创建人', ratio: 0.1 },
          { key: 'created', label: '创建时间', ratio: 0.13 }, { key: 'last_used', label: '最近使用', ratio: 0.16 }, { key: 'actions', label: '操作', ratio: 0.08 },
        ], rows: rows.length ? rows : [{ label: '暂无邀请链接。' }] }], actions: [
          { label: '生成邀请链接', toolbar: true, run: async ctx => {
            const teams = array(await api('/api/admin/teams'));
            const values = await ctx.form('生成邀请链接', [
              { name: 'maxUses', label: '使用人数（1-10000）', value: '1' },
              { name: 'days', label: '有效天数（1-365）', value: '7' },
              { name: 'teamId', label: '加入 Team', value: '', options: [{ label: '不指定 Team', value: '' }, ...teams.map(team => ({ label: team.name, value: String(team.id) }))] },
            ], { description: '链接和 token 只在本次生成结果显示，请及时保存。' });
            if (!values) return;
            const maxUses = Number(values.maxUses); const days = Number(values.days);
            if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10000 || !Number.isInteger(days) || days < 1 || days > 365) { await ctx.show('邀请参数无效', '使用人数须为 1 到 10000；有效天数须为 1 到 365。'); return; }
            const team = teams.find(item => String(item.id) === String(values.teamId));
            if (!await ctx.confirm('确认生成邀请链接', `使用人数：${maxUses}\n有效天数：${days}\n加入 Team：${team?.name || '不指定'}\n该链接可用于创建新账户。`)) return;
            const result = await api('/api/auth-invites', { method: 'POST', body: { maxUses, days, teamId: values.teamId || '' } });
            if (result && result.id != null) {
              runtime.generatedInviteLinks = { ...(runtime.generatedInviteLinks || {}), [String(result.id)]: { url: result.url, token: result.token, maxUses: result.max_uses ?? maxUses, generatedAt: new Date().toISOString() } };
            }
            const content = [`邀请链接：${result.url || '服务器未返回链接'}`, `一次性 token：${result.token || '服务器未返回 token'}`, `使用人数：${result.max_uses ?? maxUses}`, `有效期至：${formatTime(result.expires_at)}`, `加入 Team：${result.team_name || '不指定'}`, '', '请立即保存链接与 token；列表不会回显，但本会话内可从邀请详情再次查看。'].join('\\n');
            await ctx.show('邀请链接已生成', content);
            ctx.notify('邀请链接已生成；请从当前结果复制并安全发送。'); await ctx.refresh();
          } },
          { label: '查看本会话生成的邀请链接', disabled: !Object.keys(runtime.generatedInviteLinks || {}).length, run: async ctx => {
            const entries = Object.entries(runtime.generatedInviteLinks || {});
            if (!entries.length) { await ctx.show('本会话邀请链接', '本会话尚未生成邀请链接。'); return; }
            await ctx.show('本会话生成的邀请链接', entries.map(([id, item]) => `邀请 #${id} · 生成于 ${item.generatedAt ? formatTime(item.generatedAt) : '未知'}\n链接：${item.url || '未记录'}\ntoken：${item.token || '未记录'}`).join('\n\n'));
          } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
