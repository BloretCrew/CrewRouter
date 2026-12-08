// public/js/app/policy-audit.js — 3 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadPolicyCenter() {
      const statusEl = document.getElementById('policyCenterStatus');
      const policiesEl = document.getElementById('policyCenterPolicies');
      const exemptionsEl = document.getElementById('policyCenterExemptions');
      const blocksEl = document.getElementById('policyCenterBlocks');
      const appealsEl = document.getElementById('policyCenterAppeals');
      if (!statusEl) return;
      const fmt = value => window.CRTime ? window.CRTime.formatTimeHtml(value) : escapeHtml(value ? CRTime.formatTime(value) : '-');
      const esc = value => escapeHtml(value == null ? '' : String(value));
      try {
        const [mine, blocks, appeals] = await Promise.all([
          fetch('/api/user/policies/mine', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : {}),
          fetch('/api/user/policies/blocks', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : []),
          fetch('/api/user/policy-appeals', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : []),
        ]);
        const suspension = mine.suspension || {};
        statusEl.innerHTML = `
          <div class="policy-stat-grid">
            <div class="policy-stat-card"><span class="policy-stat-value">${suspension.suspended ? t('已暂停') : t('正常')}</span><span class="policy-stat-label">${t('账号状态')}</span><span class="policy-stat-hint">${suspension.suspended ? esc(suspension.reason || '') : t('可正常使用')}</span></div>
            <div class="policy-stat-card"><span class="policy-stat-value">${(mine.policies || []).length}</span><span class="policy-stat-label">${t('生效策略')}</span><span class="policy-stat-hint">${esc(mine.settings?.enforcement_mode || 'enforce')}</span></div>
            <div class="policy-stat-card"><span class="policy-stat-value">${(mine.exemptions || []).length}</span><span class="policy-stat-label">${t('临时豁免')}</span><span class="policy-stat-hint">${mine.bypass ? t('已开启策略豁免') : t('未开启')}</span></div>
            <div class="policy-stat-card"><span class="policy-stat-value">${(blocks || []).length}</span><span class="policy-stat-label">${t('最近拦截')}</span><span class="policy-stat-hint">decision=block</span></div>
          </div>
        `;
        policiesEl.innerHTML = `<table class="blora-table"><thead><tr><th>${t('名称')}</th><th>${t('作用域')}</th><th>${t('效果')}</th><th>${t('动作')}</th><th>${t('分类')}</th><th>${t('有效期')}</th></tr></thead><tbody>${
          (mine.policies || []).map(policy => `<tr><td>${esc(policy.name)}</td><td>${esc(policy.scope_type)}</td><td>${esc(policy.effect)}</td><td>${esc(policy.action)}</td><td>${esc(policy.category)}</td><td>${policy.ends_at ? fmt(policy.ends_at) : t('长期')}</td></tr>`).join('') || `<tr><td colspan="6" class="policy-empty">${t('暂无策略')}</td></tr>`
        }</tbody></table>`;
        exemptionsEl.innerHTML = `<table class="blora-table"><thead><tr><th>${t('策略')}</th><th>${t('原因')}</th><th>${t('到期')}</th><th>${t('次数')}</th></tr></thead><tbody>${
          (mine.exemptions || []).map(item => `<tr><td>${esc(item.policy_id || t('全部'))}</td><td>${esc(item.reason || '-')}</td><td>${item.ends_at ? fmt(item.ends_at) : t('永久')}</td><td>${item.used_count || 0}${item.max_uses ? ` / ${item.max_uses}` : ''}</td></tr>`).join('') || `<tr><td colspan="4" class="policy-empty">${t('暂无豁免')}</td></tr>`
        }</tbody></table>`;
        blocksEl.innerHTML = `<table class="blora-table"><thead><tr><th>${t('时间')}</th><th>${t('策略')}</th><th>${t('客户端')}</th><th>${t('模型')}</th><th>${t('原因')}</th><th>${t('操作')}</th></tr></thead><tbody>${
          (blocks || []).map(hit => `<tr><td>${fmt(hit.created_at)}</td><td>${esc(hit.policy_name || '-')}</td><td>${esc(hit.request_source || '-')}</td><td>${esc(hit.requested_model || '-')}</td><td>${esc(hit.reason || '-')}</td><td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-appeal-hit="${hit.id}" data-policy-id="${hit.policy_id || ''}">${t('申诉')}</button></td></tr>`).join('') || `<tr><td colspan="6" class="policy-empty">${t('暂无拦截')}</td></tr>`
        }</tbody></table>`;
        appealsEl.innerHTML = `<table class="blora-table"><thead><tr><th>${t('时间')}</th><th>${t('策略')}</th><th>${t('原因')}</th><th>${t('状态')}</th><th>${t('处理结果')}</th></tr></thead><tbody>${
          (appeals || []).map(item => `<tr><td>${fmt(item.created_at)}</td><td>${esc(item.policy_name || item.policy_id || '-')}</td><td>${esc(item.reason || '-')}</td><td>${esc(item.status)}</td><td>${esc(item.resolution || '-')}</td></tr>`).join('') || `<tr><td colspan="5" class="policy-empty">${t('暂无申诉')}</td></tr>`
        }</tbody></table>`;
        blocksEl.querySelectorAll('[data-appeal-hit]').forEach(button => {
          button.addEventListener('click', () => this.openPolicyAppeal(Number(button.dataset.appealHit), button.dataset.policyId ? Number(button.dataset.policyId) : null));
        });
      } catch (error) {
        statusEl.innerHTML = `<p class="policy-error">${esc(error.message || t('加载失败'))}</p>`;
      }
    },

    openPolicyAppeal(hitId, policyId) {
      const dialog = Dialog.showModal({
        title: t('提交策略申诉'),
        width: 'min(520px, 96vw)',
        content: `
          <label class="blora-field"><span class="blora-field__label">${t('申诉原因')}</span>
            <textarea class="blora-textarea" id="appealReason" rows="5" placeholder="${t('请说明为什么需要解除该限制')}"></textarea>
          </label>
        `,
        footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button><button type="button" class="blora-button" data-variant="primary" id="appealSubmit">${t('提交申诉')}</button>`,
      });
      dialog.element.querySelector('#appealSubmit')?.addEventListener('click', async () => {
        try {
          const reason = dialog.element.querySelector('#appealReason').value.trim();
          if (!reason) throw new Error(t('请填写申诉原因'));
          const response = await fetch('/api/user/policy-appeals', {
            method: 'POST',
            credentials: 'same-origin',
            headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ hit_id: hitId, policy_id: policyId, reason }),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || t('提交失败'));
          dialog.close('submitted');
          this.showToast(t('申诉已提交'), 'success');
          await this.loadPolicyCenter();
        } catch (error) {
          this.showToast(error.message || t('提交失败'), 'error');
        }
      });
    },

    _ensureAuditLogsFilterBar() {
      if (this._auditLogsFilterBar) return this._auditLogsFilterBar;
      const host = document.getElementById('auditLogsFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;
      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        hashPrefix: '#auditLogs',
        searchLabel: '搜索操作日志',
        searchPlaceholder: '搜索操作、描述、IP 或资源 ID...',
        defaults: { q: '', resource_type: '', status: '', start: '', end: '' },
        labels: { resource_type: '操作类型', status: '状态', start: '开始日期', end: '结束日期' },
        quickChips: [
          { id: 'al-ok', key: 'status', value: 'success', label: '成功', groupLabel: '状态' },
          { id: 'al-err', key: 'status', value: 'error', label: '失败', groupLabel: '状态' }
        ],
        advancedFields: [
          {
            key: 'resource_type',
            label: '操作类型',
            allLabel: '全部操作',
            options: [
              { value: 'api_key', label: 'API Key' },
              { value: 'cokey', label: 'Co-Key' },
              { value: 'user', label: '用户' },
              { value: 'auth', label: '认证' },
              { value: 'provider', label: '供应商' },
              { value: 'model', label: '模型' }
            ]
          },
          {
            type: 'date-range',
            key: 'dateRange',
            startKey: 'start',
            endKey: 'end',
            label: '日期范围'
          }
        ],
        primaryExtraHtml: `<button type="button" class="blora-button" data-variant="outline" data-size="sm" onclick="app.loadAuditLogs(1)">${t('刷新')}</button>`,
        onChange: () => this.loadAuditLogs(1)
      });
      bar.mount();
      this._auditLogsFilterBar = bar;
      return bar;
    },

    async loadAuditLogs(page = 1) {
      this._ensureAuditLogsFilterBar();
      this._auditLogPage = page;
      const seq = this._auditLogLoadSeq = (this._auditLogLoadSeq || 0) + 1;
      const listEl = document.getElementById('auditLogsList');
      const paginationEl = document.getElementById('auditLogsPagination');
      if (!listEl) return;
      setHTML(listEl, pageLoadingHtml(t('加载操作日志...')));
      try {
        const st = this._auditLogsFilterBar?.getState?.() || {};
        const params = new URLSearchParams({ page: String(page), limit: '50' });
        if (st.resource_type) params.set('resource_type', st.resource_type);
        if (st.q) params.set('q', st.q.trim());
        if (st.status) params.set('status', st.status);
        if (st.start) params.set('start', st.start);
        if (st.end) params.set('end', st.end);
        const res = await fetch(`/api/user/audit-logs?${params}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._auditLogLoadSeq) return;
        const { items, total, limit } = data;
        this._auditLogsFilterBar?.setResultCount(`${t('共')} ${total} ${t('条日志')}`);
        if (!items.length) {
          setHTML(listEl, '<p class="api-key-sub-muted" style="text-align:center;padding:24px;">' + t('暂无操作日志') + '</p>');
          setHTML(paginationEl, '');
          return;
        }
        setHTML(listEl, items.map(log => `
          <div class="audit-log-row" style="display:flex;align-items:flex-start;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;">
            <div style="flex:1;min-width:0;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                <span class="blora-badge audit-log-action" data-variant="primary">${escapeHtml(log.action)}</span>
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
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" ${page <= 1 ? 'disabled' : ''} onclick="app.loadAuditLogs(${page - 1})">${t('上一页')}</button>
            <span style="padding:0 8px;font-size:13px;">${page} / ${totalPages}</span>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" ${page >= totalPages ? 'disabled' : ''} onclick="app.loadAuditLogs(${page + 1})">${t('下一页')}</button>`);
        } else {
          setHTML(paginationEl, '');
        }
      } catch (error) {
        if (seq !== this._auditLogLoadSeq) return;
        setHTML(listEl, `<p style="color:var(--destructive);">${escapeHtml(error.message || t('加载失败'))}</p>`);
        setHTML(paginationEl, '');
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
