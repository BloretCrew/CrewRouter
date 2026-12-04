'use strict';
const { text, array } = require('./shared');
module.exports = (runtime, adminOnly) => ({
      id: 'balance', label: '积分', description: '当前积分、可退款余额、所属团队与个人请求限额。',
      async load(api) {
        const data = await api('/api/user/balance');
        const group = data && data.group || {};
        const rules = array(group.rules);
        return { sections: [
          { title: '当前积分', cards: [{ label: '积分', value: text(data && data.balance, '0') }, { label: '可退款', value: text(data && data.refund_balance, '0') }] },
          { title: '所属团队与个人限额', rows: [
            { label: `所属团队：${text(group.name, '未分配')}` },
            { label: `个人速率限制：每分钟 ${Number(data && data.rate_limit_rpm || 0)} 次请求、${Number(data && data.rate_limit_tpm || 0)} Token` },
            ...rules.map(rule => ({ label: `${rule.rule_type === 'requests' ? '请求次数上限' : 'Token 用量上限'}：${rule.rule_value} / ${rule.duration_hours || 24} 小时`, detail: `当前用量 ${rule.current || 0}${rule.rule_type === 'requests' ? ' 次请求' : ' Token'}${rule.description ? ` · ${rule.description}` : ''}` })),
          ] },
        ], actions: [{ label: '刷新', run: ctx => ctx.refresh() }] };
      },
    });
