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
        const group = data.group;
        const rules = Array.isArray(group?.rules) ? group.rules : [];
        const bonusInfo = group?.quota_bonus || { active: false, multiplier: 1 };
        const bonusMultiplier = bonusInfo.active && Number(bonusInfo.multiplier) > 1 ? Number(bonusInfo.multiplier) : 1;
        const name = document.getElementById('balanceTeamName');
        if (name) name.textContent = group?.name || '';
        let note = document.getElementById('quotaBonusBanner');
        if (bonusMultiplier > 1) {
          if (!note && section) {
            note = document.createElement('div');
            note.id = 'quotaBonusBanner';
            note.className = 'quota-bonus-banner';
            const grid = document.getElementById('personalLimits');
            section.insertBefore(note, grid);
          }
          if (note) {
            const ranges = (bonusInfo.bonuses || []).map(b => `${b.start_date} ~ ${b.end_date}`).join('、');
            setHTML(note, `<strong>🎉 ${escapeHtml(t('临时额度福利'))} ×${bonusMultiplier}</strong><span>${escapeHtml(ranges ? `${t('有效期：')}${ranges}` : t('当前 Team 限额额度已临时翻倍'))}</span>`);
            note.style.display = 'flex';
          }
        } else if (note) {
          note.style.display = 'none';
        }

        setHTML(container, rules.length ? rules.map(rule => {
          const limit = Number(rule.rule_value) || 0;
          const current = Number(rule.current) || 0;
          const effectiveLimit = Number(rule.effective_limit) > 0 ? Number(rule.effective_limit) : limit * bonusMultiplier;
          const format = value => rule.rule_type === 'tokens' ? this._formatBigNumber(value) : value.toLocaleString();
          const label = rule.rule_type === 'tokens' ? t('Token 数')
            : rule.rule_type === 'equivalent_requests' ? t('等效请求数')
              : t('请求次数');
          const basePct = limit > 0 ? Math.min(100, current / limit * 100) : 0;
          let barsHtml = `<blora-progress value="${basePct}"></blora-progress>`;
          if (bonusMultiplier > 1 && limit > 0) {
            const extraUnits = bonusMultiplier - 1;
            const fullBars = Math.floor(extraUnits + 1e-9);
            const fraction = Math.round((extraUnits - fullBars) * 10000) / 10000;
            const segments = [];
            for (let i = 1; i <= fullBars; i += 1) {
              const segUsed = Math.max(0, Math.min(limit, current - limit * i));
              segments.push({ widthPct: 100, fillPct: segUsed / limit * 100, label: `+${i}x` });
            }
            if (fraction > 0) {
              const segLimit = limit * fraction;
              const segUsed = Math.max(0, Math.min(segLimit, current - limit * (1 + fullBars)));
              segments.push({ widthPct: fraction * 100, fillPct: segUsed / segLimit * 100, label: `+${Math.round(fraction * 100)}%` });
            }
            barsHtml += `<div class="limit-bonus-bars">${segments.map(seg => `
              <div class="limit-bonus-bar-row">
                <div class="limit-bonus-track" style="width:${seg.widthPct}%">
                  <blora-progress class="limit-bonus-progress" value="${seg.fillPct}" title="${escapeHtml(t('福利额度'))} ${escapeHtml(seg.label)}"></blora-progress>
                </div>
                <span class="limit-bonus-tag">${escapeHtml(seg.label)}</span>
              </div>`).join('')}</div>`;
          }
          const limitText = bonusMultiplier > 1 && limit > 0
            ? `${format(current)} / ${format(effectiveLimit)}`
            : `${format(current)} / ${format(limit)}`;
          return `<div class="limit-card"><span class="limit-label">${escapeHtml(this.formatRuleDuration(Number(rule.duration_hours)))} · ${label}${bonusMultiplier > 1 ? ` <span class="limit-bonus-pill">×${bonusMultiplier}</span>` : ''}</span><span class="limit-value">${limitText}</span>${barsHtml}${rule.description ? `<span class="limit-label">${escapeHtml(rule.description)}</span>` : ''}</div>`;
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
