'use strict';
const { formatTime, array, display } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'audit-logs', label: '操作日志', description: '查看当前账号的操作记录。',
      async load(api) {
        const page = runtime.userAuditPage || 1;
        const resourceType = runtime.userAuditResourceType || '';
        const data = await api('/api/user/audit-logs', { query: { page, limit: 50, resource_type: resourceType } });
        const items = array(data && data.items);
        const total = Number(data.total || 0);
        const currentPage = Number(data.page || page);
        const totalPages = Math.max(1, Math.ceil(total / Number(data.limit || 50)));
        const actionLabel = value => ({ api_key: 'API Key 操作', 'api_key.create': '创建 API Key', 'api_key.update': '更新 API Key', 'api_key.delete': '删除 API Key', 'api_key.toggle': '启用/停用 API Key', 'api_key.models': '更新模型绑定', 'api_key.signature': '更新签名', 'auth.login': '登录', 'auth.login_2fa': '双重验证登录', 'auth.logout': '退出登录', 'user.settings': '更新个人设置', 'user.avatar': '更新头像', 'user.redeem': '兑换充值码', 'user.provider_create': '创建供应商', 'user.provider_update': '更新供应商', 'user.provider_delete': '删除供应商', 'user.model_create': '创建模型', 'user.model_update': '更新模型', 'user.model_delete': '删除模型' })[value] || String(value || '未知操作').replace(/[._]/g, ' ');
        const resourceLabel = value => ({ api_key: 'API Key', auth: '认证', user: '账户', provider: '供应商', model: '模型', team: '团队', policy: '策略' })[value] || (value ? String(value) : '全部资源');
        const rows = items.map(item => {
          const detailLines = [
            item.description && `说明：${item.description}`,
            item.resource_type && `目标：${resourceLabel(item.resource_type)}${item.resource_id ? ` #${item.resource_id}` : ''}`,
            item.status != null && `结果：HTTP ${item.status}`,
            item.duration_ms != null && `耗时：${item.duration_ms} 毫秒`,
            item.ip_address && `IP 地址：${item.ip_address}`,
            item.details && `详细信息：${typeof item.details === 'string' ? item.details : Object.entries(item.details).map(([key, value]) => `${key.replace(/_/g, ' ')}=${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' · ')}`,
          ].filter(Boolean);
          const detailText = detailLines.join('\n') || '没有额外说明。';
          const statusCode = Number(item.status);
          const statusFg = statusCode >= 400 ? 'danger' : statusCode >= 300 ? 'amber' : 'sage';
          return {
            label: display(formatTime(item.created_at), actionLabel(item.action)),
            detail: detailText,
            hideDetail: true,
            cellColors: {
              time: 'dim',
              action: 'fg',
              target: 'rose',
              status: item.status != null ? statusFg : 'dim',
              duration: 'dim',
            },
            cells: {
              time: formatTime(item.created_at),
              action: actionLabel(item.action),
              target: item.resource_type ? `${resourceLabel(item.resource_type)}${item.resource_id ? ` #${item.resource_id}` : ''}` : '—',
              status: item.status != null ? `HTTP ${item.status}` : '—',
              duration: item.duration_ms != null ? `${item.duration_ms}ms` : '—',
            },
            run: async ctx => { await ctx.show(`操作日志 · ${actionLabel(item.action)}`, detailText); },
          };
        });
        const filters = `操作：${resourceLabel(resourceType)}`;
        return { sections: [{
          title: '操作日志',
          toolbar: true,
          actionLayout: 'chips',
          tableMinWidth: 64,
          columns: [
            { key: 'time', label: '时间', ratio: 0.22 },
            { key: 'action', label: '操作', ratio: 0.28 },
            { key: 'target', label: '目标', ratio: 0.24 },
            { key: 'status', label: '结果', ratio: 0.14 },
            { key: 'duration', label: '耗时', ratio: 0.12 },
          ],
          description: `第 ${currentPage}/${totalPages} 页 · 共 ${total} 条 · ${filters}`,
          rows: rows.length ? rows : [{ label: '暂无操作日志。' }],
        }], actions: [
          { label: '筛选操作', toolbar: true, run: async ctx => { const options = [['', '全部操作'], ['api_key', 'API Key'], ['cokey', 'Co-Key'], ['user', '用户'], ['auth', '认证'], ['provider', '供应商'], ['model', '模型']]; const value = await ctx.choose('操作类型', options.map(([id, label]) => ({ label, value: id })), { description: `当前：${resourceLabel(resourceType)}` }); if (value !== null) { runtime.userAuditResourceType = value; runtime.userAuditPage = 1; await ctx.refresh(); } } },
          { label: '上一页', toolbar: true, disabled: currentPage <= 1, run: async ctx => { runtime.userAuditPage = Math.max(1, currentPage - 1); await ctx.refresh(); } },
          { label: '下一页', toolbar: true, disabled: currentPage >= totalPages, run: async ctx => { runtime.userAuditPage = Math.min(totalPages, currentPage + 1); await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    });
