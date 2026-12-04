'use strict';
const { text, kpiCard, formatBigNumber, array } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'leaderboard', label: '排行榜', description: '查看全站用户使用数据排行。',
      async load(api) {
        const days = runtime.leaderboardDays || 30;
        const sort = runtime.leaderboardSort || 'tokens';
        const data = await api('/api/user/leaderboard', { query: { days, sort } });
        const items = array(data && data.leaderboard);
        const sortLabels = { tokens: 'Token 数', requests: '请求数', points: '消耗积分', cache: '缓存命中率', balance: '当前余额' };
        const currentUserRank = Number(data && data.currentUserRank) || 0;
        const totalUsers = Number(data && data.totalUsers) || items.length;
        const podiumCards = items.slice(0, 3).map((item, index) => {
          const rank = Number(item.rank) > 0 ? Number(item.rank) : index + 1;
          const medal = ['★', '◆', '●'][index] || `#${rank}`;
          const borderFg = index === 0 ? 'amber' : index === 1 ? 'rose' : 'sage';
          return kpiCard({
            label: `${medal} 第 ${rank} 名${item.isCurrentUser ? ' (我)' : ''}`,
            value: item.username || '未知用户',
            detail: `${formatBigNumber(item.totalTokens)} Token · ${Number(item.totalRequests || 0).toLocaleString()} 次 · ${Number(item.totalPoints || 0).toFixed(2)} 积分`,
            borderFg,
            valueFg: borderFg,
          });
        });
        return { sections: [
          { title: '排行榜', toolbar: true, toolbarBeforeCards: true, actionLayout: 'chips', cardColumns: 3, fixedCardColumns: true, tableMinWidth: 64, cards: podiumCards.length ? podiumCards : undefined, columns: [
            { key: 'rank', label: '排名', ratio: 0.08 }, { key: 'username', label: '用户', ratio: 0.2 }, { key: 'requests', label: '请求数', ratio: 0.14 },
            { key: 'tokens', label: 'Token 数', ratio: 0.16 }, { key: 'points', label: '消耗积分', ratio: 0.14 }, { key: 'cache', label: '缓存命中率', ratio: 0.15 }, { key: 'balance', label: '当前余额', ratio: 0.13 },
          ], description: `最近 ${days} 天 · 按 ${sortLabels[sort] || sortLabels.tokens} 排序`, rows: items.length ? items.map((item, index) => {
            const rank = Number(item.rank) > 0 ? Number(item.rank) : index + 1;
            return {
              label: item.username || '未知用户',
              cellColors: {
                rank: rank <= 3 ? 'amber' : item.isCurrentUser ? 'rose' : 'dim',
                username: item.isCurrentUser ? 'sage' : 'fg',
                requests: 'fg',
                tokens: 'fg',
                points: 'amber',
                cache: 'sage',
                balance: 'dim',
              },
              cells: {
                rank: `#${rank}`, username: `${item.username || '未知用户'}${item.isCurrentUser ? ' · 我' : ''}`, requests: Number(item.totalRequests || 0).toLocaleString(),
                tokens: formatBigNumber(item.totalTokens), points: Number(item.totalPoints || 0).toFixed(2), cache: `${Number(item.cacheHitRate || 0).toFixed(1)}%`, balance: Number(item.balance || 0).toFixed(2),
              },
            };
          }) : [{ label: '暂无排行数据。' }] },
          { title: '排行榜汇总', rows: [
            { label: `共 ${totalUsers.toLocaleString()} 名活跃用户`, spans: [{ text: '共 ', fg: 'dim' }, { text: totalUsers.toLocaleString(), fg: 'fg', bold: true }, { text: ' 名活跃用户', fg: 'dim' }] },
            ...(currentUserRank > 0 ? [{ label: `您的排名：第 ${currentUserRank} 名`, spans: [{ text: '您的排名：', fg: 'dim' }, { text: `第 ${currentUserRank} 名`, fg: 'rose', bold: true }] }] : []),
          ] },
        ], actions: [
          ...[7, 30, 90, 365].map(value => ({ label: value === 365 ? '最近 1 年' : `最近 ${value} 天`, toolbar: true, run: async ctx => { runtime.leaderboardDays = value; await ctx.refresh(); } })),
          ...[['tokens', '按 Token 用量排序'], ['requests', '按请求次数排序'], ['points', '按消费积分排序'], ['cache', '按缓存命中率排序'], ['balance', '按余额积分排序']].map(([value, label]) => ({ label, toolbar: true, run: async ctx => { runtime.leaderboardSort = value; await ctx.refresh(); } })),
          { label: '刷新', run: ctx => ctx.refresh() },
        ] };
      },
    });
