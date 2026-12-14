// public/js/app/balance.js — 1 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadBalance() {
      const seq = this._balanceLoadSeq = (this._balanceLoadSeq || 0) + 1;
      const balance = document.getElementById('balanceDisplay');
      const container = document.getElementById('personalLimits');
      if (balance) balance.textContent = t('加载中...');
      if (container) setHTML(container, pageLoadingHtml(t('正在加载限额...'), { compact: true }));
      try {
        const balanceRes = await fetch('/api/user/balance');
        if (!balanceRes.ok) throw new Error(t('加载积分信息失败'));
        const data = await balanceRes.json();
        if (seq !== this._balanceLoadSeq) return;

        document.getElementById('balanceDisplay').textContent = Number(data.balance || 0).toFixed(0);

        const section = document.getElementById('personalLimitsSection');
        const container = document.getElementById('personalLimits');
        const group = data.group;
        const rules = Array.isArray(group?.rules) ? group.rules : [];
        const name = document.getElementById('balanceTeamName');
        if (name) name.textContent = group?.name || '';
        setHTML(container, rules.length ? rules.map(rule => {
          const limit = Number(rule.rule_value) || 0;
          const current = Number(rule.current) || 0;
          const format = value => rule.rule_type === 'tokens' ? this._formatBigNumber(value) : value.toLocaleString();
        const label = rule.rule_type === 'tokens' ? t('Token 数')
            : rule.rule_type === 'equivalent_requests' ? t('等效请求数')
              : t('请求次数');
          return `<div class="limit-card"><span class="limit-label">${escapeHtml(this.formatRuleDuration(Number(rule.duration_hours)))} · ${label}</span><span class="limit-value">${format(current)} / ${format(limit)}</span><blora-progress value="${limit > 0 ? Math.min(100, current / limit * 100) : 0}"></blora-progress>${rule.description ? `<span class="limit-label">${escapeHtml(rule.description)}</span>` : ''}</div>`;
        }).join('') : `<div class="limit-card"><span class="limit-value">${t('不限制')}</span><span class="limit-label">${t('暂无限额规则')}</span></div>`);
        section.style.display = 'block';
      } catch (error) {
        if (seq !== this._balanceLoadSeq) return;
        console.error(t('加载积分信息失败:'), error);
        if (balance) balance.textContent = t('加载失败');
        if (container) setHTML(container, `<p style="color:var(--destructive);">${escapeHtml(error.message || t('加载积分信息失败'))}</p>`);
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
