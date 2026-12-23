(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadAdminAuditLogs(page = 1) {
      this._adminAuditLogPage = page;
      const seq = this._adminAuditLogLoadSeq = (this._adminAuditLogLoadSeq || 0) + 1;
      const listEl = document.getElementById('adminAuditLogsList');
      const paginationEl = document.getElementById('adminAuditLogsPagination');
      if (!listEl) return;
      setHTML(listEl, pageLoadingHtml(t('加载操作日志...'), { compact: true }));
      try {
        const q = (document.getElementById('adminAuditLogSearch')?.value || '').trim();
        const resourceType = document.getElementById('adminAuditLogResourceFilter')?.value || '';
        const params = new URLSearchParams({ page: String(page), limit: '50' });
        if (q) params.set('q', q);
        if (resourceType) params.set('resource_type', resourceType);
        const res = await fetch(`/api/admin/audit-logs?${params}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._adminAuditLogLoadSeq) return;
        const { items, total, limit } = data;
        if (!items.length) {
          setHTML(listEl, '<p class="api-key-sub-muted" style="text-align:center;padding:24px;">' + t('暂无操作日志') + '</p>');
          setHTML(paginationEl, '');
          return;
        }
        setHTML(listEl, items.map(log => `
          <div class="audit-log-row" style="display:flex;align-items:flex-start;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;">
            <div style="flex:1;min-width:0;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                <span class="blora-badge" data-variant="info">${escapeHtml(log.action)}</span>
                ${log.is_admin ? '<span class="blora-badge" data-variant="danger">' + t('管理员') + '</span>' : ''}
                <strong style="font-size:13px;">${escapeHtml(log.username || '-')}</strong>
                <span style="font-size:13px;color:var(--foreground);">${escapeHtml(log.description || '')}</span>
              </div>
              <div class="api-key-sub-muted" style="font-size:12px;">
                ${escapeHtml(log.resource_type || '-')}${log.resource_id ? ` #${escapeHtml(String(log.resource_id))}` : ''}
                ${log.ip_address ? ` · IP ${escapeHtml(log.ip_address)}` : ''}
                ${log.status ? ` · HTTP ${log.status}` : ''}
                ${log.duration_ms != null ? ` · ${log.duration_ms}ms` : ''}
              </div>
              ${log.details ? `<details style="margin-top:4px;"><summary style="font-size:12px;color:var(--muted-foreground);cursor:pointer;">${t('详情')}</summary><pre style="font-size:12px;margin:4px 0 0;white-space:pre-wrap;word-break:break-all;">${escapeHtml(typeof log.details === 'string' ? log.details : JSON.stringify(log.details, null, 2))}</pre></details>` : ''}
            </div>
            <div style="font-size:12px;color:var(--muted-foreground);white-space:nowrap;" title="${escapeHtml(CRTime.formatTime(log.created_at))}">${escapeHtml(this.formatRelativeTime(log.created_at))}</div>
          </div>`).join(''));

        const totalPages = Math.ceil(total / limit);
        if (totalPages > 1) {
          setHTML(paginationEl, `
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" ${page <= 1 ? 'disabled' : ''} onclick="adminApp.loadAdminAuditLogs(${page - 1})">${t('上一页')}</button>
            <span style="padding:0 8px;font-size:13px;">${page} / ${totalPages}</span>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" ${page >= totalPages ? 'disabled' : ''} onclick="adminApp.loadAdminAuditLogs(${page + 1})">${t('下一页')}</button>`);
        } else {
          setHTML(paginationEl, '');
        }
      } catch (error) {
        if (seq !== this._adminAuditLogLoadSeq) return;
        setHTML(listEl, `<p style="color:var(--destructive);">${escapeHtml(error.message || t('加载失败'))}</p>`);
        setHTML(paginationEl, '');
      }
    },

    async loadAdminCustomPrompts(page = 1) {
      this.promptPage = Math.max(parseInt(page, 10) || 1, 1);
      const seq = this._adminPromptLoadSeq = (this._adminPromptLoadSeq || 0) + 1;
      const container = document.getElementById('adminPromptsList');
      if (!container) return;
      setHTML(container, pageLoadingHtml(t('加载提示词...'), { compact: true }));

      const search = (document.getElementById('adminPromptSearchInput')?.value || '').trim();
      const source = (document.getElementById('adminPromptSourceFilter')?.value || '').trim();
      const sort = (document.getElementById('adminPromptSortSelect')?.value || 'count').trim();
      const params = new URLSearchParams({ page: String(this.promptPage), pageSize: '20' });
      if (search) params.set('search', search);
      if (source) params.set('source', source);
      if (sort) params.set('sort', sort);

      try {
        const res = await fetch(`/api/admin/custom-instructions?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._adminPromptLoadSeq) return;

        const countEl = document.getElementById('adminPromptCount');
        const pageInfoEl = document.getElementById('adminPromptPageInfo');
        const prevBtn = document.getElementById('adminPromptPrevBtn');
        const nextBtn = document.getElementById('adminPromptNextBtn');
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
                <th>${t('关联用户')}</th>
                <th>${t('首次出现')}</th>
                <th>${t('最近出现')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${data.items.map((item, idx) => `
                <tr style="cursor:pointer;" data-admin-prompt-idx="${idx}" title="${t('点击查看详情')}">
                  <td class="cell-clip" style="max-width:280px;">
                    <div style="font-weight:500;display:flex;align-items:center;gap:6px;"><span data-fluent-icon="document-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${escapeHtml(item.file || t('(未知文件)'))}${item.truncated ? `<span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}</div>
                    <div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.preview || '')}</div>
                  </td>
                  <td>${this._usageRequestSourceBadge(item.source)}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.chars, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.occurrence_count, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.user_count, 10) || 0).toLocaleString()}</td>
                  <td style="white-space:nowrap;font-size:12px;">${escapeHtml(CRTime.formatTime(item.first_seen))}</td>
                  <td style="white-space:nowrap;font-size:12px;">${escapeHtml(CRTime.formatTime(item.last_seen))}</td>
                  <td class="cell-actions"><button type="button" class="blora-button" data-admin-prompt-view-idx="${idx}" data-variant="secondary" data-size="sm">${t('查看内容')}</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `);

        container.querySelectorAll('tr[data-admin-prompt-idx]').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            const item = this._promptsCache[parseInt(tr.getAttribute('data-admin-prompt-idx'), 10)];
            if (item) this.showAdminPromptDetail(item.fingerprint);
          });
        });
        container.querySelectorAll('button[data-admin-prompt-view-idx]').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const item = this._promptsCache[parseInt(btn.getAttribute('data-admin-prompt-view-idx'), 10)];
            if (item) this.showAdminPromptDetail(item.fingerprint);
          });
        });
      } catch (error) {
        if (seq !== this._adminPromptLoadSeq) return;
        console.error(t('加载提示词失败:'), error);
        setHTML(container, `<p style="text-align:center;color:var(--destructive);padding:40px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    clearAdminPromptFilters() {
      for (const id of ['adminPromptSearchInput', 'adminPromptSourceFilter']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
      }
      const sortEl = document.getElementById('adminPromptSortSelect');
      if (sortEl) sortEl.value = 'count';
      this.loadAdminCustomPrompts(1);
    },

    async showAdminPromptDetail(fingerprint) {
      const modal = document.getElementById('adminPromptDetailModal');
      const body = document.getElementById('adminPromptDetailBody');
      if (!modal || !body) return;
      body.innerHTML = pageLoadingHtml(t('加载详情...'), { compact: true });
      this.showModal('adminPromptDetailModal');
      modal.classList.add('active');

      try {
        const res = await fetch(`/api/admin/custom-instructions/${encodeURIComponent(fingerprint)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));

        const titleEl = document.getElementById('adminPromptDetailTitle');
        if (titleEl) titleEl.textContent = `${t('提示词详情')} · ${data.file || t('(未知文件)')}`;

        const fmtTime = (v) => v ? CRTime.formatTime(v) : '-';
        const rows = [
          [t('文件名'), escapeHtml(data.file || t('(未知文件)'))],
          [t('客户端'), this._usageRequestSourceBadge(data.source)],
          [t('字符数'), (parseInt(data.chars, 10) || 0).toLocaleString()],
          [t('出现次数'), `${(parseInt(data.occurrence_count, 10) || 0).toLocaleString()}${data.truncated ? ` <span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}`],
          [t('关联用户'), (parseInt(data.user_count, 10) || 0).toLocaleString()],
          [t('注入位置'), (data.positions || []).length ? escapeHtml(data.positions.join(', ')) : '-'],
          [t('首次出现'), escapeHtml(fmtTime(data.first_seen))],
          [t('最近出现'), escapeHtml(fmtTime(data.last_seen))],
        ];

        const refs = Array.isArray(data.recent_refs) ? data.recent_refs : [];
        const overviewHtml = rows.map(([label, value]) => `
          <div class="prompt-detail-row"><span class="prompt-detail-label">${label}</span><span class="prompt-detail-value">${value}</span></div>
        `).join('');
        const refsHtml = refs.length ? `
          <h4 class="prompt-refs-heading">${t('最近引用记录')}（${t('最近')} ${refs.length} ${t('条')}）</h4>
          <div class="prompt-refs-scroll"><table class="prompt-refs-table">
            <colgroup><col class="prompt-ref-id"><col class="prompt-ref-time"><col class="prompt-ref-user"><col class="prompt-ref-model"><col class="prompt-ref-source"></colgroup>
            <thead><tr><th>${t('记录 ID')}</th><th>${t('时间')}</th><th>${t('用户')}</th><th>${t('模型')}</th><th>${t('客户端')}</th></tr></thead>
            <tbody>${refs.map(r => `
              <tr>
                <td><code>${escapeHtml(String(r.record_id))}</code></td>
                <td>${escapeHtml(fmtTime(r.created_at))}</td>
                <td>${escapeHtml(r.username || String(r.user_id ?? '-'))}</td>
                <td>${window.ModelIcon?.modelDisplayHtml?.(r, r.model_name || r.model_id || '-', { className: 'model-inline-icon', escape: escapeHtml }) || escapeHtml(r.model_name || r.model_id || '-')}</td>
                <td>${this._usageRequestSourceBadge(r.request_source)}</td>
              </tr>`).join('')}
            </tbody>
          </table></div>` : `<p class="prompt-detail-empty">${t('暂无引用记录')}</p>`;
        this._adminPromptDetailPage = 0;
        setHTML(body, `
          <nav class="prompt-detail-tabs" role="tablist" aria-label="${t('提示词详情分页')}">
            <button type="button" class="blora-button" data-variant="primary" role="tab" aria-selected="true" aria-controls="adminPromptPage-overview" onclick="adminApp.setAdminPromptDetailPage(0)">${t('概要')}</button>
            <button type="button" class="blora-button" data-variant="ghost" role="tab" aria-selected="false" aria-controls="adminPromptPage-content" onclick="adminApp.setAdminPromptDetailPage(1)">${t('完整内容')}</button>
            <button type="button" class="blora-button" data-variant="ghost" role="tab" aria-selected="false" aria-controls="adminPromptPage-refs" onclick="adminApp.setAdminPromptDetailPage(2)">${t('最近引用')}</button>
          </nav>
          <div class="prompt-detail-page-status" aria-live="polite"><span id="adminPromptDetailPageCounter">1 / 3</span></div>
          <section class="prompt-detail-page" id="adminPromptPage-overview" role="tabpanel">${overviewHtml}</section>
          <section class="prompt-detail-page" id="adminPromptPage-content" role="tabpanel" hidden>
            <pre id="adminPromptFullContent" class="prompt-detail-full-content">${escapeHtml(data.content || '')}</pre>
            <div class="prompt-detail-copy"><button type="button" class="blora-button" data-variant="outline" data-size="sm" onclick="adminApp.copyAdminPromptContent(this)">⧉ ${t('复制内容')}</button></div>
          </section>
          <section class="prompt-detail-page" id="adminPromptPage-refs" role="tabpanel" hidden>${refsHtml}</section>
          <nav class="prompt-detail-pagination" aria-label="${t('提示词详情分页操作')}" data-page="1">
            <button type="button" class="blora-button" data-variant="outline" id="adminPromptDetailPrev" onclick="adminApp.setAdminPromptDetailPage(adminApp._adminPromptDetailPage - 1)" disabled>${t('上一页')}</button>
            <span id="adminPromptDetailPageIndex">1 / 3</span>
            <button type="button" class="blora-button" data-variant="outline" id="adminPromptDetailNext" onclick="adminApp.setAdminPromptDetailPage(adminApp._adminPromptDetailPage + 1)">${t('下一页')}</button>
          </nav>
        `);
      } catch (error) {
        console.error(t('加载提示词详情失败:'), error);
        setHTML(body, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    setAdminPromptDetailPage(page) {
      this._adminPromptDetailPage = Math.max(0, Math.min(2, Number(page) || 0));
      const ids = ['overview', 'content', 'refs'];
      ids.forEach((id, index) => {
        const panel = document.getElementById(`adminPromptPage-${id}`);
        if (panel) panel.hidden = index !== this._adminPromptDetailPage;
        const tab = document.querySelector(`#adminPromptDetailBody [aria-controls="adminPromptPage-${id}"]`);
        if (tab) {
          tab.setAttribute('aria-selected', String(index === this._adminPromptDetailPage));
          tab.dataset.variant = index === this._adminPromptDetailPage ? 'primary' : 'ghost';
        }
      });
      const label = `${this._adminPromptDetailPage + 1} / ${ids.length}`;
      ['adminPromptDetailPageCounter', 'adminPromptDetailPageIndex'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = label;
      });
      const prev = document.getElementById('adminPromptDetailPrev');
      const next = document.getElementById('adminPromptDetailNext');
      if (prev) prev.disabled = this._adminPromptDetailPage === 0;
      if (next) next.disabled = this._adminPromptDetailPage === ids.length - 1;
      const body = document.querySelector('#adminPromptDetailModal .modal-body');
      if (body) body.scrollTop = 0;
    },

    copyAdminPromptContent(btn) {
      const text = document.getElementById('adminPromptFullContent')?.textContent || '';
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
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
