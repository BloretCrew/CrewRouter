// public/js/admin/providers-04-quota-import.js — extracted provider admin methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    renderGlobalProxyPoolList() {
      const container = document.getElementById('globalProxyPoolList');
      if (!container) return;

      const proxies = this._globalProxyPool || [];
      if (proxies.length === 0) {
        setHTML(container, '<div style="color:var(--muted-foreground);font-size:13px;padding:8px 0;">' + t('暂无手动代理') + '</div>');
        return;
      }

      const VISIBLE_LIMIT = 200;
      const visible = proxies.slice(0, VISIBLE_LIMIT);
      const hiddenCount = proxies.length - visible.length;

      const fragment = document.createDocumentFragment();
      for (const p of visible) {
        const div = document.createElement('div');
        div.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--card);border:1px solid var(--border);border-radius:6px;margin-bottom:4px;font-size:13px;';
        setHTML(div, `
          <code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${p.url.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>
          <button type="button" class="blora-button" title="${t('删除')}" style="font-size:14px;color:var(--destructive);" data-variant="secondary" data-size="icon">🗑️</button>`);
        div.querySelector('button').onclick = () => this.removeGlobalProxy(p.id);
        fragment.appendChild(div);
      }

      clearChildren(container);
      container.appendChild(fragment);

      if (hiddenCount > 0) {
        const hint = document.createElement('div');
        hint.style.cssText = 'color:var(--muted-foreground);font-size:12px;padding:4px 0;';
        hint.textContent = `${t('还有')}${hiddenCount}${t('个代理未显示（共')}${proxies.length}${t('个）')}`;
        container.appendChild(hint);
      }
    },

    // 添加全局代理

    addGlobalProxy() {
      const input = document.getElementById('globalNewProxyUrl');
      const url = input?.value?.trim();
      if (!url) { alert(t('请输入代理 URL')); return; }
      if (!url.match(/^(https?|socks[45]?h?):\/\//i)) {
        alert(t('代理 URL 格式不正确，支持 http://, https://, socks4://, socks5://'));
        return;
      }
      if (!this._globalProxyPool) this._globalProxyPool = [];
      if (this._globalProxyPool.some(p => p.url === url)) {
        alert(t('该代理已存在'));
        return;
      }
      this._globalProxyPool.push({ id: crypto.randomUUID(), url, enabled: true });
      input.value = '';
      this.renderGlobalProxyPoolList();
    },

    // 从 URL 导入全局代理

    async importGlobalProxies() {
      const urlInput = document.getElementById('globalImportProxyUrl');
      const url = urlInput?.value?.trim();
      if (!url) { alert(t('请输入代理列表 URL')); return; }

      try {
        const res = await fetch('/api/admin/fetch-proxies-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url })
        });
        const data = await res.json();
        if (!res.ok) { alert(t('获取失败: ') + (data.error || t('未知错误'))); return; }
        if (data.count === 0) { alert(t('代理列表为空')); return; }

        if (!this._globalProxyPool) this._globalProxyPool = [];
        const existingUrls = new Set(this._globalProxyPool.map(p => p.url));
        let added = 0;
        for (const proxyUrl of data.proxies) {
          if (!existingUrls.has(proxyUrl)) {
            this._globalProxyPool.push({ id: crypto.randomUUID(), url: proxyUrl, enabled: true });
            existingUrls.add(proxyUrl);
            added++;
          }
        }
        urlInput.value = '';
        this.renderGlobalProxyPoolList();
        alert(`${t('✅ 成功导入')}${added}${t('个代理')}`);
      } catch (err) {
        alert(t('导入失败: ') + err.message);
      }
    },

    // 批量添加全局代理

    batchAddGlobalProxies() {
      const input = document.getElementById('globalBatchProxyInput');
      const text = input?.value?.trim();
      if (!text) { alert(t('请输入代理地址')); return; }

      const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
      if (!this._globalProxyPool) this._globalProxyPool = [];
      const existingUrls = new Set(this._globalProxyPool.map(p => p.url));
      let added = 0;
      for (const proxyUrl of lines) {
        if (proxyUrl.match(/^(https?|socks[45]?h?):\/\//i) && !existingUrls.has(proxyUrl)) {
          this._globalProxyPool.push({ id: crypto.randomUUID(), url: proxyUrl, enabled: true });
          existingUrls.add(proxyUrl);
          added++;
        }
      }
      input.value = '';
      this.renderGlobalProxyPoolList();
      alert(`${t('✅ 成功添加')}${added}${t('个代理')}`);
    },

    // 删除全局代理

    removeGlobalProxy(proxyId) {
      if (!this._globalProxyPool) return;
      this._globalProxyPool = this._globalProxyPool.filter(p => p.id !== proxyId);
      this.renderGlobalProxyPoolList();
    },

    // 检测全局代理池状态

    async checkGlobalProxyPoolStatus() {
      const statusPanel = document.getElementById('globalProxyPoolStatus');
      const statusContent = document.getElementById('globalProxyPoolStatusContent');
      if (!statusPanel || !statusContent) return;

      const subUrl = document.getElementById('globalProxySubUrl')?.value?.trim() || '';
      const manualCount = (this._globalProxyPool || []).length;

      statusPanel.style.display = 'block';
      const lines = [];

      if (manualCount > 0) {
        lines.push(`<span style="color:var(--success);">✓</span> ${t('手动代理:')} <b>${manualCount}${'</b>' + t('个')}`);
      } else {
        lines.push(`${'<span style="color:var(--muted-foreground);">' + '-' + '</span>' + t('手动代理: 0 个')}`);
      }

      if (subUrl) {
        lines.push(inlineLoadingHtml(t('订阅地址: 检测中...'), 'sm'));
        setHTML(statusContent, lines.join('<br>'));

        try {
          const res = await fetch('/api/admin/fetch-proxies-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: subUrl })
          });
          const data = await res.json();
          lines.pop();
          if (res.ok && data.count > 0) {
            lines.push(`<span style="color:var(--success);">✓</span> ${t('订阅地址:')} <b>${data.count}${'</b>' + t('个代理可用')}`);
          } else if (res.ok && data.count === 0) {
            lines.push(`${'<span style="color:var(--warning);">' + '⚠' + '</span>' + t('订阅地址: 返回内容中未找到有效代理')}`);
          } else {
            lines.push(`${'<span style="color:var(--destructive);">' + '✗' + '</span>' + t('订阅地址:')}${data.error || t('请求失败')}`);
          }
        } catch (e) {
          lines.pop();
          lines.push(`${'<span style="color:var(--destructive);">' + '✗' + '</span>' + t('订阅地址:')}${e.message}`);
        }
      } else {
        lines.push(`${'<span style="color:var(--muted-foreground);">' + '-' + '</span>' + t('订阅地址: 未配置')}`);
      }

      setHTML(statusContent, lines.join('<br>'));
    },

    // 手动刷新供应商密钥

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
          const errHtml = `<span style="color:var(--destructive);font-size:12px;" title="${escapeHtml(data.error || '查询失败')}">${t('查询失败')}</span>`;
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
    },

    // 两个入口共用模型列表，后台保留完整同步与目录缓存更新。

    async fetchProviderModels(providerId) {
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
      quotaEditBtn.textContent = provider?.quota_mode === 'cpa' ? t('编辑配置') : t('编辑脚本');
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
    },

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
        setHTML(billing, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('SuperGrok 计费信息')}</div><div style="display:flex;gap:8px;flex-wrap:wrap;">${card(t('当前周期'), current.label || current.type || t('当前周期'), current.startsAt && current.resetsAt ? `${current.startsAt} ${t('至')} ${current.resetsAt}` : '')}${card(t('按需额度上限'), formatNumber(q.onDemandCap), 'onDemandCap')}${card(t('按需已使用'), formatNumber(q.onDemandUsed), `剩余 ${formatNumber(q.onDemandRemaining)}`)}${card('Prepaid Credits', formatNumber(q.prepaidBalance), q.isUnifiedBillingUser ? t('统一周池计费') : t('额外购买余额'))}${q.monthlyLimit ? card(t('旧版月额度'), formatNumber(q.monthlyLimit), `已使用 ${formatNumber(q.monthlyUsed)} 美分`) : ''}</div>`);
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
        setHTML(history, `<div style="font-size:13px;font-weight:600;margin-bottom:8px;">${t('历史周期')}</div><div style="overflow-x:auto;overflow-y:hidden;"><table style="width:100%;font-size:12px;"><thead><tr><th style="text-align:left;padding:6px 8px;">周期</th><th style="text-align:right;padding:6px 8px;">使用率</th><th style="text-align:right;padding:6px 8px;">用量</th><th style="text-align:right;padding:6px 8px;">时间</th></tr></thead><tbody>${historyPeriods.map(period => { const percent = Number.isFinite(Number(period.percent)) ? `${Number(period.percent)}%` : '-'; const amount = period.amountCents ? formatCents(period.amountCents.total) : '-'; return `<tr><td style="padding:6px 8px;">${escapeHtml(period.label || period.key)}</td><td style="padding:6px 8px;text-align:right;">${escapeHtml(percent)}</td><td style="padding:6px 8px;text-align:right;">${escapeHtml(amount)}</td><td style="padding:6px 8px;text-align:right;color:var(--muted-foreground);">${escapeHtml([period.startsAt, period.resetsAt].filter(Boolean).join(t(' 至 ')) || '-')}</td></tr>`; }).join('')}</tbody></table></div>`);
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
        let script = provider.quota_script;
        if (!script || !script.trim()) {
          if (mode === 'cpa') {
            script = '{"plugin_id":"","auth_index":""}';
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
        document.getElementById('quotaScriptLabel').textContent = isCpa ? t('CPA 额度配置（JSON）') : t('查询脚本');
        document.getElementById('quotaScriptHint').style.display = isCpa ? 'none' : '';
        const cpaHint = document.getElementById('quotaCpaHint');
        cpaHint.style.display = isCpa ? 'block' : 'none';
        cpaHint.textContent = this._cpaQuotaConfigHint();
        document.getElementById('quotaEditBtn').textContent = isCpa ? t('编辑配置') : t('编辑脚本');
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
    },

    // 重置为默认脚本

    async resetQuotaScript() {
      const providerId = this._quotaProviderId;
      if (!providerId || !this._quotaScriptMode) return;
      if (this._quotaScriptMode === 'cpa') {
        document.getElementById('quotaScriptText').value = '{"plugin_id":"","auth_index":""}';
        return;
      }

      try {
        const res = await fetch(`/api/admin/providers/${providerId}/quota-script`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ script: '' })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('重置失败: '));
        // 重新加载默认脚本
        this.editQuotaScript();
      } catch (e) {
        alert(t('重置失败: ') + e.message);
      }
    },

    toggleArkQuotaConfig() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const section = document.getElementById('arkQuotaConfigSection');
      if (section) section.style.display = quotaOn && (mode === 'ark_inference' || mode === 'ark_afp') ? 'block' : 'none';
    },

    toggleCodexQuotaImport() {
      const mode = document.getElementById('providerQuotaMode')?.value;
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const cpaSection = document.getElementById('cpaQuotaConfigSection');
      if (cpaSection) cpaSection.style.display = quotaOn && mode === 'cpa' ? 'block' : 'none';
      const section = document.getElementById('codexQuotaImportSection');
      const hint = document.getElementById('providerQuotaModeHint');
      const label = document.getElementById('providerQuotaAuthLabel');
      const authHint = document.getElementById('providerQuotaAuthHint');
      const textarea = document.getElementById('providerCodexConfigText');
      const isCodex = mode === 'codex_wham';
      const isGrok = mode === 'grok_billing';
      if (section) section.style.display = quotaOn && (isCodex || isGrok) ? 'block' : 'none';
      if (hint) {
        const hints = {
          cpa: this._cpaQuotaConfigHint(),
          grok_billing: t('SuperGrok 使用 ~/.grok/auth.json 查询订阅周池、按需额度和 prepaid credits，接口为非公开接口，字段可能变化'),
          commandcode: t('Command Code 使用供应商 API Key 调用 /alpha/* 接口查询 5 小时、每周与月度额度，Base URL 只取域名（官方为 https://api.commandcode.ai）；Go 套餐不含 API 权限，四个端点全部 404'),
          newapi: t('new-api / one-api 系站点使用令牌 Key 调用 /dashboard/billing/subscription 与 /usage 合并计算总额度与已用，Base URL 只取域名'),
          deepseek: t('DeepSeek 开放平台使用供应商 API Key 调用 /user/balance 查询账户余额，Base URL 只取域名（官方为 https://api.deepseek.com）。接口只返回当前余额，不返回历史用量'),
          openrouter: t('OpenRouter 先查账户 Credits（需要 Management Key），失败后回退 /api/v1/key 普通推理 Key；Base URL 只取域名（官方为 https://openrouter.ai）'),
          moonshot: t('Moonshot / Kimi 使用供应商 API Key 调用 /v1/users/me/balance 查询可用余额；国内站 api.moonshot.cn 为 CNY，国际站 api.moonshot.ai 为 USD'),
          siliconflow: t('SiliconFlow 使用供应商 API Key 调用 /v1/user/info 查询 totalBalance（充值 + 赠送）；国内站 api.siliconflow.cn 为 CNY，国际站 api.siliconflow.com 为 USD'),
          cursor: t('Cursor Pro 使用 User API Key（crsr_）兑换 accessToken，再查 api2.cursor.sh 的 GetCurrentPeriodUsage。套餐字段缺失时改用按模型花费汇总。接口非公开，与聊天 Base URL 无关'),
        };
        hint.textContent = hints[mode] || t('Codex WHAM 使用导入的 OAuth Token 查询 ChatGPT Codex 的 5 小时与 7 天窗口，接口为非公开接口，字段可能变化');
      }
      if (label) label.textContent = isGrok ? 'SuperGrok auth.json' : 'Codex auth.json';
      if (authHint) authHint.innerHTML = isGrok
        ? t('文件通常位于') + ' <code>~/.grok/auth.json</code>' + t('，即 Linux/macOS 下的') + '<code>' + t('/home/你的用户名/.grok/auth.json') + '</code>' + t('。Token 会保存到当前供应商，请勿上传给第三方。')
        : t('文件通常位于') + ' <code>~/.codex/auth.json</code>' + t('，即 Linux/macOS 下的') + '<code>' + t('/home/你的用户名/.codex/auth.json') + '</code>' + t('。Token 会保存到当前供应商，请勿上传给第三方。');
      if (textarea) textarea.placeholder = isGrok ? '{"access_token":"...","user_id":"..."}' : '{"tokens":{"access_token":"...","refresh_token":"..."}}';
    },

    toggleQuotaScheduleFields() {
      const quotaOn = document.getElementById('providerQuotaEnabled')?.value === 'true';
      const scheduleOn = document.getElementById('providerQuotaScheduleEnabled')?.value === 'true';
      const scheduleGroup = document.getElementById('providerQuotaScheduleGroup');
      const intervalGroup = document.getElementById('providerQuotaScheduleIntervalGroup');
      const modeGroup = document.getElementById('providerQuotaModeGroup');
      const meta = document.getElementById('providerQuotaScheduleMeta');
      if (scheduleGroup) scheduleGroup.style.display = quotaOn ? 'block' : 'none';
      if (intervalGroup) intervalGroup.style.display = quotaOn && scheduleOn ? 'block' : 'none';
      if (modeGroup) modeGroup.hidden = !quotaOn;
      if (meta) meta.style.display = quotaOn && meta.dataset.hasMeta === '1' ? 'block' : 'none';
    },

    _setProviderQuotaScheduleMeta(provider) {
      const meta = document.getElementById('providerQuotaScheduleMeta');
      if (!meta) return;
      if (!provider || !provider.quota_last_checked_at) {
        meta.textContent = '';
        meta.dataset.hasMeta = '';
        meta.style.display = 'none';
        return;
      }
      const checkedAt = new Date(provider.quota_last_checked_at);
      const timeText = Number.isNaN(checkedAt.getTime())
        ? String(provider.quota_last_checked_at)
        : CRTime.formatTime(checkedAt);
      if (provider.quota_last_ok) {
        const remaining = provider.quota_last_result?.remaining;
        meta.textContent = remaining != null
          ? `${t('上次定时查询：')}${timeText}${t('，剩余')}${remaining}`
          : `${t('上次定时查询：')}${timeText}${t('，成功')}`;
      } else {
        meta.textContent = `${t('上次定时查询：')}${timeText}${t('，失败')}${provider.quota_last_error ? ' — ' + provider.quota_last_error : ''}`;
      }
      meta.dataset.hasMeta = '1';
    },

    handleProviderCodexConfigFileUpload(event) {
      const file = event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => { document.getElementById('providerCodexConfigText').value = e.target.result; };
      reader.readAsText(file);
    },

    async bindCodexQuotaToProvider() {
      const providerId = document.getElementById('providerId')?.value.trim();
      const text = document.getElementById('providerCodexConfigText')?.value.trim();
      const mode = document.getElementById('providerQuotaMode')?.value;
      const isGrok = mode === 'grok_billing';
      if (!providerId) { alert(`${t('请先保存供应商，再绑定')}${isGrok ? 'SuperGrok' : 'Codex'} OAuth`); return; }
      if (!text) { alert(t('请输入或上传 auth.json')); return; }
      let config;
      try { config = JSON.parse(text); } catch (error) { alert(t('JSON 格式错误: ') + error.message); return; }
      try {
        const response = await fetch(isGrok ? '/api/admin/import-grok' : '/api/admin/import-codex', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, config })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) { alert(result.error || t('绑定失败')); return; }
        alert(`${isGrok ? 'SuperGrok' : 'Codex'}${t('OAuth 已绑定到当前供应商')}`);
        document.getElementById('providerCodexConfigText').value = '';
        document.getElementById('providerCodexConfigFile').value = '';
      } catch (error) { alert(t('绑定失败: ') + error.message); }
    },

    // OpenCode 配置导入

    showImportOpenCodeModal() {
      document.getElementById('openCodeConfigText').value = '';
      document.getElementById('openCodeConfigFile').value = '';
      document.getElementById('importPreview').style.display = 'none';
      clearChildren(document.getElementById('importPreviewContent'));

      this.showModal('importOpenCodeModal');
    },

    handleConfigFileUpload(event) {
      const file = event.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (e) => {
        const content = e.target.result;
        document.getElementById('openCodeConfigText').value = content;
        this.previewConfig(content);
      };
      reader.readAsText(file);
    },

    previewConfig(content) {
      try {
        const config = JSON.parse(content);
        const preview = document.getElementById('importPreview');
        const previewContent = document.getElementById('importPreviewContent');

        let html = '';

        // Claude Code 格式（有 env 字段）
        if (config.env && typeof config.env === 'object') {
          const env = config.env;
          const key = env.ANTHROPIC_AUTH_TOKEN;
          const baseUrl = env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';

          html += `<p style="color: var(--foreground); margin-bottom: 8px;"><strong>${t('Claude Code 配置')}</strong></p>`;
          html += `<div style="margin-left: 12px; margin-bottom: 4px;">
            <span style="color: var(--success);">anthropic</span>
            <span style="color: var(--muted-foreground);"> — ${baseUrl}</span>
            ${key ? `<span style="color: var(--success);"> (${key.substring(0, 8)}****)</span>` : '<span style="color: var(--destructive);">' + t('(无 Key)') + '</span>'}
          </div>`;

          // 显示模型
          const modelKeys = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'];
          const modelNames = [t('默认'), 'Haiku', 'Sonnet', 'Opus'];
          for (let i = 0; i < modelKeys.length; i++) {
            const modelId = env[modelKeys[i]];
            if (modelId) {
              html += `<div style="margin-left: 24px; color: var(--muted-foreground); font-size: 12px;">→ ${modelId} (${modelNames[i]})</div>`;
            }
          }
        } else {
          // OpenCode auth.json 格式
          html += '<p style="color: var(--foreground); margin-bottom: 8px;"><strong>OpenCode auth.json</strong></p>';
          let count = 0;
          for (const [id, entry] of Object.entries(config)) {
            if (entry && entry.key) {
              const masked = entry.key.substring(0, 8) + '****';
              html += `<div style="margin-left: 12px; margin-bottom: 4px;">
                <span style="color: var(--success);">${id}</span>
                <span style="color: var(--muted-foreground);"> — ${masked}</span>
              </div>`;
              count++;
            }
          }
          if (count === 0) {
            html += '<p style="color: var(--muted-foreground); margin-left: 12px;">' + t('未找到有效的 API Key') + '</p>';
          }
        }

        setHTML(previewContent, html);
        preview.style.display = 'block';
      } catch (error) {
        document.getElementById('importPreview').style.display = 'none';
      }
    },

    async importOpenCodeConfig() {
      const providerName = document.getElementById('importProviderName').value.trim();
      const text = document.getElementById('openCodeConfigText').value.trim();

      if (!providerName) { alert(t('请输入供应商名称')); return; }
      if (!text) { alert(t('请输入或上传配置内容')); return; }

      let config;
      try {
        config = JSON.parse(text);
      } catch (error) {
        alert(t('JSON 格式错误: ') + error.message);
        return;
      }

      // 验证格式
      const isClaudeCode = config.env && typeof config.env === 'object';
      const isOpenCode = Object.values(config).some(e => e && e.key);

      if (!isClaudeCode && !isOpenCode) {
        alert(t('未识别的配置格式'));
        return;
      }

      try {
        const response = await fetch('/api/admin/import-opencode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerName, config })
        });

        if (response.ok) {
          const result = await response.json();
          const { created, updated, models } = result.imported;
          let msg = `${t('导入成功!')}`;
          if (created > 0) msg += `${t('\\n新增:')}${created}${t('个供应商')}`;
          if (updated > 0) msg += `${t('\\n更新:')}${updated}${t('个供应商')}`;
          if (models > 0) msg += `${t('\\n模型:')}${models}${t('个')}`;
          alert(msg);
          this.closeModals();
          this.loadProviders();
        } else {
          const err = await response.json().catch(() => ({}));
          alert(err.error || t('导入失败'));
        }
      } catch (error) {
        console.error(t('导入 OpenCode 配置失败:'), error);
        alert(t('导入失败'));
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
