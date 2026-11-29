(function (parts) {
  'use strict';
  Object.assign(parts, {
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
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
