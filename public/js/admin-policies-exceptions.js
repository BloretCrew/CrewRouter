'use strict';

Object.assign(AdminPoliciesApp.prototype, {
  async loadExemptions() {
    const pane = this.pane('Exemptions');
    if (!pane) return;
    this.loading(pane);
    try {
      const [exemptions, appeals] = await Promise.all([
        this._request('/api/admin/policy-exemptions?limit=100'),
        this._request('/api/admin/policy-appeals?limit=100'),
      ]);
      pane.innerHTML = `
        <section class="policy-card">
          <div class="policy-card-head"><h3>${t('临时豁免')}</h3>
            <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="createExemptionBtn">${t('新建豁免')}</button>
          </div>
          <div class="blora-table-wrap"><table class="blora-table">
            <thead><tr><th>${t('主体')}</th><th>${t('策略')}</th><th>${t('原因')}</th><th>${t('到期')}</th><th>${t('次数')}</th><th>${t('状态')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>${(exemptions.items || []).map(item => `<tr>
              <td>${this.esc(item.subject_type)} · ${this.esc(item.username || item.subject_id)}</td>
              <td>${this.esc(item.policy_name || t('全部策略'))}</td>
              <td>${this.esc(item.reason || '-')}</td>
              <td>${item.ends_at ? this.fmt(item.ends_at) : t('永久')}</td>
              <td>${item.used_count || 0}${item.max_uses ? ` / ${item.max_uses}` : ''}</td>
              <td>${item.status === 'active' ? `<span class="blora-badge" data-variant="success">${t('生效')}</span>` : `<span class="blora-badge" data-variant="neutral">${this.esc(item.status)}</span>`}</td>
              <td>${item.status === 'active' ? `<button type="button" class="blora-button" data-variant="outline" data-size="sm" data-exemption-revoke="${item.id}">${t('撤销')}</button>` : '-'}</td>
            </tr>`).join('') || `<tr><td colspan="7" class="policy-empty">${t('暂无豁免')}</td></tr>`}</tbody>
          </table></div>
        </section>
        <section class="policy-card">
          <div class="policy-card-head"><h3>${t('成员申诉')}</h3></div>
          <div class="blora-table-wrap"><table class="blora-table">
            <thead><tr><th>${t('成员')}</th><th>${t('策略')}</th><th>${t('原因')}</th><th>SLA</th><th>${t('状态')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>${(appeals.items || []).map(item => `<tr>
              <td>${this.esc(item.username || item.user_id)}</td>
              <td>${this.esc(item.policy_name || '-')}</td>
              <td>${this.esc(item.reason || '-')}</td>
              <td>${item.sla_due_at ? this.fmt(item.sla_due_at) : '-'}</td>
              <td>${item.status === 'pending' ? `<span class="blora-badge" data-variant="warning">${t('待处理')}</span>` : `<span class="blora-badge" data-variant="neutral">${this.esc(item.status)}</span>`}</td>
              <td class="policy-row-actions">${item.status === 'pending' ? `
                <button type="button" class="blora-button" data-variant="primary" data-size="sm" data-appeal-decide="approve" data-id="${item.id}">${t('通过')}</button>
                <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-appeal-decide="reject" data-id="${item.id}">${t('驳回')}</button>` : '-'}</td>
            </tr>`).join('') || `<tr><td colspan="6" class="policy-empty">${t('暂无申诉')}</td></tr>`}</tbody>
          </table></div>
        </section>
      `;
      pane.querySelector('#createExemptionBtn')?.addEventListener('click', () => this.openExemptionDialog());
      pane.querySelectorAll('[data-exemption-revoke]').forEach(button => {
        button.addEventListener('click', async () => {
          try {
            await this._request(`/api/admin/policy-exemptions/${button.dataset.exemptionRevoke}`, { method: 'DELETE' });
            this.toast(t('豁免已撤销'));
            await this.loadExemptions();
          } catch (error) { this.toast(error.message, 'error'); }
        });
      });
      pane.querySelectorAll('[data-appeal-decide]').forEach(button => {
        button.addEventListener('click', async () => {
          try {
            await this._request(`/api/admin/policy-appeals/${button.dataset.id}/decide`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ decision: button.dataset.appealDecide }),
            });
            this.toast(button.dataset.appealDecide === 'approve' ? t('申诉已通过并生成豁免') : t('申诉已驳回'));
            await this.loadExemptions();
          } catch (error) { this.toast(error.message, 'error'); }
        });
      });
    } catch (error) {
      this.error(pane, error);
    }
  },

  openExemptionDialog() {
    const dialog = Dialog.showModal({
      title: t('新建策略豁免'),
      width: 'min(560px, 96vw)',
      content: `
        <div class="policy-editor-grid">
          <label class="blora-field"><span class="blora-field__label">${t('主体类型')}</span>
            <select class="blora-select" id="exSubjectType"><option value="user">${t('成员')}</option><option value="team">Team</option><option value="api_key">API Key</option></select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('主体 ID')}</span><input class="blora-input" type="number" id="exSubjectId"></label>
          <label class="blora-field"><span class="blora-field__label">${t('策略 ID（留空=全部）')}</span><input class="blora-input" type="number" id="exPolicyId"></label>
          <label class="blora-field"><span class="blora-field__label">${t('有效小时数（留空=永久）')}</span><input class="blora-input" type="number" id="exHours" value="24"></label>
          <label class="blora-field"><span class="blora-field__label">${t('最大使用次数（留空=不限）')}</span><input class="blora-input" type="number" id="exMaxUses"></label>
        </div>
        <label class="blora-field"><span class="blora-field__label">${t('原因')}</span><textarea class="blora-textarea" id="exReason" rows="3"></textarea></label>
      `,
      footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button><button type="button" class="blora-button" data-variant="primary" id="exCreate">${t('创建')}</button>`,
    });
    dialog.element.querySelector('#exCreate')?.addEventListener('click', async () => {
      try {
        const hours = Number(dialog.element.querySelector('#exHours').value);
        await this._request('/api/admin/policy-exemptions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subject_type: dialog.element.querySelector('#exSubjectType').value,
            subject_id: Number(dialog.element.querySelector('#exSubjectId').value),
            policy_id: dialog.element.querySelector('#exPolicyId').value ? Number(dialog.element.querySelector('#exPolicyId').value) : null,
            ends_at: hours > 0 ? new Date(Date.now() + hours * 3600 * 1000).toISOString() : null,
            max_uses: dialog.element.querySelector('#exMaxUses').value ? Number(dialog.element.querySelector('#exMaxUses').value) : null,
            reason: dialog.element.querySelector('#exReason').value,
          }),
        });
        this.toast(t('豁免已创建'));
        dialog.close('created');
        await this.loadExemptions();
      } catch (error) { this.toast(error.message, 'error'); }
    });
  },

  async loadApprovals() {
    const pane = this.pane('Approvals');
    if (!pane) return;
    this.loading(pane);
    try {
      const data = await this._request('/api/admin/policy-approvals?limit=100');
      pane.innerHTML = `
        <div class="blora-table-wrap"><table class="blora-table">
          <thead><tr><th>${t('类型')}</th><th>${t('策略')}</th><th>${t('申请人')}</th><th>${t('预览')}</th><th>${t('状态')}</th><th>${t('时间')}</th><th>${t('操作')}</th></tr></thead>
          <tbody>${(data.items || []).map(item => `<tr>
            <td>${item.kind === 'request' ? t('运行时放行') : t('策略变更')}</td>
            <td>${this.esc(item.policy_name || item.policy_id || '-')}</td>
            <td>${this.esc(item.requested_by_name || '-')}</td>
            <td><code class="policy-desc">${this.esc(JSON.stringify(item.preview || {}))}</code></td>
            <td>${item.status === 'pending' ? `<span class="blora-badge" data-variant="warning">${t('待审批')}</span>` : `<span class="blora-badge" data-variant="neutral">${this.esc(item.status)}</span>`}</td>
            <td>${this.fmt(item.created_at)}</td>
            <td class="policy-row-actions">${item.status === 'pending' ? `
              <button type="button" class="blora-button" data-variant="primary" data-size="sm" data-approval="approve" data-id="${item.id}">${t('通过')}</button>
              <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-approval="reject" data-id="${item.id}">${t('驳回')}</button>` : '-'}</td>
          </tr>`).join('') || `<tr><td colspan="7" class="policy-empty">${t('暂无审批')}</td></tr>`}</tbody>
        </table></div>
        <p class="policy-summary">${t('共')} ${data.total || 0} ${t('条')}</p>
      `;
      pane.querySelectorAll('[data-approval]').forEach(button => {
        button.addEventListener('click', async () => {
          try {
            await this._request(`/api/admin/policy-approvals/${button.dataset.id}/decide`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ decision: button.dataset.approval }),
            });
            this.toast(button.dataset.approval === 'approve' ? t('审批已通过') : t('审批已驳回'));
            await this.loadApprovals();
          } catch (error) { this.toast(error.message, 'error'); }
        });
      });
    } catch (error) {
      this.error(pane, error);
    }
  }
});
