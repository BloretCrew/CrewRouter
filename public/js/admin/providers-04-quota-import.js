// public/js/admin/providers-04-quota-import.js — extracted quota-import methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
renderGlobalProxyPoolList() {
      const container = document.getElementById('globalProxyPoolList');
      if (!container) return;

      const proxies = this._globalProxyPool || [];
      if (proxies.length === 0) {
        setHTML(container, '<div class="settings-hint" style="padding:8px 0;">' + t('暂无手动代理') + '</div>');
        return;
      }

      const VISIBLE_LIMIT = 200;
      const visible = proxies.slice(0, VISIBLE_LIMIT);
      const hiddenCount = proxies.length - visible.length;

      const fragment = document.createDocumentFragment();
      for (const p of visible) {
        const div = document.createElement('div');
        div.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--lg-inset-surface);border:0;box-shadow:var(--lg-inset-rim);border-radius:var(--lg-radius-item);margin-bottom:4px;font-size:13px;';
        setHTML(div, `
          <code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${p.url.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>
          <button type="button" class="blora-button" title="${t('删除')}" style="font-size:14px;color:var(--lg-red-ink);" data-variant="secondary" data-size="icon"><span data-fluent-icon="delete-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`);
        div.querySelector('button').onclick = () => this.removeGlobalProxy(p.id);
        fragment.appendChild(div);
      }

      clearChildren(container);
      container.appendChild(fragment);

      if (hiddenCount > 0) {
        const hint = document.createElement('div');
        hint.style.cssText = 'color:var(--lg-fg-secondary);font-size:12px;padding:4px 0;';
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
        lines.push(`<span style="color:var(--lg-green-ink);">✓</span> ${t('手动代理:')} <b>${manualCount}${'</b>' + t('个')}`);
      } else {
        lines.push(`${'<span style="color:var(--lg-fg-secondary);">' + '-' + '</span>' + t('手动代理: 0 个')}`);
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
            lines.push(`<span style="color:var(--lg-green-ink);">✓</span> ${t('订阅地址:')} <b>${data.count}${'</b>' + t('个代理可用')}`);
          } else if (res.ok && data.count === 0) {
            lines.push(`${'<span style="color:var(--warning);">' + '⚠' + '</span>' + t('订阅地址: 返回内容中未找到有效代理')}`);
          } else {
            lines.push(`${'<span style="color:var(--lg-red-ink);">' + '✗' + '</span>' + t('订阅地址:')}${data.error || t('请求失败')}`);
          }
        } catch (e) {
          lines.pop();
          lines.push(`${'<span style="color:var(--lg-red-ink);">' + '✗' + '</span>' + t('订阅地址:')}${e.message}`);
        }
      } else {
        lines.push(`${'<span style="color:var(--lg-fg-secondary);">' + '-' + '</span>' + t('订阅地址: 未配置')}`);
      }

      setHTML(statusContent, lines.join('<br>'));
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
