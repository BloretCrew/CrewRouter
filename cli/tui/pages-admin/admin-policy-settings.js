'use strict';
const { array } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policy-settings', label: '策略设置', description: '管理执行模式、失败模式、命中保留、通知偏好与策略紧急停止。',
      async load(api) {
        const data = await api('/api/admin/policy-settings');
        const settings = data.global || {};
        const team = data.team || {};
        return { sections: [
          { title: '策略执行', rows: [
            { label: `作用范围：${runtime.client.isAdmin ? '全局' : `团队 #${team.team_id || '未知'}`}` },
            { label: `执行模式：${settings.enforcement_mode || 'enforce'}` },
            { label: `失败模式：${settings.fail_mode || 'open'}` },
            { label: `命中保留：${settings.hit_retention_days || 90} 天` },
            { label: `默认时区：${settings.default_timezone || 'Asia/Shanghai'}` },
            { label: `白名单维度：${array(settings.allowlist_dimensions).join(', ') || '无'}` },
            { label: `通知管理员：${settings.notify_admins !== false ? '开启' : '关闭'} · 通知成员：${settings.notify_member !== false ? '开启' : '关闭'}` },
            { label: `紧急停止：${settings.kill_switch ? '已启用（所有请求放行）' : '未启用'}` },
          ] },
        ], actions: [
          { label: '编辑策略设置', run: async ctx => {
            const dimensions = array(settings.allowlist_dimensions);
            const values = await ctx.form('编辑策略设置', [
              { name: 'enforcement_mode', label: '执行模式', value: settings.enforcement_mode || 'enforce', options: ['enforce', 'shadow'] },
              { name: 'fail_mode', label: '失败模式', value: settings.fail_mode || 'open', options: ['open', 'closed'] },
              { name: 'hit_retention_days', label: '命中保留天数（1-3650）', value: String(settings.hit_retention_days || 90) },
              { name: 'default_timezone', label: '默认时区', value: settings.default_timezone || 'Asia/Shanghai' },
              ...['clients', 'models', 'providers', 'ips', 'protocols'].map(value => ({ name: `dimension_${value}`, label: `白名单维度：${value}`, type: 'boolean', value: dimensions.includes(value) })),
              { name: 'notify_admins', label: '命中时通知管理员', type: 'boolean', value: settings.notify_admins !== false },
              { name: 'notify_member', label: '命中时通知被拦截成员', type: 'boolean', value: settings.notify_member !== false },
            ], { description: '启用白名单维度后，未匹配 allow 规则的请求会被拦截；请谨慎修改。' });
            if (!values) return;
            const retention = Number(values.hit_retention_days);
            if (!Number.isInteger(retention) || retention < 1 || retention > 3650) { await ctx.show('保留天数无效', '请输入 1 到 3650 的整数。'); return; }
            const allowlist_dimensions = ['clients', 'models', 'providers', 'ips', 'protocols'].filter(value => values[`dimension_${value}`]);
            const body = { team_id: runtime.client.isAdmin === true ? null : (team.team_id ?? null), enforcement_mode: values.enforcement_mode, fail_mode: values.fail_mode, hit_retention_days: retention, default_timezone: values.default_timezone || 'Asia/Shanghai', allowlist_dimensions, notify_admins: values.notify_admins, notify_member: values.notify_member };
            if (!await ctx.confirm('保存策略设置', `范围：${body.team_id === null ? '全局' : `团队 #${body.team_id}`}\n执行 ${body.enforcement_mode} · 失败 ${body.fail_mode}\n白名单维度：${allowlist_dimensions.join(', ') || '无'}\n注意：未匹配 allow 的请求可能被拦截。`)) return;
            await api('/api/admin/policy-settings', { method: 'PUT', body }); ctx.notify('策略设置已保存。'); await ctx.refresh();
          } },
          ...(runtime.client.isAdmin === true ? [{ label: settings.kill_switch ? '解除紧急停止' : '紧急停止全部策略', run: async ctx => {
            const enabled = !settings.kill_switch;
            if (enabled && !await ctx.confirm('紧急停止全部策略', '会立即放行所有请求，绕过全部策略。确认继续？')) return;
            await api('/api/admin/policy-settings/kill-switch', { method: 'POST', body: { enabled } });
            ctx.notify(enabled ? '已紧急停止全部策略。' : '已恢复策略执行。');
            await ctx.refresh();
          } }] : []),
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
