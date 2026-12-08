'use strict';
const { kpiCard, formatTime, itemsOf, display, modelMultiplierValue } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-teams', label: '团队管理', description: '管理团队、成员与请求限额规则。',
      async load(api) {
        const teams = itemsOf(await api('/api/admin/teams'));
        const search = String(runtime.adminTeamSearch || '').trim().toLowerCase();
        const filteredTeams = teams.filter(team => !search || [team.name, team.description].some(value => String(value || '').toLowerCase().includes(search)));
        const selectedTeamId = runtime.adminSelectedTeamId;
        if (selectedTeamId == null) {
          const defaultCount = teams.filter(team => team.is_default === true).length;
          const frontierCount = teams.filter(team => team.is_frontier === true).length;
          const totalMembers = teams.reduce((sum, team) => sum + Number(team.member_count || 0), 0);
          const listRows = filteredTeams.map(team => ({
            label: team.name || `Team ${team.id}`,
            detail: [team.is_default && '默认', team.is_frontier && '前沿', team.is_personal && '个人', `${Number(team.member_count || 0)} 位成员`, team.description || '暂无描述', `创建于 ${team.created_at ? formatTime(team.created_at) : '时间未知'}`].filter(Boolean).join(' · '),
            run: async ctx => { runtime.adminSelectedTeamId = team.id; await ctx.refresh(); },
          }));
          return { sections: [{ title: 'Team 管理', actionLayout: 'chips', cardColumns: 4, fixedCardColumns: true, cards: [
            kpiCard({ label: '团队总数', value: teams.length, borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: '默认团队', value: defaultCount, borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '前沿团队', value: frontierCount, borderFg: 'amber', valueFg: 'amber' }),
            kpiCard({ label: '总成员数', value: totalMembers, borderFg: 'line', valueFg: 'fg' }),
          ], description: `${search ? `搜索“${runtime.adminTeamSearch}” · 显示 ${filteredTeams.length}/${teams.length}` : `共 ${teams.length} 个 Team`} · 选择 Team 查看成员、模型授权和限额规则`, rows: listRows.length ? listRows : [{ label: teams.length ? '未找到匹配的 Team。' : '暂无 Team，使用“创建团队”开始。' }] }], actions: [
            { label: search ? '清除 Team 搜索' : '搜索 Team', toolbar: true, run: async ctx => { runtime.adminTeamSearch = search ? '' : String(await ctx.ask('搜索 Team 名称或描述', { defaultValue: runtime.adminTeamSearch || '' }) || '').trim(); await ctx.refresh(); } },
            { label: '创建团队', toolbar: true, run: async ctx => { const values = await ctx.form('创建团队', [{ name: 'name', label: 'Team 名称' }, { name: 'description', label: '描述（可选）' }]); if (!values || !String(values.name || '').trim()) return; if (!await ctx.confirm('创建 Team', `${values.name.trim()}${values.description ? `\n${values.description}` : ''}`)) return; await api('/api/admin/teams', { method: 'POST', body: { name: values.name.trim(), description: String(values.description || '').trim() } }); ctx.notify('Team 已创建。'); await ctx.refresh(); } },
            { label: '刷新', run: ctx => ctx.refresh() },
          ] };
        }
        const team = teams.find(item => String(item.id) === String(selectedTeamId));
        if (!team) { runtime.adminSelectedTeamId = null; await ctx.refresh(); return; }
        const sections = await Promise.all([team].map(async team => {
          const [members, rules, models] = await Promise.allSettled([
            api(`/api/admin/teams/${encodeURIComponent(team.id)}/members`),
            api(`/api/admin/teams/${encodeURIComponent(team.id)}/rules`),
            api(`/api/admin/teams/${encodeURIComponent(team.id)}/models`),
          ]);
          const memberItems = members.status === 'fulfilled' ? itemsOf(members.value) : [];
          const ruleItems = rules.status === 'fulfilled' ? itemsOf(rules.value) : [];
          const modelItems = models.status === 'fulfilled' ? itemsOf(models.value) : [];
          const modelSearch = String(runtime[`team_${team.id}_modelSearch`] || '').toLowerCase();
          const modelProvider = String(runtime[`team_${team.id}_modelProvider`] || '');
          const modelStatus = String(runtime[`team_${team.id}_modelStatus`] || '');
          const visibleModels = modelItems.filter(model => {
            const matchSearch = !modelSearch || [model.name, model.model_id, model.provider_name, model.provider, model.series, model.upstream_model_id, model.alias, model.description].some(value => String(value || '').toLowerCase().includes(modelSearch));
            const matchProvider = !modelProvider || String(model.provider_id || model.provider) === modelProvider;
            const matchStatus = !modelStatus || (modelStatus === 'enabled' ? model.enabled === true : model.enabled !== true);
            return matchSearch && matchProvider && matchStatus;
          });
          const modelProviders = [...new Map(modelItems.map(model => [String(model.provider_id || model.provider || ''), model.provider_name || model.provider || '未知供应商'])).entries()].filter(([id]) => id);
          const memberSearch = String(runtime[`team_${team.id}_memberSearch`] || '').trim().toLowerCase();
          const visibleMembers = memberItems.filter(member => !memberSearch || [member.username, member.email].some(value => String(value || '').toLowerCase().includes(memberSearch)));
          const memberRows = visibleMembers.map(member => ({ label: member.username || `用户 ${member.id}`, detail: display(member.email, member.created_at && formatTime(member.created_at)), run: async ctx => {
            if (team.is_personal) { await ctx.show('个人 Team 成员', '个人 Team 的成员由系统自动维护，不能手动移出。'); return; }
            if (!await ctx.confirm('移除团队成员', `将 ${member.username} 从 ${team.name} 移出？`)) return;
            await api(`/api/admin/teams/${encodeURIComponent(team.id)}/members/${encodeURIComponent(member.id)}`, { method: 'DELETE' });
            ctx.notify('成员已移出团队。'); await ctx.refresh();
          } }));
          const fmtTeamPrice = value => value === undefined || value === null || value === '' ? '—' : String(Number(value));
          const modelRows = visibleModels.map(model => ({ label: `${model.name || model.model_id} · ${model.enabled ? '已启用' : '未授权'}${model.provider_enabled === false ? ' · 供应商已禁用' : ''}`, detail: display(model.provider_name || model.provider, model.series, model.provider_enabled === false && '⚠ 供应商当前已禁用，授权后也不会可用', `输入 ${fmtTeamPrice(model.input_price_per_1k_tokens)} / 输出 ${fmtTeamPrice(model.output_price_per_1k_tokens)} 每 1K`, model.model_multiplier != null ? `倍率 ${modelMultiplierValue(model.model_multiplier)}` : '', model.test_ok === true ? `测试通过 ${model.test_latency_ms || 0} 毫秒` : model.test_error || ''), run: async ctx => { const enabled = model.enabled !== true; const impact = enabled ? '授权此模型给团队成员使用。' : '如果没有其他团队继续向该成员提供此模型，服务端可能清除相关 Key 的当前模型绑定。'; if (!await ctx.confirm(enabled ? '启用团队模型' : '停用团队模型', `${team.name}\n${model.name || model.model_id}${model.provider_enabled === false ? '\n注意：供应商当前已禁用。' : ''}\n${impact}`)) return; const result = await api(`/api/admin/teams/${encodeURIComponent(team.id)}/models/${encodeURIComponent(model.model_id)}`, { method: 'PUT', body: { enabled } }); if (!enabled && result.cleared_keys) ctx.notify(`已禁用；清除了 ${result.cleared_keys} 个 API Key 的当前模型绑定。`); else ctx.notify(`团队模型已${enabled ? '启用' : '禁用'}。`); await ctx.refresh(); } }));
          const ruleRows = ruleItems.map(rule => ({ label: `${rule.rule_type} ${rule.rule_value} / ${rule.duration_hours} 小时`, detail: rule.description || rule.id, run: async ctx => { if (!await ctx.confirm('删除限额规则', `${team.name} · ${rule.rule_type} ${rule.rule_value}`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}/rules/${encodeURIComponent(rule.id)}`, { method: 'DELETE' }); await ctx.refresh(); } }));
          return {
            title: `${team.name} · 团队编号 ${team.id}`,
            description: display(team.is_default && '默认团队', team.is_frontier && '前沿团队', team.is_personal && '个人 Team', `${team.member_count ?? memberItems.length} 位成员`, team.description || '暂无描述'),
            cards: [
              kpiCard({ label: '成员', value: team.member_count ?? memberItems.length, borderFg: 'sage', valueFg: 'sage' }),
              kpiCard({ label: '模型授权', value: modelItems.filter(model => model.enabled).length, borderFg: 'rose', valueFg: 'rose' }),
              kpiCard({ label: '限额规则', value: ruleItems.length, borderFg: 'amber', valueFg: 'amber' }),
            ],
            cardColumns: 3,
            fixedCardColumns: true,
            actionLayout: 'chips',
            rows: [
              { label: `成员管理 · 显示 ${memberRows.length}/${memberItems.length} 人`, spans: [{ text: `▎ 成员管理`, fg: 'fg', bold: true }, { text: `  ${memberRows.length}/${memberItems.length} 人`, fg: 'dim' }], detail: memberRows.length ? '选择成员可移除' : memberItems.length ? '没有匹配的成员。' : '暂无成员。' },
              ...memberRows.map(row => ({ ...row, label: `成员 · ${row.label}` })),
              { label: `模型授权 · ${modelRows.length} 个模型`, spans: [{ text: `▎ 模型授权`, fg: 'fg', bold: true }, { text: `  ${modelRows.length} 个模型`, fg: 'dim' }], detail: '单模型启停' },
              ...modelRows.map(row => ({ ...row, label: `模型 · ${row.label}` })),
              { label: `限额规则 · ${ruleRows.length} 条`, spans: [{ text: `▎ 限额规则`, fg: 'fg', bold: true }, { text: `  ${ruleRows.length} 条`, fg: 'dim' }] },
              ...ruleRows.map(row => ({ ...row, label: `限额 · ${row.label}` })),
            ],
            actions: [
              { label: '返回 Team 列表', toolbar: true, run: async ctx => { runtime.adminSelectedTeamId = null; await ctx.refresh(); } },
              { label: memberSearch ? '清除成员搜索' : '搜索 Team 成员', run: async ctx => { runtime[`team_${team.id}_memberSearch`] = memberSearch ? '' : String(await ctx.ask('搜索成员用户名或邮箱', { defaultValue: runtime[`team_${team.id}_memberSearch`] || '' }) || '').trim(); await ctx.refresh(); } },
              { label: `搜索 ${team.name} 模型`, run: async ctx => { runtime[`team_${team.id}_modelSearch`] = String(await ctx.ask('模型名称、上游 ID、别名、供应商或描述') || '').trim(); await ctx.refresh(); } },
              { label: '筛选模型供应商', run: async ctx => { const value = await ctx.choose('模型供应商', [{ label: '全部供应商', value: '' }, ...modelProviders.map(([id, name]) => ({ label: name, value: id }))]); if (value !== null) { runtime[`team_${team.id}_modelProvider`] = value; await ctx.refresh(); } } },
              { label: '筛选模型授权状态', run: async ctx => { const value = await ctx.choose('模型授权状态', [{ label: '全部状态', value: '' }, { label: '已授权', value: 'enabled' }, { label: '未授权', value: 'disabled' }]); if (value !== null) { runtime[`team_${team.id}_modelStatus`] = value; await ctx.refresh(); } } },
              { label: '批量授权当前筛选模型', disabled: !visibleModels.length, run: async ctx => { const enabled = await ctx.choose('批量设置团队模型授权', [{ label: '启用当前筛选的全部模型', value: true }, { label: '停用当前筛选的全部模型', value: false }]); if (enabled === null) return; const ids = visibleModels.map(model => String(model.model_id)); if (!ids.length) return; if (!await ctx.confirm('批量更新团队模型', `${team.name}\n模型数量：${ids.length}\n操作：${enabled ? '启用' : '停用'}${enabled ? '' : '\n停用可能清除相关 API Key 的当前模型绑定。'}`)) return; const result = await api(`/api/admin/teams/${encodeURIComponent(team.id)}/models/batch`, { method: 'POST', body: { enabled, modelIds: ids } }); ctx.notify(`批量更新完成：影响 ${Number(result.updated ?? ids.length)} 个模型${!enabled && result.cleared_keys ? `，清除 ${result.cleared_keys} 个 Key 绑定` : ''}。`); await ctx.refresh(); } },
              { label: '按供应商批量授权模型', disabled: !modelProviders.length, run: async ctx => { const providerId = await ctx.choose('选择模型供应商', modelProviders.map(([id, name]) => ({ label: name, value: id }))); if (providerId === null) return; const providerModels = modelItems.filter(model => String(model.provider_id || model.provider) === String(providerId)); if (!providerModels.length) { await ctx.show('该供应商没有模型', '当前 Team 的模型列表中没有该供应商的模型。'); return; } const provider = providerModels[0].provider_id || providerModels[0].provider || providerId; const enabled = await ctx.choose('批量设置供应商模型授权', [{ label: `启用该供应商的 ${providerModels.length} 个模型`, value: true }, { label: `停用该供应商的 ${providerModels.length} 个模型`, value: false }]); if (enabled === null) return; if (!await ctx.confirm('按供应商批量更新团队模型', `${team.name}\n供应商：${modelProviders.find(([id]) => String(id) === String(providerId))?.[1] || provider}\n模型：${providerModels.length} 个\n操作：${enabled ? '启用' : '停用'}${enabled ? '' : '\n停用可能清除相关 API Key 的当前模型绑定。'}`)) return; const result = await api(`/api/admin/teams/${encodeURIComponent(team.id)}/models/batch`, { method: 'POST', body: { enabled, provider } }); ctx.notify(`批量更新完成：影响 ${Number(result.updated ?? providerModels.length)} 个模型${!enabled && result.cleared_keys ? `，清除 ${result.cleared_keys} 个 Key 绑定` : ''}。`); await ctx.refresh(); } },
              { label: '按名称批量授权模型', run: async ctx => { const namePattern = String(await ctx.ask('名称关键字（匹配上游 ID、名称、别名或系列，不区分大小写）', { description: '例如 claude、gpt-4、gemini。' }) || '').trim(); if (!namePattern) return; const keyword = namePattern.toLowerCase(); const matches = modelItems.filter(model => [model.upstream_model_id, model.name, model.alias, model.series].some(value => value && String(value).toLowerCase().includes(keyword))); if (!matches.length) { await ctx.show('没有匹配的模型', `未找到包含「${namePattern}」的模型。`); return; } const enabled = await ctx.choose('批量设置匹配模型授权', [{ label: `启用匹配的 ${matches.length} 个模型`, value: true }, { label: `停用匹配的 ${matches.length} 个模型`, value: false }]); if (enabled === null) return; if (!await ctx.confirm('按名称批量更新团队模型', `${team.name}\n关键字：${namePattern}\n匹配：${matches.length} 个\n操作：${enabled ? '启用' : '停用'}${enabled ? '' : '\n停用可能清除相关 API Key 的当前模型绑定。'}`)) return; const result = await api(`/api/admin/teams/${encodeURIComponent(team.id)}/models/batch`, { method: 'POST', body: { enabled, namePattern } }); ctx.notify(`批量更新完成：影响 ${Number(result.updated ?? matches.length)} 个模型${!enabled && result.cleared_keys ? `，清除 ${result.cleared_keys} 个 Key 绑定` : ''}。`); await ctx.refresh(); } },
              { label: `编辑 ${team.name}`, run: async ctx => { const values = await ctx.form('编辑团队', [{ name: 'name', label: '名称', value: team.name }, { name: 'description', label: '说明', value: team.description || '' }, { name: 'is_default', label: '默认团队', type: 'boolean', value: team.is_default === true }, { name: 'hide_provider_quota', label: '对成员隐藏供应商额度', type: 'boolean', value: team.hide_provider_quota === true }]); if (!values) return; if (!await ctx.confirm('保存团队设置', `${values.name}\n默认团队：${values.is_default ? '是' : '否'}\n对成员隐藏供应商额度：${values.hide_provider_quota ? '是' : '否'}`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}`, { method: 'PUT', body: { name: values.name, description: values.description, is_default: values.is_default === true, hide_provider_quota: values.hide_provider_quota === true } }); ctx.notify('团队已更新。'); await ctx.refresh(); } },
              ...(!team.is_frontier ? [{ label: '设为前沿团队', run: async ctx => { if (!await ctx.confirm('设为前沿团队', `「${team.name}」将成为唯一前沿团队，其他前沿标记会被清除。`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}/set-frontier`, { method: 'PUT', body: {} }); ctx.notify('已设为前沿团队。'); await ctx.refresh(); } }] : [{ label: '取消前沿团队', run: async ctx => { if (!await ctx.confirm('取消前沿团队', `「${team.name}」将不再自动接收新模型。`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}`, { method: 'PUT', body: { is_frontier: false } }); ctx.notify('已取消前沿团队。'); await ctx.refresh(); } }]),
              ...(!team.is_personal ? [{ label: `添加成员到团队 ${team.name}`, run: async ctx => { const keyword = String(await ctx.ask('搜索用户名或邮箱（留空显示全部）', { description: '从管理员用户列表中选择要加入的成员，可多选。' }) || '').trim(); const response = await api('/api/admin/users', { query: { page: 1, limit: 50, q: keyword } }); const users = itemsOf(response); const candidates = users.filter(user => !memberItems.some(member => String(member.id) === String(user.id))); if (!candidates.length) { await ctx.show('没有可选用户', '当前用户列表中没有尚未加入该团队的成员。'); return; } const picked = new Set(); for (;;) { const choice = await ctx.choose('选择要添加的成员（可多选）', [...candidates.map(user => ({ label: `${picked.has(String(user.id)) ? '✓' : '○'} ${user.username || `用户 ${user.id}`}${user.email ? ` · ${user.email}` : ''}`, value: String(user.id) })), { label: `完成选择（已选 ${picked.size} 人）`, value: '__done__' }]); if (choice === null || choice === '__done__') break; if (picked.has(choice)) picked.delete(choice); else picked.add(choice); } if (!picked.size) return; const names = candidates.filter(user => picked.has(String(user.id))).map(user => user.username || user.id); if (!await ctx.confirm('添加团队成员', `团队：${team.name}\n成员：${names.join('、')}`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}/members`, { method: 'POST', body: { userIds: [...picked] } }); ctx.notify(`已添加 ${picked.size} 位成员。`); await ctx.refresh(); } }] : []),
              { label: `新增 ${team.name} 限额规则`, run: async ctx => { const values = await ctx.form('新增团队限额规则', [{ name: 'rule_type', label: '类型', value: 'requests', options: [['requests', '请求数'], ['tokens', 'Token 数']] }, { name: 'rule_value', label: '限额值（正整数）' }, { name: 'duration_hours', label: '时间窗口小时数（正整数）', value: '24' }, { name: 'description', label: '说明' }]); if (!values) return; const ruleValue = Number(values.rule_value); const durationHours = Number(values.duration_hours); if (!Number.isInteger(ruleValue) || ruleValue <= 0 || !Number.isInteger(durationHours) || durationHours <= 0) { await ctx.show('限额参数无效', '限额值和时间窗口必须是大于 0 的整数。'); return; } if (!await ctx.confirm('添加团队限额', `${team.name}\n${values.rule_type === 'tokens' ? 'Token' : '请求'} ${ruleValue} / ${durationHours} 小时`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}/rules`, { method: 'POST', body: { rule_type: values.rule_type, rule_value: ruleValue, duration_hours: durationHours, description: values.description } }); await ctx.refresh(); } },
              ...(!team.is_personal ? [{ label: `删除 ${team.name}`, run: async ctx => { if (!await ctx.confirm('删除团队', `删除「${team.name}」？若仍有关联成员，服务端会拒绝。`)) return; await api(`/api/admin/teams/${encodeURIComponent(team.id)}`, { method: 'DELETE' }); ctx.notify('团队已删除。'); await ctx.refresh(); } }] : []),
            ],
          };
        }));
        return { sections: sections.length ? sections : [{ title: '团队管理', rows: [{ label: '暂无团队。' }] }], actions: [
          { label: '创建团队', run: async ctx => { const values = await ctx.form('创建团队', [{ name: 'name', label: '名称' }, { name: 'description', label: '说明' }]); if (!values || !String(values.name || '').trim()) return; if (!await ctx.confirm('创建团队', values.name)) return; await api('/api/admin/teams', { method: 'POST', body: values }); ctx.notify('团队已创建。'); await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
