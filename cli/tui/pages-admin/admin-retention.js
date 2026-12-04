'use strict';
const { runRetentionTask } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-retention', label: '数据保留', description: '配置数据压缩、清除与聚合，并可预览或启动保留任务。',
      async load(api) {
        const data = await api('/api/admin/retention-config');
        const values = data || {};
        const fields = [
          ['compress_days', '压缩天数'], ['compress_size_gb', '压缩大小（GB）'],
          ['purge_days', '清除天数'], ['purge_size_gb', '清除大小（GB）'],
          ['provider_quota_days', '供应商额度明细保留天数'],
        ];
        const describe = (key, value) => key === 'agg_enabled' ? (value ? '启用' : '关闭') : `${value}${key.endsWith('_gb') ? ' GB' : ' 天'}`;
        return { sections: [
          { title: '压缩阈值', description: '后台按时间或表大小任一条件达到时触发；压缩保留记录但回收存储空间。输入 0 表示禁用对应条件。', rows: [{ label: `按时间：${describe('compress_days', values.compress_days)}` }, { label: `按表大小：${describe('compress_size_gb', values.compress_size_gb)}` }] },
          { title: '清除阈值', description: '后台按时间或表大小任一条件达到时删除历史数据；删除阈值为 0 表示不自动删除。', rows: [{ label: `按时间：${describe('purge_days', values.purge_days)}` }, { label: `按表大小：${describe('purge_size_gb', values.purge_size_gb)}` }] },
          { title: '其他保留配置', rows: [{ label: `${fields[4][1]}：${describe('provider_quota_days', values.provider_quota_days)}`, detail: '供应商额度历史明细保留天数；每日额度聚合数据长期保留。' }, { label: `每日聚合：${describe('agg_enabled', values.agg_enabled)}` }] },
          { title: '任务状态', rows: [{ label: '压缩/清除任务在后台运行；可先用 dry-run 预览（不会修改或删除数据），完成后显示影响记录数。', detail: '同一实例已有保留任务运行时，服务器会拒绝启动新任务。' }] },
        ], actions: [
          { label: '编辑保留配置', run: async ctx => {
            const formFields = fields.map(([name, label]) => ({ name, label, value: String(values[name] ?? 0) }));
            formFields.push({ name: 'agg_enabled', label: '启用每日聚合', type: 'boolean', value: values.agg_enabled === true });
            const form = await ctx.form('编辑数据保留配置', formFields, { description: '压缩/清除按时间或表大小任一条件触发；0 可禁用条件。' });
            if (!form) return;
            const parsed = {};
            for (const [name, label] of fields) { const value = Number(form[name]); if (!Number.isInteger(value) || value < 0 || value > 3650 && name !== 'compress_size_gb' && name !== 'purge_size_gb' || (name.endsWith('_gb') && value > 1024)) { await ctx.show('配置无效', `${label} 必须是允许范围内的非负整数。`); return; } parsed[name] = value; }
            if (parsed.compress_days && parsed.purge_days && parsed.compress_days >= parsed.purge_days) { await ctx.show('配置无效', '压缩天数必须小于清除天数。'); return; }
            if (parsed.compress_size_gb && parsed.purge_size_gb && parsed.compress_size_gb >= parsed.purge_size_gb) { await ctx.show('配置无效', '压缩大小必须小于清除大小。'); return; }
            parsed.agg_enabled = form.agg_enabled === true;
            if (!await ctx.confirm('保存数据保留配置', `压缩：${parsed.compress_days} 天 / ${parsed.compress_size_gb} GB\n清除：${parsed.purge_days} 天 / ${parsed.purge_size_gb} GB\n供应商额度明细：${parsed.provider_quota_days} 天\n每日聚合：${parsed.agg_enabled ? '启用' : '关闭'}`)) return;
            await api('/api/admin/retention-config', { method: 'PUT', body: parsed }); ctx.notify('数据保留配置已保存。'); await ctx.refresh();
          } },
          ...[['compress', '压缩'], ['purge', '清除']].flatMap(([kind, label]) => [
            { label: `预览${label}（dry-run）`, run: ctx => runRetentionTask(api, ctx, kind, true) },
            { label: `立即执行${label}`, run: ctx => runRetentionTask(api, ctx, kind, false) },
          ]),
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    }));
