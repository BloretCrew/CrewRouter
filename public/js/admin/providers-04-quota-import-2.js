// public/js/admin/providers-04-quota-import.js — extracted quota-import methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
async fetchProviderModels(providerId) {
      const provider = (this.providersData || []).find(item => String(item.id) === String(providerId));
      if (provider?.gateway_id) {
        this.showToast(t('该供应商来自网关系统，正在同步整个网关'), 'info');
        await this.syncGateway?.(provider.gateway_id);
        this._notifyModelsCatalogChanged?.();
        if (this.currentPage === 'adminProviders') await this.loadProviders({ resetPage: false });
        return;
      }
      this.currentFetchProviderId = providerId;
      return ProviderModelPicker.open({
        providerId,
        showToast: (message, type) => this.showToast(message, type),
        onChanged: async () => {
          this._invalidateAdminProviderModelsCache();
          this._notifyModelsCatalogChanged();
          await this.loadModels();
          if (this.currentPage === 'adminProviders') await this.loadProviders({ resetPage: false });
        }
      });
    },

    async cleanupAllStaleModels() {
      if (this._cleanupAllStaleRunning) {
        this.showToast(t('清理任务进行中，请稍候'), 'info');
        return;
      }

      const ok = await Dialog.confirm(
        t('清理所有已下架模型'),
         t('将依次从') + '<strong>' + t('每个供应商') + '</strong>' + t('拉取上游模型列表，对比后') + '<strong style="color:var(--destructive);">' + t('永久删除') + '</strong>' + t('本地已下架的模型记录（含 Team / API Key 绑定等关联数据）。') +
          '<br><br>' + t('拉取失败的供应商会') + '<strong>' + t('跳过') + '</strong>' + t('（不会误删）。此操作可能耗时较长，且不可撤销。') + ',',
        { confirmText: t('开始清理'), danger: true }
      );
      if (!ok) return;

      this._cleanupAllStaleRunning = true;
      const toolbarBtn = document.getElementById('cleanupAllStaleModelsBtn');
      if (toolbarBtn) {
        toolbarBtn.disabled = true;
        setButtonLoading(toolbarBtn, t('清理中...'));
      }

      try {
        const response = await fetch('/api/admin/providers/cleanup-stale-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          this.showToast(result.error || t('清理失败'), 'error');
          return;
        }

        const deleted = result.deleted || 0;
        const skipped = result.skippedProviders || 0;
        const successN = result.successProviders || 0;
        const parts = [
          `${t('删除')}${deleted}${t('个已下架模型')}`,
          `${t('成功对比')}${successN}${t('个供应商')}`
        ];
        if (skipped > 0) parts.push(`${t('跳过')}${skipped}${t('个（拉取失败）')}`);
        this.showToast(parts.join(' · '), deleted > 0 || skipped === 0 ? 'success' : 'info');

        if (this.currentFetchProviderId) await ProviderModelPicker.reload(this.currentFetchProviderId);
        this._invalidateAdminProviderModelsCache?.();
        this._notifyModelsCatalogChanged();
        if (typeof this.loadModels === 'function') {
          this.loadModels({ resetPage: false }).catch(() => {});
        }
        if (typeof this.loadProviders === 'function') {
          this.loadProviders({ resetPage: false }).catch(() => {});
        }
      } catch (error) {
        console.error(t('清理全部已下架模型失败:'), error);
        this.showToast(t('清理失败: ') + error.message, 'error');
      } finally {
        this._cleanupAllStaleRunning = false;
        if (toolbarBtn) {
          clearButtonLoading(toolbarBtn, t('清理所有已下架模型'));
          toolbarBtn.disabled = false;
        }
      }
    },

    // 查询供应商额度

    _formatQuotaDate(value) {
      if (!value) return '';
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? String(value) : CRTime.formatTime(date);
    },

    async checkProviderQuota(providerId) {
      this._quotaProviderId = providerId;
      window.CrewRouterQuotaStats?.detail(document.getElementById('quotaLatestObservation'), 'admin', providerId);
      this._quotaScriptMode = null;
      const quotaButton = document.getElementById(`quota-btn-${providerId}`);
      const previousQuotaButtonHtml = quotaButton?.innerHTML;
      if (quotaButton) {
        quotaButton.disabled = true;
        setHTML(quotaButton, inlineLoadingHtml(t('查询中...'), 'sm'));
      }
      const modal = document.getElementById('providerQuotaModal');
      const loading = document.getElementById('quotaLoading');
      const error = document.getElementById('quotaError');
      const content = document.getElementById('quotaContent');
      const editor = document.getElementById('quotaScriptEditor');

      loading.style.display = 'block';
      document.getElementById('quotaLoadingText').textContent = t('正在查询供应商额度，请稍候...');
      error.style.display = 'none';
      content.style.display = 'none';
      editor.style.display = 'none';
      if (modal.show) modal.show();
      else modal.setAttribute('open', '');

      // 切换按钮：显示结果模式
      const quotaEditBtn = document.getElementById('quotaEditBtn');
      const provider = (this.providersData || []).find(p => String(p.id) === String(providerId));
      const isPluginMode = !!this._getPluginQuotaMode(provider?.quota_mode);
      quotaEditBtn.textContent = (provider?.quota_mode === 'cpa' || isPluginMode) ? t('编辑配置') : t('编辑脚本');
      quotaEditBtn.style.display = provider?.quota_mode === 'cpa' ? 'none' : '';
      document.getElementById('quotaSaveBtn').style.display = 'none';
      document.getElementById('quotaCancelEditBtn').style.display = 'none';

      try {
        const response = await fetch(`/api/admin/providers/${providerId}/check-quota`);
        const data = await response.json();

        loading.style.display = 'none';

        if (!response.ok) {
          error.style.display = 'block';
          error.textContent = data.error || t('查询失败');
          error.style.whiteSpace = 'pre-wrap';
          return;
        }

        // 显示结果
        const q = data.quota || {};
        const keys = Array.isArray(data.keys) ? data.keys : [];
        const agg = data.aggregated || null;
        const isGrok = q.providerType === 'grok' || q.planName?.toLowerCase().includes('grok');
        const currentPercent = Number((agg || q).currentPercent ?? (agg || q).periods?.find(period => period.key === 'current_period')?.percent);
        const hasCurrentPercent = isGrok && Number.isFinite(currentPercent);
        const total = parseFloat((agg || q).total) || 0;
        const used = parseFloat((agg || q).used) || 0;
        const remaining = parseFloat((agg || q).remaining) || 0;
        const pct = hasCurrentPercent
          ? Math.round(currentPercent)
          : (total > 0 ? Math.round(used / total * 100) : 0);

        document.getElementById('quotaProviderName').textContent = data.provider.name;
        document.getElementById('quotaPlanName').textContent = q.planName || data.provider.name;
        const periods = Array.isArray((agg || q).periods) ? (agg || q).periods : [];
        const credits = q.credits || {};
        const resetCredits = q.rateLimitResetCredits?.available_count;
        document.getElementById('quotaExtra').textContent = periods.length ? '' : ((agg || q).extra || '');

        this.renderGrokQuotaDetails(q, isGrok);
        this.renderPerKeyQuotaDetails(keys);

        document.getElementById('quotaTotal').textContent = (agg || q).total;
        document.getElementById('quotaUsed').textContent = (agg || q).used;
        document.getElementById('quotaRemaining').textContent = (agg || q).remaining;

        const bar = document.getElementById('quotaBar');
        bar.style.width = `${Math.min(pct, 100)}%`;

        // 根据使用率设置颜色
        if (pct >= 90) {
          bar.style.background = 'var(--destructive, var(--danger))';
        } else if (pct >= 70) {
          bar.style.background = 'var(--warning)';
        } else {
          bar.style.background = 'var(--brand-blue)';
        }

        document.getElementById('quotaPct').textContent = `${pct}%`;
        const periodDetails = document.getElementById('quotaPeriodDetails');
        if (periodDetails) {
          setHTML(periodDetails, periods.map(period => `
            <div style="padding:10px 12px;background:var(--muted);border-radius:8px;">
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;">
                <span>${escapeHtml(period.label || period.key)}</span><span>${escapeHtml(String(period.percent))}%</span>
              </div>
              ${period.startsAt ? `${'<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">' + t('周期：')}${escapeHtml(this._formatQuotaDate(period.startsAt))}${t('至')}${escapeHtml(this._formatQuotaDate(period.resetsAt) || t('未知'))}</div>` : (period.resetsAt ? `${'<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">' + t('重置于')}${escapeHtml(this._formatQuotaDate(period.resetsAt))}</div>` : '')}
              ${period.resetAfterSeconds > 0 ? `${'<div style="margin-top:2px;font-size:11px;color:var(--muted-foreground);">' + t('约')}${escapeHtml(String(Math.ceil(period.resetAfterSeconds / 3600)))}${t('小时后重置')}</div>` : ''}
            </div>`).join(''));
        }
        const creditsDetails = document.getElementById('quotaCreditsDetails');
        if (creditsDetails) {
          const resetCount = q.rateLimitResetCredits?.available_count;
          creditsDetails.style.display = credits.hasCredits || credits.unlimited || credits.balance !== undefined || resetCount !== undefined ? '' : 'none';
          setHTML(creditsDetails, `<div>Credits：${escapeHtml(credits.unlimited ? t('无限') : String(credits.balance ?? '0'))}</div>${resetCount !== undefined ? `<div>${t('可手动重置：')}${escapeHtml(String(resetCount))} ${t('次')}</div>` : ''}`);
        }
        content.style.display = 'block';
      } catch (err) {
        loading.style.display = 'none';
        error.style.display = 'block';
        error.textContent = t('网络错误: ') + err.message;
      } finally {
        if (String(this._quotaProviderId) === String(providerId)) window.CrewRouterQuotaStats?.detail(document.getElementById('quotaLatestObservation'), 'admin', providerId);
        window.CrewRouterQuotaStats?.refresh('admin');
        if (quotaButton) {
          quotaButton.disabled = false;
          setHTML(quotaButton, previousQuotaButtonHtml || t('查询额度'));
        }
      }
    },

    renderPerKeyQuotaDetails(keys) {
      const container = document.getElementById('quotaKeysDetails');
      if (!container) return;
      if (!Array.isArray(keys) || keys.length <= 1) {
        container.style.display = 'none';
        setHTML(container, '');
        return;
      }
      const rows = keys.map(key => {
        const keyLabel = key.label || key.masked_key || `#${key.index + 1}`;
        if (!key.ok) {
          return `
            <div style="padding:10px 12px;background:var(--muted);border-radius:8px;">
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;">
                <code style="font-size:12px;">${escapeHtml(keyLabel)}</code>
                <span style="color:var(--destructive);font-size:12px;" title="${escapeHtml(key.error || '')}">${t('查询失败')}</span>
              </div>
              ${key.error ? `<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);word-break:break-all;">${escapeHtml(key.error)}</div>` : ''}
            </div>`;
        }
        const kq = key.quota || {};
        const kTotal = parseFloat(kq.total) || 0;
        const kUsed = parseFloat(kq.used) || 0;
        const kPct = kTotal > 0 ? Math.min(100, Math.round(kUsed / kTotal * 100)) : 0;
        const kCurrent = Number(kq.currentPercent ?? kPct);
        const shownPct = Math.max(0, Math.min(100, Number.isFinite(kCurrent) ? Math.round(kCurrent) : kPct));
        const barColor = shownPct >= 90 ? 'var(--destructive)' : shownPct >= 70 ? 'var(--warning)' : 'var(--brand-blue)';
        return `
          <div style="padding:10px 12px;background:var(--muted);border-radius:8px;">
            <div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;">
              <code style="font-size:12px;">${escapeHtml(keyLabel)}</code>
              <span>${shownPct}%</span>
            </div>
            <div style="height:5px;background:var(--border);border-radius:4px;overflow:hidden;margin-top:8px;">
              <div style="height:100%;width:${shownPct}%;background:${barColor};border-radius:4px;"></div>
            </div>
            ${kTotal > 0 ? `<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">${t('剩余')} ${escapeHtml(String(kq.remaining ?? 0))} / ${escapeHtml(String(kTotal))}${kq.extra ? ` · ${escapeHtml(kq.extra)}` : ''}</div>` : (kq.extra ? `<div style="margin-top:4px;font-size:11px;color:var(--muted-foreground);">${escapeHtml(kq.extra)}</div>` : '')}
          </div>`;
      }).join('');
      container.style.display = 'block';
      setHTML(container, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('逐 Key 额度')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;">${rows}</div>`);
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
