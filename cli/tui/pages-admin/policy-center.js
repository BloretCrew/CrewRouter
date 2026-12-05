'use strict';
const { kpiCard, formatTime, array, display, path } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'policy-center', label: '安全与策略', description: '生效策略、豁免、拦截与申诉。',
      async load(api) {
        const isAdmin = runtime.client.isAdmin === true;
        const requests = [['我的生效策略', '/api/user/policies/mine'], ['最近拦截', '/api/user/policies/blocks'], ['我的申诉', '/api/user/policy-appeals']];
        if (isAdmin) requests.push(['策略概览', '/api/admin/policies/overview'], ['策略健康', '/api/admin/policies/health']);
        const settled = await Promise.allSettled(requests.map(([, path]) => api(path)));
        const data = Object.fromEntries(requests.map(([name], index) => [name, settled[index].status === 'fulfilled' ? settled[index].value : null]));
        const policyPage = runtime.adminPolicyPage || 1;
        const policyFilters = runtime.adminPolicyFilters || { q: '', scope_type: '', effect: '', status: '', enabled: '' };
        const adminList = isAdmin ? await api('/api/admin/policies', { query: { page: policyPage, limit: 30, ...policyFilters } }) : null;
        const policyItems = array(adminList && adminList.items);
        const mine = data['我的生效策略'] || {};
        const policyName = item => item.name || item.policy_name || item.action || `策略 ${item.id || ''}`;
        const effectLabel = value => ({ deny: '阻止', allow: '允许', shadow: '观察' })[value] || value || '未设置';
        const actionLabel = value => ({ block: '拦截请求', warn: '警告', shadow: '仅记录', throttle: '限速', queue: '排队', downgrade: '降级', suspend: '暂停账号', notify: '发送通知' })[value] || value || '未设置';
        const policyClientLabel = value => ({ claude_code: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness', unknown: '未知/其他' })[value] || value || '未知客户端';
        const exemptionRows = array(mine.exemptions).map(item => ({ label: policyName(item), cells: { policy: item.policy_id ? policyName(item) : '全部策略', reason: item.reason || '—', expires: item.ends_at ? formatTime(item.ends_at) : '永久', uses: `${Number(item.used_count || 0)}${item.max_uses ? ` / ${item.max_uses}` : ' / 不限'}` } }));
        const blockRows = array(data['最近拦截']).map(item => ({ label: formatTime(item.created_at), cells: { time: formatTime(item.created_at), policy: policyName(item), client: policyClientLabel(item.request_source), model: item.requested_model || '未知模型', reason: item.reason || '未提供原因', action: 'Enter 申诉' }, run: async ctx => { const policyId = item.policy_id ? Number(item.policy_id) : null; const values = await ctx.form('提交策略申诉', [{ name: 'reason', label: '申诉原因' }], { description: `拦截记录 #${item.id}${policyId ? ` · ${policyId}` : ''}。每个策略 24 小时内仅允许一个待处理申诉。` }); if (!values || !String(values.reason || '').trim()) return; if (!await ctx.confirm('提交策略申诉', `${policyName(item)}\n${String(values.reason).trim()}`)) return; await api('/api/user/policy-appeals', { method: 'POST', body: { hit_id: Number(item.id), ...(policyId ? { policy_id: policyId } : {}), reason: String(values.reason).trim() } }); ctx.notify('策略申诉已提交。'); await ctx.refresh(); } }));
        const appealStatus = value => ({ pending: '处理中', approved: '已通过', rejected: '未通过', withdrawn: '已撤回' })[value] || value || '未知状态';
        const appealRows = array(data['我的申诉']).map(item => ({ label: formatTime(item.created_at), cells: { time: formatTime(item.created_at), policy: item.policy_name || (item.policy_id ? `策略 ${item.policy_id}` : '全部策略'), reason: item.reason || '无', status: appealStatus(item.status), resolution: item.resolution || '尚未处理' } }));
        const policyRows = array(mine.policies).map(item => ({ label: `${policyName(item)} · ${effectLabel(item.effect)} / ${actionLabel(item.action)}`, detail: `作用范围：${({ global: '全局', team: '团队', member: '个人' })[item.scope_type] || item.scope_type || '未知'} · 分类：${item.category || '未分类'} · 优先级：${Number(item.priority || 0)}\n生效时间：${item.starts_at ? formatTime(item.starts_at) : '立即'} 至 ${item.ends_at ? formatTime(item.ends_at) : '长期'}\n策略说明：${item.description || '无'}${item.conditions ? `\n触发条件：${Object.entries(item.conditions).map(([key, value]) => `${key.replace(/_/g, ' ')} ${Array.isArray(value) ? value.join('、') : value}`).join('；')}` : ''}` }));
        const suspension = mine.suspension || {};
        const bypass = mine.bypass === true;
        const blocks = array(data['最近拦截']);
        const sections = [
          { title: '策略状态', cardColumns: 4, fixedCardColumns: true, cards: [
            kpiCard({ label: '账号状态', value: suspension.suspended ? '已暂停' : '正常', detail: suspension.suspended ? (suspension.reason || '请联系管理员') : '可正常使用', borderFg: suspension.suspended ? 'danger' : 'sage', valueFg: suspension.suspended ? 'danger' : 'sage' }),
            kpiCard({ label: '生效策略', value: `${array(mine.policies).length} 条`, detail: `执行模式：${({ enforce: '强制执行', shadow: '仅观察' })[mine.settings?.enforcement_mode] || mine.settings?.enforcement_mode || '未知'}`, borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: '临时豁免', value: `${array(mine.exemptions).length} 条`, detail: bypass ? `账号豁免已开启${mine.bypass_until ? ` · 截止 ${formatTime(mine.bypass_until)}` : ''}` : '账号级豁免未开启', borderFg: bypass ? 'amber' : 'line', valueFg: bypass ? 'amber' : 'fg' }),
            kpiCard({ label: '最近拦截', value: `${blocks.length} 条`, detail: '当前列表最多显示 50 条', borderFg: blocks.length ? 'danger' : 'line', valueFg: blocks.length ? 'danger' : 'fg' }),
          ], rows: suspension.suspended ? [{ label: `暂停原因：${suspension.reason || '请联系管理员'}`, detail: `暂停范围：${({ all: '全部请求', api: 'API 请求' })[suspension.scope] || suspension.scope || '未说明'} · ${suspension.until ? `截止 ${formatTime(suspension.until)}` : '未设置恢复时间'}` }] : [] },
          { title: '我的生效策略', description: `${policyRows.length} 条适用于你的策略 · 允许名单维度：${array(mine.settings?.allowlist_dimensions).join('、') || '无'}`, tableMinWidth: 64, columns: [{ key: 'policy', label: '名称', ratio: 0.2 }, { key: 'scope', label: '作用域', ratio: 0.12 }, { key: 'effect', label: '效果', ratio: 0.11 }, { key: 'action', label: '动作', ratio: 0.16 }, { key: 'category', label: '分类', ratio: 0.12 }, { key: 'validity', label: '有效期', ratio: 0.29 }], rows: policyRows.length ? policyRows.map(row => { const item = mine.policies.find(policy => `${policyName(policy)} · ${effectLabel(policy.effect)} / ${actionLabel(policy.action)}` === row.label) || {}; return { ...row, cells: { policy: policyName(item), scope: ({ global: '全局', team: '团队', member: '个人' })[item.scope_type] || item.scope_type || '未知', effect: effectLabel(item.effect), action: actionLabel(item.action), category: item.category || '未分类', validity: `${item.starts_at ? formatTime(item.starts_at) : '立即'} 至 ${item.ends_at ? formatTime(item.ends_at) : '长期'}` } }; }) : [{ label: '当前没有适用于你的策略。' }] },
          { title: '临时豁免', tableMinWidth: 64, columns: [{ key: 'policy', label: '策略', ratio: 0.22 }, { key: 'reason', label: '原因', ratio: 0.38 }, { key: 'expires', label: '到期', ratio: 0.22 }, { key: 'uses', label: '次数', ratio: 0.18 }], rows: exemptionRows.length ? exemptionRows : [{ label: bypass ? '账号级临时豁免已开启，当前没有单独的策略豁免记录。' : '当前没有临时豁免。' }] },
          { title: '最近拦截', description: '仅显示触发阻止动作的请求记录。选择记录可以提交针对该拦截的申诉。', tableMinWidth: 64, columns: [{ key: 'time', label: '时间', ratio: 0.18 }, { key: 'policy', label: '策略', ratio: 0.16 }, { key: 'client', label: '客户端', ratio: 0.13 }, { key: 'model', label: '模型', ratio: 0.15 }, { key: 'reason', label: '原因', ratio: 0.25 }, { key: 'action', label: '操作', ratio: 0.13 }], rows: blockRows.length ? blockRows : [{ label: '暂无拦截记录。' }] },
          { title: '我的申诉', tableMinWidth: 64, columns: [{ key: 'time', label: '时间', ratio: 0.18 }, { key: 'policy', label: '策略', ratio: 0.18 }, { key: 'reason', label: '原因', ratio: 0.3 }, { key: 'status', label: '状态', ratio: 0.14 }, { key: 'resolution', label: '处理结果', ratio: 0.2 }], rows: appealRows.length ? appealRows : [{ label: '暂无策略申诉。' }] },
          ...(isAdmin ? [
            { title: '管理概览', rows: ['策略概览', '策略健康'].map(name => {
              const obj = data[name];
              if (!obj || typeof obj !== 'object') return { label: `${name}：暂不可用` };
              const summary = Object.entries(obj).slice(0, 6).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${typeof v === 'object' ? (Array.isArray(v) ? `${v.length} 项` : '已配置') : v}`).join(' · ');
              return { label: `${name}：${summary || '正常'}` };
            }) },
            { title: '策略管理', description: `第 ${adminList.page || policyPage} 页 · 共 ${adminList.total || 0} 条`, rows: policyItems.map(item => ({ label: display(item.name, item.scope_type, item.effect, item.action, item.enabled ? '启用' : '停用'), detail: display(item.description, `优先级 ${item.priority}`, `近24小时 ${item.hits_24h || 0} 次命中`) })) },
          ] : []),
        ];
        const actions = [
          ...(isAdmin ? [
            { label: '搜索管理策略', run: async ctx => { policyFilters.q = String(await ctx.ask('名称或说明') || '').trim(); runtime.adminPolicyFilters = policyFilters; runtime.adminPolicyPage = 1; await ctx.refresh(); } },
            { label: '筛选策略效果', run: async ctx => { const value = await ctx.choose('效果', [{ label: '全部', value: '' }, { label: '阻止', value: 'deny' }, { label: '允许', value: 'allow' }]); if (value !== null) { policyFilters.effect = value; runtime.adminPolicyFilters = policyFilters; runtime.adminPolicyPage = 1; await ctx.refresh(); } } },
            { label: '上一页策略', run: async ctx => { runtime.adminPolicyPage = Math.max(1, policyPage - 1); await ctx.refresh(); } },
            { label: '下一页策略', run: async ctx => { runtime.adminPolicyPage = policyPage + 1; await ctx.refresh(); } },
            { label: '新建策略', run: async ctx => { const values = await ctx.form('新建策略', [
              { name: 'name', label: '名称' }, { name: 'description', label: '说明' }, { name: 'scope_type', label: '作用域', value: 'team', options: ['team', 'member', 'global'] }, { name: 'scope_id', label: '作用对象 ID（全局留空）' },
              { name: 'effect', label: '效果', value: 'deny', options: ['deny', 'allow'] }, { name: 'action', label: '动作', value: 'block', options: ['block', 'warn', 'shadow', 'throttle', 'queue', 'downgrade', 'suspend', 'notify', 'approval', 'step_up', 'revoke_key', 'custom'] },
              { name: 'priority', label: '优先级', value: '100' },
              { name: 'category', label: '分类', value: 'combined', options: [['combined', '组合'], ['client', '客户端'], ['identity', '身份'], ['model', '模型'], ['provider', '供应商'], ['network', '网络'], ['time', '时间'], ['usage', '用量'], ['capacity', '容量'], ['content', '内容'], ['session', '会话']] },
              { name: 'status', label: '状态', value: 'published', options: [['published', '发布（立即生效）'], ['draft', '草稿（不生效）'], ['archived', '归档']] },
              { name: 'conditions', label: '条件 JSON', value: '{}' }, { name: 'enabled', label: '启用', type: 'boolean', value: true },
            ], { description: '发布状态的策略会立即影响匹配的请求；请仔细确认作用域与条件。' }); if (!values) return; let conditions; try { conditions = JSON.parse(values.conditions || '{}'); } catch (_) { await ctx.show('条件 JSON 无效', '请提供合法 JSON。'); return; } const body = { name: values.name, description: values.description, scope_type: values.scope_type, effect: values.effect, action: values.action, category: values.category, scope_id: values.scope_type === 'global' || !values.scope_id ? null : Number(values.scope_id), priority: Number(values.priority) || 0, status: values.status || 'published', status_code: 403, conditions, action_options: {}, ladder: [], notify_channels: {}, tags: [], enabled: values.enabled === true }; if (!await ctx.confirm('创建策略', `${body.name}\n状态：${({ published: '发布（立即生效）', draft: '草稿', archived: '归档' })[body.status] || body.status}\n作用域：${body.scope_type} ${body.scope_id || ''}\n效果：${body.effect} / ${body.action}\n条件：${JSON.stringify(conditions)}`)) return; await api('/api/admin/policies', { method: 'POST', body }); ctx.notify(body.status === 'published' ? '策略已创建并发布。' : '策略已创建为草稿。'); await ctx.refresh(); } },
          ] : []),
          { label: '刷新', run: ctx => ctx.refresh() },
        ];
        return { sections, actions };
      },
    });
