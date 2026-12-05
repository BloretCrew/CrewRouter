'use strict';
const { formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policy-notifications', label: '策略通知', description: '全局通知渠道和策略告警规则。测试渠道会向配置的外部目标发送通知。',
      async load(api) {
        if (runtime.client.isAdmin !== true) return { sections: [{ title: '策略通知', rows: [{ label: '仅管理员可查看策略通知分析。' }] }], actions: [] };
        const [channelsResult, rulesResult, analyticsResult] = await Promise.allSettled([
          api('/api/admin/policy-channels'), api('/api/admin/policy-alert-rules'), api('/api/admin/policies/analytics', { query: { range: '7d', group_by: 'policy' } }),
        ]);
        const channelsAllowed = channelsResult.status === 'fulfilled';
        const rulesAllowed = rulesResult.status === 'fulfilled';
        const channels = channelsAllowed ? array(channelsResult.value) : [];
        const rules = rulesAllowed ? array(rulesResult.value) : [];
        const analytics = analyticsResult.status === 'fulfilled' ? analyticsResult.value : {};
        const scopeNote = !channelsAllowed ? '当前账号不是全局策略管理员，仅显示分析与命中数据。' : '';
        return { sections: [
          { title: '7 日策略分析', description: scopeNote, cards: [
            { label: '命中总数', value: Number(analytics.totals?.hits || 0) }, { label: '拦截数', value: Number(analytics.totals?.blocked || 0) },
            { label: '涉及成员', value: Number(analytics.totals?.members || 0) }, { label: '平均评估耗时', value: `${Math.round(Number(analytics.totals?.avg_eval_ms || 0))} 毫秒` },
          ], rows: array(analytics.rows).slice(0, 10).map(item => ({ label: display(item.policy_name || item.group || '未知分组', `${Number(item.hits || 0)} 次命中`), detail: `${Number(item.blocked || 0)} 次拦截 · 涉及 ${Number(item.members || 0)} 位成员` })) },
          ...(channelsAllowed ? [{ title: '通知渠道', rows: channels.length ? channels.map(channel => ({ label: display(channel.name, channel.type, channel.min_severity, channel.enabled ? '启用' : '停用'), run: async ctx => {
            const choice = await ctx.choose(`通知渠道 · ${channel.name}`, [{ label: '查看详情', value: 'detail' }, { label: '测试渠道（会发送外部通知）', value: 'test' }, { label: '删除渠道', value: 'delete' }]);
            if (choice === 'detail') await ctx.show(`通知渠道 · ${channel.name}`, [`名称：${channel.name}`, `类型：${channel.type}`, `最低告警级别：${channel.min_severity || 'warning'}`, `状态：${channel.enabled ? '启用' : '停用'}`, `Secret：${channel.has_secret ? '已配置（不显示密钥）' : '未配置'}`, `配置键：${Object.keys(channel.config || {}).filter(key => !/secret|token|key/i.test(key)).join('、') || '无非敏感配置'}`, `创建时间：${formatTime(channel.created_at)}`, `更新时间：${formatTime(channel.updated_at)}`].join('\n'));
            if (choice === 'test') { if (!await ctx.confirm('发送测试通知', `将向已配置的 ${channel.type} 目标发送测试通知。继续？`)) return; const result = await api(`/api/admin/policy-channels/${channel.id}/test`, { method: 'POST', body: {} }); await ctx.show('渠道测试结果', [`结果：${result.success === false || result.ok === false ? '失败' : '完成'}`, result.latency_ms != null && `延迟：${result.latency_ms} 毫秒`, result.status && `状态：${result.status}`, result.message && `说明：${result.message}`, result.error && `错误：${String(result.error).replace(/\s+/g, ' ').slice(0, 300)}`].filter(Boolean).join('\n') || '测试请求已完成。'); }
            if (choice === 'delete') { if (!await ctx.confirm('删除通知渠道', `删除「${channel.name}」？关联规则可能失去该渠道。`)) return; await api(`/api/admin/policy-channels/${channel.id}`, { method: 'DELETE' }); await ctx.refresh(); }
          } })) : [{ label: '暂无通知渠道。' }] }] : []),
          ...(rulesAllowed ? [{ title: '告警规则', rows: rules.length ? rules.map(rule => ({ label: display(rule.name, rule.event_type, rule.severity, rule.enabled ? '启用' : '停用'), detail: display(`渠道 ${array(rule.channel_ids).join(', ') || '无'}`, `静默 ${rule.silence_window_seconds || 0}s`), run: async ctx => {
            const choice = await ctx.choose(`告警规则 · ${rule.name}`, [{ label: '查看详情', value: 'detail' }, { label: '删除规则', value: 'delete' }]);
            if (choice === 'detail') await ctx.show(`告警规则 · ${rule.name}`, [`名称：${rule.name}`, `事件：${rule.event_type}`, `级别：${rule.severity}`, `状态：${rule.enabled ? '启用' : '停用'}`, `渠道 ID：${array(rule.channel_ids).join(', ') || '无'}`, `静默窗口：${rule.silence_window_seconds || 0} 秒`, rule.created_at && `创建时间：${formatTime(rule.created_at)}`].filter(Boolean).join('\n'));
            if (choice === 'delete') { if (!await ctx.confirm('删除告警规则', `删除「${rule.name}」？`)) return; await api(`/api/admin/policy-alert-rules/${rule.id}`, { method: 'DELETE' }); ctx.notify('告警规则已删除。'); await ctx.refresh(); }
          } })) : [{ label: rulesResult.status === 'rejected' ? rulesResult.reason.message : '暂无告警规则。' }] }] : []),
        ], actions: [
          ...(channelsAllowed ? [{ label: '新建通知渠道', run: async ctx => { const values = await ctx.form('新建通知渠道', [
            { name: 'name', label: '名称' }, { name: 'type', label: '类型', value: 'webhook', options: ['webhook', 'feishu', 'wecom', 'dingtalk', 'slack', 'telegram', 'email', 'bark', 'syslog', 'otlp'] },
            { name: 'min_severity', label: '最低级别', value: 'warning', options: ['info', 'warning', 'critical'] }, { name: 'url', label: 'Webhook / 机器人 URL', secret: true }, { name: 'secret', label: 'Secret / Token（可空）', secret: true },
            { name: 'to', label: '邮件收件人（email 类型）' }, { name: 'chat_id', label: 'Telegram chat_id' }, { name: 'host', label: 'Syslog host' }, { name: 'port', label: 'Syslog 端口', value: '514' },
          ]); if (!values || !String(values.name || '').trim()) return; const config = {}; for (const key of ['url', 'secret', 'to', 'chat_id']) if (values[key]) config[key] = values[key]; if (values.host) { config.host = values.host; config.port = Number(values.port) || 514; } if (!await ctx.confirm('创建通知渠道', `${values.name} · ${values.type} · ${values.min_severity}\nSecret 不会回显；URL 需通过服务端 SSRF 校验。`)) return; await api('/api/admin/policy-channels', { method: 'POST', body: { name: values.name, type: values.type, min_severity: values.min_severity, config } }); ctx.notify('通知渠道已创建。'); await ctx.refresh(); } }] : []),
          ...(rulesAllowed ? [{ label: '新建告警规则', run: async ctx => { const values = await ctx.form('新建告警规则', [{ name: 'name', label: '名称', value: '策略告警' }, { name: 'event_type', label: '事件', value: 'hit', options: ['hit', 'block', 'suspend', 'approval', 'appeal', '*'] }, { name: 'severity', label: '级别', value: 'warning', options: ['info', 'warning', 'critical'] }, { name: 'silence_window_seconds', label: '静默秒数', value: '300' }, { name: 'channel_ids', label: `渠道 ID（逗号分隔，可选：${channels.map(channel => `${channel.id}=${channel.name}`).join(', ')}）` }]); if (!values) return; const channelIds = String(values.channel_ids || '').split(',').map(value => Number(value.trim())).filter(Number.isInteger); if (!await ctx.confirm('创建告警规则', `${values.name}\n事件 ${values.event_type} · ${values.severity}\n渠道 ${channelIds.join(', ') || '无'}`)) return; await api('/api/admin/policy-alert-rules', { method: 'POST', body: { name: values.name, event_type: values.event_type, severity: values.severity, silence_window_seconds: Number(values.silence_window_seconds) || 300, channel_ids: channelIds } }); await ctx.refresh(); } }] : []),
          { label: '查看 30 天策略报告', run: async ctx => {
            const report = await api('/api/admin/policies/report', { query: { range: '30d' } });
            const summary = report.summary || {};
            const lines = [
              `生成时间：${report.generated_at ? formatTime(report.generated_at) : '未知'}`,
              `统计范围：${report.range?.start || report.start || '未知'} 至 ${report.range?.end || report.end || '未知'}`,
              `命中：${Number(summary.hits || 0).toLocaleString()} · 拦截：${Number(summary.blocked || 0).toLocaleString()} · 涉及成员：${Number(summary.members || 0)} · 策略数：${Number(summary.policies || 0)}`,
              `生效豁免：${Number(report.exemptions?.active || 0)} · 登录：${Number(report.logins?.total || 0)} 次（失败 ${Number(report.logins?.failed || 0)} 次）`,
              ...array(report.top_policies).slice(0, 10).map(item => `高频策略：${item.name || item.policy_name || '未知'} · ${Number(item.hits || 0)} 次`),
              ...(scopeNote ? [scopeNote] : []),
            ];
            await ctx.show('30 天策略报告', lines.join('\n'));
          } },
          { label: '查看全局登录事件', run: async ctx => {
            let events;
            try { events = array(await api('/api/admin/policy-login-events', { query: { limit: 100 } })); }
            catch (error) { await ctx.show('登录事件读取失败', error.message || '无法读取登录事件。'); return; }
            await ctx.show('登录事件（最近 100 条）', events.length ? events.map(event => `${formatTime(event.created_at)} · ${event.username || (event.user_id ? `用户 ${event.user_id}` : '未知')} · ${event.method || '方式未知'} · ${event.success ? '成功' : '失败'} · MFA ${event.mfa ? '是' : '否'} · ${event.ip || 'IP 未知'}${event.reason ? ` · ${event.reason}` : ''}`).join('\n') : '暂无登录事件。');
          } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
