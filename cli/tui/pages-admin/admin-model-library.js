'use strict';
const { kpiCard, itemsOf, display } = require('./shared');
module.exports = (runtime, adminOnly) => (adminOnly({
      id: 'admin-model-library', label: '模型库管理', description: '管理员模型库视图。',
      async load(api) {
        const payload = await api('/api/admin/model-library');
        const items = itemsOf(payload);
        const enabledCount = items.filter(item => item.enabled !== false).length;
        const disabledCount = items.length - enabledCount;
        return {
          sections: [{
            title: '模型库管理',
            actionLayout: 'chips',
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
            rows: items.length ? items.map(item => ({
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
            })) : [{ label: '暂无模型库管理数据。' }],
          }],
          actions: [{ label: '↻ 刷新', run: ctx => ctx.refresh() }],
        };
      },
    }));
