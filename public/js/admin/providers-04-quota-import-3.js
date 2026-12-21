// public/js/admin/providers-04-quota-import.js — extracted quota-import methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
renderGrokQuotaDetails(q, isGrok) {
      const billing = document.getElementById('quotaBillingDetails');
      const products = document.getElementById('quotaProductDetails');
      const history = document.getElementById('quotaHistoryDetails');
      [billing, products, history].forEach(el => { if (el) { el.style.display = 'none'; setHTML(el, ''); } });
      if (!isGrok) return;

      const card = (label, value, hint = '') => `<div style="padding:12px;background:var(--muted);border-radius:10px;min-width:140px;flex:1;"><div style="font-size:11px;color:var(--muted-foreground);margin-bottom:5px;">${escapeHtml(label)}</div><div style="font-size:16px;font-weight:600;">${escapeHtml(String(value))}</div>${hint ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:4px;">${escapeHtml(hint)}</div>` : ''}</div>`;
      const formatNumber = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '-';
      const current = q.currentPeriod || {};
      if (billing) {
        billing.style.display = 'block';
        setHTML(billing, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('SuperGrok 计费信息')}</div><div style="display:flex;gap:8px;flex-wrap:wrap;">${card(t('当前周期'), current.label || current.type || t('当前周期'), current.startsAt && current.resetsAt ? `${current.startsAt} ${t('至')} ${current.resetsAt}` : '')}${card(t('按需额度上限'), formatNumber(q.onDemandCap), 'onDemandCap')}${card(t('按需已使用'), formatNumber(q.onDemandUsed), `${t('剩余')} ${formatNumber(q.onDemandRemaining)}`)}${card('Prepaid Credits', formatNumber(q.prepaidBalance), q.isUnifiedBillingUser ? t('统一周池计费') : t('额外购买余额'))}${q.monthlyLimit ? card(t('旧版月额度'), formatNumber(q.monthlyLimit), `${t('已使用')} ${formatNumber(q.monthlyUsed)} ${t('美分')}`) : ''}</div>`);
      }

      const productPeriods = (q.periods || []).filter(period => !period.historical && period.key !== 'current_period');
      if (products && productPeriods.length) {
        products.style.display = 'block';
        setHTML(products, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('按产品用量')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;">${productPeriods.map(period => `<div style="padding:10px 12px;background:var(--muted);border-radius:8px;"><div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;"><span>${escapeHtml(period.label || period.key)}</span><span>${escapeHtml(String(period.percent))}%</span></div><div style="height:5px;background:var(--border);border-radius:4px;overflow:hidden;margin-top:8px;"><div style="height:100%;width:${Math.min(100, Math.max(0, Number(period.percent) || 0))}%;background:var(--brand-blue);border-radius:4px;"></div></div></div>`).join('')}</div>`);
      }

      const historyPeriods = (q.periods || []).filter(period => period.historical);
      if (history && historyPeriods.length) {
        const formatCents = cents => Number.isFinite(Number(cents)) ? `$${(Number(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '-';
        history.style.display = 'block';
        setHTML(history, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('历史周期')}</div><div style="overflow-x:auto;overflow-y:hidden;"><table style="width:100%;font-size:12px;"><thead><tr><th style="text-align:left;padding:6px 8px;">${t('周期')}</th><th style="text-align:right;padding:6px 8px;">${t('使用率')}</th><th style="text-align:right;padding:6px 8px;">${t('用量')}</th><th style="text-align:right;padding:6px 8px;">${t('时间')}</th></tr></thead><tbody>${historyPeriods.map(period => { const percent = Number.isFinite(Number(period.percent)) ? `${Number(period.percent)}%` : '-'; const amount = period.amountCents ? formatCents(period.amountCents.total) : '-'; return `<tr><td style="padding:6px 8px;">${escapeHtml(period.label || period.key)}</td><td style="padding:6px 8px;text-align:right;">${escapeHtml(percent)}</td><td style="padding:6px 8px;text-align:right;">${escapeHtml(amount)}</td><td style="padding:6px 8px;text-align:right;color:var(--muted-foreground);">${escapeHtml([period.startsAt, period.resetsAt].filter(Boolean).join(t(' 至 ')) || '-')}</td></tr>`; }).join('')}</tbody></table></div>`);
      }
    },

    _resetCpaAccounts(selected) {
      this._cpaAccountsRequest = (this._cpaAccountsRequest || 0) + 1;
      const select = document.getElementById('providerCpaAuthIndex');
      setHTML(select, `<blora-option value="">${escapeHtml(t('请先加载 CPA 账号'))}</blora-option>${selected ? `<blora-option value="${escapeHtml(selected)}">${escapeHtml(t('已保存账号'))} · ${escapeHtml(selected)}</blora-option>` : ''}`);
      select.value = selected;
      document.getElementById('providerCpaAccountsStatus').textContent = '';
      document.getElementById('providerCpaLoadAccounts').disabled = false;
    },

    async loadCpaAccounts() {
      const button = document.getElementById('providerCpaLoadAccounts');
      if (button.disabled) return;
      const url = document.getElementById('providerCpaManagementUrl').value.trim();
      const key = document.getElementById('providerCpaManagementKey').value.trim();
      const id = document.getElementById('providerId').value;
      const status = document.getElementById('providerCpaAccountsStatus');
      if (!url || (!key && !this._hasCpaManagementKey)) {
        status.textContent = t('请填写 CPA 管理地址和管理密钥');
        return;
      }
      const requestId = ++this._cpaAccountsRequest;
      button.disabled = true;
      status.textContent = t('正在加载 CPA 账号...');
      try {
        const response = await fetch('/api/admin/providers/cpa/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, cpa_management_url: url, ...(key ? { cpa_management_key: key } : {}) }) });
        const data = await response.json();
        if (requestId !== this._cpaAccountsRequest || url !== document.getElementById('providerCpaManagementUrl').value.trim()
            || key !== document.getElementById('providerCpaManagementKey').value.trim()) return;
        if (!response.ok) throw new Error(data.error || t('加载 CPA 账号失败'));
        const accounts = Array.isArray(data.accounts) ? data.accounts : [];
        const select = document.getElementById('providerCpaAuthIndex');
        const selected = select.value;
        setHTML(select, `<blora-option value="">${escapeHtml(t('请选择 CPA 账号'))}</blora-option>` + accounts.map(account =>
          `<blora-option value="${escapeHtml(account.auth_index)}" ${account.disabled ? 'disabled' : ''}>${escapeHtml([account.provider, account.label, account.auth_index, account.disabled ? t('已禁用') : ''].filter(Boolean).join(' · '))}</blora-option>`).join(''));
        select.value = accounts.some(account => account.auth_index === selected && !account.disabled) ? selected : '';
        status.textContent = accounts.length ? t('请选择要查询额度的 CPA 账号') : t('CPA 中暂无已登录账号');
      } catch (error) {
        if (requestId === this._cpaAccountsRequest) status.textContent = error.message;
      } finally {
        if (requestId === this._cpaAccountsRequest) button.disabled = false;
      }
    },

    _cpaQuotaConfigHint() {
      return t('plugin_id 可选：填写已加载的额度插件 ID 时使用插件模式；留空时自动读取账号类型，Codex/Claude 支持主动查询，其他账号仅读取被动额度，有数据才展示。auth_index 必填，为目标账号凭据索引。在供应商编辑窗口填写管理地址和密钥，点击加载 CPA 账号并选择目标账号，然后保存。管理密钥加密存储，编辑时留空保留原值。');
    },

    // 打开脚本编辑器

    async editQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId) return;

      const content = document.getElementById('quotaContent');
      const editor = document.getElementById('quotaScriptEditor');
      const textarea = document.getElementById('quotaScriptText');
      const saveBtn = document.getElementById('quotaSaveBtn');

      content.style.display = 'none';
      editor.style.display = 'block';
      textarea.value = t('加载中...');
      textarea.disabled = true;
      this._quotaScriptMode = null;

      // 切换按钮：显示编辑模式
      document.getElementById('quotaEditBtn').style.display = 'none';
      saveBtn.style.display = '';
      saveBtn.disabled = true;
      document.getElementById('quotaCancelEditBtn').style.display = '';

      try {
        const providerRes = await fetch(`/api/admin/providers/${providerId}`);
        const provider = await providerRes.json();
        if (!providerRes.ok) throw new Error(provider.error || t('加载供应商详情失败，回退列表数据'));
        const mode = provider.quota_mode || 'script';
        const pluginMode = this._getPluginQuotaMode(mode);
        let script = provider.quota_script;
        if (!script || !script.trim()) {
          if (mode === 'cpa') {
            script = '{"plugin_id":"","auth_index":""}';
          } else if (pluginMode) {
            script = '{}';
          } else {
            const res = await fetch(`/api/admin/providers/${providerId}/default-quota-script`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || t('查询失败'));
            script = data.script || '';
          }
        }
        if (this._quotaProviderId !== providerId || editor.style.display === 'none') return;
        this._quotaScriptMode = mode;
        const isCpa = mode === 'cpa';
        const isPlugin = !!pluginMode;
        document.getElementById('quotaScriptLabel').textContent = isCpa
          ? t('CPA 额度配置（JSON）')
          : (isPlugin ? t('插件额度配置（JSON）') : t('查询脚本'));
        document.getElementById('quotaScriptHint').style.display = isCpa || isPlugin ? 'none' : '';
        const cpaHint = document.getElementById('quotaCpaHint');
        cpaHint.style.display = (isCpa || isPlugin) ? 'block' : 'none';
        cpaHint.textContent = isPlugin
          ? (pluginMode.description || (t('由插件提供的供应商额度查询方式（插件：') + pluginMode.pluginId + '）'))
          : this._cpaQuotaConfigHint();
        document.getElementById('quotaEditBtn').textContent = (isCpa || isPlugin) ? t('编辑配置') : t('编辑脚本');
        textarea.value = script;
        textarea.disabled = false;
        saveBtn.disabled = false;
      } catch (e) {
        if (this._quotaProviderId !== providerId || editor.style.display === 'none') return;
        textarea.value = '';
        this.showToast(t('加载额度配置失败: ') + e.message, 'error');
      }
    },

    // 保存自定义脚本

    async saveQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId || !this._quotaScriptMode) return;

      const textarea = document.getElementById('quotaScriptText');
      const script = textarea.value.trim();
      if (this._quotaScriptMode === 'cpa') {
        try {
          const config = JSON.parse(script);
          if (!config || Array.isArray(config) || typeof config !== 'object'
            || (config.plugin_id !== undefined && (typeof config.plugin_id !== 'string'
              || ['.', '..'].includes(config.plugin_id.trim())))
            || typeof config.auth_index !== 'string' || !config.auth_index.trim()) {
            throw new Error(t('auth_index 必须为非空字符串；plugin_id 可省略或为空字符串，填写时必须为有效的插件 ID'));
          }
        } catch (e) {
          alert(t('CPA 配置无效: ') + e.message);
          return;
        }
      } else if (this._getPluginQuotaMode(this._quotaScriptMode)) {
        try {
          const config = JSON.parse(script || '{}');
          if (!config || Array.isArray(config) || typeof config !== 'object') throw new Error(t('配置必须是 JSON 对象'));
        } catch (e) {
          alert(t('插件额度配置无效: ') + e.message);
          return;
        }
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/quota-script`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ script })
        });
        const data = await res.json();

        if (!res.ok) {
          alert(data.error || t('保存失败'));
          return;
        }

        // 保存成功，重新查询
        this.checkProviderQuota(providerId);
      } catch (e) {
        alert(t('保存失败: ') + e.message);
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
