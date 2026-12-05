'use strict';
const { kpiCard, formatTime, array, display, fs, path } = require('./shared');

async function choosePolicyScope(ctx, api, current = {}) {
  const type = await ctx.choose('选择策略作用域', [
    { label: '全局（应用于所有请求）', value: 'global' },
    { label: '团队', value: 'team' },
    { label: '成员', value: 'member' },
  ], { description: current.scope_id ? `当前作用对象编号：${current.scope_id}` : '全局策略对所有请求生效；团队/成员策略只作用于对应对象。' });
  if (type === null) return null;
  if (type === 'global') return { scope_type: 'global', scope_id: null };
  const [teamsResult, usersResult] = await Promise.allSettled([
    api('/api/admin/policy-teams'),
    api('/api/admin/policy-users', { query: { limit: 500 } }),
  ]);
  const teams = array(teamsResult.status === 'fulfilled' ? teamsResult.value : []);
  const users = array(usersResult.status === 'fulfilled' && usersResult.value ? usersResult.value.items : []);
  const options = type === 'team'
    ? teams.map(team => ({ label: display(team.name || `Team ${team.id}`, `#${team.id}`, team.is_personal ? '个人 Team' : ''), value: String(team.id) }))
    : users.map(user => ({ label: display(user.username || `用户 ${user.id}`, user.email, `#${user.id}`), value: String(user.id) }));
  if (!options.length) { await ctx.show(type === 'team' ? '暂无可用团队' : '暂无可用成员', '无法读取作用对象列表，请稍后重试。'); return null; }
  const picked = await ctx.choose(type === 'team' ? '选择团队' : '选择成员', options);
  if (picked === null) return null;
  return { scope_type: type, scope_id: Number(picked) };
}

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
        const [overview, health, list, groupsResult, tagsResult] = await Promise.allSettled([
          api('/api/admin/policies/overview'), api('/api/admin/policies/health'),
          api('/api/admin/policies', { query: { page: runtime.adminPolicyPage || 1, limit: 30, ...(runtime.adminPolicyFilters || {}) } }),
          api('/api/admin/policy-groups'), api('/api/admin/policy-tags'),
        ]);
        const overviewData = overview.status === 'fulfilled' ? overview.value : {};
        const healthData = health.status === 'fulfilled' ? health.value : {};
        const result = list.status === 'fulfilled' ? list.value : {};
        const groups = groupsResult.status === 'fulfilled' ? array(groupsResult.value) : [];
        const policyTags = tagsResult.status === 'fulfilled' ? array(tagsResult.value) : [];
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
          { title: '策略列表', tableMinWidth: 68, columns: [
            { key: 'name', label: '策略名称', ratio: 0.22 },
            { key: 'group', label: '分组 / 标签', ratio: 0.17 },
            { key: 'scope', label: '作用域', ratio: 0.13 },
            { key: 'action', label: '效果/动作', ratio: 0.2 },
            { key: 'hits', label: '24h 命中', ratio: 0.12 },
            { key: 'status', label: '状态', ratio: 0.16 },
          ], description: `第 ${result.page || runtime.adminPolicyPage || 1} 页 · 共 ${result.total || 0} 条`, rows: items.length ? items.map(item => ({
            label: display(item.name, item.scope_type, item.effect, item.action, item.enabled ? '启用' : '停用'),
            detail: display(item.description, `优先级 ${item.priority}`, `24小时命中 ${item.hits_24h || 0}`),
            hideDetail: true,
            cellColors: {
              name: 'fg',
              group: 'rose',
              scope: 'dim',
              action: item.effect === 'deny' ? 'danger' : 'amber',
              hits: 'rose',
              status: item.enabled === false ? 'danger' : item.status === 'published' ? 'sage' : 'amber',
            },
            cells: {
              name: item.name || `策略 ${item.id}`,
              group: display(item.group_name || '未分组', array(item.tags).join('、')),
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
                { label: '版本历史与回滚', value: 'versions' },
                { label: '删除策略', value: 'delete' },
              ]);
              if (choice === 'detail') {
                await ctx.show(`策略详情 · ${item.name}`, [`策略名称：${policy.name || item.name}`, `说明：${policy.description || '无'}`, `作用域：${policy.scope_type || item.scope_type}${policy.scope_id ? ` · 对象编号 ${policy.scope_id}` : ''}`, `效果与动作：${policy.effect || item.effect || '未知'} / ${policy.action || item.action || '未知'}`, `状态：${({ published: '已发布', draft: '草稿', archived: '已归档' })[policy.status] || policy.status || '未知'} · ${enabled ? '已启用' : '已停用'}`, `优先级：${policy.priority ?? '未设置'}`, `分类：${policy.category || '未分类'}`, `分组：${policy.group_name || '未分组'}${array(policy.tags).length ? ` · 标签 ${array(policy.tags).join('、')}` : ''}`, `拦截状态码：${policy.status_code || 403} · 灰度比例：${policy.rollout_percent ?? 100}%`, `近 24 小时命中：${policy.hits_24h ?? item.hits_24h ?? 0} 次`, `条件摘要：${Object.entries(policy.conditions || {}).map(([key, value]) => `${key.replace(/_/g, ' ')}：${Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value)}`).join('；') || '无额外条件'}`, array(policy.tags).length ? `标签：${array(policy.tags).join('、')}` : '', policy.action_options && Object.keys(policy.action_options).length ? `动作选项：${JSON.stringify(policy.action_options)}` : '', array(policy.ladder).length ? `阶梯动作：${policy.ladder.length} 级` : '', policy.starts_at && `开始时间：${formatTime(policy.starts_at)}`, policy.ends_at && `结束时间：${formatTime(policy.ends_at)}`, policy.message_template && `命中提示：${policy.message_template}`].filter(Boolean).join('\n'));
              } else if (choice === 'edit') {
                const scope = await choosePolicyScope(ctx, api, { scope_type: policy.scope_type || item.scope_type, scope_id: policy.scope_id ?? item.scope_id });
                if (!scope) return;
                const values = await ctx.form('编辑策略', [
                  { name: 'name', label: '名称', value: policy.name || item.name || '' },
                  { name: 'description', label: '说明', value: policy.description || '' },
                  { name: 'effect', label: '效果', value: policy.effect || item.effect || 'deny', options: ['deny', 'allow'] },
                  { name: 'action', label: '动作', value: policy.action || item.action || 'block', options: ['block', 'warn', 'shadow', 'throttle', 'queue', 'downgrade', 'suspend', 'notify', 'approval', 'step_up', 'revoke_key', 'custom'] },
                  { name: 'priority', label: '优先级', value: String(policy.priority ?? item.priority ?? 100) },
                  { name: 'category', label: '分类', value: policy.category || 'combined', options: [['combined', '组合'], ['client', '客户端'], ['identity', '身份'], ['model', '模型'], ['provider', '供应商'], ['network', '网络'], ['time', '时间'], ['usage', '用量'], ['capacity', '容量'], ['content', '内容'], ['session', '会话']] },
                  { name: 'group_id', label: '分组', value: policy.group_id == null ? '' : String(policy.group_id), options: [['', '未分组'], ...groups.map(group => [String(group.id), group.name])] },
                  { name: 'status', label: '状态', value: policy.status || 'published', options: [['published', '发布'], ['draft', '草稿'], ['archived', '归档']] },
                  { name: 'scope_type', label: '作用域', value: scope.scope_type, options: [['global', '全局'], ['team', '团队'], ['member', '个人']] },
                  { name: 'scope_id', label: '作用对象 ID（全局留空）', value: scope.scope_id == null ? '' : String(scope.scope_id) },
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
                await api(`/api/admin/policies/${item.id}`, { method: 'PUT', body: { name: values.name, description: values.description, effect: values.effect, action: values.action, priority: Number(values.priority) || 0, category: values.category, group_id: values.group_id ? Number(values.group_id) : null, status: values.status, scope_type: values.scope_type, scope_id: values.scope_type === 'global' ? null : Number(values.scope_id), ...advanced, enabled: values.enabled === true } });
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
              } else if (choice === 'versions') {
                const versions = array(await api(`/api/admin/policies/${item.id}/versions`));
                if (!versions.length) { await ctx.show('版本历史', '该策略暂无历史版本。'); return; }
                const picked = await ctx.choose(`版本历史 · ${policy.name || item.name}`, [
                  { label: `当前版本 v${policy.version ?? '?'}（不回滚）`, value: '' },
                  ...versions.map(version => ({ label: `v${version.version} · ${version.change_summary || '无摘要'} · ${formatTime(version.created_at)}`, value: String(version.version) })),
                ], { description: `共 ${versions.length} 个历史版本；选择要回滚到的版本。回滚会生成新的当前版本。` });
                if (!picked) return;
                if (!await ctx.confirm('回滚策略版本', `${policy.name || item.name}\n回滚到 v${picked}？回滚前的当前配置会保留为历史版本。`)) return;
                await api(`/api/admin/policies/${item.id}/rollback/${encodeURIComponent(picked)}`, { method: 'POST', body: {} });
                ctx.notify(`策略已回滚到 v${picked}。`); await ctx.refresh();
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
          { label: '新建策略', toolbar: true, run: async ctx => { const scope = await choosePolicyScope(ctx, api, { scope_type: 'team', scope_id: null }); if (!scope) return; const values = await ctx.form('新建策略', [
            { name: 'name', label: '名称' }, { name: 'description', label: '说明' }, { name: 'scope_type', label: '作用域', value: scope.scope_type, options: [['global', '全局'], ['team', '团队'], ['member', '个人']] }, { name: 'scope_id', label: '作用对象 ID（全局留空）', value: scope.scope_id == null ? '' : String(scope.scope_id) },
            { name: 'effect', label: '效果', value: 'deny', options: [['deny', '阻止'], ['allow', '允许']] }, { name: 'action', label: '动作', value: 'block', options: [['block', '阻止'], ['warn', '警告'], ['shadow', '仅记录'], ['throttle', '限流'], ['queue', '排队'], ['downgrade', '降级'], ['suspend', '暂停成员'], ['notify', '通知'], ['approval', '人工审批'], ['step_up', '二次验证'], ['revoke_key', '吊销 Key'], ['custom', '自定义']] },
            { name: 'priority', label: '优先级', value: '100' },
            { name: 'category', label: '分类', value: 'combined', options: [['combined', '组合'], ['client', '客户端'], ['identity', '身份'], ['model', '模型'], ['provider', '供应商'], ['network', '网络'], ['time', '时间'], ['usage', '用量'], ['capacity', '容量'], ['content', '内容'], ['session', '会话']] },
            { name: 'group_id', label: '分组', value: '', options: [['', '未分组'], ...groups.map(group => [String(group.id), group.name])] },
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
          const body = { name: values.name, description: values.description, scope_type: values.scope_type, effect: values.effect, action: values.action, category: values.category, group_id: values.group_id ? Number(values.group_id) : null, scope_id: values.scope_type === 'global' || !values.scope_id ? null : Number(values.scope_id), priority: Number(values.priority) || 0, status: values.status || 'published', ...advanced, notify_channels: {}, enabled: values.enabled === true }; if (!await ctx.confirm('创建策略', `${body.name}\n状态：${({ published: '发布（立即生效）', draft: '草稿', archived: '归档' })[body.status] || body.status}\n作用域：${body.scope_type} ${body.scope_id || ''}\n效果：${body.effect} / ${body.action} · 状态码 ${body.status_code} · 灰度 ${body.rollout_percent}%\n生效：${body.starts_at ? formatTime(body.starts_at) : '立即'} 至 ${body.ends_at ? formatTime(body.ends_at) : '长期'}\n标签：${body.tags.join('、') || '无'}\n条件：${JSON.stringify(advanced.conditions)}`)) return; await api('/api/admin/policies', { method: 'POST', body }); ctx.notify(body.status === 'published' ? '策略已创建并发布。' : '策略已创建为草稿。'); await ctx.refresh(); } },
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
            { name: 'group_id', label: '分组', value: current.group_id || '', options: [['', '全部分组'], ...groups.map(group => [String(group.id), group.name])] },
            { name: 'tag', label: '标签', value: current.tag || '', options: [['', '全部标签'], ...policyTags.map(item => [item.tag, `${item.tag}（${item.count || 0}）`])] },
            { name: 'effect', label: '效果', value: current.effect || '', options: [['', '全部效果'], ['deny', '阻止'], ['allow', '允许']] },
            { name: 'status', label: '发布状态', value: current.status || '', options: [['', '全部状态'], ['published', '已发布'], ['draft', '草稿'], ['archived', '已归档']] },
            { name: 'enabled', label: '启用状态', value: current.enabled == null ? '' : String(current.enabled), options: [['', '全部'], ['true', '已启用'], ['false', '已停用']] },
          ]); if (!values) return; runtime.adminPolicyFilters = Object.fromEntries(Object.entries({ q: current.q, scope_type: values.scope_type, group_id: values.group_id, tag: values.tag, effect: values.effect, status: values.status, enabled: values.enabled === '' ? '' : values.enabled === 'true' }).filter(([, value]) => value !== '' && value != null)); runtime.adminPolicyPage = 1; await ctx.refresh(); } },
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
          { label: '从模板创建策略', toolbar: 'page', run: async ctx => {
            const templates = array(await api('/api/admin/policies/templates'));
            if (!templates.length) { await ctx.show('暂无模板', '服务器未返回策略模板。'); return; }
            const key = await ctx.choose('选择策略模板', templates.map(template => ({ label: `${template.name}${template.description ? ` · ${template.description}` : ''}`, value: template.key })), { description: '模板会创建一个立即发布并启用的策略。' });
            if (key === null) return;
            const template = templates.find(item => item.key === key);
            const scope = await choosePolicyScope(ctx, api, { scope_type: template.scope_type || 'team', scope_id: null });
            if (!scope) return;
            const name = await ctx.ask('策略名称', { defaultValue: template.name || '' });
            if (name === null) return;
            const finalName = String(name).trim() || template.name;
            if (!await ctx.confirm('从模板创建策略', `${finalName}\n模板：${template.name}\n作用域：${scope.scope_type}${scope.scope_id ? ` #${scope.scope_id}` : ''}\n状态：发布并启用`)) return;
            await api('/api/admin/policies/from-template', { method: 'POST', body: { key, name: finalName, scope_type: scope.scope_type, scope_id: scope.scope_id } });
            ctx.notify('已从模板创建策略。'); await ctx.refresh();
          } },
          { label: '策略分组管理', toolbar: 'page', run: async ctx => {
            for (;;) {
              const groups = array(await api('/api/admin/policy-groups').catch(() => []));
              const action = await ctx.choose('策略分组管理', [
                { label: `查看分组（${groups.length} 个）`, value: 'list' },
                { label: '创建分组', value: 'create' },
                ...(groups.length ? [{ label: '编辑分组', value: 'edit' }, { label: '删除分组', value: 'delete' }] : []),
                { label: '完成', value: 'done' },
              ], { description: groups.length ? groups.map(group => `${group.name}（${group.policy_count || 0} 条策略）`).join(' · ') : '暂无分组；分组只用于归类策略，不影响执行。' });
              if (!action || action === 'done') break;
              if (action === 'list') {
                await ctx.show('策略分组', groups.length ? groups.map(group => `${group.name} · ${group.policy_count || 0} 条策略${group.description ? ` · ${group.description}` : ''}`).join('\n') : '暂无分组。');
                continue;
              }
              if (action === 'create') {
                const values = await ctx.form('创建策略分组', [{ name: 'name', label: '名称' }, { name: 'description', label: '描述（可选）' }]);
                if (!values || !String(values.name || '').trim()) continue;
                if (!await ctx.confirm('创建策略分组', String(values.name).trim())) continue;
                await api('/api/admin/policy-groups', { method: 'POST', body: { name: String(values.name).trim(), description: String(values.description || '').trim(), team_id: null } });
                ctx.notify('策略分组已创建。');
                continue;
              }
              if (action === 'edit') {
                const picked = await ctx.choose('选择要编辑的分组', groups.map(group => ({ label: `${group.name}（${group.policy_count || 0} 条）`, value: group.id })));
                if (picked === null) continue;
                const group = groups.find(item => String(item.id) === String(picked));
                const values = await ctx.form('编辑策略分组', [{ name: 'name', label: '名称', value: group.name }, { name: 'description', label: '描述', value: group.description || '' }]);
                if (!values || !await ctx.confirm('保存策略分组', String(values.name || group.name))) continue;
                await api(`/api/admin/policy-groups/${encodeURIComponent(group.id)}`, { method: 'PUT', body: { name: values.name, description: values.description } });
                ctx.notify('策略分组已更新。');
                continue;
              }
              if (action === 'delete') {
                const picked = await ctx.choose('选择要删除的分组', groups.map(group => ({ label: `${group.name}（${group.policy_count || 0} 条）`, value: group.id })));
                if (picked === null) continue;
                const group = groups.find(item => String(item.id) === String(picked));
                if (!await ctx.confirm('删除策略分组', `删除「${group.name}」？分组内策略不会被删除，只会失去分组。`)) continue;
                await api(`/api/admin/policy-groups/${encodeURIComponent(group.id)}`, { method: 'DELETE' });
                ctx.notify('策略分组已删除。');
                continue;
              }
            }
            await ctx.refresh();
          } },
          { label: '导出策略 JSON', toolbar: 'page', run: async ctx => {
            const data = await api('/api/admin/policies/export');
            const policies = array(data && data.policies);
            const destination = String(await ctx.ask('策略 JSON 保存路径', { defaultValue: path.join(process.cwd(), 'policies-export.json'), description: '导出包含策略条件与动作配置，不含密钥。' }) || '').trim();
            if (!destination) return;
            if (!path.isAbsolute(destination)) { await ctx.show('导出失败', '请填写绝对路径，避免文件保存位置不明确。'); return; }
            const absolutePath = path.resolve(destination);
            if (await fs.access(absolutePath).then(() => true).catch(() => false)) {
              if (!await ctx.confirm('覆盖已有文件', `${absolutePath} 已存在，是否覆盖？`)) return;
            }
            await fs.writeFile(absolutePath, JSON.stringify({ ...data, policies }, null, 2), { encoding: 'utf8', flag: 'w', mode: 0o600 });
            await fs.chmod(absolutePath, 0o600);
            ctx.notify(`已导出 ${policies.length} 条策略：${absolutePath}`);
          } },
          { label: '从 JSON 导入策略', toolbar: 'page', run: async ctx => {
            const source = String(await ctx.ask('策略 JSON 文件路径', { description: '支持策略导出文件或策略数组；单次最多 200 条。' }) || '').trim();
            if (!source) return;
            if (!path.isAbsolute(source)) { await ctx.show('导入失败', '请填写绝对路径，避免读取位置不明确。'); return; }
            let parsed;
            try { parsed = JSON.parse(await fs.readFile(path.resolve(source), 'utf8')); }
            catch (error) { await ctx.show('读取失败', error.message || '无法读取或解析策略 JSON。'); return; }
            const policies = Array.isArray(parsed) ? parsed : array(parsed && parsed.policies);
            if (!policies.length) { await ctx.show('没有可导入的策略', '文件不包含 policies 数组。'); return; }
            if (policies.length > 200) { await ctx.show('数量过多', '单次最多导入 200 条策略。'); return; }
            const preview = await api('/api/admin/policies/import', { method: 'POST', body: { policies, dry_run: true } });
            const results = array(preview && preview.results);
            const failed = results.filter(item => !item.ok);
            await ctx.show('导入预览', [
              `文件：${path.basename(source)}`,
              `可导入：${results.length - failed.length} 条`,
              ...(failed.length ? [`无法导入：${failed.length} 条`, ...failed.slice(0, 8).map(item => `#${Number(item.index) + 1} ${item.name || ''}：${item.error || '失败'}`)] : []),
            ].join('\n'));
            if (!results.length || !await ctx.confirm('导入策略', `将导入 ${policies.length} 条策略；同作用域同名策略会跳过。`)) return;
            const result = await api('/api/admin/policies/import', { method: 'POST', body: { policies, dry_run: false } });
            const imported = array(result && result.results);
            const failures = imported.filter(item => !item.ok);
            ctx.notify(`导入完成：成功 ${imported.filter(item => item.ok).length} 条${failures.length ? `，失败 ${failures.length} 条` : ''}。`);
            if (failures.length) await ctx.show('导入结果', failures.map(item => `#${Number(item.index) + 1} ${item.name || ''}：${item.error || '失败'}`).join('\n'));
            await ctx.refresh();
          } },
          { label: '上一页', toolbar: true, disabled: (result.page || runtime.adminPolicyPage || 1) <= 1, run: async ctx => { runtime.adminPolicyPage = Math.max(1, (runtime.adminPolicyPage || 1) - 1); await ctx.refresh(); } },
          { label: '下一页', toolbar: true, disabled: (result.page || runtime.adminPolicyPage || 1) >= totalPages, run: async ctx => { runtime.adminPolicyPage = Math.min(totalPages, (runtime.adminPolicyPage || 1) + 1); await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
