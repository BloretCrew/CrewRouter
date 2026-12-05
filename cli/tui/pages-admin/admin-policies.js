'use strict';
const { kpiCard, formatTime, array, display } = require('./shared');

async function parsePolicyAdvanced(values, ctx) {
  let conditions, actionOptions, ladder;
  try { conditions = JSON.parse(values.conditions || '{}'); } catch (_) { await ctx.show('条件 JSON 无效', '请提供合法 JSON。'); return null; }
  try { actionOptions = JSON.parse(values.action_options || '{}'); } catch (_) { await ctx.show('动作选项 JSON 无效', '请提供合法 JSON 对象。'); return null; }
  try { ladder = JSON.parse(values.ladder || '[]'); } catch (_) { await ctx.show('阶梯动作 JSON 无效', '请提供合法 JSON 数组。'); return null; }
  if (!actionOptions || typeof actionOptions !== 'object' || Array.isArray(actionOptions)) { await ctx.show('动作选项无效', '动作选项必须是 JSON 对象。'); return null; }
  if (!Array.isArray(ladder)) { await ctx.show('阶梯动作无效', '阶梯动作必须是 JSON 数组。'); return null; }
  const statusCode = Number(values.status_code || 403);
  if (![403, 429].includes(statusCode)) { await ctx.show('状态码无效', '仅支持 403（禁止）或 429（限流）。'); return null; }
  const rollout = Number(values.rollout_percent ?? 100);
  if (!Number.isInteger(rollout) || rollout < 0 || rollout > 100) { await ctx.show('灰度比例无效', '请输入 0 到 100 的整数。'); return null; }
  const isoOrNull = value => { const raw = String(value || '').trim(); if (!raw) return null; const parsed = Date.parse(raw); return Number.isNaN(parsed) ? NaN : new Date(parsed).toISOString(); };
  const startsAt = isoOrNull(values.starts_at), endsAt = isoOrNull(values.ends_at);
  if (Number.isNaN(startsAt) || Number.isNaN(endsAt) || (startsAt && endsAt && startsAt >= endsAt)) { await ctx.show('生效时间无效', '请填写有效的 ISO 时间，且结束时间必须晚于开始时间。'); return null; }
  const tags = String(values.tags || '').split(',').map(item => item.trim()).filter(Boolean);
  return { conditions, action_options: actionOptions, ladder, status_code: statusCode, message_template: String(values.message_template || '').trim(), starts_at: startsAt, ends_at: endsAt, rollout_percent: rollout, tags };
}
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-policies', label: '策略管理', description: '管理员策略概览和策略列表。',
      async load(api) {
        const [overview, health, list] = await Promise.allSettled([
          api('/api/admin/policies/overview'), api('/api/admin/policies/health'),
          api('/api/admin/policies', { query: { page: runtime.adminPolicyPage || 1, limit: 30, ...(runtime.adminPolicyFilters || {}) } }),
        ]);
        const overviewData = overview.status === 'fulfilled' ? overview.value : {};
        const healthData = health.status === 'fulfilled' ? health.value : {};
        const result = list.status === 'fulfilled' ? list.value : {};
        const items = array(result.items);
        const totalPages = Math.max(1, Math.ceil(Number(result.total || 0) / Number(result.limit || 30)));
        return {
          pageToolbar: true,
          pageToolbarLayout: 'chips',
          pageToolbarLabel: '策略中心导航',
          sections: [
          { title: '策略概览', cardColumns: 4, fixedCardColumns: true, cards: [
            kpiCard({ label: '策略总数', value: Number(overviewData.policies?.total || 0), borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '已启用', value: Number(overviewData.policies?.enabled || 0), borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '阻止策略', value: Number(overviewData.policies?.deny || 0), borderFg: 'danger', valueFg: 'danger' }),
            kpiCard({ label: '允许策略', value: Number(overviewData.policies?.allow || 0), borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '近 24 小时命中', value: Number(overviewData.hits?.last_24h || 0), borderFg: 'amber', valueFg: 'amber' }),
            kpiCard({ label: '近 24 小时拦截', value: Number(overviewData.hits?.blocked_24h || 0), borderFg: Number(overviewData.hits?.blocked_24h || 0) ? 'danger' : 'line', valueFg: Number(overviewData.hits?.blocked_24h || 0) ? 'danger' : 'fg' }),
            kpiCard({ label: '待处理审批', value: Number(overviewData.pending?.approvals || 0), borderFg: Number(overviewData.pending?.approvals || 0) ? 'amber' : 'line', valueFg: Number(overviewData.pending?.approvals || 0) ? 'amber' : 'fg' }),
            kpiCard({ label: '待处理申诉', value: Number(overviewData.pending?.appeals || 0), borderFg: Number(overviewData.pending?.appeals || 0) ? 'rose' : 'line', valueFg: Number(overviewData.pending?.appeals || 0) ? 'rose' : 'fg' }),
          ], rows: [...array(overviewData.top_policies).map(item => ({ label: `高频策略：${item.policy_name || `策略 ${item.policy_id}`}`, detail: `近 24 小时 ${Number(item.hits || 0)} 次命中` })), ...array(overviewData.top_clients).map(item => ({ label: `高频客户端：${item.label || item.request_source || '未知'}`, detail: `近 24 小时 ${Number(item.hits || 0)} 次命中` })), ...array(healthData.items?.expiring).map(item => ({ label: `即将到期：${item.name || `策略 ${item.id}`}`, detail: `到期：${formatTime(item.ends_at)}` })), ...array(healthData.items?.zero_hits).map(item => ({ label: `近 30 天无命中：${item.name || `策略 ${item.id}`}`, detail: `${item.scope_type || '未知作用域'} · ${item.enabled ? '已启用' : '已停用'}` })), ...array(healthData.items?.orphans).map(item => ({ label: `失效作用域：${item.name || `策略 ${item.id}`}`, detail: item.orphan_team ? '关联 Team 不存在' : item.orphan_member ? '关联成员不存在' : '作用域异常' })), ...(overview.status === 'rejected' ? [{ label: `概览暂不可用：${overview.reason.message}` }] : []), ...(health.status === 'rejected' ? [{ label: `策略健康暂不可用：${health.reason.message}` }] : [])] },
          { title: '策略列表', tableMinWidth: 64, columns: [
            { key: 'name', label: '策略名称', ratio: 0.28 },
            { key: 'scope', label: '作用域', ratio: 0.16 },
            { key: 'action', label: '效果/动作', ratio: 0.24 },
            { key: 'hits', label: '24h 命中', ratio: 0.16 },
            { key: 'status', label: '状态', ratio: 0.16 },
          ], description: `第 ${result.page || runtime.adminPolicyPage || 1} 页 · 共 ${result.total || 0} 条`, rows: items.length ? items.map(item => ({
            label: display(item.name, item.scope_type, item.effect, item.action, item.enabled ? '启用' : '停用'),
            detail: display(item.description, `优先级 ${item.priority}`, `24小时命中 ${item.hits_24h || 0}`),
            hideDetail: true,
            cellColors: {
              name: 'fg',
              scope: 'dim',
              action: item.effect === 'deny' ? 'danger' : 'amber',
              hits: 'rose',
              status: item.enabled === false ? 'danger' : item.status === 'published' ? 'sage' : 'amber',
            },
            cells: {
              name: item.name || `策略 ${item.id}`,
              scope: item.scope_type || '全局',
              action: `${item.effect || '—'} / ${item.action || '—'}`,
              hits: `${Number(item.hits_24h || 0).toLocaleString()} 次`,
              status: `${({ published: '已发布', draft: '草稿', archived: '已归档' })[item.status] || item.status || '状态未知'}${item.enabled === false ? ' · 停用' : ''}`,
            },
            run: async ctx => {
              const detail = await api(`/api/admin/policies/${item.id}`);
              const policy = detail.policy || detail;
              const enabled = policy.enabled !== false && item.enabled !== false;
              const published = (policy.status || item.status) === 'published';
              const choice = await ctx.choose(`策略 · ${policy.name || item.name}`, [
                { label: '查看详情', value: 'detail' },
                { label: '编辑策略', value: 'edit' },
                { label: published ? '取消发布（转为草稿）' : '发布策略', value: 'publish' },
                { label: enabled ? '停用策略' : '启用策略', value: 'toggle' },
                { label: '复制策略', value: 'duplicate' },
                { label: '删除策略', value: 'delete' },
              ]);
              if (choice === 'detail') {
                await ctx.show(`策略详情 · ${item.name}`, [`策略名称：${policy.name || item.name}`, `说明：${policy.description || '无'}`, `作用域：${policy.scope_type || item.scope_type}${policy.scope_id ? ` · 对象编号 ${policy.scope_id}` : ''}`, `效果与动作：${policy.effect || item.effect || '未知'} / ${policy.action || item.action || '未知'}`, `状态：${({ published: '已发布', draft: '草稿', archived: '已归档' })[policy.status] || policy.status || '未知'} · ${enabled ? '已启用' : '已停用'}`, `优先级：${policy.priority ?? '未设置'}`, `分类：${policy.category || '未分类'}`, `拦截状态码：${policy.status_code || 403} · 灰度比例：${policy.rollout_percent ?? 100}%`, `近 24 小时命中：${policy.hits_24h ?? item.hits_24h ?? 0} 次`, `条件摘要：${Object.entries(policy.conditions || {}).map(([key, value]) => `${key.replace(/_/g, ' ')}：${Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value)}`).join('；') || '无额外条件'}`, array(policy.tags).length ? `标签：${array(policy.tags).join('、')}` : '', policy.action_options && Object.keys(policy.action_options).length ? `动作选项：${JSON.stringify(policy.action_options)}` : '', array(policy.ladder).length ? `阶梯动作：${policy.ladder.length} 级` : '', policy.starts_at && `开始时间：${formatTime(policy.starts_at)}`, policy.ends_at && `结束时间：${formatTime(policy.ends_at)}`, policy.message_template && `命中提示：${policy.message_template}`].filter(Boolean).join('\n'));
              } else if (choice === 'edit') {
                const values = await ctx.form('编辑策略', [
                  { name: 'name', label: '名称', value: policy.name || item.name || '' },
                  { name: 'description', label: '说明', value: policy.description || '' },
                  { name: 'effect', label: '效果', value: policy.effect || item.effect || 'deny', options: ['deny', 'allow'] },
                  { name: 'action', label: '动作', value: policy.action || item.action || 'block', options: ['block', 'warn', 'shadow', 'throttle', 'queue', 'downgrade', 'suspend', 'notify', 'approval', 'step_up', 'revoke_key', 'custom'] },
                  { name: 'priority', label: '优先级', value: String(policy.priority ?? item.priority ?? 100) },
                  { name: 'category', label: '分类', value: policy.category || 'combined', options: [['combined', '组合'], ['client', '客户端'], ['identity', '身份'], ['model', '模型'], ['provider', '供应商'], ['network', '网络'], ['time', '时间'], ['usage', '用量'], ['capacity', '容量'], ['content', '内容'], ['session', '会话']] },
                  { name: 'status', label: '状态', value: policy.status || 'published', options: [['published', '发布'], ['draft', '草稿'], ['archived', '归档']] },
                  { name: 'scope_type', label: '作用域', value: policy.scope_type || item.scope_type || 'team', options: [['global', '全局'], ['team', '团队'], ['member', '个人']] },
                  { name: 'scope_id', label: '作用对象 ID（全局留空）', value: policy.scope_id == null ? '' : String(policy.scope_id) },
                  { name: 'conditions', label: '条件 JSON', value: JSON.stringify(policy.conditions || {}) },
                  { name: 'status_code', label: '拦截状态码', value: String(policy.status_code || 403), options: [['403', '403 禁止'], ['429', '429 限流']] },
                  { name: 'message_template', label: '拦截提示文案（可空）', value: policy.message_template || '' },
                  { name: 'starts_at', label: '生效开始时间 ISO（可空）', value: policy.starts_at ? new Date(policy.starts_at).toISOString() : '' },
                  { name: 'ends_at', label: '生效结束时间 ISO（可空）', value: policy.ends_at ? new Date(policy.ends_at).toISOString() : '' },
                  { name: 'rollout_percent', label: '灰度比例（0-100）', value: String(policy.rollout_percent ?? 100) },
                  { name: 'tags', label: '标签（逗号分隔）', value: array(policy.tags).join(', ') },
                  { name: 'action_options', label: '动作选项 JSON', value: JSON.stringify(policy.action_options || {}) },
                  { name: 'ladder', label: '阶梯动作 JSON 数组', value: JSON.stringify(policy.ladder || []) },
                  { name: 'enabled', label: '启用', type: 'boolean', value: enabled },
                ], { description: '保存会生成新的策略版本。发布状态的策略会立即影响匹配的请求。' });
                if (!values) return;
                const advanced = await parsePolicyAdvanced(values, ctx);
                if (!advanced) return;
                if (values.scope_type !== 'global' && !String(values.scope_id || '').trim()) { await ctx.show('缺少作用对象', '团队/个人作用域需要填写作用对象 ID。'); return; }
                if (!await ctx.confirm('保存策略修改', `${values.name}\n状态：${values.status} · ${values.enabled ? '启用' : '停用'} · 灰度 ${advanced.rollout_percent}%\n作用域：${values.scope_type} ${values.scope_id || ''}\n效果：${values.effect} / ${values.action} · 状态码 ${advanced.status_code}\n生效：${advanced.starts_at ? formatTime(advanced.starts_at) : '立即'} 至 ${advanced.ends_at ? formatTime(advanced.ends_at) : '长期'}\n标签：${advanced.tags.join('、') || '无'}`)) return;
                await api(`/api/admin/policies/${item.id}`, { method: 'PUT', body: { name: values.name, description: values.description, effect: values.effect, action: values.action, priority: Number(values.priority) || 0, category: values.category, status: values.status, scope_type: values.scope_type, scope_id: values.scope_type === 'global' ? null : Number(values.scope_id), ...advanced, enabled: values.enabled === true } });
                ctx.notify('策略已保存。');
                await ctx.refresh();
              } else if (choice === 'publish') {
                if (!await ctx.confirm(published ? '取消发布策略' : '发布策略', `${policy.name || item.name}\n${published ? '取消发布后，此策略将不再生效。' : '发布后，此策略会立即参与请求匹配。'}`)) return;
                await api(`/api/admin/policies/${item.id}/${published ? 'unpublish' : 'publish'}`, { method: 'POST', body: {} });
                ctx.notify(published ? '策略已取消发布。' : '策略已发布。');
                await ctx.refresh();
              } else if (choice === 'toggle') {
                if (!await ctx.confirm(enabled ? '停用策略' : '启用策略', `${policy.name || item.name}`)) return;
                await api(`/api/admin/policies/${item.id}`, { method: 'PUT', body: { enabled: !enabled } });
                ctx.notify(`策略已${enabled ? '停用' : '启用'}。`);
                await ctx.refresh();
              } else if (choice === 'duplicate') {
                if (!await ctx.confirm('复制策略', `将「${policy.name || item.name}」复制为草稿副本？`)) return;
                await api(`/api/admin/policies/${item.id}/duplicate`, { method: 'POST', body: {} });
                ctx.notify('策略副本已创建（草稿）。');
                await ctx.refresh();
              } else if (choice === 'delete') {
                if (!await ctx.confirm('删除策略', `确认删除「${policy.name || item.name}」？`)) return;
                await api(`/api/admin/policies/${item.id}`, { method: 'DELETE' });
                ctx.notify('策略已删除。');
                await ctx.refresh();
              }
            },
          })) : [{ label: '暂无策略。' }] },
        ], actions: [
          { label: '成员状态', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-members') },
          { label: '审批队列', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-approvals') },
          { label: '命中记录', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-hits') },
          { label: '豁免与申诉', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-exceptions') },
          { label: '客户端管控', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-clients') },
          { label: '通知渠道', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-notifications') },
          { label: '策略设置', toolbar: 'page', run: ctx => ctx.navigate('admin-policy-settings') },
          { label: '新建策略', toolbar: true, run: async ctx => { const values = await ctx.form('新建策略', [
            { name: 'name', label: '名称' }, { name: 'description', label: '说明' }, { name: 'scope_type', label: '作用域', value: 'team', options: [['global', '全局'], ['team', '团队'], ['member', '个人']] }, { name: 'scope_id', label: '作用对象 ID（全局留空）' },
            { name: 'effect', label: '效果', value: 'deny', options: [['deny', '阻止'], ['allow', '允许']] }, { name: 'action', label: '动作', value: 'block', options: [['block', '阻止'], ['warn', '警告'], ['shadow', '仅记录'], ['throttle', '限流'], ['queue', '排队'], ['downgrade', '降级'], ['suspend', '暂停成员'], ['notify', '通知'], ['approval', '人工审批'], ['step_up', '二次验证'], ['revoke_key', '吊销 Key'], ['custom', '自定义']] },
            { name: 'priority', label: '优先级', value: '100' },
            { name: 'category', label: '分类', value: 'combined', options: [['combined', '组合'], ['client', '客户端'], ['identity', '身份'], ['model', '模型'], ['provider', '供应商'], ['network', '网络'], ['time', '时间'], ['usage', '用量'], ['capacity', '容量'], ['content', '内容'], ['session', '会话']] },
            { name: 'status', label: '状态', value: 'published', options: [['published', '发布（立即生效）'], ['draft', '草稿（不生效）'], ['archived', '归档']] },
            { name: 'conditions', label: '条件 JSON', value: '{}' },
            { name: 'status_code', label: '拦截状态码', value: '403', options: [['403', '403 禁止'], ['429', '429 限流']] },
            { name: 'message_template', label: '拦截提示文案（可空）' },
            { name: 'starts_at', label: '生效开始时间 ISO（可空）' },
            { name: 'ends_at', label: '生效结束时间 ISO（可空）' },
            { name: 'rollout_percent', label: '灰度比例（0-100）', value: '100' },
            { name: 'tags', label: '标签（逗号分隔，可空）' },
            { name: 'action_options', label: '动作选项 JSON', value: '{}' },
            { name: 'ladder', label: '阶梯动作 JSON 数组', value: '[]' },
            { name: 'enabled', label: '启用', type: 'boolean', value: true },
          ], { description: '发布状态的策略会立即影响匹配请求；请仔细确认作用域、条件与灰度比例。' }); if (!values) return;
          const advanced = await parsePolicyAdvanced(values, ctx);
          if (!advanced) return;
          const body = { name: values.name, description: values.description, scope_type: values.scope_type, effect: values.effect, action: values.action, category: values.category, scope_id: values.scope_type === 'global' || !values.scope_id ? null : Number(values.scope_id), priority: Number(values.priority) || 0, status: values.status || 'published', ...advanced, notify_channels: {}, enabled: values.enabled === true }; if (!await ctx.confirm('创建策略', `${body.name}\n状态：${({ published: '发布（立即生效）', draft: '草稿', archived: '归档' })[body.status] || body.status}\n作用域：${body.scope_type} ${body.scope_id || ''}\n效果：${body.effect} / ${body.action} · 状态码 ${body.status_code} · 灰度 ${body.rollout_percent}%\n生效：${body.starts_at ? formatTime(body.starts_at) : '立即'} 至 ${body.ends_at ? formatTime(body.ends_at) : '长期'}\n标签：${body.tags.join('、') || '无'}\n条件：${JSON.stringify(conditions)}`)) return; await api('/api/admin/policies', { method: 'POST', body }); ctx.notify(body.status === 'published' ? '策略已创建并发布。' : '策略已创建为草稿。'); await ctx.refresh(); } },
          { label: '策略模拟器', toolbar: true, run: async ctx => {
            const raw = await ctx.ask('策略条件 JSON', { defaultValue: '{"clients":["claude_code"]}' });
            if (!raw) return;
            let conditions;
            try { conditions = JSON.parse(raw); } catch (_) { await ctx.show('条件 JSON 无效', '请提供合法 JSON。'); return; }
            const sample = await ctx.form('模拟请求样本', [
              { name: 'client', label: '客户端', value: 'claude_code' },
              { name: 'model', label: '模型', value: 'claude-fable-5' },
              { name: 'ip', label: '来源 IP', value: '203.0.113.9' },
              { name: 'prompt', label: '提示词（可空）' },
            ], { description: '仅做匹配预览，不会写入命中记录。' });
            if (!sample) return;
            const result = await api('/api/admin/policies/preview', { method: 'POST', body: {
              policy: { name: '模拟策略', conditions, effect: 'deny', action: 'block', category: 'combined' },
              sample: { client: sample.client, model: sample.model, ip: sample.ip, prompt: sample.prompt },
            } });
            const reasons = array(result.reasons).map(reason => typeof reason === 'string' ? reason : JSON.stringify(reason));
            await ctx.show('策略模拟结果', [
              `匹配：${result.match === true ? '是' : '否'}`,
              ...reasons.slice(0, 10).map(reason => `原因：${reason}`),
              `判定：${result.decision?.effect || '—'} / ${result.decision?.action || '—'}`,
            ].join('\n'));
          } },
          { label: '搜索策略', toolbar: true, run: async ctx => { runtime.adminPolicyFilters = { ...(runtime.adminPolicyFilters || {}), q: String(await ctx.ask('策略名称或说明') || '').trim() }; runtime.adminPolicyPage = 1; await ctx.refresh(); } },
          { label: '策略筛选', toolbar: true, run: async ctx => { const current = runtime.adminPolicyFilters || {}; const values = await ctx.form('策略筛选', [
            { name: 'scope_type', label: '作用域', value: current.scope_type || '', options: [['', '全部作用域'], ['global', '全局'], ['team', '团队'], ['member', '个人']] },
            { name: 'effect', label: '效果', value: current.effect || '', options: [['', '全部效果'], ['deny', '阻止'], ['allow', '允许']] },
            { name: 'status', label: '发布状态', value: current.status || '', options: [['', '全部状态'], ['published', '已发布'], ['draft', '草稿'], ['archived', '已归档']] },
            { name: 'enabled', label: '启用状态', value: current.enabled == null ? '' : String(current.enabled), options: [['', '全部'], ['true', '已启用'], ['false', '已停用']] },
          ]); if (!values) return; runtime.adminPolicyFilters = Object.fromEntries(Object.entries({ q: current.q, scope_type: values.scope_type, effect: values.effect, status: values.status, enabled: values.enabled === '' ? '' : values.enabled === 'true' }).filter(([, value]) => value !== '' && value != null)); runtime.adminPolicyPage = 1; await ctx.refresh(); } },
          { label: '清除策略筛选', toolbar: true, disabled: !Object.keys(runtime.adminPolicyFilters || {}).length, run: async ctx => { runtime.adminPolicyFilters = {}; runtime.adminPolicyPage = 1; await ctx.refresh(); } },
          { label: '批量操作本页', toolbar: true, disabled: !items.length, run: async ctx => {
            const operation = await ctx.choose('批量策略操作', [
              { label: '启用本页全部策略', value: 'enable' }, { label: '停用本页全部策略', value: 'disable' },
              { label: '发布本页全部策略', value: 'publish' }, { label: '删除本页全部策略', value: 'delete' },
            ], { description: `将对本页 ${items.length} 条策略执行操作。` });
            if (!operation) return;
            const ids = items.map(item => item.id).filter(id => id != null);
            if (!ids.length) return;
            if (!await ctx.confirm('批量策略操作', `操作：${({ enable: '启用', disable: '停用', publish: '发布', delete: '删除' })[operation]}\n策略数量：${ids.length}\n${operation === 'delete' ? '删除不可恢复。' : '发布后立即参与请求匹配。'}`)) return;
            if (operation === 'publish') {
              const failures = [];
              for (const id of ids) { try { await api(`/api/admin/policies/${id}/publish`, { method: 'POST', body: {} }); } catch (error) { failures.push(`#${id}：${error.message || '发布失败'}`); } }
              ctx.notify(`已发布 ${ids.length - failures.length} 条策略${failures.length ? `，失败 ${failures.length} 条` : ''}。`);
              if (failures.length) await ctx.show('部分策略发布失败', failures.join('\n'));
            } else {
              const response = await api('/api/admin/policies/bulk', { method: 'POST', body: { ids, operation } });
              ctx.notify(`批量操作完成：影响 ${Number(response.affected ?? ids.length)} 条策略。`);
            }
            await ctx.refresh();
          } },
          { label: '上一页', toolbar: true, disabled: (result.page || runtime.adminPolicyPage || 1) <= 1, run: async ctx => { runtime.adminPolicyPage = Math.max(1, (runtime.adminPolicyPage || 1) - 1); await ctx.refresh(); } },
          { label: '下一页', toolbar: true, disabled: (result.page || runtime.adminPolicyPage || 1) >= totalPages, run: async ctx => { runtime.adminPolicyPage = Math.min(totalPages, (runtime.adminPolicyPage || 1) + 1); await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
