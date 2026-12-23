// public/js/admin/providers-04-quota-import.js — extracted quota-import methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
async refreshProviderKey(providerId) {
      try {
        const res = await fetch(`/api/admin/providers/${providerId}/refresh-key`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          alert(t('✅ 密钥刷新成功') + (data.expiresAt ? '\n' + t('过期时间: ') + CRTime.formatTime(data.expiresAt) : ''));
          this.loadProviders();
        } else {
          const errMsg = data.error || t('未知错误');
          console.error(t('[密钥刷新失败]'), providerId, errMsg);
          this._showScriptErrorDialog(providerId, errMsg);
        }
      } catch (error) {
        alert(t('❌ 请求失败: ') + error.message);
        console.error(t('[密钥刷新请求失败]'), providerId, error);
      }
    },

    // 切换供应商额度查询开关

    async toggleProviderQuota(providerId, enabled) {
      try {
        const res = await fetch(`/api/admin/providers/${providerId}/toggle-quota`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('操作失败'), 'error');
          this.loadProviders();
          return;
        }
        const p = (this.providersData || []).find(x => x.id === providerId);
        if (p) p.quota_enabled = enabled;
        this.showToast(enabled ? t('已开启额度查询') : t('已关闭额度查询'), 'success');
        if (enabled) {
          this.loadProviderQuotaInline(providerId);
        } else {
          const empty = '<span style="color:var(--muted-foreground);font-size:12px;">' + t('未启用') + '</span>';
          const el = document.getElementById(`quota-display-${providerId}`);
          const cardEl = document.getElementById(`quota-display-card-${providerId}`);
          if (el) setHTML(el, empty);
          if (cardEl) setHTML(cardEl, empty);
        }
        this.loadProviders();
      } catch (e) {
        this.showToast(t('操作失败: ') + e.message, 'error');
      }
    },

    async toggleProviderEnabled(providerId, enabled) {
      try {
        const res = await fetch(`/api/admin/providers/${providerId}/toggle-enabled`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('操作失败'), 'error');
        } else {
          this.showToast(enabled ? t('已启用') : t('已禁用'), 'success');
          const p = (this.providersData || []).find(x => x.id === providerId);
          if (p) p.enabled = enabled;
          // 供应商启停影响 Team 模型权限里的「供应商禁用」标记
          this._notifyModelsCatalogChanged();
        }
        this.loadProviders();
      } catch (e) {
        this.showToast(t('操作失败: ') + e.message, 'error');
      }
    },

    // 内联加载供应商额度（表格 / 卡片）

    async loadProviderQuotaInline(providerId) {
      const els = [
        document.getElementById(`quota-display-${providerId}`),
        document.getElementById(`quota-display-card-${providerId}`)
      ].filter(Boolean);
      if (!els.length) return;

      const loading = inlineLoadingHtml(t('查询中...'), 'sm');
      els.forEach(el => setHTML(el, loading));
      const quotaButton = document.getElementById(`quota-btn-${providerId}`);
      if (quotaButton) {
        quotaButton.disabled = true;
        setHTML(quotaButton, loading);
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/check-quota`);
        const data = await res.json();

        if (!res.ok || !data.success) {
          const errHtml = `<span style="color:var(--destructive);font-size:12px;" title="${escapeHtml(data.error || t('查询失败'))}">${t('查询失败')}</span>`;
          els.forEach(el => setHTML(el, errHtml));
          return;
        }

        if (data.history?.recorded === false) { error.style.display = 'block'; error.textContent = t('额度历史记录失败，本次查询未保存'); }
        const q = data.quota || {};
        const agg = data.aggregated || null;
        const keys = Array.isArray(data.keys) ? data.keys : [];
        const shown = agg || q;
        const total = parseFloat(shown.total) || 0;
        const pct = total > 0 ? Math.round((parseFloat(shown.used) || 0) / total * 100) : 0;

        let barColor = 'var(--brand-blue)';
        if (pct >= 90) barColor = 'var(--destructive)';
        else if (pct >= 70) barColor = 'var(--warning)';

        const keysInline = keys.length > 1 ? `<div style="font-size:10px;color:var(--muted-foreground);margin-top:2px;" title="${escapeHtml(keys.map(k => `${k.masked_key || ('#' + (k.index + 1))}: ${k.ok ? t('成功') : (k.error || t('失败'))}`).join('\n'))}">${keys.filter(k => k.ok).length}/${keys.length} ${t('个 Key 可用')}</div>` : '';

        const html = `
          <div style="font-size:13px;font-weight:600;">${escapeHtml(String(shown.remaining ?? ''))}</div>
          <div style="height:3px;background:var(--border);border-radius:2px;margin:3px 0;width:80px;">
            <div style="height:100%;width:${Math.min(pct, 100)}%;background:${barColor};border-radius:2px;"></div>
          </div>
          <div style="font-size:10px;color:var(--muted-foreground);">${escapeHtml(shown.extra || shown.planName || '')}</div>
          ${keysInline}
        `;
        els.forEach(el => setHTML(el, html));
      } catch (e) {
        els.forEach(el => setHTML(el, `<span style="color:var(--destructive);font-size:12px;">${t('网络错误')}</span>`));
      } finally {
        if (quotaButton) {
          quotaButton.disabled = false;
          setHTML(quotaButton, t('查询额度'));
        }
      }
    },

    async deleteProvider(id) {
      const provider = (this.providersData || []).find(item => String(item.id) === String(id));
      if (provider?.gateway_id) {
        this.showToast(t('该供应商来自网关系统，请到网关中删除整个网关'), 'info');
        return;
      }
      const ok = await Dialog.confirm(
        t('删除供应商'),
         t('确定要删除此供应商吗？') + '<br><br><strong style="color:var(--destructive);">' + t('将同时删除该供应商下的全部模型') + '</strong>' + t('，并清理 Team 绑定、API Key 模型绑定等关联数据。此操作不可撤销。'),
        { confirmText: t('确认删除'), danger: true }
      );
      if (!ok) return;

      try {
        const response = await fetch(`/api/admin/providers/${id}`, {
          method: 'DELETE'
        });

        if (response.ok) {
          const result = await response.json().catch(() => ({}));
          const n = result.deletedModels || 0;
          this.showToast(n > 0 ? `${t('供应商已删除，并清理了')}${n}${t('个关联模型')}` : t('供应商已删除'), 'success');
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          this.loadProviders();
          if (typeof this.loadModels === 'function') this.loadModels();
        } else {
          const err = await response.json().catch(() => ({}));
          this.showToast(err.error || t('删除失败'), 'error');
        }
      } catch (error) {
        console.error(t('删除供应商失败:'), error);
        this.showToast(t('删除失败'), 'error');
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
