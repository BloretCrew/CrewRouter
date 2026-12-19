// public/js/admin/users.js — 17 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadUsers() {
      const seq = this._usersLoadSeq = (this._usersLoadSeq || 0) + 1;
      const listEl = document.getElementById('usersList');
      if (listEl) setHTML(listEl, pageLoadingHtml(t('加载用户...'), { compact: true }));
      try {
        const q = (document.getElementById('userSearchInput')?.value || '').trim();
        const params = new URLSearchParams({
          page: String(this.userPage + 1),
          limit: String(this.userPageSize)
        });
        if (q) params.set('q', q);

        const response = await fetch(`/api/admin/users?${params}`);
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err.error || t('加载失败'));
        }
        const raw = await response.json();
        if (seq !== this._usersLoadSeq) return;
        const { items, total, stats } = this._normalizeListResponse(raw);

        this._usersData = items;
        this.usersTotal = total;

        const totalUsers = total;
        const adminCount = stats?.adminCount ?? items.filter(u => u.is_admin).length;
        const verifiedCount = stats?.verifiedCount ?? items.filter(u => u.email_verified).length;
        const totalBalance = stats?.totalBalance ?? items.reduce((sum, u) => sum + parseFloat(u.balance || 0), 0);

        const statsContainer = document.getElementById('userStatsCards');
        if (statsContainer) {
          setHTML(statsContainer, `
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon blue">
                <span data-fluent-icon="people-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${totalUsers}</span>
                <span class="admin-stat-card-label">${t('总用户数')}</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon purple">
                <span data-fluent-icon="shield-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${adminCount}</span>
                <span class="admin-stat-card-label">${t('管理员')}</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon green">
                <span data-fluent-icon="certificate-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${verifiedCount}</span>
                <span class="admin-stat-card-label">${t('已验证')}</span>
              </div>
            </div>
            <div class="admin-stat-card">
              <div class="admin-stat-card-icon amber">
                <span data-fluent-icon="add-circle-20-regular" data-fluent-size="20" aria-hidden="true"></span>
              </div>
              <div class="admin-stat-card-info">
                <span class="admin-stat-card-value">${Number(totalBalance).toFixed(0)}</span>
                <span class="admin-stat-card-label">${t('总积分')}</span>
              </div>
            </div>
          `);
        }

        this._renderUsersTable();
      } catch (error) {
        if (seq !== this._usersLoadSeq) return;
        console.error(t('加载用户列表失败:'), error);
        setHTML(document.getElementById('usersList'), `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载用户列表失败'))}</p>`);
      }
    },

    async _inviteRequest(url, options = {}) {
      const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
      const headers = { ...(options.headers || {}) };
      if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
      const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `${t('请求失败（')}${response.status}）`);
      return data;
    },

    async loadInvites() {
      const list = document.getElementById('inviteList');
      if (!list) return;
      try {
        const rows = await this._inviteRequest('/api/auth-invites');
        this._renderInviteList(Array.isArray(rows) ? rows : []);
      } catch (error) {
        list.innerHTML = `<p style="color:var(--destructive);">${escapeHtml(error.message || t('加载邀请链接失败'))}</p>`;
      }
    },

    _renderInviteList(rows) {
      const list = document.getElementById('inviteList');
      if (!list) return;
      if (!rows.length) {
        list.innerHTML = `<blora-empty title="${t('暂无邀请链接')}"></blora-empty>`;
        return;
      }
      const statusLabel = { active: t('有效'), used: t('已用完'), expired: t('已过期') };
      const fmt = (value) => value ? CRTime.formatTime(value) : '-';
      list.innerHTML = `<table class="blora-table"><thead><tr><th>ID</th><th>${t('状态')}</th><th>${t('使用人数')}</th><th>${t('有效期')}</th><th>Team</th><th>${t('创建人')}</th><th>${t('创建时间')}</th><th>${t('最近使用')}</th><th>${t('操作')}</th></tr></thead><tbody>${rows.map((row) => {
        const status = statusLabel[row.status] || row.status;
        const actions = [
          this._inviteUrlMap?.[row.id] ? `<button class="blora-button" type="button" onclick="adminApp.copyInviteUrl(${row.id})" data-variant="outline" data-size="sm">${t('复制链接')}</button>` : '',
          row.status === 'active' ? `<button class="blora-button" type="button" onclick="adminApp.revokeInvite(${row.id})" data-variant="outline" data-size="sm">${t('撤销')}</button>` : '',
        ].filter(Boolean).join(' ');
        return `<tr>
          <td>#${row.id}</td>
          <td>${escapeHtml(status)}</td>
          <td>${Number(row.used_count || 0)} / ${Number(row.max_uses || 1)}</td>
          <td>${fmt(row.expires_at)}</td>
          <td>${escapeHtml(row.team_name || t('未指定'))}</td>
          <td>${escapeHtml(row.created_by_name || '-')}</td>
          <td>${fmt(row.created_at)}</td>
          <td>${fmt(row.used_at)}</td>
          <td>${actions}</td>
        </tr>`;
      }).join('')}</tbody></table>`;
    },

    async openInviteDialog() {
      const instance = this._instance || await window.CrewRouterEditionBadge?.load?.();
      if (instance?.capabilities?.teamAdmin === false) return;
      const teams = await fetch('/api/admin/teams').then(r => r.ok ? r.json() : []).catch(() => []);
      const teamOptions = (Array.isArray(teams) ? teams : []).map((t) => `<blora-option value="${t.id}">${escapeHtml(t.name)}</blora-option>`).join('');
      const content = `
        <div class="setup-form" style="display:grid;gap:12px;">
          <div class="form-group"><label>${t('使用人数 *')}</label><input id="inviteMaxUses" class="input" type="number" min="1" max="10000" value="1" required></div>
          <div class="form-group"><label>${t('有效天数 *')}</label><input id="inviteDays" class="input" type="number" min="1" max="365" value="7" required></div>
          <div class="form-group"><label for="inviteTeamId">${t('加入 Team')}</label><blora-select id="inviteTeamId" placeholder="${t('不指定 Team')}" data-i18n-placeholder="不指定 Team"><blora-option value="">${t('不指定 Team')}</blora-option>${teamOptions}</blora-select></div>
        </div>`;
      const footer = `<button type="button" class="blora-button" data-variant="primary" id="inviteGenerateBtn">${t('生成')}</button>`;
      const modal = Dialog.showModal({ title: t('生成邀请链接'), content, footer, width: 480 });
      document.getElementById('inviteGenerateBtn')?.addEventListener('click', async () => {
        try {
          const maxUses = parseInt(document.getElementById('inviteMaxUses')?.value || '', 10);
          const days = parseInt(document.getElementById('inviteDays')?.value || '', 10);
          if (!Number.isInteger(maxUses) || maxUses < 1) throw new Error(t('请填写使用人数'));
          if (!Number.isInteger(days) || days < 1) throw new Error(t('请填写有效天数'));
          const payload = {
            maxUses,
            days,
            teamId: document.getElementById('inviteTeamId')?.value || '',
          };
          const data = await this._inviteRequest('/api/auth-invites', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          this._inviteUrlMap = this._inviteUrlMap || {};
          if (data.id && data.url) this._inviteUrlMap[data.id] = data.url;
          if (navigator.clipboard?.writeText && data.url) await navigator.clipboard.writeText(data.url);
          const result = document.getElementById('inviteResult');
          if (result) result.innerHTML = `<div><strong>${t('最新邀请链接')}</strong></div><div>${escapeHtml(data.url || '')}</div><div style="margin-top:6px;color:var(--muted-foreground);font-size:12px;">${t('人数')} ${data.max_uses} · ${days} ${t('天 · 有效期至')} ${CRTime.formatTime(data.expires_at)}</div>`;
          modal?.close?.();
          alert(`${t('邀请链接已生成并复制：')}${data.url}${t('使用人数：')}${data.max_uses}${t('有效天数：')}${days}${t('有效期至：')}${CRTime.formatTime(data.expires_at)}`);
          await this.loadInvites();
        } catch (err) {
          alert(err.message || t('生成邀请链接失败'));
        }
      });
    },

    copyInviteUrl(id) {
      const url = this._inviteUrlMap?.[id];
      if (!url) {
        alert(t('完整链接仅在本次生成后可复制，请重新生成。'));
        return;
      }
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).catch(() => {});
      alert(url);
    },

    async revokeInvite(id) {
      try {
        await this._inviteRequest(`/api/auth-invites/${id}/revoke`, { method: 'POST' });
        await this.loadInvites();
      } catch (error) {
        alert(error.message || t('撤销邀请失败'));
      }
    },

    _renderUsersTable() {
      const container = document.getElementById('usersList');
      const users = this._usersData || [];
      const total = this.usersTotal || 0;
      const totalPages = Math.max(1, Math.ceil(total / this.userPageSize));
      if (this.userPage >= totalPages) this.userPage = Math.max(0, totalPages - 1);

      if (users.length === 0) {
        setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('未找到匹配的用户') + '</p>');
        return;
      }
      setHTML(container, `
        <table>
          <thead>
            <tr>
              <th>${t('用户名')}</th>
              <th>${t('邮箱')}</th>
              <th>${t('验证状态')}</th>
              <th>${t('积分')}</th>
              <th>${t('角色')}</th>
              <th>${t('云端 Agent')}</th>
              <th>${t('速率限制')}</th>
              <th>${t('注册时间')}</th>
              <th>${t('操作')}</th>
            </tr>
          </thead>
          <tbody>
            ${users.map(user => `
              <tr>
                <td><strong>${escapeHtml(user.username)}</strong></td>
                <td style="color:var(--muted-foreground);font-size:12px;">${escapeHtml(user.email) || '-'}</td>
                <td>${user.email_verified ? '<span style="color:var(--status-success);font-size:12px;">' + t('✓ 已验证') + '</span>' : '<span style="color:var(--muted-foreground);font-size:12px;">' + t('✗ 未验证') + '</span>'}</td>
                <td style="font-variant-numeric:tabular-nums;">${parseFloat(user.balance || 0).toFixed(0)}</td>
                <td>${user.is_admin ? '<span class="blora-badge" data-variant="info">' + t('管理员') + '</span>' : '<span style="color:var(--muted-foreground);font-size:12px;">' + t('普通用户') + '</span>'}</td>
                <td>${user.cloud_agent_enabled ? `<span class="blora-badge" data-variant="success">${escapeHtml(user.cloud_agent_mode === 'sandbox' ? t('沙箱') : t('轻量'))}</span>` : '<span style="color:var(--muted-foreground);font-size:12px;">' + t('未开通') + '</span>'}</td>
                <td style="font-size:12px;">${this.formatRateLimit(user.rate_limit_rpm, user.rate_limit_tpm)}</td>
                <td style="color:var(--muted-foreground);font-size:12px;">${CRTime.formatDate(user.created_at)}</td>
                <td>
                  <button class="blora-button" title="${t('编辑')}" aria-label="${t('编辑')}" onclick="adminApp.editUserById(${user.id})" data-variant="outline" data-size="sm">
                    <span>${t('编辑')}</span>
                  </button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
        ${totalPages > 1 ? this._renderUserPagination(this.userPage, totalPages, total) : ''}
      `);
      const pager = document.getElementById('usersPagination');
      if (pager && !pager.dataset.bound) {
        pager.dataset.bound = '1';
        pager.addEventListener('blora-change', (event) => {
          const next = Number(event.detail?.page);
          if (Number.isFinite(next) && next >= 1 && next !== this.userPage + 1) this.userPageGo(next - 1);
        });
      }
    },

    _renderUserPagination(currentPage, totalPages, totalItems) {
      return `<div class="admin-pagination" aria-label="${t('用户列表分页')}"><blora-pagination id="usersPagination" label="${t('用户列表分页')}" page="${currentPage + 1}" total="${totalPages}" variant="simple"></blora-pagination><span class="admin-pagination-summary">${t('共')} ${totalItems} ${t('项')}</span></div>`;
    },

    userPageGo(page) {
      this.userPage = page;
      this.loadUsers();
    },

    filterUsers(query) {
      clearTimeout(this._userFilterTimer);
      this._userFilterTimer = setTimeout(() => {
        this.userPage = 0;
        this.loadUsers();
      }, 300);
    },

    editUserById(userId) {
      const user = (this._usersData || []).find(u => u.id === userId);
      if (!user) { alert(t('用户不存在，请刷新后重试')); return; }
      this.editUser(user);
    },

    editUser(user) {
      document.getElementById('editUserId').value = user.id;
      document.getElementById('editUserEmail').value = user.email || '';
      document.getElementById('editUserEmailVerified').value = user.email_verified ? 'true' : 'false';
      document.getElementById('editUserAdmin').value = (user.is_admin || false).toString();
      document.getElementById('editUserBalance').value = user.balance || 0;
      document.getElementById('editUserTags').value = (user.tags || []).join(', ');
      document.getElementById('editUserRateLimitRpm').value = user.rate_limit_rpm || 0;
      document.getElementById('editUserRateLimitTpm').value = user.rate_limit_tpm || 0;
      this._setCloudAgentFields({
        enabled: user.cloud_agent_enabled === true,
        mode: user.cloud_agent_mode === 'sandbox' ? 'sandbox' : 'light',
        quotaMb: Number(user.cloud_agent_workspace_quota_mb ?? 512),
      });

      this.loadTeamsForUserSelect(user.team_id);
      this.loadUserCodeBalances(user.id);
      this.loadCloudAgentStatus(user.id);
      this.showModal('editUserModal');
    },

    async loadCloudAgentStatus(userId) {
      const statusEl = document.getElementById('editUserCloudAgentStatus');
      if (statusEl) statusEl.textContent = t('正在读取云端 Worker 状态...');
      try {
        const response = await fetch(`/api/admin/users/${userId}/cloud-agent`, { credentials: 'same-origin' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('读取失败'));
        const status = data.status;
        if (!status || status.status === 'disabled') {
          if (statusEl) statusEl.textContent = t('尚未创建云端 Worker（保存授权后会自动开通）');
          return;
        }
        const labels = {
          pending: t('待创建'),
          provisioning: t('开通中'),
          ready: t('已就绪'),
          failed: t('开通失败'),
          disabled: t('已停止'),
        };
        const label = labels[status.status] || status.status;
        const detail = status.error ? `：${status.error}` : '';
        if (statusEl) statusEl.textContent = `${t('云端 Worker')}${label}${detail}`;
      } catch (error) {
        if (statusEl) statusEl.textContent = error.message || t('读取失败');
      }
    },

    async provisionCloudAgent() {
      const userId = document.getElementById('editUserId').value;
      const mode = document.getElementById('editUserCloudAgentMode')?.value === 'sandbox' ? 'sandbox' : 'light';
      const parsedQuota = parseInt(document.getElementById('editUserCloudAgentQuotaMb')?.value, 10);
      const quotaMb = Number.isInteger(parsedQuota) && parsedQuota >= 0 ? parsedQuota : 512;
      const statusEl = document.getElementById('editUserCloudAgentStatus');
      if (statusEl) statusEl.textContent = t('正在开通云端 Worker...');
      try {
        const response = await fetch(`/api/admin/users/${userId}/cloud-agent/provision`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode, quotaMb }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('开通失败'));
        if (statusEl) statusEl.textContent = t('云端 Worker 已开通');
        this.loadCloudAgentStatus(userId);
      } catch (error) {
        if (statusEl) statusEl.textContent = error.message || t('开通失败');
      }
    },

    async teardownCloudAgent() {
      const userId = document.getElementById('editUserId').value;
      const statusEl = document.getElementById('editUserCloudAgentStatus');
      if (statusEl) statusEl.textContent = t('正在停止云端 Worker...');
      try {
        const response = await fetch(`/api/admin/users/${userId}/cloud-agent/teardown`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('回收失败'));
        if (statusEl) statusEl.textContent = t('云端 Worker 已停止');
        this.loadCloudAgentStatus(userId);
      } catch (error) {
        if (statusEl) statusEl.textContent = error.message || t('回收失败');
      }
    },

    _setCloudAgentFields({ enabled, mode, quotaMb }) {
      const enabledSelect = document.getElementById('editUserCloudAgent');
      const fields = document.getElementById('editUserCloudAgentFields');
      if (enabledSelect) {
        // blora-select 需要显式回填当前值，否则弹窗会残留上一次的选项。
        enabledSelect.value = enabled ? 'true' : 'false';
        if (!enabledSelect.dataset.cloudAgentBound) {
          enabledSelect.dataset.cloudAgentBound = '1';
          enabledSelect.addEventListener('blora-change', (event) => this._toggleCloudAgentFields(event));
          enabledSelect.addEventListener('change', () => this._toggleCloudAgentFields({ currentTarget: { value: enabledSelect.value } }));
        }
      }
      if (fields) fields.hidden = !enabled;
      const modeSelect = document.getElementById('editUserCloudAgentMode');
      if (modeSelect) modeSelect.value = mode === 'sandbox' ? 'sandbox' : 'light';
      const quota = document.getElementById('editUserCloudAgentQuotaMb');
      if (quota) quota.value = Number.isFinite(quotaMb) && quotaMb >= 0 ? quotaMb : 512;
    },

    async _toggleCloudAgentFields(event) {
      const enabled = event?.currentTarget?.value === 'true';
      const fields = document.getElementById('editUserCloudAgentFields');
      if (fields) fields.hidden = !enabled;
      const modeSelect = document.getElementById('editUserCloudAgentMode');
      if (enabled && modeSelect && !modeSelect.value) modeSelect.value = 'light';
      const quota = document.getElementById('editUserCloudAgentQuotaMb');
      if (enabled && quota && quota.value === '') quota.value = 512;
    },

    async loadTeamsForUserSelect(selectedTeamId) {
      try {
        const response = await fetch('/api/admin/teams');
        if (!response.ok) return;
        const teams = await response.json();
        const select = document.getElementById('editUserTeam');
        setHTML(select, '<blora-option value="">' + t('无 Team') + '</blora-option>' +
          teams.map(team => `<blora-option value="${team.id}" ${String(team.id) === String(selectedTeamId) ? 'selected' : ''}>${escapeHtml(team.name)}</blora-option>`).join(''));
        select.value = selectedTeamId == null ? '' : String(selectedTeamId);
      } catch (error) {
        console.error(t('加载 Team 列表失败:'), error);
      }
    },

    async loadUserCodeBalances(userId) {
      const container = document.getElementById('editUserCodeBalances');
      try {
        const response = await fetch(`/api/admin/users/${userId}/code-balances`);
        if (!response.ok) throw new Error(t('加载失败'));
        const balances = await response.json();

        if (balances.length === 0) {
          setHTML(container, '<span style="color:var(--muted-foreground)">' + t('无可退款余额') + '</span>');
          return;
        }

        setHTML(container, balances.map(b => {
          const feePercent = (parseFloat(b.fee_rate) * 100).toFixed(0);
          const feeLabel = parseFloat(b.fee_rate) > 0 ? `${t('(费率')}${feePercent}%)` : '';
          const netAmount = parseFloat(b.net_amount || 0).toFixed(2);
          return `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">
            <span><code style="font-size:11px;">${escapeHtml(b.code || '')}</code>${feeLabel}</span>
            <span style="font-weight:600;">¥${netAmount}</span>
          </div>`;
        }).join(''));
      } catch (error) {
        setHTML(container, '<span style="color:var(--destructive)">' + t('加载失败') + '</span>');
      }
    },

    async refundUser() {
      const userId = document.getElementById('editUserId').value;
      const refundAmount = parseFloat(document.getElementById('editUserRefundAmount').value);

      if (isNaN(refundAmount) || refundAmount <= 0) {
        alert(t('请输入有效的退款金额'));
        return;
      }

      if (!await confirm(`${t('确认为该用户退款 ¥')}${refundAmount.toFixed(2)}${t('？系统将按手续费从高到低扣除。')}`)) {
        return;
      }

      try {
        const response = await fetch(`/api/admin/users/${userId}/refund`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refundAmount })
        });

        const result = await response.json();

        if (response.ok && result.success) {
          const actualRefundAmount = Number.isFinite(Number(result.actualRefundAmount))
            ? Number(result.actualRefundAmount)
            : refundAmount;
          const newRefundBalance = Number(result.newRefundBalance || 0);
          alert(`${t('退款成功！实际扣除 ¥')}${actualRefundAmount.toFixed(2)}${t('，新可退款余额 ¥')}${newRefundBalance.toFixed(2)}`);
          document.getElementById('editUserRefundAmount').value = '';
          document.getElementById('refundPreview').textContent = '';
          this.loadUserCodeBalances(userId);
          this.loadUsers();
        } else {
          alert(result.error || t('退款失败'));
        }
      } catch (error) {
        console.error(t('退款失败:'), error);
        alert(t('退款失败'));
      }
    },

    async saveUser() {
      const userId = document.getElementById('editUserId').value;
      const email = document.getElementById('editUserEmail').value.trim();
      const email_verified = document.getElementById('editUserEmailVerified').value === 'true';
      const isAdmin = document.getElementById('editUserAdmin').value === 'true';
      const balance = parseFloat(document.getElementById('editUserBalance').value);
      const team_id = document.getElementById('editUserTeam').value || null;
      const tagsStr = document.getElementById('editUserTags').value;
      const tags = tagsStr ? tagsStr.split(',').map(t => t.trim()) : [];
      const rate_limit_rpm = parseInt(document.getElementById('editUserRateLimitRpm').value) || 0;
      const rate_limit_tpm = parseInt(document.getElementById('editUserRateLimitTpm').value) || 0;
      const cloudAgentEnabled = document.getElementById('editUserCloudAgent')?.value === 'true';
      const cloudAgentMode = document.getElementById('editUserCloudAgentMode')?.value === 'sandbox' ? 'sandbox' : 'light';
      const cloudAgentWorkspaceQuotaMb = parseInt(document.getElementById('editUserCloudAgentQuotaMb')?.value, 10) || 0;

      try {
        const response = await fetch(`/api/admin/users/${userId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email, email_verified, isAdmin, balance, team_id, tags, rate_limit_rpm, rate_limit_tpm,
            cloudAgentEnabled, cloudAgentMode, cloudAgentWorkspaceQuotaMb,
          })
        });

        if (response.ok) {
          this.closeModals();
          this.loadUsers();
        } else {
          const result = await response.json().catch(() => ({}));
          Dialog.alert(result.error || t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存用户失败:'), error);
        Dialog.alert(t('保存失败'));
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
