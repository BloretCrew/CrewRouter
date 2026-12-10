'use strict';

Object.assign(AdminPoliciesApp.prototype, {
  async loadTeams() {
    const data = await this._request('/api/admin/policy-teams');
    this._teams = Array.isArray(data) ? data.filter(team => !team.is_personal) : [];
  },

  async loadUsers() {
    const data = await this._request('/api/admin/policy-users?limit=500');
    this._users = Array.isArray(data) ? data : (data.items || []);
  },

  async loadOverview() {
    const pane = this.pane('Overview');
    if (!pane) return;
    this.loading(pane);
    try {
      const [overview, settings, health] = await Promise.all([
        this._request('/api/admin/policies/overview'),
        this._request('/api/admin/policy-settings'),
        this._request('/api/admin/policies/health').catch(() => null),
      ]);
      this._settings = settings;
      const mode = settings.global?.kill_switch ? 'kill' : (settings.global?.enforcement_mode || 'enforce');
      const badge = document.getElementById('policyModeBadge');
      if (badge) {
        badge.textContent = mode === 'kill' ? t('紧急停止') : mode === 'shadow' ? t('观察模式') : t('强制执行');
        badge.dataset.variant = mode === 'kill' ? 'danger' : mode === 'shadow' ? 'warning' : 'success';
      }
      const p = overview.policies || {};
      const h = overview.hits || {};
      const m = overview.members || {};
      const pending = overview.pending || {};
      pane.innerHTML = `
        <div class="policy-stat-grid">
          ${this._statCard(t('启用策略'), `${p.enabled || 0} / ${p.total || 0}`, t('已发布并生效'))}
          ${this._statCard(t('24h 命中'), h.last_24h || 0, `${t('拦截')} ${h.blocked_24h || 0} ${t('· 观察')} ${h.observed_24h || 0}`)}
          ${this._statCard(t('7d 命中'), h.last_7d || 0, t('含拦截、告警与观察'))}
          ${this._statCard(t('暂停成员'), m.suspended || 0, `${t('24h 内到期')} ${m.suspended_24h || 0} ${t('· 豁免')} ${m.bypassed || 0}`)}
          ${this._statCard(t('待处理'), (pending.approvals || 0) + (pending.appeals || 0), `${t('审批')} ${pending.approvals || 0} ${t('· 申诉')} ${pending.appeals || 0}`)}
        </div>
        <div class="policy-overview-columns">
          <section class="policy-card">
            <h3>${t('Top 策略（24h）')}</h3>
            ${this._simpleTable(
              [t('策略'), t('命中')],
              (overview.top_policies || []).map(row => [row.policy_name || `#${row.policy_id}`, row.hits]),
              t('暂无命中记录')
            )}
          </section>
          <section class="policy-card">
            <h3>${t('Top 客户端（24h）')}</h3>
            ${this._simpleTable(
              [t('客户端'), t('命中')],
              (overview.top_clients || []).map(row => [row.label || row.request_source || 'unknown', row.hits]),
              t('暂无命中记录')
            )}
          </section>
        </div>
        ${health ? `<section class="policy-card">
          <div class="policy-card-head"><h3>${t('健康检查')}</h3>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-action="health-refresh">${t('刷新')}</button>
          </div>
          <div class="policy-health-grid">
            <span>${t('7 天内到期：')}<strong>${health.expiring_soon || 0}</strong></span>
            <span>${t('30 天零命中：')}<strong>${health.zero_hits_30d || 0}</strong></span>
            <span>${t('孤立作用域：')}<strong>${(health.orphan_teams || 0) + (health.orphan_members || 0)}</strong></span>
            <span>${t('过期豁免：')}<strong>${health.expired_exemptions || 0}</strong></span>
          </div>
          ${(health.items?.expiring || []).length ? `<p class="policy-hint">${t('即将到期：')}${health.items.expiring.map(policy => this.esc(policy.name)).join('、')}</p>` : ''}
          ${(health.items?.zero_hits || []).length ? `<p class="policy-hint">${t('30 天未命中：')}${health.items.zero_hits.map(policy => this.esc(policy.name)).join('、')}</p>` : ''}
          ${(health.items?.orphans || []).length ? `<p class="policy-hint">${t('孤立作用域：')}${health.items.orphans.map(policy => this.esc(policy.name)).join('、')}</p>` : ''}
        </section>` : ''}
        <div class="policy-quick-actions">
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-action="templates">${t('从模板创建')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-action="quick-block-claude">${t('一键禁止 Claude Code')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-action="quick-allow-claude">${t('仅允许 Claude Code')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-action="quick-workhours">${t('工作时段限制')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-action="quick-daily">${t('每日 500 请求')}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-action="simulate">${t('策略模拟')}</button>
          ${this.host?.user?.isAdmin === true ? `<button type="button" class="blora-button" data-variant="outline" data-size="sm" data-action="kill">${settings.global?.kill_switch ? t('解除紧急停止') : t('紧急停止全部策略')}</button>` : ''}
        </div>
      `;
      pane.querySelectorAll('[data-action]').forEach(button => {
        button.addEventListener('click', () => {
          const action = button.dataset.action;
          if (action === 'templates') this.openTemplatePicker();
          if (action === 'simulate') this.openSimulator();
          if (action === 'kill') this.toggleKillSwitch();
          if (action === 'health-refresh') this.loadOverview();
          const quickTemplates = {
            'quick-block-claude': 'block-claude-code',
            'quick-allow-claude': 'allow-supported-clients',
            'quick-workhours': 'work-hours-block',
            'quick-daily': 'daily-request-cap',
          };
          if (quickTemplates[action]) this.quickCreateTemplate(quickTemplates[action]);
        });
      });
    } catch (error) {
      this.error(pane, error);
    }
  },

  async quickCreateTemplate(key) {
    const team = this._teams[0];
    if (!team) {
      this.toast(t('请先创建 Team 后再使用一键策略'), 'error');
      return;
    }
    try {
      await this._request('/api/admin/policies/from-template', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, scope_type: 'team', scope_id: team.id }),
      });
      this.toast(`${t('已为「')}${team.name}${t('」创建策略')}`);
      await this.loadOverview();
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  _statCard(label, value, hint) {
    return `<div class="policy-stat-card">
      <span class="policy-stat-value">${this.esc(value)}</span>
      <span class="policy-stat-label">${this.esc(label)}</span>
      <span class="policy-stat-hint">${this.esc(hint)}</span>
    </div>`;
  },

  _simpleTable(headers, rows, emptyText) {
    if (!rows.length) return `<p class="policy-empty">${this.esc(this.t(emptyText))}</p>`;
    return `<div class="blora-table-wrap"><table class="blora-table">
      <thead><tr>${headers.map(h => `<th>${this.esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${this.esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>`;
  },

  async loadPolicies() {
    const pane = this.pane('Policies');
    if (!pane) return;
    const seq = this._policiesLoadSeq = (this._policiesLoadSeq || 0) + 1;
    this.loading(pane);
    try {
      const [groups, tags] = await Promise.all([
        this._request('/api/admin/policy-groups').catch(() => []),
        this._request('/api/admin/policy-tags').catch(() => []),
      ]);
      this._groups = Array.isArray(groups) ? groups : [];
      this._tags = Array.isArray(tags) ? tags : [];
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(this._filters)) if (value) params.set(key, value);
      params.set('page', String(this._policyPage));
      params.set('limit', String(this._policyPageSize));
      const data = await this._request(`/api/admin/policies?${params.toString()}`);
      if (seq !== this._policiesLoadSeq) return;
      const items = data.items || [];
      const total = data.total || 0;
      const totalPages = Math.max(1, Math.ceil(total / this._policyPageSize));
      if (this._policyPage > totalPages) {
        this._policyPage = totalPages;
        return this.loadPolicies();
      }
      const selectedCount = this._selectedPolicies.size;
      pane.innerHTML = `
        <div class="policy-filter-bar">
          <input type="search" class="blora-input" id="policySearch" placeholder="搜索策略名称或描述" value="${this.esc(this._filters.q)}">
          <select class="blora-select" id="policyScopeFilter">
            <option value="">${t('全部作用域')}</option>
            <option value="global" ${this._filters.scope_type === 'global' ? 'selected' : ''}>${t('全局')}</option>
            <option value="team" ${this._filters.scope_type === 'team' ? 'selected' : ''}>Team</option>
            <option value="member" ${this._filters.scope_type === 'member' ? 'selected' : ''}>${t('成员')}</option>
          </select>
          <select class="blora-select" id="policyEffectFilter">
            <option value="">${t('全部效果')}</option>
            <option value="deny" ${this._filters.effect === 'deny' ? 'selected' : ''}>${t('禁止')}</option>
            <option value="allow" ${this._filters.effect === 'allow' ? 'selected' : ''}>${t('允许（白名单）')}</option>
          </select>
          <select class="blora-select" id="policyEnabledFilter">
            <option value="">${t('全部状态')}</option>
            <option value="true" ${this._filters.enabled === 'true' ? 'selected' : ''}>${t('启用')}</option>
            <option value="false" ${this._filters.enabled === 'false' ? 'selected' : ''}>${t('停用')}</option>
          </select>
          <select class="blora-select" id="policyGroupFilter">
            <option value="">${t('全部分组')}</option>
            ${this._groups.map(group => `<option value="${group.id}" ${String(this._filters.group_id) === String(group.id) ? 'selected' : ''}>${this.esc(group.name)}（${group.policy_count || 0}）</option>`).join('')}
          </select>
          <select class="blora-select" id="policyTagFilter">
            <option value="">${t('全部标签')}</option>
            ${this._tags.map(item => `<option value="${this.esc(item.tag)}" ${this._filters.tag === item.tag ? 'selected' : ''}>${this.esc(item.tag)}（${item.count}）</option>`).join('')}
          </select>
          <button type="button" class="blora-button" data-variant="primary" data-size="sm" id="policyCreateBtn">${t('新建策略')}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="policyTemplateBtn">${t('从模板创建')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" id="policyGroupBtn">${t('管理分组')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" id="policyExportBtn">${t('导出')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" id="policyImportBtn">${t('导入')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" id="policyScanBtn">${t('输出扫描')}</button>
        </div>
        <div class="policy-bulk-bar" ${selectedCount ? '' : 'hidden'}>
          <span>${t('已选')} <strong id="policySelectedCount">${selectedCount}</strong> ${t('条')}</span>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-bulk-op="enable">${t('启用')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-bulk-op="disable">${t('停用')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-bulk-op="priority">${t('设为优先级 500')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-bulk-op="delete">${t('删除')}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" id="policyClearSelection">${t('清除选择')}</button>
        </div>
        <div class="blora-table-wrap">
          <table class="blora-table">
            <thead><tr>
              <th class="policy-select-col"><input type="checkbox" id="policySelectAll" aria-label="${t('全选')}"></th>
              <th>${t('名称')}</th><th>${t('分组 / 标签')}</th><th>${t('作用域')}</th><th>${t('条件摘要')}</th><th>${t('效果 / 动作')}</th><th>${t('优先级')}</th><th>${t('状态')}</th><th>${t('24h 命中')}</th><th>${t('操作')}</th>
            </tr></thead>
            <tbody>
              ${items.map(policy => this._policyRow(policy)).join('') || `<tr><td colspan="10" class="policy-empty">${this.esc(this.t('暂无策略'))}</td></tr>`}
            </tbody>
          </table>
        </div>
        <div class="policy-pagination">
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-page="prev" ${this._policyPage <= 1 ? 'disabled' : ''}>${t('上一页')}</button>
          <span>${t('第')} ${this._policyPage} / ${totalPages} ${t('页 · 共')} ${total} ${t('条')}</span>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-page="next" ${this._policyPage >= totalPages ? 'disabled' : ''}>${t('下一页')}</button>
        </div>
      `;
      this._bindPolicyFilters(pane);
      this._bindPolicySelection(pane, items);
      pane.querySelector('#policyGroupBtn')?.addEventListener('click', () => this.openGroupManager());
      pane.querySelectorAll('[data-policy-page]').forEach(button => {
        button.addEventListener('click', () => {
          this._policyPage += button.dataset.policyPage === 'next' ? 1 : -1;
          this._selectedPolicies.clear();
          this.loadPolicies();
        });
      });
      pane.querySelectorAll('[data-policy-action]').forEach(button => {
        button.addEventListener('click', () => this._handlePolicyAction(button.dataset.policyAction, Number(button.dataset.id)));
      });
      pane.querySelectorAll('[data-bulk-op]').forEach(button => {
        button.addEventListener('click', () => this.bulkPolicyAction(button.dataset.bulkOp));
      });
      pane.querySelector('#policyClearSelection')?.addEventListener('click', () => {
        this._selectedPolicies.clear();
        this.loadPolicies();
      });
    } catch (error) {
      if (seq !== this._policiesLoadSeq) return;
      this.error(pane, error);
    }
  },

  _bindPolicySelection(pane, items) {
    const selectAll = pane.querySelector('#policySelectAll');
    const sync = () => {
      const count = this._selectedPolicies.size;
      const bar = pane.querySelector('.policy-bulk-bar');
      const label = pane.querySelector('#policySelectedCount');
      if (bar) bar.hidden = count === 0;
      if (label) label.textContent = String(count);
      if (selectAll) selectAll.checked = items.length > 0 && items.every(item => this._selectedPolicies.has(Number(item.id)));
    };
    pane.querySelectorAll('[data-policy-select]').forEach(checkbox => {
      checkbox.checked = this._selectedPolicies.has(Number(checkbox.dataset.policySelect));
      checkbox.addEventListener('change', () => {
        const id = Number(checkbox.dataset.policySelect);
        if (checkbox.checked) this._selectedPolicies.add(id);
        else this._selectedPolicies.delete(id);
        sync();
      });
    });
    selectAll?.addEventListener('change', () => {
      for (const item of items) {
        if (selectAll.checked) this._selectedPolicies.add(Number(item.id));
        else this._selectedPolicies.delete(Number(item.id));
      }
      pane.querySelectorAll('[data-policy-select]').forEach(checkbox => {
        checkbox.checked = selectAll.checked;
      });
      sync();
    });
    sync();
  },

  async bulkPolicyAction(operation) {
    const ids = [...this._selectedPolicies];
    if (!ids.length) return;
    if (operation === 'delete' && !window.confirm(`${t('删除已选')} ${ids.length} ${t('条策略？')}`)) return;
    try {
      await this._request('/api/admin/policies/bulk', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, operation, priority: 500 }),
      });
      this.toast(`${t('批量操作完成（')}${ids.length} ${t('条）')}`);
      this._selectedPolicies.clear();
      await this.loadPolicies();
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async openGroupManager() {
    const groups = await this._request('/api/admin/policy-groups').catch(() => []);
    const dialog = Dialog.showModal({
      title: t('策略分组'),
      width: 'min(620px, 96vw)',
      content: `
        <div class="policy-editor-grid">
          <label class="blora-field"><span class="blora-field__label">${t('新分组名称')}</span><input class="blora-input" id="groupName"></label>
          <label class="blora-field"><span class="blora-field__label">${t('描述')}</span><input class="blora-input" id="groupDesc"></label>
        </div>
        <button type="button" class="blora-button" data-variant="primary" data-size="sm" id="groupCreateBtn">${t('创建分组')}</button>
        <div class="blora-table-wrap" style="margin-top:12px;"><table class="blora-table">
          <thead><tr><th>${t('名称')}</th><th>${t('策略数')}</th><th>${t('操作')}</th></tr></thead>
          <tbody>${(groups || []).map(group => `<tr>
            <td>${this.esc(group.name)}${group.description ? `<div class="policy-desc">${this.esc(group.description)}</div>` : ''}</td>
            <td>${group.policy_count || 0}</td>
            <td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-group-delete="${group.id}">${t('删除')}</button></td>
          </tr>`).join('') || `<tr><td colspan="3" class="policy-empty">${t('暂无分组')}</td></tr>`}</tbody>
        </table></div>
      `,
      footer: `<button type="button" class="blora-button" data-variant="secondary" data-dialog-cancel>${t('关闭')}</button>`,
    });
    dialog.element.querySelector('#groupCreateBtn')?.addEventListener('click', async () => {
      try {
        await this._request('/api/admin/policy-groups', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: dialog.element.querySelector('#groupName').value,
            description: dialog.element.querySelector('#groupDesc').value,
            team_id: this.host?.user?.isAdmin === true ? null : (this._teams[0]?.id || null),
          }),
        });
        this.toast(t('分组已创建'));
        dialog.close('created');
        await this.loadPolicies();
      } catch (error) { this.toast(error.message, 'error'); }
    });
    dialog.element.querySelectorAll('[data-group-delete]').forEach(button => {
      button.addEventListener('click', async () => {
        if (!window.confirm(t('删除该分组？策略会保留但取消分组。'))) return;
        try {
          await this._request(`/api/admin/policy-groups/${button.dataset.groupDelete}`, { method: 'DELETE' });
          this.toast(t('分组已删除'));
          dialog.close('deleted');
          await this.loadPolicies();
        } catch (error) { this.toast(error.message, 'error'); }
      });
    });
  },

  _conditionSummary(conditions = {}) {
    const parts = [];
    const clients = { claude_code: 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek', blora_agent: 'Blora Agent', unknown: t('未知客户端') };
    if (conditions.clients?.length) parts.push(`${t('客户端:')} ${conditions.clients.map(c => clients[c] || c).join('/')}`);
    if (conditions.models?.length) parts.push(`${t('模型:')} ${conditions.models.join('/')}`);
    if (conditions.ips?.length) parts.push(`IP: ${conditions.ips.join('/')}`);
    if (conditions.schedule?.weekly) {
      const days = Object.entries(conditions.schedule.weekly).filter(([, ranges]) => ranges?.length);
      parts.push(`${t('时间:')} ${days.length} ${t('天日程')}`);
    }
    if (conditions.login) parts.push(`${t('登录')}${conditions.login.require_mfa ? t('需 MFA') : ''}${conditions.login.methods?.length ? `: ${conditions.login.methods.join('/')}` : ''}`);
    if (conditions.usage) parts.push(`${t('用量:')} ${conditions.usage.metric} ≥ ${conditions.usage.gte}`);
    if (conditions.budget) parts.push(`${t('预算:')} ${conditions.budget.metric} ≥ ${conditions.budget.gte}`);
    if (conditions.tools?.names?.length) parts.push(`${t('工具:')} ${conditions.tools.names.join('/')}`);
    if (conditions.prompt?.contains?.length) parts.push(`${t('提示词:')} ${conditions.prompt.contains.join('/')}`);
    if (conditions.output?.contains?.length) parts.push(`${t('输出:')} ${conditions.output.contains.join('/')}`);
    if (conditions.media) parts.push(t('媒体限制'));
    if (conditions.countries?.length) parts.push(`${t('国家:')} ${conditions.countries.join('/')}`);
    if (conditions.asn?.length) parts.push(`ASN: ${conditions.asn.join('/')}`);
    return parts.join(' · ') || '—';
  },

  _scopeLabel(policy) {
    if (policy.scope_type === 'global') return t('全局');
    if (policy.scope_type === 'team') {
      const team = this._teams.find(t => Number(t.id) === Number(policy.scope_id));
      return `Team · ${team?.name || policy.scope_id}`;
    }
    const user = this._users.find(u => Number(u.id) === Number(policy.scope_id));
    return `${t('成员 ·')} ${user?.username || policy.scope_id}`;
  },

  _policyRow(policy) {
    const actionLabels = {
      block: t('拦截'), warn: t('告警'), shadow: t('观察'), notify: t('通知'), throttle: t('限速'),
      queue: t('排队'), downgrade: t('降级'), approval: t('审批'), step_up: t('二次认证'),
      suspend: t('暂停'), revoke_key: t('吊销 Key'), custom: t('自定义'),
    };
    const group = (this._groups || []).find(item => Number(item.id) === Number(policy.group_id));
    const tags = Array.isArray(policy.tags) ? policy.tags : [];
    return `<tr>
      <td class="policy-select-col"><input type="checkbox" data-policy-select="${policy.id}" aria-label="选择策略"></td>
      <td><strong>${this.esc(policy.name)}</strong>${policy.description ? `<div class="policy-desc">${this.esc(policy.description)}</div>` : ''}</td>
      <td>${group ? `<span class="blora-badge" data-variant="info">${this.esc(group.name)}</span>` : '<span class="policy-muted">-</span>'}
        ${tags.length ? `<div class="policy-tags">${tags.slice(0, 4).map(tag => `<span class="blora-tag">${this.esc(tag)}</span>`).join('')}</div>` : ''}</td>
      <td>${this.esc(this._scopeLabel(policy))}</td>
      <td class="policy-condition-summary" title="${this.esc(JSON.stringify(policy.conditions || {}))}">${this.esc(this._conditionSummary(policy.conditions || {}))}</td>
      <td><span class="blora-badge" data-variant="${policy.effect === 'deny' ? 'danger' : 'success'}">${policy.effect === 'deny' ? t('禁止') : t('允许')}</span> ${this.esc(actionLabels[policy.action] || policy.action)}</td>
      <td>${policy.priority}</td>
      <td>${policy.enabled ? `<span class="blora-badge" data-variant="success">${t('启用')}</span>` : `<span class="blora-badge" data-variant="neutral">${t('停用')}</span>`} ${policy.status !== 'published' ? `<span class="blora-badge" data-variant="warning">${this.esc(policy.status)}</span>` : ''}</td>
      <td>${policy.hits_24h || 0}</td>
      <td class="policy-row-actions">
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-action="edit" data-id="${policy.id}">${t('编辑')}</button>
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-action="toggle" data-id="${policy.id}">${policy.enabled ? t('停用') : t('启用')}</button>
        ${policy.status !== 'published' ? `<button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-action="publish" data-id="${policy.id}">${t('发布')}</button>` : ''}
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-action="versions" data-id="${policy.id}">${t('版本')}</button>
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-action="duplicate" data-id="${policy.id}">${t('复制')}</button>
        <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-policy-action="delete" data-id="${policy.id}">${t('删除')}</button>
      </td>
    </tr>`;
  },

  _bindPolicyFilters(pane) {
    const search = pane.querySelector('#policySearch');
    let timer = null;
    search?.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => { this._filters.q = search.value.trim(); this._policyPage = 1; this.loadPolicies(); }, 300);
    });
    const change = (key) => (event) => { this._filters[key] = event.target.value; this._policyPage = 1; this._selectedPolicies.clear(); this.loadPolicies(); };
    pane.querySelector('#policyScopeFilter')?.addEventListener('change', change('scope_type'));
    pane.querySelector('#policyEffectFilter')?.addEventListener('change', change('effect'));
    pane.querySelector('#policyEnabledFilter')?.addEventListener('change', change('enabled'));
    pane.querySelector('#policyGroupFilter')?.addEventListener('change', change('group_id'));
    pane.querySelector('#policyTagFilter')?.addEventListener('change', change('tag'));
    pane.querySelector('#policyCreateBtn')?.addEventListener('click', () => this.openEditor());
    pane.querySelector('#policyTemplateBtn')?.addEventListener('click', () => this.openTemplatePicker());
    pane.querySelector('#policyExportBtn')?.addEventListener('click', () => this.exportPolicies());
    pane.querySelector('#policyImportBtn')?.addEventListener('click', () => this.importPolicies());
    pane.querySelector('#policyScanBtn')?.addEventListener('click', () => this.runOutputScan());
  },

  async _handlePolicyAction(action, id) {
    try {
      if (action === 'edit') {
        const data = await this._request(`/api/admin/policies/${id}`);
        this.openEditor(data.policy);
        return;
      }
      if (action === 'toggle') {
        const data = await this._request(`/api/admin/policies/${id}`);
        const policy = data.policy;
        await this._request(`/api/admin/policies/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !policy.enabled, conditions: policy.conditions, name: policy.name }),
        });
        this.toast(policy.enabled ? t('策略已停用') : t('策略已启用'));
        await this.loadPolicies();
        return;
      }
      if (action === 'duplicate') {
        await this._request(`/api/admin/policies/${id}/duplicate`, { method: 'POST' });
        this.toast(t('策略已复制'));
        await this.loadPolicies();
        return;
      }
      if (action === 'publish') {
        const result = await this._request(`/api/admin/policies/${id}/publish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        this.toast(result.pending_approval ? t('已提交发布审批') : t('策略已发布'));
        await this.loadPolicies();
        return;
      }
      if (action === 'versions') {
        await this.openVersions(id);
        return;
      }
      if (action === 'delete') {
        if (!window.confirm(t('确定删除该策略？'))) return;
        await this._request(`/api/admin/policies/${id}`, { method: 'DELETE' });
        this.toast(t('策略已删除'));
        await this.loadPolicies();
      }
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async exportPolicies() {
    try {
      const data = await this._request('/api/admin/policies/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `crewrouter-policies-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.toast(`${t('已导出')} ${(data.policies || []).length} ${t('条策略')}`);
    } catch (error) {
      this.toast(error.message, 'error');
    }
  },

  async importPolicies() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const payload = JSON.parse(await file.text());
        const policies = Array.isArray(payload) ? payload : payload.policies;
        if (!Array.isArray(policies) || !policies.length) throw new Error(t('文件中没有策略'));
        const preview = await this._request('/api/admin/policies/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ policies, dry_run: true }),
        });
        const ok = (preview.results || []).filter(item => item.ok).length;
        if (!window.confirm(`${t('校验通过')} ${ok} / ${policies.length} ${t('条，是否导入？')}`)) return;
        const result = await this._request('/api/admin/policies/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ policies, dry_run: false }),
        });
        const imported = (result.results || []).filter(item => item.ok && !item.skipped).length;
        const skipped = (result.results || []).filter(item => item.skipped).length;
        this.toast(`${t('已导入')} ${imported} ${t('条，跳过')} ${skipped} ${t('条')}`, imported ? 'success' : 'warning');
        await this.loadPolicies();
      } catch (error) {
        this.toast(error.message, 'error');
      }
    });
    input.click();
  },

  async runOutputScan() {
    try {
      const result = await this._request('/api/admin/policies/output-scan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ since_minutes: 60, limit: 200 }),
      });
      this.toast(`${t('扫描')} ${result.scanned || 0} ${t('条响应，命中')} ${result.matched || 0} ${t('次')}`, result.matched ? 'warning' : 'success');
      await this.loadHits();
    } catch (error) {
      this.toast(error.message, 'error');
    }
  }
});
