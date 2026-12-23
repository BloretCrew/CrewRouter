// public/js/app/prompts.js — 11 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadCustomPrompts(page = 1) {
      this.promptPage = Math.max(parseInt(page, 10) || 1, 1);
      const container = document.getElementById('promptsList');
      if (!container) return;
      setHTML(container, pageLoadingHtml(t('加载提示词...'), { compact: true }));

      const search = (document.getElementById('promptSearchInput')?.value || '').trim();
      const source = (document.getElementById('promptSourceFilter')?.value || '').trim();
      const sort = (document.getElementById('promptSortSelect')?.value || 'count').trim();
      const params = new URLSearchParams({ page: String(this.promptPage), pageSize: '20' });
      if (search) params.set('search', search);
      if (source) params.set('source', source);
      if (sort) params.set('sort', sort);

      try {
        const res = await fetch(`/api/user/custom-instructions?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));

        const countEl = document.getElementById('promptCount');
        const pageInfoEl = document.getElementById('promptPageInfo');
        const prevBtn = document.getElementById('promptPrevBtn');
        const nextBtn = document.getElementById('promptNextBtn');
        const totalPages = Math.ceil((data.total || 0) / 20) || 1;

        if (countEl) countEl.textContent = `${t('共')}${data.total || 0}${t('条去重结果')}`;
        if (pageInfoEl) pageInfoEl.textContent = `${t('第')}${data.page} / ${totalPages}${t('页')}`;
        if (prevBtn) prevBtn.disabled = data.page <= 1;
        if (nextBtn) nextBtn.disabled = data.page >= totalPages;

        if (!data.items || data.items.length === 0) {
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无提示词记录') + '</p>');
          return;
        }
        this._promptsCache = data.items;

        setHTML(container, `
          <table>
            <thead>
              <tr>
                <th>${t('文件名')}</th>
                <th>${t('来源')}</th>
                <th>${t('字符数')}</th>
                <th>${t('出现次数')}</th>
                <th>${t('首次出现')}</th>
                <th>${t('最近出现')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${data.items.map((item, idx) => `
                <tr style="cursor:pointer;" data-prompt-idx="${idx}" title="${t('点击查看详情')}">
                  <td class="cell-clip" style="max-width:280px;">
                    <div style="font-weight:500;display:flex;align-items:center;gap:6px;"><span data-fluent-icon="document-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${escapeHtml(item.file || t('(未知文件)'))}${item.truncated ? `<span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}</div>
                    <div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.preview || '')}</div>
                  </td>
                  <td>${this._usageRequestSourceBadge(item.source)}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.chars, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.occurrence_count, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-size:12px;">${escapeHtml(CRTime.formatTime(item.first_seen))}</td>
                  <td style="white-space:nowrap;font-size:12px;">${escapeHtml(CRTime.formatTime(item.last_seen))}</td>
                  <td class="cell-actions"><button type="button" class="blora-button" data-prompt-view-idx="${idx}" data-variant="secondary" data-size="sm">${t('查看内容')}</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `);

        container.querySelectorAll('tr[data-prompt-idx]').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            const item = this._promptsCache[parseInt(tr.getAttribute('data-prompt-idx'), 10)];
            if (item) this.showCustomPromptDetail(item.fingerprint);
          });
        });
        container.querySelectorAll('button[data-prompt-view-idx]').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const item = this._promptsCache[parseInt(btn.getAttribute('data-prompt-view-idx'), 10)];
            if (item) this.showCustomPromptDetail(item.fingerprint);
          });
        });
      } catch (error) {
        console.error(t('加载提示词失败:'), error);
        setHTML(container, `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    clearPromptFilters() {
      for (const id of ['promptSearchInput', 'promptSourceFilter']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      const sortEl = document.getElementById('promptSortSelect');
      if (sortEl) sortEl.value = 'count';
      this.loadCustomPrompts(1);
    },

    async showCustomPromptDetail(fingerprint) {
      const modal = document.getElementById('promptDetailModal');
      const content = document.getElementById('promptDetailContent');
      if (!modal || !content) return;
      setHTML(content, pageLoadingHtml(t('加载详情...'), { compact: true }));
      if (modal.show) modal.show();
      else modal.setAttribute('open', '');

      try {
        const res = await fetch(`/api/user/custom-instructions/${encodeURIComponent(fingerprint)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        this._promptDetailData = data;

        const titleEl = document.getElementById('promptDetailTitle');
        if (titleEl) titleEl.textContent = `${t('提示词详情')} · ${data.file || t('(未知文件)')}`;

        const fmtTime = (v) => v ? CRTime.formatTime(v) : '-';
        const rows = [
          [t('文件名'), escapeHtml(data.file || t('(未知文件)'))],
          [t('客户端'), this._usageRequestSourceBadge(data.source)],
          [t('字符数'), (parseInt(data.chars, 10) || 0).toLocaleString()],
          [t('出现次数'), `${(parseInt(data.occurrence_count, 10) || 0).toLocaleString()}${data.truncated ? ` <span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}`],
          [t('注入位置'), (data.positions || []).length ? escapeHtml(data.positions.join(', ')) : '-'],
          [t('首次出现'), escapeHtml(fmtTime(data.first_seen))],
          [t('最近出现'), escapeHtml(fmtTime(data.last_seen))],
        ];

        let refsHtml = '';
        if (Array.isArray(data.recent_refs) && data.recent_refs.length) {
          refsHtml = `
            <h4 style="margin:16px 0 8px;font-size:14px;">${t('最近引用记录')}（${t('最近')} ${data.recent_refs.length} ${t('条')}）</h4>
            <div style="overflow-x:auto;overflow-y:hidden;">
              <table class="table prompt-refs-table">
                <thead><tr><th>${t('记录 ID')}</th><th>${t('时间')}</th><th>${t('模型')}</th><th>${t('客户端')}</th></tr></thead>
                <tbody>
                  ${data.recent_refs.map(r => `
                    <tr>
                      <td><code style="font-size:12px;">${escapeHtml(String(r.record_id))}</code></td>
                      <td style="white-space:nowrap;font-size:12px;">${escapeHtml(fmtTime(r.created_at))}</td>
                      <td class="cell-clip" style="max-width:220px;">${window.ModelIcon?.modelDisplayHtml?.(r, r.model_name || r.model_id || '-', { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(r.model_name || r.model_id || '-')}</td>
                      <td>${this._usageRequestSourceBadge(r.request_source)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>`;
        }

        setHTML(content, `
          ${rows.map(([label, value]) => `
            <div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">
              <span style="color:var(--muted-foreground);font-size:13px;">${label}</span>
              <span style="font-size:14px;">${value}</span>
            </div>
          `).join('')}
          <div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:start;padding:12px 0 0;border-bottom:1px solid var(--border);">
            <span style="color:var(--muted-foreground);font-size:13px;">${t('完整内容')}</span>
            <pre id="promptFullContent" style="background:var(--background);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin:0;max-height:360px;overflow-y:auto;">${escapeHtml(data.content || '')}</pre>
          </div>
          <div style="padding:8px 0;"><button type="button" class="blora-button" data-variant="outline" data-size="sm" onclick="app.copyPromptContent(this)"><span data-fluent-icon="copy-16-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('复制内容')}</span></button></div>
          ${refsHtml}
        `);
      } catch (error) {
        console.error(t('加载提示词详情失败:'), error);
        setHTML(content, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    // ================= 注入提示词（请求侧 system 注入，模型库同款卡片风格） =================

    async loadInjectPrompts() {
      const container = document.getElementById('injectPromptsList');
      if (!container) return;
      try {
        const res = await fetch('/api/user/inject-prompts');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        this._injectPrompts = data.items || [];
        setHTML(container, this._injectPrompts.length
          ? this._injectPrompts.map(item => this.renderInjectPromptCard(item)).join('')
          : `<div class="model-library-item" style="grid-column:1/-1;cursor:default;"><div class="model-library-item-info"><div class="model-library-item-desc" style="text-align:center;">${t('暂无注入条目，点击右上角「新建条目」创建')}</div></div></div>`);
      } catch (error) {
        setHTML(container, `<div class="model-library-item" style="grid-column:1/-1;cursor:default;"><div class="model-library-item-info"><div class="model-library-item-desc">${escapeHtml(error.message || t('加载失败'))}</div></div></div>`);
      }
    },

    renderInjectPromptCard(item) {
      if (!item) return '';
      const preview = String(item.content || '').replace(/\s+/g, ' ').trim();
      const boundCount = (item.bound_key_ids || []).length;
      const scopeBadge = !item.enabled
        ? ''
        : (boundCount > 0
          ? `<span class="blora-badge" data-variant="info">${t('{n} 个 Key', { n: boundCount })}</span>`
          : `<span class="blora-badge" data-variant="success">${t('全局生效')}</span>`);
      const disabledBadge = item.enabled ? '' : `<span class="blora-badge" data-variant="neutral">${t('已停用')}</span>`;
      return `
      <div class="model-library-item ${item.enabled ? '' : 'model-hidden'}" data-inject-id="${escapeHtml(item.id)}" style="cursor:default;">
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            <span>${escapeHtml(item.name)}</span>
            <div class="model-item-badges">${scopeBadge}${disabledBadge}</div>
          </div>
          <div class="model-library-item-desc" style="-webkit-line-clamp:1;">${escapeHtml(preview)}</div>
        </div>
        <div class="model-library-item-actions">
          <blora-switch ${item.enabled ? 'checked' : ''} aria-label="${escapeHtml(item.enabled ? t('点击停用') : t('点击启用'))}" onclick="event.stopPropagation()" onchange="app.toggleInjectPrompt(${parseInt(item.id, 10)}, this.checked)"></blora-switch>
          <button type="button" class="blora-button" onclick="app.showInjectPromptModal(${parseInt(item.id, 10)})" data-variant="secondary" data-size="sm">${t('编辑')}</button>
          <button type="button" class="blora-button" onclick="app.deleteInjectPrompt(${parseInt(item.id, 10)})" data-variant="secondary" data-size="sm">${t('删除')}</button>
        </div>
      </div>`;
    },

    async showInjectPromptModal(id = null) {
      const modal = document.getElementById('injectPromptModal');
      if (!modal) return;
      this._editingInjectId = id ? parseInt(id, 10) : null;
      const item = this._editingInjectId ? (this._injectPrompts || []).find(p => parseInt(p.id, 10) === this._editingInjectId) : null;

      const titleEl = document.getElementById('injectPromptModalTitle');
      if (titleEl) titleEl.textContent = item ? `${t('编辑注入条目')} · ${item.name}` : t('新建条目');
      document.getElementById('injectPromptName').value = item?.name || '';
      document.getElementById('injectPromptContent').value = item?.content || '';

      // Key 绑定多选：每次打开拉取最新列表；不勾选任何 Key = 对所有 Key 全局生效
      const keyListEl = document.getElementById('injectPromptKeyList');
      setHTML(keyListEl, pageLoadingHtml(t('加载中...'), { compact: true }));
      let keys = [];
      try {
        const res = await fetch('/api/user/inject-prompts/my-keys');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        keys = data.items || [];
      } catch (error) {
        setHTML(keyListEl, `<p style="font-size:13px;color:var(--destructive);margin:0;">${escapeHtml(error.message || t('加载失败'))}</p>`);
        if (modal.show) modal.show();
        else modal.setAttribute('open', '');
        return;
      }

      const bound = new Set((item?.bound_key_ids || []).map(v => String(v)));
      if (!keys.length) {
        setHTML(keyListEl, `<p style="font-size:13px;color:var(--muted-foreground);margin:0;">${t('暂无可用 Key，保存后将对所有 Key 全局生效')}</p>`);
      } else {
        setHTML(keyListEl, `
          <p style="font-size:12px;color:var(--muted-foreground);margin:0 0 4px;">${t('不勾选任何 Key 时对所有 Key 全局生效；勾选后仅对所选 Key 生效')}</p>
          ${keys.map(k => `
            <label style="display:flex;align-items:center;gap:8px;padding:6px 0;font-size:13px;border-bottom:1px solid var(--border);">
              <blora-checkbox class="inject-key-check" aria-label="${escapeHtml(k.name)}" value="${escapeHtml(k.id)}" ${bound.has(String(k.id)) ? 'checked' : ''}></blora-checkbox>
              <span>${escapeHtml(k.name)}${k.key_prefix ? `&nbsp;<code style="font-size:11px;color:var(--muted-foreground);">${escapeHtml(k.key_prefix)}…</code>` : ''}</span>
            </label>`).join('')}
        `);
      }

      if (modal.show) modal.show();
      else modal.setAttribute('open', '');
    },

    async saveInjectPrompt() {
      const id = this._editingInjectId;
      const name = (document.getElementById('injectPromptName')?.value || '').trim();
      const content = document.getElementById('injectPromptContent')?.value || '';
      if (!name) { alert(t('名称不能为空')); return; }
      if (!content.trim()) { alert(t('内容不能为空')); return; }
      if (new TextEncoder().encode(content).length > 32 * 1024) { alert(t('内容超过 32KB 上限')); return; }

      try {
        const res = await fetch(id ? `/api/user/inject-prompts/${id}` : '/api/user/inject-prompts', {
          method: id ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, content })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('保存失败'));

        // 绑定选择随条目一起保存
        const keyIds = [...document.querySelectorAll('#injectPromptKeyList .inject-key-check')].filter(cb => cb.checked).map(cb => parseInt(cb.getAttribute('value'), 10));
        await this.saveInjectPromptKeys(data.item?.id || id, keyIds);

        this.closeModals();
        this.showToast(t('已保存'), 'success');
        await this.loadInjectPrompts();
      } catch (error) {
        alert(error.message || t('保存失败'));
      }
    },

    async saveInjectPromptKeys(promptId, keyIds) {
      if (promptId == null) return;
      const res = await fetch(`/api/user/inject-prompts/${promptId}/keys`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keyIds: Array.isArray(keyIds) ? keyIds : [] })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('保存失败'));
    },

    async deleteInjectPrompt(id) {
      if (!confirm(t('确认删除此注入条目？删除后转发的请求不再包含该条内容'))) return;
      try {
        const res = await fetch(`/api/user/inject-prompts/${id}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('删除失败'));
        this.showToast(t('已删除'), 'success');
        await this.loadInjectPrompts();
      } catch (error) {
        alert(error.message || t('删除失败'));
      }
    },

    async toggleInjectPrompt(id, enabled) {
      try {
        const res = await fetch(`/api/user/inject-prompts/${id}/toggle`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !!enabled })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('操作失败'));
        await this.loadInjectPrompts();
      } catch (error) {
        alert(error.message || t('操作失败'));
        await this.loadInjectPrompts();
      }
    },

    copyPromptContent(btn) {
      const text = document.getElementById('promptFullContent')?.textContent || '';
      const done = () => {
        if (!btn) return;
        const original = btn.innerHTML;
        btn.innerHTML = `✓ ${t('已复制')}`;
        setTimeout(() => { btn.innerHTML = original; }, 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => {});
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch { /* 忽略 */ }
        document.body.removeChild(ta);
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
