'use strict';
const { text, formatBigNumber, formatCost } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'home', label: '首页', description: '控制台首页摘要。',
      async load(api) {
        const data = await api('/api/user/stats', { query: { days: 30 } });
        const summary = data && data.summary || {};
        return { sections: [{ title: '统计摘要', cards: [
          { label: '请求', value: text(summary.total_requests, '0') },
          { label: 'Token 用量', value: formatBigNumber(summary.total_tokens) },
          { label: '费用（积分）', value: `${formatCost(summary.total_cost)} 积分` },
          { label: '平均响应时间', value: `${Math.round(Number(summary.avg_latency || 0))} 毫秒` },
        ], rows: [{ label: '最近 30 天的账户用量与模型统计。' }] }], actions: [{ label: '刷新', run: ctx => ctx.refresh() }] };
      },
    });
