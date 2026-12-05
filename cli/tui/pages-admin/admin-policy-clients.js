'use strict';
const { array, display } = require('./shared');

const CLIENT_LABELS = { claude_code: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness', unknown: '未知客户端' };

module.exports = (runtime, adminOnly) => (adminOnly({
  id: 'admin-policy-clients', label: '客户端管控', description: '查看客户端请求、Token 与策略命中统计；可从模板或一键创建客户端拦截策略。',
  async load(api) {
    const range = runtime.policyClientsRange || '24h';
    const data = await api('/api/admin/policy-clients', { query: { range } });
    const items = array(data && data.items);

    const applyTemplate = async ctx => {
      const templates = array(await api('/api/admin/policies/templates'));
      if (!templates.length) { await ctx.show('暂无策略模板', '服务端没有可用的策略模板。'); return; }
      const key = await ctx.choose('选择策略模板', templates.map(template => ({ label: `${template.name} · ${template.category || '通用'}`, value: template.key })), { description: templates.map(template => `${template.name}：${template.description || '无说明'}`).join('\n') });
      if (!key) return;
      const template = templates.find(item => item.key === key);
      const values = await ctx.form('应用策略模板', [
        { name: 'name', label: '策略名称', value: template.name || '' },
        { name: 'scope_type', label: '作用域', value: template.scope_type || 'team', options: [['global', '全局'], ['team', '团队'], ['member', '个人']] },
        { name: 'scope_id', label: '作用对象 ID（全局留空）' },
      ], { description: template.description || '' });
      if (!values) return;
      if (values.scope_type !== 'global' && !String(values.scope_id || '').trim()) { await ctx.show('缺少作用对象', '团队/个人作用域需要填写作用对象 ID。'); return; }
      const scopeId = values.scope_type === 'global' ? null : Number(values.scope_id);
      if (!await ctx.confirm('应用策略模板', `${values.name}\n作用域：${values.scope_type} ${scopeId ?? ''}\n模板将立即发布并生效。`)) return;
      await api('/api/admin/policies/from-template', { method: 'POST', body: { key, name: values.name, scope_type: values.scope_type, scope_id: scopeId } });
      ctx.notify('策略已从模板创建并发布。');
      await ctx.refresh();
    };

    const denyClient = async (item, ctx) => {
      const source = item.request_source || 'unknown';
      const label = item.label || CLIENT_LABELS[source] || source;
      const values = await ctx.form(`禁止客户端 · ${label}`, [
        { name: 'scope_type', label: '作用域', value: 'global', options: [['global', '全局'], ['team', '团队'], ['member', '个人']] },
        { name: 'scope_id', label: '作用对象 ID（全局留空）' },
      ], { description: `将创建并立即发布策略，阻断所有被识别为 ${label} 的网关请求。` });
      if (!values) return;
      if (values.scope_type !== 'global' && !String(values.scope_id || '').trim()) { await ctx.show('缺少作用对象', '团队/个人作用域需要填写作用对象 ID。'); return; }
      const scopeId = values.scope_type === 'global' ? null : Number(values.scope_id);
      if (!await ctx.confirm('禁止客户端', `客户端：${label}\n作用域：${values.scope_type} ${scopeId ?? ''}\n策略发布后会立即阻断匹配请求。`)) return;
      await api('/api/admin/policies', { method: 'POST', body: {
        name: `禁止客户端 ${label}`,
        description: `客户端管控：阻断 ${source} 的网关请求`,
        scope_type: values.scope_type,
        scope_id: scopeId,
        effect: 'deny',
        action: 'block',
        category: 'client',
        priority: 900,
        status: 'published',
        status_code: 403,
        conditions: { clients: [source] },
        action_options: {},
        ladder: [],
        notify_channels: {},
        tags: ['client-control'],
        enabled: true,
      } });
      ctx.notify(`已创建并发布禁止 ${label} 的策略。`);
      await ctx.refresh();
    };

    const rows = items.map(item => ({
      label: display(item.label || CLIENT_LABELS[item.request_source] || item.request_source, `${item.requests || 0} 请求`, `${item.tokens || 0} tokens`),
      detail: display(`${item.hits || 0} 次命中`, `${item.blocked || 0} 次拦截`),
      run: async ctx => {
        const action = await ctx.choose(`客户端 · ${item.label || CLIENT_LABELS[item.request_source] || item.request_source}`, [
          { label: '禁止该客户端', value: 'deny' },
          { label: '从策略模板创建', value: 'template' },
        ]);
        if (action === 'deny') await denyClient(item, ctx);
        else if (action === 'template') await applyTemplate(ctx);
      },
    }));

    return {
      sections: [{
        title: `客户端统计 · ${range === '7d' ? '近 7 天' : '近 24 小时'}`,
        description: '客户端名称由请求头识别；未知客户端不会自动匹配具体规则。',
        actionLayout: 'chips',
        rows: rows.length ? rows : [{ label: '暂无客户端数据。' }],
      }],
      actions: [
        ...[['24h', '近 24 小时'], ['7d', '近 7 天']].map(([value, label]) => ({ label: `${range === value ? '● ' : '○ '}${label}`, run: async ctx => { runtime.policyClientsRange = value; await ctx.refresh(); } })),
        { label: '从策略模板创建', run: async ctx => applyTemplate(ctx) },
        { label: '刷新', run: ctx => ctx.refresh() },
      ],
    };
  },
}));