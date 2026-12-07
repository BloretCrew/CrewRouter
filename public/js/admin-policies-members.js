'use strict';

Object.assign(AdminPoliciesApp.prototype, {
  async loadMembers() {
    const pane = this.pane('Members');
    if (!pane) return;
    this.loading(pane);
    try {
      const params = new URLSearchParams({ limit: '200' });
      if (this._memberFilters.q) params.set('q', this._memberFilters.q);
      if (this._memberFilters.status) params.set('status', this._memberFilters.status);
      const data = await this._request(`/api/admin/policy-members?${params.toString()}`);
      this._members = data.items || [];
      pane.innerHTML = `
        <div class="policy-filter-bar">
          <input type="search" class="blora-input" id="memberSearch" placeholder="搜索成员" value="${this.esc(this._memberFilters.q)}">
          <select class="blora-select" id="memberStatusFilter">
            <option value="">${t('全部状态')}</option>
            <option value="active" ${this._memberFilters.status === 'active' ? 'selected' : ''}>${t('正常')}</option>
            <option value="suspended" ${this._memberFilters.status === 'suspended' ? 'selected' : ''}>${t('暂停中')}</option>
          </select>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" id="loginEventsBtn">${t('登录事件')}</button>
        </div>
        <div class="policy-bulk-bar" hidden>
          <span>${t('已选')} <strong id="memberSelectedCount">0</strong> ${t('位成员')}</span>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-bulk="suspend">${t('暂停 24 小时')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-bulk="resume">${t('恢复')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-bulk="offboard">${t('离岗停用')}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="memberClearSelection">${t('清除选择')}</button>
        </div>
        <div class="blora-table-wrap">
          <table class="blora-table">
            <thead><tr><th class="policy-select-col"><input type="checkbox" id="memberSelectAll" aria-label="${t('全选成员')}"></th><th>${t('成员')}</th><th>Team</th><th>${t('Team 角色')}</th><th>${t('状态')}</th><th>${t('暂停至')}</th><th>${t('生效策略')}</th><th>${t('24h 命中')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>
              ${this._members.map(member => this._memberRow(member)).join('') || `<tr><td colspan="9" class="policy-empty">${this.esc(this.t('暂无成员'))}</td></tr>`}
            </tbody>
          </table>
        </div>
        <p class="policy-summary">${t('共')} ${data.total || 0} ${t('位成员')}</p>
      `;
      let timer = null;
      pane.querySelector('#memberSearch')?.addEventListener('input', event => {
        clearTimeout(timer);
        timer = setTimeout(() => { this._memberFilters.q = event.target.value.trim(); this.loadMembers(); }, 300);
      });
      pane.querySelector('#memberStatusFilter')?.addEventListener('change', event => {
        this._memberFilters.status = event.target.value;
        this.loadMembers();
      });
      pane.querySelector('#loginEventsBtn')?.addEventListener('click', () => this.openLoginEvents());
      this._bindMemberSelection(pane);
      pane.querySelectorAll('[data-member-bulk]').forEach(button => {
        button.addEventListener('click', () => this.bulkMemberAction(button.dataset.memberBulk));
      });
      pane.querySelector('#memberClearSelection')?.addEventListener('click', () => {
        this._selectedMembers.clear();
        this.loadMembers();
      });
      pane.querySelectorAll('[data-member-role]').forEach(select => {
        select.addEventListener('change', async () => {
          const member = (this._members || []).find(item => Number(item.id) === Number(select.dataset.memberRole));
          try {
            await this._request(`/api/admin/policy-members/${select.dataset.memberRole}/role`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ team_id: member?.team_id, role: select.value }),
            });
            this.toast(t('角色已更新'));
          } catch (error) {
            this.toast(error.message, 'error');
            await this.loadMembers();
          }
        });
      });
      pane.querySelectorAll('[data-member-action]').forEach(button => {
        button.addEventListener('click', () => this._handleMemberAction(button.dataset.memberAction, Number(button.dataset.id), button.dataset.name));
      });
    } catch (error) {
      this.error(pane, error);
    }
  },

  _memberRow(member) {
    const until = member.suspended_until;
    const suspended = member.suspended_at && (!until || new Date(until) > new Date());
    const role = member.team_role || 'member';
    return `<tr>
      <td class="policy-select-col"><input type="checkbox" data-member-select="${member.id}" aria-label="选择成员"></td>
      <td><strong>${this.esc(member.username)}</strong>${member.is_admin ? ` <span class="blora-badge" data-variant="info">${t('管理员')}</span>` : ''}<div class="policy-desc">${this.esc(member.email || '')}</div></td>
      <td>${this.esc(member.team_name || member.team_id || '-')}</td>
      <td>${member.team_id ? `<select class="blora-select" data-member-role="${member.id}" aria-label="Team 角色">
        ${['owner','admin','member','viewer'].map(value => `<option value="${value}" ${role === value ? 'selected' : ''}>${value}</option>`).join('')}
      </select>` : '-'}</td>
      <td>${suspended ? `<span class="blora-badge" data-variant="danger">${t('暂停中')}</span>` : `<span class="blora-badge" data-variant="success">${t('正常')}</span>`}${member.policy_bypass ? ` <span class="blora-badge" data-variant="warning">${t('策略豁免')}</span>` : ''}</td>
      <td>${until ? this.fmt(until) : (suspended ? t('永久') : '-')}</td>
      <td>${member.policy_count || 0}</td>
      <td>${member.hits_24h || 0}</td>
      <td class="policy-row-actions">
        ${suspended
          ? `<button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-action="resume" data-id="${member.id}" data-name="${this.esc(member.username)}">${t('恢复')}</button>`
          : `<button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-action="suspend" data-id="${member.id}" data-name="${this.esc(member.username)}">${t('暂停')}</button>`}
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-action="detail" data-id="${member.id}" data-name="${this.esc(member.username)}">${t('详情')}</button>
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-action="effective" data-id="${member.id}" data-name="${this.esc(member.username)}">${t('生效策略')}</button>
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-member-action="bypass" data-id="${member.id}" data-name="${this.esc(member.username)}">${member.policy_bypass ? t('关闭豁免') : t('策略豁免')}</button>
      </td>
    </tr>`;
  },

  _bindMemberSelection(pane) {
    const selectAll = pane.querySelector('#memberSelectAll');
    const sync = () => {
      const count = this._selectedMembers.size;
      const bar = pane.querySelector('.policy-bulk-bar');
      const label = pane.querySelector('#memberSelectedCount');
      if (bar) bar.hidden = count === 0;
      if (label) label.textContent = String(count);
      if (selectAll) selectAll.checked = this._members.length > 0 && this._members.every(member => this._selectedMembers.has(Number(member.id)));
    };
    pane.querySelectorAll('[data-member-select]').forEach(checkbox => {
      checkbox.checked = this._selectedMembers.has(Number(checkbox.dataset.memberSelect));
      checkbox.addEventListener('change', () => {
        const id = Number(checkbox.dataset.memberSelect);
        if (checkbox.checked) this._selectedMembers.add(id);
        else this._selectedMembers.delete(id);
        sync();
      });
    });
    selectAll?.addEventListener('change', () => {
      for (const member of this._members) {
        if (selectAll.checked) this._selectedMembers.add(Number(member.id));
        else this._selectedMembers.delete(Number(member.id));
      }
      pane.querySelectorAll('[data-member-select]').forEach(checkbox => { checkbox.checked = selectAll.checked; });
      sync();
    });
    sync();
  },

  async bulkMemberAction(operation) {
    const ids = [...this._selectedMembers];
    if (!ids.length) return;
    if (operation === 'offboard' && !window.confirm(`${t('离岗停用已选')} ${ids.length} ${t('位成员？将永久暂停并禁用其全部 Key。')}`)) return;
    try {
      const result = await this._request('/api/admin/policy-members/bulk', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, operation, duration_seconds: operation === 'suspend' ? 86400 : undefined, reason: t('批量操作') }),
      });
      const failed = (result.results || []).filter(item => !item.ok);
      this.toast(failed.length ? `${t('完成，')}${failed.length} ${t('位失败')}` : `${t('已处理')} ${ids.length} ${t('位成员')}`, failed.length ? 'warning' : 'success');
      this._selectedMembers.clear();
      await this.loadMembers();
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async _handleMemberAction(action, userId, name) {
    try {
      if (action === 'resume') {
        await this._request(`/api/admin/policy-members/${userId}/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        this.toast(t('成员已恢复'));
        await this.loadMembers();
        return;
      }
      if (action === 'bypass') {
        const row = (this._members || []).find(item => Number(item.id) === userId);
        await this._request(`/api/admin/policy-members/${userId}/bypass`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !row?.policy_bypass }),
        });
        this.toast(row?.policy_bypass ? t('已关闭策略豁免') : t('已开启策略豁免'));
        await this.loadMembers();
        return;
      }
      if (action === 'suspend') this.openSuspendDialog(userId, name);
      if (action === 'effective') this.openEffectiveDialog(userId, name);
      if (action === 'detail') this.openMemberDetail(userId, name);
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  openSuspendDialog(userId, name) {
    const dialog = Dialog.showModal({
      title: `${t('暂停成员「')}${name}」`,
      width: 'min(560px, 96vw)',
      content: `
        <div class="policy-editor-grid">
          <label class="blora-field"><span class="blora-field__label">${t('暂停时长')}</span>
            <select class="blora-select" id="suspendDuration">
              <option value="3600">${t('1 小时')}</option>
              <option value="86400" selected>${t('24 小时')}</option>
              <option value="604800">${t('7 天')}</option>
              <option value="2592000">${t('30 天')}</option>
              <option value="0">${t('永久')}</option>
            </select>
          </label>
          <label class="blora-field"><span class="blora-field__label">${t('范围')}</span>
            <select class="blora-select" id="suspendScope">
              <option value="all">${t('网关 + 控制台')}</option>
              <option value="api">${t('仅网关 API')}</option>
            </select>
          </label>
        </div>
        <label class="blora-field"><span class="blora-field__label">${t('原因')}</span>
          <textarea class="blora-textarea" id="suspendReason" rows="3" placeholder="${t('例如：违反团队客户端使用规范')}"></textarea>
        </label>
        <label class="policy-check"><input type="checkbox" id="suspendNotify" checked> ${t('通知该成员')}</label>
      `,
      footer: `
        <button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('取消')}</button>
        <button type="button" class="blora-button" data-variant="danger" id="suspendConfirm">${t('确认暂停')}</button>
      `,
    });
    dialog.element.querySelector('#suspendConfirm')?.addEventListener('click', async () => {
      try {
        const seconds = Number(dialog.element.querySelector('#suspendDuration').value);
        await this._request(`/api/admin/policy-members/${userId}/suspend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            duration_seconds: seconds > 0 ? seconds : undefined,
            reason: dialog.element.querySelector('#suspendReason').value,
            scope: dialog.element.querySelector('#suspendScope').value,
            notify: dialog.element.querySelector('#suspendNotify').checked,
          }),
        });
        this.toast(t('成员已暂停'));
        dialog.close('suspended');
        await this.loadMembers();
      } catch (error) {
        this.toast(error.message, 'error');
      }
    });
  },

  async openMemberDetail(userId, name) {
    try {
      const [effective, logins] = await Promise.all([
        this._request(`/api/admin/policies/effective?user_id=${userId}`),
        this._request(`/api/admin/policy-login-events?user_id=${userId}&limit=30`).catch(() => []),
      ]);
      const dialog = Dialog.showModal({
        title: `${t('成员详情「')}${name}」`,
        width: 'min(900px, 96vw)',
        content: `
          <div class="policy-effective">
            <p class="policy-summary">${t('执行模式：')}${this.esc(effective.settings?.enforcement_mode || 'enforce')} ${t('· 生效策略')} ${(effective.policies || []).length} ${t('条 · 豁免')} ${(effective.exemptions || []).length} ${t('条')}</p>
            <h4>${t('生效策略')}</h4>
            <div class="blora-table-wrap"><table class="blora-table">
              <thead><tr><th>${t('名称')}</th><th>${t('作用域')}</th><th>${t('效果')}</th><th>${t('动作')}</th><th>${t('条件')}</th></tr></thead>
              <tbody>${(effective.policies || []).map(policy => `<tr><td>${this.esc(policy.name)}</td><td>${this.esc(policy.scope_type)}</td><td>${this.esc(policy.effect)}</td><td>${this.esc(policy.action)}</td><td>${this.esc(this._conditionSummary(policy.conditions || {}))}</td></tr>`).join('') || `<tr><td colspan="5" class="policy-empty">${t('无')}</td></tr>`}</tbody>
            </table></div>
            <h4>${t('最近登录')}</h4>
            <div class="blora-table-wrap"><table class="blora-table">
              <thead><tr><th>${t('时间')}</th><th>${t('方式')}</th><th>${t('结果')}</th><th>MFA</th><th>IP</th><th>${t('原因')}</th></tr></thead>
              <tbody>${(logins || []).map(event => `<tr><td>${this.fmt(event.created_at)}</td><td>${this.esc(event.method || '-')}</td><td>${event.success ? t('成功') : t('失败')}</td><td>${event.mfa ? t('是') : t('否')}</td><td>${this.esc(event.ip || '-')}</td><td>${this.esc(event.reason || '-')}</td></tr>`).join('') || `<tr><td colspan="6" class="policy-empty">${t('暂无登录事件')}</td></tr>`}</tbody>
            </table></div>
          </div>
        `,
        footer: `
          <button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>
          <button type="button" class="blora-button" data-variant="danger" id="memberOffboardBtn">${t('离岗停用')}</button>
        `,
      });
      dialog.element.querySelector('#memberOffboardBtn')?.addEventListener('click', async () => {
        if (!window.confirm(`${t('离岗停用「')}${name}${t('」？将永久暂停并禁用其全部 Key。')}`)) return;
        try {
          await this._request(`/api/admin/policy-members/${userId}/offboard`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: t('管理员离岗停用') }),
          });
          this.toast(t('成员已离岗停用'));
          dialog.close('offboarded');
          await this.loadMembers();
        } catch (error) { this.toast(error.message, 'error'); }
      });
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async openEffectiveDialog(userId, name) {
    try {
      const data = await this._request(`/api/admin/policies/effective?user_id=${userId}`);
      const policies = data.policies || [];
      Dialog.showModal({
        title: `「${name}${t('」的生效策略')}`,
        width: 'min(820px, 96vw)',
        content: `
          <div class="policy-effective">
            <p class="policy-summary">${t('执行模式：')}${this.esc(data.settings?.enforcement_mode || 'enforce')} ${t('· 白名单维度：')}${this.esc((data.settings?.allowlist_dimensions || []).join(', ') || t('无'))}</p>
            <h4>${t('生效豁免')}</h4>
            ${(data.exemptions || []).length ? `<ul>${data.exemptions.map(e => `<li>#${e.id} ${t('策略')} ${e.policy_id || t('全部')}${t('，至')} ${this.fmt(e.ends_at) || t('永久')}</li>`).join('')}</ul>` : `<p class="policy-empty">${t('无')}</p>`}
            <h4>${t('策略')}</h4>
            <div class="blora-table-wrap"><table class="blora-table">
              <thead><tr><th>${t('名称')}</th><th>${t('作用域')}</th><th>${t('效果')}</th><th>${t('动作')}</th><th>${t('条件')}</th></tr></thead>
              <tbody>${policies.map(p => `<tr><td>${this.esc(p.name)}</td><td>${this.esc(p.scope_type)}</td><td>${this.esc(p.effect)}</td><td>${this.esc(p.action)}</td><td><code>${this.esc(JSON.stringify(p.conditions))}</code></td></tr>`).join('') || `<tr><td colspan="5">${t('无')}</td></tr>`}</tbody>
            </table></div>
          </div>
        `,
        footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
      });
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async openVersions(policyId) {
    try {
      const versions = await this._request(`/api/admin/policies/${policyId}/versions`);
      const dialog = Dialog.showModal({
        title: t('策略版本'),
        width: 'min(760px, 96vw)',
        content: `
          <div class="blora-table-wrap"><table class="blora-table">
            <thead><tr><th>${t('版本')}</th><th>${t('变更说明')}</th><th>${t('时间')}</th><th>${t('操作')}</th></tr></thead>
            <tbody>${(versions || []).map(version => `<tr>
              <td>v${version.version}</td>
              <td>${this.esc(version.change_summary || '-')}</td>
              <td>${this.fmt(version.created_at)}</td>
              <td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-rollback="${version.version}">${t('回滚')}</button></td>
            </tr>`).join('') || `<tr><td colspan="4" class="policy-empty">${t('暂无版本')}</td></tr>`}</tbody>
          </table></div>
        `,
        footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
      });
      dialog.element.querySelectorAll('[data-rollback]').forEach(button => {
        button.addEventListener('click', async () => {
          if (!window.confirm(`${t('回滚到 v')}${button.dataset.rollback}？`)) return;
          try {
            await this._request(`/api/admin/policies/${policyId}/rollback/${button.dataset.rollback}`, { method: 'POST' });
            this.toast(t('已回滚'));
            dialog.close('rolledback');
            await this.loadPolicies();
          } catch (error) {
            this.toast(error.message, 'error');
          }
        });
      });
    } catch (error) {
      this.toast(error.message, 'error');
    }
  }
});
