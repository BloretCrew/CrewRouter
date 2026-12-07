(function (parts) {
  'use strict';
  Object.assign(parts, {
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
        <th>${t('用户名')}</th><th>${t('邮箱')}</th><th>${t('加入时间')}</th>${isPersonal ? '' : '<th>' + t('操作') + '</th>'}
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
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
