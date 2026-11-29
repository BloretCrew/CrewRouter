// public/js/admin/teams.js — 49 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    // ==================== CrewRouter Team 管理 ====================

    async loadTeams() {
      const listEl = document.getElementById('teamsList') || document.getElementById('adminTeamsList');
      if (listEl) setHTML(listEl, pageLoadingHtml(t('加载 Team...')));
      try {
        const response = await fetch('/api/admin/teams');
        if (!response.ok) throw new Error(t('加载失败'));
        const teams = await response.json();
        this.renderTeamsList(teams);
      } catch (error) {
        console.error(t('加载 Team 列表失败:'), error);
        if (listEl) setHTML(listEl, `<p style="text-align:center;color:var(--destructive);padding:20px;">${escapeHtml(error.message || t('加载失败'))}</p>`);
      }
    },

    filterTeams() {
      this._debounceSearch('_teamFilterTimer', () => {
        this.teamPage = 0;
        this.renderTeamsList(this._teamsData || []);
      });
    },

    onAdminTeamFilterInput(value, source) {
      this._syncPairedControl('teamSearchInput', 'adminTeamsStickySearch', value, source);
      this.filterTeams();
    },

    // ===== Team 管理悬浮顶栏（列表） =====

    _isTeamDetailOpen() {
      const panel = document.getElementById('teamDetailPanel');
      return !!(panel && panel.style.display !== 'none' && panel.offsetParent !== null);
    },

    _initAdminTeamsStickyBar() {
      const sentinel = document.getElementById('adminTeamsStickySentinel');
      if (!sentinel) return;

      if (this._adminTeamsStickyObserver) {
        this._adminTeamsStickyObserver.disconnect();
        this._adminTeamsStickyObserver = null;
      }

      this._adminTeamsStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        // 详情打开时用模型权限顶栏；仅当列表筛选已滚出顶部才显示
        const show = this._isStickySentinelPastTop(entry)
          && this.currentPage === 'adminTeams'
          && !this._isTeamDetailOpen();
        this._syncAdminTeamsStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._adminTeamsStickyObserver.observe(sentinel);
      this._syncAdminTeamsStickyVisibility(
        this._isStickySentinelPastTop(sentinel)
          && this.currentPage === 'adminTeams'
          && !this._isTeamDetailOpen()
      );
      this._syncAdminTeamsStickyControlsFromMain();
    },

    _syncAdminTeamsStickyVisibility(visible) {
      const bar = document.getElementById('adminTeamsStickyBar');
      if (!bar) return;
      const shouldShow = !!visible
        && this.currentPage === 'adminTeams'
        && !this._isTeamDetailOpen();
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
    },

    _syncAdminTeamsStickyControlsFromMain() {
      const main = document.getElementById('teamSearchInput');
      const sticky = document.getElementById('adminTeamsStickySearch');
      if (main && sticky && sticky.value !== main.value) sticky.value = main.value;
      const count = document.getElementById('teamCount')?.textContent || '';
      const stickyCount = document.getElementById('adminTeamsStickyCount');
      if (stickyCount) stickyCount.textContent = count;
    },

    // ===== Team 详情 · 模型权限悬浮顶栏 =====

    _initAdminTeamModelsStickyBar() {
      const sentinel = document.getElementById('adminTeamModelsStickySentinel');
      if (!sentinel) return;

      if (this._adminTeamModelsStickyObserver) {
        this._adminTeamModelsStickyObserver.disconnect();
        this._adminTeamModelsStickyObserver = null;
      }

      this._adminTeamModelsStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        // 仅当模型筛选区已滚出视口顶部才显示（详情页靠下的筛选未进入视口时不显示）
        const show = this._isStickySentinelPastTop(entry)
          && this.currentPage === 'adminTeams'
          && this._isTeamDetailOpen();
        this._syncAdminTeamModelsStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._adminTeamModelsStickyObserver.observe(sentinel);
      this._syncAdminTeamModelsStickyVisibility(
        this._isStickySentinelPastTop(sentinel)
          && this.currentPage === 'adminTeams'
          && this._isTeamDetailOpen()
      );
      this._syncAdminTeamModelsStickyControlsFromMain();
    },

    _syncAdminTeamModelsStickyVisibility(visible) {
      const bar = document.getElementById('adminTeamModelsStickyBar');
      if (!bar) return;
      const shouldShow = !!visible
        && this.currentPage === 'adminTeams'
        && this._isTeamDetailOpen();
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
    },

    _syncAdminTeamModelsStickyControlsFromMain() {
      const pairs = [
        ['teamModelListSearchInput', 'adminTeamModelsStickySearch'],
        ['teamModelProviderFilter', 'adminTeamModelsStickyProvider'],
        ['teamModelStatusFilter', 'adminTeamModelsStickyStatus']
      ];
      for (const [mainId, stickyId] of pairs) {
        const mainEl = document.getElementById(mainId);
        const stickyEl = document.getElementById(stickyId);
        if (mainEl && stickyEl && stickyEl.value !== mainEl.value) stickyEl.value = mainEl.value;
      }
      const count = document.getElementById('teamModelListCount')?.textContent || '';
      const stickyCount = document.getElementById('adminTeamModelsStickyCount');
      if (stickyCount) stickyCount.textContent = count;
    },

    onAdminTeamModelFilterInput(field, value, source) {
      const pairs = {
        search: ['teamModelListSearchInput', 'adminTeamModelsStickySearch'],
        provider: ['teamModelProviderFilter', 'adminTeamModelsStickyProvider'],
        status: ['teamModelStatusFilter', 'adminTeamModelsStickyStatus']
      };
      const [mainId, stickyId] = pairs[field] || [];
      if (mainId) this._syncPairedControl(mainId, stickyId, value, source);
      this.filterTeamModelsList();
    },

    renderTeamsList(teams) {
      this._teamsData = teams || [];
      const all = this._teamsData;
      const q = this._searchQ('teamSearchInput');
      const filtered = q
        ? all.filter(t => this._matchSearch(q, t.name, t.description))
        : all;

      // 统计卡片基于全量
      const defaultCount = all.filter(t => t.is_default).length;
      const frontierCount = all.filter(t => t.is_frontier).length;
      const totalMembers = all.reduce((s, t) => s + (parseInt(t.member_count) || 0), 0);

      const statsContainer = document.getElementById('teamStatsCards');
      if (statsContainer) {
        setHTML(statsContainer, `
          <div class="admin-stat-card">
            <div class="admin-stat-card-icon blue">
              <img src="https://img.bloret.net/SF/person.2?color=white" alt="" width="20" height="20" class="sf-icon" data-sf-name="person.2">
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${all.length}</span>
              <span class="admin-stat-card-label">团队总数</span>
            </div>
          </div>
          <div class="admin-stat-card">
            <div class="admin-stat-card-icon amber">
              <img src="https://img.bloret.net/SF/star.fill?color=white" alt="" width="20" height="20" class="sf-icon" data-sf-name="star.fill">
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${defaultCount}</span>
              <span class="admin-stat-card-label">默认团队</span>
            </div>
          </div>
          <div class="admin-stat-card">
            <div class="admin-stat-card-icon purple">
              <img src="https://img.bloret.net/SF/bolt.fill?color=white" alt="" width="20" height="20" class="sf-icon" data-sf-name="bolt.fill">
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${frontierCount}</span>
              <span class="admin-stat-card-label">前沿团队</span>
            </div>
          </div>
          <div class="admin-stat-card">
            <div class="admin-stat-card-icon green">
              <img src="https://img.bloret.net/SF/person.2.badge.plus?color=white" alt="" width="20" height="20" class="sf-icon" data-sf-name="person.2.badge.plus">
            </div>
            <div class="admin-stat-card-info">
              <span class="admin-stat-card-value">${totalMembers}</span>
              <span class="admin-stat-card-label">总成员数</span>
            </div>
          </div>
        `);
      }

      const container = document.getElementById('teamsList');
      const countText = filtered.length === all.length
        ? `${t('共')}${all.length}${t('个')}`
        : `${t('显示')}${filtered.length} / ${all.length}`;
      const countEl = document.getElementById('teamCount');
      if (countEl) countEl.textContent = countText;
      const stickyCount = document.getElementById('adminTeamsStickyCount');
      if (stickyCount) stickyCount.textContent = countText;
      this._syncAdminTeamsStickyControlsFromMain();

      if (!all.length) {
        setHTML(container, '<div class="empty-state">' + t('暂无 Team，点击右上角创建') + '</div>');
        return;
      }
      if (!filtered.length) {
        setHTML(container, '<div class="empty-state">' + t('未找到匹配的 Team') + '</div>');
        return;
      }
      const pg = this._paginate(filtered, this.teamPage, this.teamPageSize);
      this.teamPage = pg.page;
      const renderTeamCard = (team) => `
        <div class="team-card" data-team-id="${team.id}">
          <div class="team-card-header">
            <h3>${escapeHtml(team.name)}${team.is_default ? ' <span class="blora-badge" data-variant="warning">' + t('默认') + '</span>' : ''}${team.is_frontier ? ' <span class="blora-badge" data-variant="info">' + t('前沿') + '</span>' : ''}${team.is_personal ? ' <span class="blora-badge" data-variant="primary">' + t('个人') + '</span>' : ''}</h3>
            <span class="blora-badge" data-variant="neutral">${team.member_count} ${t('成员')}</span>
          </div>
          <p class="team-description">${escapeHtml(team.description || t('暂无描述'))}</p>
          <div class="team-card-footer">
            <span class="text-muted">${CRTime.formatDate(team.created_at)}</span>
            <button class="blora-button" onclick="adminApp.showTeamDetail(${team.id})" data-variant="secondary" data-size="sm"><span>${t('管理')}</span><img src="https://img.bloret.net/SF/chevron.right?color=white" alt="" width="14" height="14" class="sf-icon" data-sf-name="chevron.right"></button>
          </div>
        </div>
      `;

      // 个人 Team 数量可能很多：默认折叠；搜索个人 Team 时自动展开，避免隐藏匹配结果。
      const normalTeams = pg.items.filter(team => !team.is_personal);
      const personalTeams = pg.items.filter(team => team.is_personal);
      const personalCollapsed = !q && !this._personalTeamsExpanded;
      const personalSection = personalTeams.length ? `
        <div class="content-section" style="grid-column:1 / -1;margin-top:8px;padding:0;overflow:hidden;">
          <button type="button" class="section-header" style="width:100%;border:0;background:transparent;padding:16px;cursor:pointer;text-align:left;"
            onclick="adminApp.togglePersonalTeams()" aria-expanded="${(!personalCollapsed).toString()}">
            <h3 style="margin:0;display:flex;align-items:center;gap:8px;">
              <img class="collapse-icon sf-icon" style="transition:transform .2s;transform:rotate(${personalCollapsed ? '-90deg' : '0deg'});" src="https://img.bloret.net/SF/chevron.down?color=white" alt="" width="16" height="16" data-sf-name="chevron.down">
              个人 Team
              <span class="blora-badge" data-variant="neutral">${personalTeams.length}</span>
            </h3>
            <span class="text-muted" style="font-size:12px;">${personalCollapsed ? t('点击展开') : t('点击折叠')}</span>
          </button>
          <div class="teams-grid" style="display:${personalCollapsed ? 'none' : 'grid'};padding:0 16px 16px;">
            ${personalTeams.map(renderTeamCard).join('')}
          </div>
        </div>` : '';

      setHTML(container, normalTeams.map(renderTeamCard).join('') + personalSection
        + (pg.totalPages > 1 ? this._renderPagination('team', pg.page, pg.totalPages, pg.total) : ''));

      // 绑定创建 Team 按钮
      document.getElementById('createTeamBtn').onclick = () => this.showCreateTeamModal();
    },

    togglePersonalTeams() {
      this._personalTeamsExpanded = !this._personalTeamsExpanded;
      this.renderTeamsList(this._teamsData || []);
    },

    teamPageGo(page) {
      this.teamPage = page;
      this.renderTeamsList(this._teamsData || []);
    },

    showCreateTeamModal() {
      const content = `
        <div style="display:grid;gap:12px;">
          <div class="form-group">
            <label>Team 名称</label>
            <input type="text" id="teamNameInput" class="form-input" placeholder="${t('例如：研发组')}">
          </div>
          <div class="form-group">
            <label>描述</label>
            <textarea id="teamDescInput" class="form-input" rows="3" placeholder="${t('可选描述')}"></textarea>
          </div>
        </div>
      `;
      const modal = Dialog.showModal({
        title: t('创建 Team'),
        content: content,
        footer: `<button class="blora-button" id="confirmCreateTeam" data-variant="primary">${t('创建')}</button>`
      });
      document.getElementById('confirmCreateTeam').onclick = async () => {
        const name = document.getElementById('teamNameInput').value.trim();
        const description = document.getElementById('teamDescInput').value.trim();
        if (!name) { alert(t('名称不能为空')); return; }
        try {
          const res = await fetch('/api/admin/teams', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, description })
          });
          if (!res.ok) {
            const err = await res.json();
            alert(err.error || t('创建失败'));
            return;
          }
          modal.close();
          this.loadTeams();
        } catch (e) { alert(t('创建失败')); }
      };
    },

    toggleTeamDetailSection(section) {
      const id = section === 'models' ? 'teamModelsSection' : 'teamMembersSection';
      const el = document.getElementById(id);
      if (!el) return;
      const collapsed = el.classList.toggle('collapsed');
      const header = el.querySelector('.team-detail-section-header');
      if (header) header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');

      // 模型权限折叠时隐藏悬浮顶栏；展开后重新绑定哨兵
      if (section === 'models') {
        if (collapsed) {
          this._syncAdminTeamModelsStickyVisibility(false);
        } else {
          this._initAdminTeamModelsStickyBar();
        }
      }
    },

    _resetTeamDetailSectionCollapse() {
      const members = document.getElementById('teamMembersSection');
      const models = document.getElementById('teamModelsSection');
      if (members) {
        members.classList.add('collapsed');
        members.querySelector('.team-detail-section-header')?.setAttribute('aria-expanded', 'false');
      }
      if (models) {
        models.classList.remove('collapsed');
        models.querySelector('.team-detail-section-header')?.setAttribute('aria-expanded', 'true');
      }
    },

    async showTeamDetail(teamId) {
      this.currentTeamId = teamId;
      // 刷新后可回到该 Team 详情
      if (this.currentPage === 'adminTeams') {
        this._ignoreHashChange = true;
        this._writeAdminHash('adminTeams', { teamId });
        queueMicrotask(() => { this._ignoreHashChange = false; });
      }
      document.getElementById('teamDetailPanel').style.display = 'block';
      // 每次进入详情：成员默认折叠，模型权限默认展开
      this._resetTeamDetailSectionCollapse();
      // 详情模式：隐藏列表顶栏，启用模型权限顶栏
      this._syncAdminTeamsStickyVisibility(false);
      this._initAdminTeamModelsStickyBar();

      // 获取 Team 信息以判断是否为个人账户
      let isPersonal = false;
      try {
        const teamsRes = await fetch('/api/admin/teams');
        const teams = await teamsRes.json();
        const team = teams.find(t => Number(t.id) === Number(teamId));
        isPersonal = team?.is_personal || false;
        if (team) document.getElementById('teamDetailTitle').textContent = team.name;
      } catch (e) { /* ignore */ }
      this.currentTeamIsPersonal = isPersonal;

      // 加载 Team 成员
      this.loadTeamMembers(teamId);
      // 切换 Team 时重置模型筛选，避免沿用上一 Team 条件
      const teamModelIds = [
        'teamModelListSearchInput', 'adminTeamModelsStickySearch',
        'teamModelProviderFilter', 'adminTeamModelsStickyProvider',
        'teamModelStatusFilter', 'adminTeamModelsStickyStatus'
      ];
      teamModelIds.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      // 加载 Team 模型
      this.loadTeamModels(teamId);
      // 更新默认 Team 按钮状态
      this.updateDefaultTeamBtn(teamId);
      this.updateFrontierTeamBtn(teamId);

      // 绑定按钮事件
      document.getElementById('editTeamBtn').onclick = () => this.showEditTeamModal(teamId);
      document.getElementById('deleteTeamBtn').onclick = () => this.deleteTeam(teamId);
      // stopPropagation：避免点「添加成员」时触发区块折叠
      document.getElementById('addTeamMemberBtn').onclick = (e) => {
        e.stopPropagation();
        this.showAddTeamMemberModal(teamId);
      };
      document.getElementById('setDefaultTeamBtn').onclick = () => this.toggleDefaultTeam(teamId);
      document.getElementById('setFrontierTeamBtn').onclick = () => this.toggleFrontierTeam(teamId);

      // 个人账户 Team：隐藏删除按钮和添加成员按钮
      const deleteBtn = document.getElementById('deleteTeamBtn');
      const addMemberBtn = document.getElementById('addTeamMemberBtn');
      if (deleteBtn) deleteBtn.style.display = isPersonal ? 'none' : '';
      if (addMemberBtn) addMemberBtn.style.display = isPersonal ? 'none' : '';
    },

    async updateDefaultTeamBtn(teamId) {
      try {
        const res = await fetch('/api/admin/teams');
        const teams = await res.json();
        const team = teams.find(t => t.id === teamId);
        const btn = document.getElementById('setDefaultTeamBtn');
        if (team && team.is_default) {
          btn.textContent = t('取消默认');
          btn.className = 'btn btn-sm btn-secondary';
        } else {
          btn.textContent = t('设为默认');
          btn.className = 'btn btn-sm btn-warning';
        }
      } catch (e) {
        console.error(t('更新默认按钮状态失败:'), e);
      }
    },

    async toggleDefaultTeam(teamId) {
      try {
        const res = await fetch('/api/admin/teams');
        const teams = await res.json();
        const team = teams.find(t => t.id === teamId);
        if (!team) return;

        const newDefault = !team.is_default;
        await fetch(`/api/admin/teams/${teamId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_default: newDefault })
        });
        this.loadTeams();
        this.updateDefaultTeamBtn(teamId);
      } catch (e) { alert(t('操作失败')); }
    },

    async updateFrontierTeamBtn(teamId) {
      try {
        const res = await fetch('/api/admin/teams');
        const teams = await res.json();
        const team = teams.find(t => t.id === teamId);
        const btn = document.getElementById('setFrontierTeamBtn');
        if (team && team.is_frontier) {
          btn.textContent = t('取消前沿');
          btn.style.background = 'var(--purple)';
          btn.style.color = 'white';
          btn.style.borderColor = 'var(--purple)';
        } else {
          btn.textContent = t('设为前沿');
          btn.style.background = '';
          btn.style.color = 'var(--purple)';
          btn.style.borderColor = 'var(--purple)';
        }
      } catch (e) {
        console.error(t('更新前沿按钮状态失败:'), e);
      }
    },

    async toggleFrontierTeam(teamId) {
      try {
        const res = await fetch('/api/admin/teams');
        const teams = await res.json();
        const team = teams.find(t => t.id === teamId);
        if (!team) return;

        if (team.is_frontier) {
          await fetch(`/api/admin/teams/${teamId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_frontier: false })
          });
        } else {
          await fetch(`/api/admin/teams/${teamId}/set-frontier`, { method: 'PUT' });
        }
        this.loadTeams();
        this.updateFrontierTeamBtn(teamId);
      } catch (e) { alert(t('操作失败')); }
    },

    async loadTeamMembers(teamId) {
      try {
        const [membersRes, usersRes] = await Promise.all([
          fetch(`/api/admin/teams/${teamId}/members`),
          fetch('/api/admin/users')
        ]);
        const members = await membersRes.json();
        const users = await usersRes.json();
        this.renderTeamMembers(teamId, members, users);
      } catch (error) {
        console.error(t('加载 Team 成员失败:'), error);
      }
    },

    filterTeamMembers() {
      this._debounceSearch('_teamMemberFilterTimer', () => {
        this.teamMemberPage = 0;
        const c = this._teamMembersCache;
        if (c) this.renderTeamMembers(c.teamId, c.members, c.allUsers);
      });
    },

    renderTeamMembers(teamId, members, allUsers) {
      const container = document.getElementById('teamMembersList');
      this._teamMembersCache = { teamId, members, allUsers };
      if (!members.length) {
        setHTML(container, '<div class="empty-state">' + t('暂无成员') + '</div>');
        return;
      }
      const q = this._searchQ('teamMemberSearchInput');
      const filtered = q
        ? members.filter(m => this._matchSearch(q, m.username, m.email))
        : members;
      if (!filtered.length) {
        setHTML(container, '<div class="empty-state">' + t('未找到匹配的成员') + '</div>');
        return;
      }
      const isPersonal = this.currentTeamIsPersonal;
      const pg = this._paginate(filtered, this.teamMemberPage, this.memberPageSize);
      this.teamMemberPage = pg.page;
      setHTML(container, `<table class="data-table"><thead><tr>
        <th>用户名</th><th>邮箱</th><th>加入时间</th>${isPersonal ? '' : '<th>' + t('操作') + '</th>'}
      </tr></thead><tbody>${pg.items.map(m => `<tr>
        <td>${escapeHtml(m.username)}</td>
        <td>${escapeHtml(m.email || '-')}</td>
        <td>${CRTime.formatDate(m.created_at)}</td>
        ${isPersonal ? '' : `<td><button class="blora-button" onclick="adminApp.removeTeamMember(${teamId}, ${m.id})" data-variant="danger" data-size="sm">${t('移除')}</button></td>`}
      </tr>`).join('')}</tbody></table>
      ${pg.totalPages > 1 ? this._renderPagination('teamMember', pg.page, pg.totalPages, pg.total) : ''}`);
    },

    teamMemberPageGo(page) {
      this.teamMemberPage = page;
      const c = this._teamMembersCache;
      if (c) this.renderTeamMembers(c.teamId, c.members, c.allUsers);
    },

    async removeTeamMember(teamId, userId) {
      if (!await confirm(t('确定移除此成员？'))) return;
      try {
        await fetch(`/api/admin/teams/${teamId}/members/${userId}`, { method: 'DELETE' });
        this.loadTeamMembers(teamId);
        this.loadTeams(); // 刷新成员数
      } catch (e) { alert(t('移除失败')); }
    },

    async showAddTeamMemberModal(teamId) {
      try {
        const [membersRes, usersRes] = await Promise.all([
          fetch(`/api/admin/teams/${teamId}/members`),
          fetch('/api/admin/users')
        ]);
        if (!membersRes.ok) {
          const err = await membersRes.json().catch(() => ({}));
          throw new Error(err.error || t('获取成员列表失败'));
        }
        if (!usersRes.ok) {
          const err = await usersRes.json().catch(() => ({}));
          throw new Error(err.error || t('获取用户列表失败'));
        }
        const members = await membersRes.json();
        const users = await usersRes.json();
        const memberIds = new Set(members.map(m => m.id));
        const available = users.filter(u => !memberIds.has(u.id));

        const content = available.length
          ? `<div style="display:grid;gap:10px;">
              <input type="text" id="addTeamMemberSearch" class="form-input" placeholder="${t('搜索用户名或邮箱...')}" style="width:100%;box-sizing:border-box;">
              <div id="addTeamMemberList" style="max-height:360px;overflow-y:auto;"></div>
            </div>`
          : '<div class="empty-state">' + t('所有用户都已在此 Team 中') + '</div>';

        const modal = Dialog.showModal({
          title: t('添加成员'),
          content: content,
          footer: `<button class="blora-button" id="confirmAddMembers" data-variant="primary">${t('添加')}</button>`
        });

        if (available.length) {
          const listEl = document.getElementById('addTeamMemberList');
          const selected = new Set();
          const render = (q = '') => {
            const kw = (q || '').trim().toLowerCase();
            const rows = kw
              ? available.filter(u => this._matchSearch(kw, u.username, u.email, u.team_name))
              : available;
            setHTML(listEl, rows.map(u => `
              <label style="display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--border);">
                <input type="checkbox" value="${u.id}" class="team-member-checkbox" ${selected.has(u.id) ? 'checked' : ''}>
                <span>${escapeHtml(u.username)}</span>
                <span class="text-muted">${escapeHtml(u.email || '')}</span>
                ${u.team_name ? `<span class="badge">${escapeHtml(u.team_name)}</span>` : ''}
              </label>`).join('') || '<div class="empty-state" style="padding:20px;">' + t('无匹配用户') + '</div>');
            listEl.querySelectorAll('.team-member-checkbox').forEach(cb => {
              cb.onchange = () => {
                if (cb.checked) selected.add(parseInt(cb.value));
                else selected.delete(parseInt(cb.value));
              };
            });
          };
          render();
          document.getElementById('addTeamMemberSearch').oninput = (e) => render(e.target.value);

          document.getElementById('confirmAddMembers').onclick = async () => {
            const checked = Array.from(selected);
            if (!checked.length) { alert(t('请选择用户')); return; }
            try {
              await fetch(`/api/admin/teams/${teamId}/members`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ userIds: checked })
              });
              modal.close();
              this.loadTeamMembers(teamId);
              this.loadTeams();
            } catch (e) { alert(t('添加失败')); }
          };
        }
      } catch (e) {
        console.error(t('加载用户列表失败:'), e);
        alert(t('加载用户列表失败: ') + e.message);
      }
    },

    async loadTeamModels(teamId) {
      try {
        const teamModelsRes = await fetch(`/api/admin/teams/${teamId}/models`);
        if (!teamModelsRes.ok) {
          const err = await teamModelsRes.json().catch(() => ({}));
          throw new Error(err.error || t('加载失败'));
        }
        const teamModels = await teamModelsRes.json();
        this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
        this._teamModelsStale = false;
        this.renderTeamModels(teamId, teamModels);
      } catch (error) {
        console.error(t('加载 Team 模型失败:'), error);
        const container = document.getElementById('teamModelsList');
        if (container) {
          setHTML(container, `${'<div class="empty-state"><p style="color:var(--destructive);">' + t('加载失败：')}${escapeHtml(error.message || t('未知错误'))}</p></div>`);
        }
      }
    },

    filterTeamModelsList() {
      this._debounceSearch('_teamModelListFilterTimer', () => {
        this.renderTeamModels(this._teamModelsTeamId, this._teamModelsFlat);
      });
    },

    clearTeamModelFilters() {
      const ids = [
        'teamModelListSearchInput', 'adminTeamModelsStickySearch',
        'teamModelProviderFilter', 'adminTeamModelsStickyProvider',
        'teamModelStatusFilter', 'adminTeamModelsStickyStatus'
      ];
      ids.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this.renderTeamModels(this._teamModelsTeamId, this._teamModelsFlat);
    },

    _updateTeamModelProviderFilter(models) {
      const selects = [
        document.getElementById('teamModelProviderFilter'),
        document.getElementById('adminTeamModelsStickyProvider')
      ].filter(Boolean);
      if (!selects.length) return;
      const current = selects[0].value;
      const map = {};
      (models || []).forEach(m => {
        const id = m.provider_id || m.provider || '';
        const name = (m.provider_name && String(m.provider_name).trim())
          || (m.provider && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m.provider) ? m.provider : '')
          || t('未知供应商');
        const key = id || name;
        if (key && !map[key]) map[key] = name;
      });
      const keys = Object.keys(map).sort((a, b) => (map[a] || '').localeCompare(map[b] || '', 'zh-CN'));
      const optionsHtml = '<blora-option value="">' + t('全部供应商') + '</blora-option>' + keys.map(k =>
        `<blora-option value="${escapeHtml(k)}">${escapeHtml(map[k])}</blora-option>`
      ).join('');
      selects.forEach(select => {
        setHTML(select, optionsHtml);
        if (current && map[current]) select.value = current;
      });
    },

    _teamModelProviderKey(m) {
      return String(m.provider_id || m.provider || m.provider_name || 'unknown');
    },

    _teamModelProviderLabel(m) {
      return (m.provider_name && String(m.provider_name).trim())
        || (m.provider && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m.provider) ? m.provider : '')
        || t('未知供应商');
    },

    _teamModelDisplayName(m) {
      return (m.upstream_model_id && String(m.upstream_model_id).trim())
        || (m.name && String(m.name).trim())
        || (m.alias && String(m.alias).trim())
        || t('未命名模型');
    },

    _groupTeamModelsByProvider(models) {
      const groups = new Map();
      (models || []).forEach(m => {
        const key = this._teamModelProviderKey(m);
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            label: this._teamModelProviderLabel(m),
            providerId: m.provider_id || m.provider || '',
            providerEnabled: m.provider_enabled !== false,
            models: []
          });
        }
        groups.get(key).models.push(m);
      });
      return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    },

    _renderTeamModelLibraryItem(teamId, m) {
      const displayName = this._teamModelDisplayName(m);
      const modelId = m.model_id;
      const modelMult = parseFloat(m.model_multiplier || 1.0);
      const isDisabled = !m.enabled;
      const isProviderDisabled = m.provider_enabled === false;


      const safeModelId = String(modelId).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

      return `
        <div class="model-library-item admin-team-model-item ${isDisabled ? 'is-disabled' : ''}" data-model-id="${escapeHtml(modelId)}" style="cursor:default;${isDisabled ? 'opacity:0.72;' : ''}">
          <div class="model-library-item-info">
            <div class="model-library-item-name">
              ${m.icon_url ? `<img src="${escapeHtml(m.icon_url)}" onerror="this.style.display='none'" alt="">` : ''}
              <span title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
                          <div class="model-item-badges">
                ${renderProviderNameTag(m.provider_name || m.provider)}
                ${m.series ? `<span class="model-item-badge series">${escapeHtml(m.series)}</span>` : ''}
                ${isDisabled ? '<span class="blora-badge model-item-badge" data-variant="neutral">' + t('未启用') + '</span>' : '<span class="blora-badge model-item-badge" data-variant="success">' + t('已启用') + '</span>'}
                ${isProviderDisabled ? '<span class="blora-badge model-item-badge" data-variant="danger">' + t('供应商禁用') + '</span>' : ''}
              </div>
            </div>
            ${m.alias && m.alias !== displayName ? `<div class="model-library-item-desc">${escapeHtml(m.alias)}</div>` : ''}
            ${m.description ? `<div class="model-library-item-desc">${escapeHtml(m.description)}</div>` : ''}
            <div class="model-library-item-price">
              <span class="model-price-item">
                <span class="model-price-label">倍率</span>
                <span class="model-price-value">×${modelMult.toFixed(2)}</span>
              </span>
              ${m.input_price_per_1k_tokens != null ? `
                <span class="model-price-item">
                  <span class="model-price-label">输入</span>
                  <span class="model-price-value">¥${parseFloat(m.input_price_per_1k_tokens || 0).toFixed(4)}</span>
                </span>` : ''}
              ${m.output_price_per_1k_tokens != null ? `
                <span class="model-price-item">
                  <span class="model-price-label">输出</span>
                  <span class="model-price-value">¥${parseFloat(m.output_price_per_1k_tokens || 0).toFixed(4)}</span>
                </span>` : ''}
            </div>
          </div>
          <div class="model-library-item-actions" style="margin-left:0;margin-top:10px;justify-content:flex-end;">
            <button class="blora-button ${m.enabled ? 'btn-secondary' : 'btn-primary'}"
              onclick="adminApp.toggleTeamModel(${teamId}, '${safeModelId}', ${!m.enabled})" data-variant="secondary" data-size="sm">
              ${m.enabled ? t('禁用') : t('启用')}
            </button>
          </div>
        </div>
      `;
    },

    renderTeamModels(teamId, teamModels) {
      const container = document.getElementById('teamModelsList');
      if (!container) return;

      this._teamModelsTeamId = teamId;
      this._teamModelsFlat = Array.isArray(teamModels) ? teamModels : (this._teamModelsFlat || []);
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};

      const all = this._teamModelsFlat;
      this._updateTeamModelProviderFilter(all);

      if (!all.length) {
        setHTML(container, `
          <div class="empty-state model-library-empty" style="padding:48px 20px;text-align:center;">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--muted-foreground)" stroke-width="1.5" style="margin-bottom:16px;opacity:0.5;">
              <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
              <polyline points="3.27 6.96 12 12.01 20.73 6.96"/>
              <line x1="12" y1="22.08" x2="12" y2="12"/>
            </svg>
            <p style="font-size:15px;color:var(--muted-foreground);margin:0;">暂无已启用模型</p>
            <p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;opacity:0.7;">请先在「模型管理」中启用模型</p>
          </div>`);
        const countEl = document.getElementById('teamModelListCount');
        if (countEl) countEl.textContent = '';
        const stickyCount = document.getElementById('adminTeamModelsStickyCount');
        if (stickyCount) stickyCount.textContent = '';
        return;
      }

      const q = this._searchQ('teamModelListSearchInput');
      const providerFilter = document.getElementById('teamModelProviderFilter')?.value || '';
      const statusFilter = document.getElementById('teamModelStatusFilter')?.value || '';

      let filtered = all;
      if (providerFilter) {
        filtered = filtered.filter(m => this._teamModelProviderKey(m) === providerFilter);
      }
      if (statusFilter === 'enabled') {
        filtered = filtered.filter(m => m.enabled);
      } else if (statusFilter === 'disabled') {
        filtered = filtered.filter(m => !m.enabled);
      }
      if (q) {
        filtered = filtered.filter(m => this._matchSearch(
          q,
          m.upstream_model_id,
          m.name,
          m.alias,
          m.provider_name,
          m.provider,
          m.series,
          m.description
        ));
      }

      const enabledTotal = all.filter(m => m.enabled).length;
      const enabledFiltered = filtered.filter(m => m.enabled).length;
      const countText = filtered.length === all.length
        ? `${t('共')}${all.length}${t('个 · 本 Team 已启用')}${enabledTotal}`
        : `${t('显示')}${filtered.length} / ${all.length}${t('· 已启用')}${enabledFiltered}`;
      const countEl = document.getElementById('teamModelListCount');
      if (countEl) countEl.textContent = countText;
      const stickyCount = document.getElementById('adminTeamModelsStickyCount');
      if (stickyCount) stickyCount.textContent = countText;
      this._syncAdminTeamModelsStickyControlsFromMain();

      if (!filtered.length) {
        setHTML(container, '<div class="empty-state" style="padding:40px;text-align:center;"><p style="color:var(--muted-foreground);margin:0;">' + t('未找到匹配的模型') + '</p></div>');
        return;
      }

      const groups = this._groupTeamModelsByProvider(filtered);
      const hasActiveFilter = !!(q || providerFilter || statusFilter);

      // 有筛选时默认展开匹配供应商；无筛选时保持折叠状态（首次默认折叠）
      setHTML(container, `
        <div class="model-library-team" data-team-id="${teamId}">
          <div class="model-library-team-content">
            ${groups.map((group) => {
              const collapsedKey = `${teamId}::${group.key}`;
              let collapsed = this._teamModelProviderCollapsed[collapsedKey];
              if (collapsed === undefined) {
                collapsed = !hasActiveFilter;
                this._teamModelProviderCollapsed[collapsedKey] = collapsed;
              } else if (hasActiveFilter) {
                collapsed = false;
              }
              const totalCount = group.models.length;
              const enabledCount = group.models.filter(m => m.enabled).length;
              // 全启用绿 / 全未启用红 / 半启用黄
              const countColor = totalCount === 0
                ? 'var(--muted-foreground)'
                : (enabledCount === 0
                  ? 'var(--destructive, var(--danger))'
                  : (enabledCount === totalCount ? 'var(--success)' : 'var(--warning)'));
              const countTitle = enabledCount === 0
                ? t('本供应商模型均未启用')
                : (enabledCount === totalCount ? t('本供应商模型已全部启用') : t('本供应商模型部分启用'));
              const safeCollapsedKey = String(collapsedKey).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
              const safeProviderKey = String(group.key).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
              return `
                <div class="model-library-provider ${collapsed ? 'collapsed' : ''} ${group.providerEnabled ? '' : 'provider-disabled'}"
                     data-team-provider-key="${escapeHtml(collapsedKey)}"
                     data-provider-key="${escapeHtml(group.key)}">
                  <div class="model-library-provider-header" onclick="adminApp.toggleTeamModelProvider('${safeCollapsedKey}')">
                    <div class="model-library-provider-title">
                      <svg class="collapse-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
                      ${renderProviderNameTag(group.label)}
                      ${!group.providerEnabled ? '<span style="color:var(--destructive);font-size:11px;font-weight:500;">' + t('供应商已禁用') + '</span>' : ''}
                    </div>
                    <div class="model-library-provider-actions" onclick="event.stopPropagation()">
                      <button type="button" class="blora-button" style="padding:3px 8px;font-size:11px;"
                        title="${t('一键启用该供应商下全部模型')}"
                        onclick="adminApp.batchToggleTeamModelsByProvider('${safeProviderKey}', true)" data-variant="primary" data-size="sm">全部启用</button>
                      <button type="button" class="blora-button" style="padding:3px 8px;font-size:11px;"
                        title="${t('一键禁用该供应商下全部模型')}"
                        onclick="adminApp.batchToggleTeamModelsByProvider('${safeProviderKey}', false)" data-variant="secondary" data-size="sm">全部禁用</button>
                      <span class="provider-model-count" title="${countTitle}"
                        style="color:${countColor};font-weight:600;">${totalCount} 个模型 · ${enabledCount} 启用</span>
                    </div>
                  </div>
                  <div class="model-library-list">
                    ${group.models.map(m => this._renderTeamModelLibraryItem(teamId, m)).join('')}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `);
    },

    toggleTeamModelProvider(collapsedKey) {
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
      const next = !this._teamModelProviderCollapsed[collapsedKey];
      this._teamModelProviderCollapsed[collapsedKey] = next;
      const el = document.querySelector(`.model-library-provider[data-team-provider-key="${CSS.escape(collapsedKey)}"]`);
      if (el) el.classList.toggle('collapsed', next);
    },

    expandAllTeamModelProviders() {
      const teamId = this._teamModelsTeamId;
      if (!teamId) return;
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
      document.querySelectorAll('#teamModelsList .model-library-provider').forEach(el => {
        const key = el.getAttribute('data-team-provider-key');
        if (key) this._teamModelProviderCollapsed[key] = false;
        el.classList.remove('collapsed');
      });
    },

    collapseAllTeamModelProviders() {
      const teamId = this._teamModelsTeamId;
      if (!teamId) return;
      this._teamModelProviderCollapsed = this._teamModelProviderCollapsed || {};
      document.querySelectorAll('#teamModelsList .model-library-provider').forEach(el => {
        const key = el.getAttribute('data-team-provider-key');
        if (key) this._teamModelProviderCollapsed[key] = true;
        el.classList.add('collapsed');
      });
    },

    async toggleTeamModel(teamId, modelId, enabled) {
      try {
        const res = await fetch(`/api/admin/teams/${teamId}/models/${modelId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || t('操作失败'));
        }
        // 本地更新状态，避免整表刷新丢失折叠状态
        const row = (this._teamModelsFlat || []).find(m => String(m.model_id) === String(modelId));
        if (row) row.enabled = enabled;
        this.renderTeamModels(teamId, this._teamModelsFlat);
      } catch (e) { alert(e.message || t('操作失败')); }
    },

    _getFilteredTeamModels() {
      const all = this._teamModelsFlat || [];
      const q = this._searchQ('teamModelListSearchInput');
      const providerFilter = document.getElementById('teamModelProviderFilter')?.value || '';
      const statusFilter = document.getElementById('teamModelStatusFilter')?.value || '';

      let filtered = all;
      if (providerFilter) {
        filtered = filtered.filter(m => this._teamModelProviderKey(m) === providerFilter);
      }
      if (statusFilter === 'enabled') {
        filtered = filtered.filter(m => m.enabled);
      } else if (statusFilter === 'disabled') {
        filtered = filtered.filter(m => !m.enabled);
      }
      if (q) {
        filtered = filtered.filter(m => this._matchSearch(
          q, m.upstream_model_id, m.name, m.alias, m.provider_name, m.provider, m.series, m.description
        ));
      }
      return filtered;
    },

    async _batchToggleTeamModels(body, confirmMsg) {
      const teamId = this._teamModelsTeamId;
      if (!teamId) { alert(t('请先选择 Team')); return; }
      if (confirmMsg && !await confirm(confirmMsg)) return;

      try {
        const res = await fetch(`/api/admin/teams/${teamId}/models/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('批量操作失败'));

        const updatedIds = new Set((data.modelIds || []).map(String));
        const nextEnabled = !!body.enabled;
        (this._teamModelsFlat || []).forEach(m => {
          if (updatedIds.has(String(m.model_id))) m.enabled = nextEnabled;
        });
        this.renderTeamModels(teamId, this._teamModelsFlat);

        const action = nextEnabled ? t('启用') : t('禁用');
        const cleared = data.cleared_keys ? `${t('，清理')}${data.cleared_keys}${t('个 Key 绑定')}` : '';
        alert(`${t('已')}${action} ${data.updated || 0}${t('个模型')}${cleared}`);
        return data;
      } catch (e) {
        alert(e.message || t('批量操作失败'));
      }
    },

    async batchToggleTeamModelsByProvider(providerKey, enabled) {
      if (!providerKey) return;
      const models = (this._teamModelsFlat || []).filter(m => this._teamModelProviderKey(m) === providerKey);
      if (!models.length) { alert(t('该供应商下没有可操作的模型')); return; }
      const label = this._teamModelProviderLabel(models[0]) || providerKey;
      const action = enabled ? t('启用') : t('禁用');
      // 优先用 provider 字段（服务端按 provider id / 名称匹配）
      const providerParam = models[0].provider_id || models[0].provider || providerKey;
      await this._batchToggleTeamModels(
        { enabled, provider: providerParam },
        `${t('确定对本 Team')}${action}${t('供应商「')}${label}${t('」下的')}${models.length}${t('个模型？')}`
      );
    },

    async batchToggleFilteredTeamModels(enabled) {
      const filtered = this._getFilteredTeamModels();
      if (!filtered.length) { alert(t('当前筛选结果为空')); return; }
      const action = enabled ? t('启用') : t('禁用');
      const modelIds = filtered.map(m => m.model_id);
      await this._batchToggleTeamModels(
        { enabled, modelIds },
        `${t('确定对本 Team')}${action}${t('当前筛选的')}${modelIds.length}${t('个模型？')}`
      );
    },

    async batchEnableTeamModelsByName() {
      const teamId = this._teamModelsTeamId;
      if (!teamId) { alert(t('请先选择 Team')); return; }

      const content = `
        <div style="display:grid;gap:12px;">
          <p style="margin:0;font-size:13px;color:var(--muted-foreground);line-height:1.5;">
            按关键字匹配模型的上游 ID、名称、别名或系列（不区分大小写），对本 Team 批量启用。
          </p>
          <div class="form-group" style="margin:0;">
            <label>名称关键字</label>
            <input type="text" id="teamModelBatchNameInput" class="form-input" placeholder="${t('例如：claude、gpt-4、gemini')}" autofocus>
          </div>
          <div class="form-group" style="margin:0;">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
              <input type="checkbox" id="teamModelBatchNameDisable" >
              <span>改为批量禁用（取消勾选则为启用）</span>
            </label>
          </div>
        </div>
      `;
      const modal = Dialog.showModal({
        title: t('按名称批量启用/禁用'),
        content,
        footer: `<button class="blora-button" id="confirmTeamModelBatchName" data-variant="primary">${t('执行')}</button>`
      });

      const input = document.getElementById('teamModelBatchNameInput');
      if (input) {
        input.focus();
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('confirmTeamModelBatchName')?.click();
        });
      }

      document.getElementById('confirmTeamModelBatchName').onclick = async () => {
        const namePattern = (document.getElementById('teamModelBatchNameInput')?.value || '').trim();
        if (!namePattern) { alert(t('请输入名称关键字')); return; }
        const enabled = !document.getElementById('teamModelBatchNameDisable')?.checked;
        const action = enabled ? t('启用') : t('禁用');
        // 预估匹配数（本地）
        const q = namePattern.toLowerCase();
        const preview = (this._teamModelsFlat || []).filter(m =>
          [m.upstream_model_id, m.name, m.alias, m.series].some(v => v && String(v).toLowerCase().includes(q))
        );
        if (!preview.length) { alert(t('没有匹配的模型')); return; }
        if (!await confirm(`${t('将对本 Team')}${action}${t('约')}${preview.length}${t('个匹配「')}${namePattern}${t('」的模型，是否继续？')}`)) return;
        modal.close();
        await this._batchToggleTeamModels({ enabled, namePattern });
      };
    },

    async showEditTeamModal(teamId) {
      try {
        const res = await fetch('/api/admin/teams');
        const teams = await res.json();
        if (!res.ok) throw new Error(t('加载 Team 信息失败'));
        const team = teams.find(t => Number(t.id) === Number(teamId));
        if (!team) { alert(t('Team 不存在')); return; }

        const content = `
          <div style="display:grid;gap:12px;">
            <div class="form-group">
              <label for="editTeamNameInput">Team 名称</label>
              <input type="text" id="editTeamNameInput" class="form-input" value="${escapeHtml(team.name)}" maxlength="100" required>
            </div>
            <div class="form-group">
              <label>描述</label>
              <textarea id="editTeamDescInput" class="form-input" rows="3">${escapeHtml(team.description || '')}</textarea>
            </div>
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                <input type="checkbox" id="editTeamDefaultInput" ${team.is_default ? 'checked' : ''}>
                <span>设为默认 Team（新用户自动加入）</span>
              </label>
            </div>
            <div class="form-group">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                <input type="checkbox" id="editTeamHideQuotaInput" ${team.hide_provider_quota ? 'checked' : ''}>
                <span>${t('隐藏供应商额度（本 Team 成员在模型库不显示供应商额度区块）')}</span>
              </label>
            </div>
          </div>
        `;
        const modal = Dialog.showModal({
          title: t('编辑 Team'),
          content: content,
          footer: `<button class="blora-button" id="confirmEditTeam" data-variant="primary">${t('保存')}</button>`
        });
        document.getElementById('confirmEditTeam').onclick = async () => {
          const name = document.getElementById('editTeamNameInput').value.trim();
          const description = document.getElementById('editTeamDescInput').value.trim();
          const is_default = document.getElementById('editTeamDefaultInput').checked;
          const hide_provider_quota = document.getElementById('editTeamHideQuotaInput').checked;
          if (!name) { alert(t('名称不能为空')); return; }
          const saveBtn = document.getElementById('confirmEditTeam');
          saveBtn.disabled = true;
          try {
            const response = await fetch(`/api/admin/teams/${teamId}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, description, is_default, hide_provider_quota })
            });
            if (!response.ok) {
              const error = await response.json().catch(() => ({}));
              alert(error.error || t('保存失败'));
              return;
            }
            modal.close();
            await this.loadTeams();
            await this.showTeamDetail(teamId);
          } catch (e) { alert(t('保存失败')); }
          finally { if (saveBtn.isConnected) saveBtn.disabled = false; }
        };
      } catch (e) { alert(t('加载 Team 信息失败')); }
    },

    async deleteTeam(teamId) {
      if (!await confirm(t('确定删除此 Team？成员将被移除但不会被删除。'))) return;
      try {
        await fetch(`/api/admin/teams/${teamId}`, { method: 'DELETE' });
        document.getElementById('teamDetailPanel').style.display = 'none';
        this.currentTeamId = null;
        this._syncAdminTeamModelsStickyVisibility(false);
        await this.loadTeams();
        this._initAdminTeamsStickyBar();
      } catch (e) { alert(t('删除失败')); }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
