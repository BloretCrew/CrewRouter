'use strict';
const { kpiCard, itemsOf, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-model-library', label: '模型库管理', description: '管理员模型库视图。',
      async load(api) {
        const payload = await api('/api/admin/model-library');
        const items = itemsOf(payload);
        const enabledCount = items.filter(item => item.enabled !== false).length;
        const disabledCount = items.length - enabledCount;
        const search = String(runtime.adminMLSearch || '').trim().toLowerCase();
        const visible = items.filter(item => !search || [item.name, item.id, item.series, item.provider_name].some(v => String(v || '').toLowerCase().includes(search)));
        return {
          pageToolbar: true,
          pageToolbarLayout: 'chips',
          pageToolbarLabel: '管理入口',
          sections: [{
            title: '模型库管理',
            toolbar: true,
            actionLayout: 'chips',
            cardColumns: 3,
            fixedCardColumns: true,
            cards: [
              kpiCard({ label: '模型总数', value: String(items.length), borderFg: 'rose', valueFg: 'rose' }),
              kpiCard({ label: '已启用', value: String(enabledCount), borderFg: 'sage', valueFg: 'sage' }),
              kpiCard({ label: '已停用', value: String(disabledCount), borderFg: disabledCount ? 'danger' : 'line', valueFg: disabledCount ? 'danger' : 'mute' }),
            ],
            tableMinWidth: 60,
            columns: [
              { key: 'name', label: '模型名称', ratio: 0.34 },
              { key: 'series', label: '系列', ratio: 0.2 },
              { key: 'provider', label: '供应商', ratio: 0.3 },
              { key: 'status', label: '状态', ratio: 0.16 },
            ],
            rows: visible.length ? visible.map(item => ({
              label: display(item.name, item.id, item.provider_name),
              detail: display(item.series, item.enabled === false ? '停用' : '启用', item.description),
              hideDetail: true,
              cellColors: { name: 'fg', series: 'rose', provider: 'dim', status: item.enabled === false ? 'danger' : 'sage' },
              cells: {
                name: item.name || item.id || '未知模型',
                series: item.series || '未分类',
                provider: item.provider_name || '—',
                status: item.enabled === false ? '已停用' : '已启用',
              },
              run: async ctx => {
                const enabled = item.enabled !== false;
                const choice = await ctx.choose(`模型 · ${item.name || item.id}`, [
                  { label: enabled ? '停用模型' : '启用模型', value: 'toggle' },
                  { label: '前往完整模型管理', value: 'models' },
                ]);
                if (choice === 'toggle') {
                  await api(`/api/admin/models/${encodeURIComponent(item.id)}`, { method: 'PUT', body: { enabled: !enabled } });
                  ctx.notify(`模型已${enabled ? '停用' : '启用'}。`);
                  await ctx.refresh();
                } else if (choice === 'models') {
                  await ctx.navigate('admin-models');
                }
              },
            })) : [{ label: '暂无模型库管理数据。' }],
          }],
          actions: [
            { label: '模型管理', toolbar: 'page', run: ctx => ctx.navigate('admin-models') },
            { label: '供应商管理', toolbar: 'page', run: ctx => ctx.navigate('providers') },
            { label: '供应商标签', toolbar: 'page', run: ctx => ctx.navigate('provider-tags') },
            { label: '团队管理', toolbar: 'page', run: ctx => ctx.navigate('admin-teams') },
            { label: search ? `搜索：${runtime.adminMLSearch}` : '搜索模型', toolbar: true, run: async ctx => { runtime.adminMLSearch = String(await ctx.ask('搜索模型、系列或供应商', { defaultValue: runtime.adminMLSearch || '' }) || '').trim(); await ctx.refresh(); } },
            ...(search ? [{ label: '清除搜索', toolbar: true, run: async ctx => { runtime.adminMLSearch = ''; await ctx.refresh(); } }] : []),
            { label: '↻ 刷新', run: ctx => ctx.refresh() },
          ],
        };
      },
    }));
