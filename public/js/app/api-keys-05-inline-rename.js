// public/js/app/api-keys-05-inline-rename.js — extracted API key methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async toggleKeyQuotaWarning(keyId, enabled) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/quota-warning`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quota_warning_enabled: !!enabled })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('操作失败'));
        }
        this.showToast(enabled ? t('已启用额度预警') : t('已关闭额度预警'), 'success');
        await this.loadApiKeys();
      } catch (err) {
        console.error(t('切换额度预警失败:'), err);
        this.showToast(err.message || t('切换额度预警失败'), 'error');
      }
    },

    async toggleKeyCrewRouterCommands(keyId, enabled) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/crewrouter-commands`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ crewrouter_commands: !!enabled })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('操作失败'));
        }
        this.showToast(
          enabled
            ? t('已允许此 Key 使用 @CrewRouter 指令')
            : t('已禁止此 Key 使用 @CrewRouter 指令'),
          'success'
        );
        await this.loadApiKeys();
      } catch (err) {
        console.error(t('切换 CrewRouter 指令失败:'), err);
        this.showToast(err.message || t('切换失败'), 'error');
      }
    },

    async toggleKeyEnabled(keyId, enabled) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/enabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error || t('操作失败'));
        }
        await this.loadApiKeys();
      } catch (err) {
        alert(t('更新失败: ') + err.message);
        await this.loadApiKeys();
      }
    },

    async showKeySchedule(keyId) {
      this._currentScheduleKeyId = keyId;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/schedule`);
        if (!res.ok) {
          alert(t('加载定时配置失败'));
          return;
        }
        const data = await res.json();

        document.getElementById('scheduleEnabled').checked = data.schedule_enabled || false;
        document.getElementById('scheduleOnTime').value = data.schedule_on_time ? data.schedule_on_time.substring(0, 5) : '09:00';
        document.getElementById('scheduleOffTime').value = data.schedule_off_time ? data.schedule_off_time.substring(0, 5) : '18:00';
        document.getElementById('scheduleTimezone').value = data.schedule_timezone || 'Asia/Shanghai';

        const days = data.schedule_days || [0, 1, 2, 3, 4, 5, 6];
        document.querySelectorAll('.schedule-day').forEach(cb => {
          cb.checked = days.includes(parseInt(cb.getAttribute('value'), 10));
        });

        this._toggleScheduleFields();
        document.getElementById('scheduleEnabled').onchange = () => this._toggleScheduleFields();
        this.showModal('keyScheduleModal');
      } catch (error) {
        console.error(t('加载定时配置失败:'), error);
        alert(t('加载定时配置失败'));
      }
    },

    _toggleScheduleFields() {
      const enabled = document.getElementById('scheduleEnabled').checked;
      document.getElementById('scheduleFields').style.display = enabled ? '' : 'none';
    },

    async saveKeySchedule() {
      const schedule_enabled = document.getElementById('scheduleEnabled').checked;
      const schedule_on_time = document.getElementById('scheduleOnTime').value;
      const schedule_off_time = document.getElementById('scheduleOffTime').value;
      const schedule_timezone = document.getElementById('scheduleTimezone').value;
      const schedule_days = Array.from(document.querySelectorAll('.schedule-day')).filter(cb => cb.checked).map(cb => parseInt(cb.getAttribute('value'), 10));

      if (schedule_enabled && (!schedule_on_time || !schedule_off_time)) {
        alert(t('请设置开启和关闭时间'));
        return;
      }
      if (schedule_enabled && schedule_days.length === 0) {
        alert(t('请至少选择一天'));
        return;
      }

      try {
        const res = await fetch(`/api/user/api-keys/${this._currentScheduleKeyId}/schedule`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            schedule_enabled,
            schedule_on_time: schedule_on_time || null,
            schedule_off_time: schedule_off_time || null,
            schedule_days: schedule_days.length > 0 ? schedule_days : [0, 1, 2, 3, 4, 5, 6],
            schedule_timezone
          })
        });

        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
        } else {
          const data = await res.json();
          alert(t('保存失败: ') + (data.error || t('未知错误')));
        }
      } catch (error) {
        console.error(t('保存定时配置失败:'), error);
        alert(t('保存失败'));
      }
    },

    async loadApiKeyPermissionCatalog() {
      if (this._apiKeyPermissionCatalog) return this._apiKeyPermissionCatalog;
      if (!this._apiKeyPermissionCatalogPromise) {
        this._apiKeyPermissionCatalogPromise = fetch('/js/api-key-permissions.json?v=1')
          .then((res) => { if (!res.ok) throw new Error('permission catalog'); return res.json(); })
          .then((data) => { this._apiKeyPermissionCatalog = data; return data; })
          .catch((error) => { console.error('[API Key 权限] 加载失败:', error); return { groups: [] }; });
      }
      return this._apiKeyPermissionCatalogPromise;
    },

    _permissionPickerItems() {
      const items = [];
      for (const group of (this._apiKeyPermissionCatalog?.groups || [])) {
        for (const permission of (group.permissions || [])) {
          items.push({
            ...permission,
            groupId: group.id,
            groupName: group.name,
            groupDescription: group.description || '',
          });
        }
      }
      return items;
    },

    _permissionPickerFiltered(containerId) {
      const state = this._permissionPickerStates?.get(containerId);
      if (!state) return [];
      const query = String(state.query || '').trim().toLowerCase();
      return this._permissionPickerItems().filter((item) => {
        if (state.group && item.groupId !== state.group) return false;
        if (state.onlySelected && !state.selected.has(item.id)) return false;
        if (!query) return true;
        const haystack = [
          item.id,
          item.name,
          item.description,
          item.groupName,
          t(item.name),
          t(item.description || ''),
          t(item.groupName),
        ].join(' ').toLowerCase();
        return haystack.includes(query);
      });
    },

    _permissionPickerGroupSidebarHtml(containerId) {
      const state = this._permissionPickerStates?.get(containerId);
      if (!state) return '';
      const items = this._permissionPickerItems();
      const groups = this._apiKeyPermissionCatalog?.groups || [];
      const countFor = (groupId) => {
        const groupItems = groupId ? items.filter((item) => item.groupId === groupId) : items;
        const selected = groupItems.filter((item) => state.selected.has(item.id)).length;
        return { selected, total: groupItems.length };
      };
      const all = countFor('');
      const groupButton = (id, name, counts) => `
        <button type="button" class="ak-perm-group-item ${state.group === id ? 'active' : ''}" data-perm-group="${escapeHtml(id)}">
          <span class="ak-perm-group-name">${escapeHtml(name)}</span>
          <span class="ak-perm-group-count">${counts.selected}/${counts.total}</span>
        </button>`;
      return [
        groupButton('', t('全部权限'), all),
        ...groups.map((group) => groupButton(group.id, t(group.name), countFor(group.id))),
      ].join('');
    },

    _renderPermissionPickerBody(containerId) {
      const container = document.getElementById(containerId);
      const state = this._permissionPickerStates?.get(containerId);
      if (!container || !state) return;
      const items = this._permissionPickerFiltered(containerId);
      const pages = Math.max(1, Math.ceil(items.length / state.pageSize));
      state.page = Math.min(Math.max(1, state.page), pages);
      const start = (state.page - 1) * state.pageSize;
      const pageItems = items.slice(start, start + state.pageSize);

      const sidebar = container.querySelector('.ak-perm-sidebar');
      if (sidebar) sidebar.innerHTML = this._permissionPickerGroupSidebarHtml(containerId);

      const list = container.querySelector('.ak-perm-list');
      if (list) {
        list.innerHTML = pageItems.length ? pageItems.map((permission) => `
          <label class="ak-perm-item">
            <input type="checkbox" class="ak-perm-check" data-perm-id="${escapeHtml(permission.id)}"
              ${state.selected.has(permission.id) ? 'checked' : ''} ${state.disabled ? 'disabled' : ''}>
            <span class="ak-perm-item__body">
              <span class="ak-perm-item__head">
                <strong>${escapeHtml(t(permission.name))}</strong>
                <code>${escapeHtml(permission.id)}</code>
                <span class="ak-perm-item__group">${escapeHtml(t(permission.groupName))}</span>
              </span>
              ${permission.description ? `<span class="ak-perm-item__desc">${escapeHtml(t(permission.description))}</span>` : ''}
            </span>
          </label>`).join('') : `<p class="ak-dialog-note">${escapeHtml(t('无匹配权限'))}</p>`;
      }

      const count = container.querySelector('.ak-perm-count');
      if (count) count.textContent = t('已选 {count} 项', { count: state.selected.size });

      const pager = container.querySelector('.ak-perm-pager');
      if (pager) {
        pager.innerHTML = `
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm"
            data-perm-page="prev" ${state.page <= 1 ? 'disabled' : ''}>${escapeHtml(t('上一页'))}</button>
          <span class="ak-perm-page-label">${escapeHtml(t('第 {page} / {pages} 页', { page: state.page, pages }))}</span>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm"
            data-perm-page="next" ${state.page >= pages ? 'disabled' : ''}>${escapeHtml(t('下一页'))}</button>
          <select class="input ak-perm-size" aria-label="${escapeHtml(t('每页数量'))}">
            ${[6, 8, 10, 12, 20].map((size) => `<option value="${size}" ${state.pageSize === size ? 'selected' : ''}>${size}</option>`).join('')}
          </select>`;
      }
    },

    _wirePermissionPicker(containerId) {
      const container = document.getElementById(containerId);
      const state = this._permissionPickerStates?.get(containerId);
      if (!container || !state) return;

      container.oninput = (event) => {
        if (!event.target.classList.contains('ak-perm-search')) return;
        state.query = event.target.value;
        state.page = 1;
        this._renderPermissionPickerBody(containerId);
      };
      container.onchange = (event) => {
        const target = event.target;
        if (target.classList.contains('ak-perm-group')) {
          state.group = target.value;
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        if (target.classList.contains('ak-perm-only-check')) {
          state.onlySelected = target.checked;
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        if (target.classList.contains('ak-perm-size')) {
          state.pageSize = Number(target.value) || 8;
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        if (target.classList.contains('ak-perm-check')) {
          const id = target.getAttribute('data-perm-id');
          if (!id) return;
          if (target.checked) state.selected.add(id);
          else state.selected.delete(id);
          this._renderPermissionPickerBody(containerId);
        }
      };
      container.onclick = (event) => {
        const group = event.target.closest('[data-perm-group]')?.getAttribute('data-perm-group');
        if (group !== undefined) {
          state.group = group || '';
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        const action = event.target.closest('[data-perm-action]')?.getAttribute('data-perm-action');
        if (action) {
          const filtered = this._permissionPickerFiltered(containerId);
          const pageStart = (state.page - 1) * state.pageSize;
          const pageItems = filtered.slice(pageStart, pageStart + state.pageSize);
          if (action === 'select-page') pageItems.forEach((item) => state.selected.add(item.id));
          if (action === 'clear-page') pageItems.forEach((item) => state.selected.delete(item.id));
          if (action === 'select-filtered') filtered.forEach((item) => state.selected.add(item.id));
          if (action === 'clear-all') state.selected.clear();
          this._renderPermissionPickerBody(containerId);
          return;
        }
        const page = event.target.closest('[data-perm-page]')?.getAttribute('data-perm-page');
        if (page) {
          state.page += page === 'next' ? 1 : -1;
          this._renderPermissionPickerBody(containerId);
        }
      };
    },

    renderApiKeyPermissionGroups(containerId, selected = [], { disabled = false, pageSize = 8, layout = 'compact', preserve = null } = {}) {
      const container = document.getElementById(containerId);
      if (!container) return;
      const state = preserve && preserve.selected instanceof Set
        ? {
          selected: preserve.selected,
          disabled: preserve.disabled === true,
          pageSize: Number(preserve.pageSize) || pageSize,
          page: preserve.page || 1,
          query: preserve.query || '',
          group: preserve.group || '',
          onlySelected: preserve.onlySelected === true,
          layout: preserve.layout || layout,
        }
        : {
          selected: new Set(selected || []),
          disabled: disabled === true,
          pageSize: Number(pageSize) || 8,
          page: 1,
          query: '',
          group: '',
          onlySelected: false,
          layout,
        };
      this._permissionPickerStates = this._permissionPickerStates || new Map();
      this._permissionPickerStates.set(containerId, state);

      const groups = this._apiKeyPermissionCatalog?.groups || [];
      const groupSelect = state.layout === 'compact'
        ? `<select class="input ak-perm-group" aria-label="${escapeHtml(t('权限组'))}">
            <option value="">${escapeHtml(t('全部权限组'))}</option>
            ${groups.map((group) => `<option value="${escapeHtml(group.id)}" ${state.group === group.id ? 'selected' : ''}>${escapeHtml(t(group.name))}</option>`).join('')}
          </select>`
        : '';
      const toolbar = `
        <div class="ak-perm-toolbar ${state.layout === 'sidebar' ? 'ak-perm-toolbar--sidebar' : ''}">
          <input type="search" class="input ak-perm-search" value="${escapeHtml(state.query)}"
            placeholder="${escapeHtml(t('搜索权限 ID、名称或说明'))}">
          ${groupSelect}
          <label class="ak-perm-only">
            <input type="checkbox" class="ak-perm-only-check" ${state.onlySelected ? 'checked' : ''}>
            <span>${escapeHtml(t('仅显示已选'))}</span>
          </label>
          <span class="ak-perm-count"></span>
        </div>`;
      const actions = `
        <div class="ak-perm-actions">
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-perm-action="select-page">${escapeHtml(t('全选当前页'))}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-perm-action="clear-page">${escapeHtml(t('清空当前页'))}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-perm-action="select-filtered">${escapeHtml(t('全选筛选结果'))}</button>
          <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-perm-action="clear-all">${escapeHtml(t('清空全部'))}</button>
        </div>`;
      const content = `${toolbar}${actions}<div class="ak-perm-list"></div><div class="ak-perm-pager"></div>`;
      container.innerHTML = state.layout === 'sidebar'
        ? `<div class="ak-perm-layout"><div class="ak-perm-sidebar"></div><div class="ak-perm-main">${content}</div></div>`
        : content;
      this._wirePermissionPicker(containerId);
      this._renderPermissionPickerBody(containerId);
    },

    rerenderApiKeyPermissionPickers() {
      if (!this._permissionPickerStates) return;
      for (const [containerId, state] of [...this._permissionPickerStates.entries()]) {
        if (!document.getElementById(containerId)) {
          this._permissionPickerStates.delete(containerId);
          continue;
        }
        this.renderApiKeyPermissionGroups(containerId, [], { preserve: state });
      }
    },

    selectedApiKeyPermissions(containerId) {
      const state = this._permissionPickerStates?.get(containerId);
      return state ? [...state.selected] : [];
    },

    defaultApiKeyPermissions(catalog = this._apiKeyPermissionCatalog) {
      const gateway = (catalog?.groups || []).find((group) => group.id === 'gateway');
      return gateway ? (gateway.permissions || []).map((permission) => permission.id) : [];
    },

    async openCreateApiKeyModal() {
      const name = document.getElementById('apiKeyName');
      if (name) name.value = '';
      const expiry = document.getElementById('apiKeyExpiry');
      if (expiry) expiry.value = 'never';
      const oidcSwitch = document.getElementById('apiKeyGithubOidc');
      if (oidcSwitch) oidcSwitch.checked = false;
      const oidcRepos = document.getElementById('apiKeyGithubOidcRepos');
      if (oidcRepos) oidcRepos.value = '';
      this.toggleGithubOidcFields('apiKeyGithubOidc', 'apiKeyGithubOidcReposWrap');
      const catalog = await this.loadApiKeyPermissionCatalog();
      this.renderApiKeyPermissionGroups('apiKeyPermissionGroups', this.defaultApiKeyPermissions(catalog), { layout: 'compact' });
      this.showModal('createApiKeyModal');
    },

    toggleGithubOidcFields(switchId, wrapId) {
      const enabled = document.getElementById(switchId)?.checked === true;
      const wrap = document.getElementById(wrapId);
      if (wrap) wrap.style.display = enabled ? '' : 'none';
      if (enabled && wrapId === 'keyOptionGithubOidcReposWrap') this.renderGithubOidcExample();
    },

    buildGithubOidcExample() {
      const origin = String(window.location.origin || '').replace(/\/$/, '');
      const firstRepo = String(document.getElementById('keyOptionGithubOidcRepos')?.value || '')
        .split(/[,\n]+/).map(s => s.trim()).filter(Boolean)[0];
      const guard = firstRepo ? ` && github.repository == '${firstRepo}'` : '';
      return [
        'name: crewrouter-oidc',
        'on:',
        '  workflow_dispatch:',
        '  push:',
        '    branches: [main]',
        'jobs:',
        '  call-crewrouter:',
        `    if: github.event_name != 'pull_request'${guard}`,
        '    permissions:',
        '      contents: read',
        '      id-token: write',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: Exchange GitHub OIDC for CrewRouter token',
        '        env:',
        `          CR_BASE: ${origin}`,
        '        run: |',
        '          set -euo pipefail',
        '          URL="$ACTIONS_ID_TOKEN_REQUEST_URL"',
        '          if [[ "$URL" == *"?"* ]]; then URL="$URL&"; else URL="$URL?"; fi',
        '          OIDC=$(curl -fsSL -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "${URL}audience=${CR_BASE}/oauth/github-actions" | jq -r .value)',
        '          echo "::add-mask::$OIDC"',
        '          TOKEN=$(curl -fsSL -X POST "$CR_BASE/oauth/github-actions" -H "Content-Type: application/json" -d "{\\"assertion\\":\\"$OIDC\\"}" | jq -r .access_token)',
        '          echo "::add-mask::$TOKEN"',
        '          echo "CREWROUTER_TOKEN=$TOKEN" >> "$GITHUB_ENV"',
        '      - name: Call CrewRouter',
        '        env:',
        `          CR_BASE: ${origin}`,
        '        run: |',
        '          curl -fsSL "$CR_BASE/v1/chat/completions" \\',
        '            -H "Authorization: Bearer $CREWROUTER_TOKEN" \\',
        '            -H "Content-Type: application/json" \\',
        '            -d \'{"model":"claude-fable-5","messages":[{"role":"user","content":"Hello from CI"}]}\'',
      ].join('\n');
    },

    renderGithubOidcExample() {
      const el = document.getElementById('keyOptionGithubOidcExample');
      if (el) el.textContent = this.buildGithubOidcExample();
    },

    async showKeyPermissions(keyId) {
      const key = (this._lastApiKeys || []).find((item) => Number(item.id) === Number(keyId));
      if (!key || key.is_owner === false) return;
      this._currentPermissionsKeyId = keyId;
      await this.loadApiKeyPermissionCatalog();
      this.renderApiKeyPermissionGroups('keyPermissionGroups', Array.isArray(key.permissions) ? key.permissions : [], { layout: 'sidebar', pageSize: 10 });
      this.showModal('keyPermissionsModal');
    },

    async saveKeyPermissions() {
      const keyId = this._currentPermissionsKeyId;
      if (!keyId) return;
      const permissions = this.selectedApiKeyPermissions('keyPermissionGroups');
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ permissions }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('保存失败'));
        this.closeModals();
        this.showToast(t('API Key 权限已保存'), 'success');
        await this.loadApiKeys();
      } catch (error) {
        this.showToast(error.message || t('保存 API Key 权限失败'), 'error');
      }
    },

    async createApiKey() {
      const name = document.getElementById('apiKeyName').value;
      const expiresIn = document.getElementById('apiKeyExpiry').value;
      const permissions = this.selectedApiKeyPermissions('apiKeyPermissionGroups');
      const githubOidcEnabled = document.getElementById('apiKeyGithubOidc')?.checked === true;
      const githubOidcRepositories = document.getElementById('apiKeyGithubOidcRepos')?.value || '';
      try {
        const res = await fetch('/api/user/api-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, expiresIn: expiresIn && expiresIn !== 'never' ? parseInt(expiresIn) : null, permissions, githubOidcEnabled, githubOidcRepositories })
        });
        const data = await res.json();
        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
          if (data.key) this.showCreatedApiKey(data.key, data);
          if (data.github_oidc_enabled) this.showToast(t('已开启 GitHub Actions 免密调用，可在 Key「选项」中复制 workflow 示例'), 'info');
        } else {
          alert(t('创建失败: ') + (data.error || t('未知错误')));
        }
      } catch (error) {
        alert(t('创建失败'));
      }
    },

    showCreatedApiKey(key, meta = {}) {
      const valueEl = document.getElementById('apiKeyCreatedValue');
      if (valueEl) valueEl.textContent = key;
      this._createdApiKey = {
        key: String(key || ''),
        id: meta?.id ?? null,
        model: meta?.custom_model_name || '',
        baseUrl: String(window.location.origin || '').replace(/\/+$/, ''),
      };
      this._createdKeyOpenSeq = (this._createdKeyOpenSeq || 0) + 1;
      this._createdKeyFormat = 'openai_chat';
      this._createdKeyExampleLang = 'curl';
      this._ensureCreatedKeyDialogBound();
      this.setCreatedKeyFormat('openai_chat');
      this.setCreatedExampleLang('curl');
      this.showModal('apiKeyCreatedModal');
      this._scheduleCreatedKeyIndicatorSync(this._createdKeyOpenSeq);
    },

    _scheduleCreatedKeyIndicatorSync(seq) {
      requestAnimationFrame(() => this._syncCreatedKeySegmentedIndicator(seq));
      for (const delay of [360, 680]) {
        setTimeout(() => {
          if (seq === this._createdKeyOpenSeq) this._syncCreatedKeySegmentedIndicator(seq);
        }, delay);
      }
    },

    _ensureCreatedKeyDialogBound() {
      const modal = document.getElementById('apiKeyCreatedModal');
      if (!modal || modal._createdKeyBound) return;
      modal._createdKeyBound = true;
      modal.addEventListener('blora-close', () => {
        if (modal.hasAttribute('open')) return;
        this._createdKeyOpenSeq = (this._createdKeyOpenSeq || 0) + 1;
        this._createdApiKey = null;
      });
      const seg = document.getElementById('apiKeyCreatedFormat');
      if (seg && !seg._createdFormatBound) {
        seg._createdFormatBound = true;
        seg.addEventListener('blora-change', (e) => {
          if (this._createdFormatProgrammatic) return;
          const value = e.detail?.value || seg.value;
          if (value) this.setCreatedKeyFormat(value);
        });
      }
      window.addEventListener('resize', () => {
        if (modal.hasAttribute('open')) this._syncCreatedKeySegmentedIndicator(this._createdKeyOpenSeq);
      });
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
          if (modal.hasAttribute('open')) this._syncCreatedKeySegmentedIndicator(this._createdKeyOpenSeq);
        });
        modal.querySelectorAll('#apiKeyCreatedFormat .blora-segmented__item').forEach(item => ro.observe(item));
        modal._createdFormatRO = ro;
      }
      document.fonts?.ready?.then(() => {
        if (modal.hasAttribute('open')) this._syncCreatedKeySegmentedIndicator(this._createdKeyOpenSeq);
      });
    },

    setCreatedKeyFormat(format) {
      const next = ['openai_chat', 'openai_responses', 'anthropic_messages', 'gemini'].includes(format) ? format : 'openai_chat';
      this._createdKeyFormat = next;
      const seg = document.getElementById('apiKeyCreatedFormat');
      const item = seg?.querySelector(`.blora-segmented__item[data-value="${next}"]`);
      if (item && !item.hasAttribute('data-active')) {
        this._createdFormatProgrammatic = true;
        try { item.click(); } finally { this._createdFormatProgrammatic = false; }
      }
      this._renderCreatedKeyExamples();
      requestAnimationFrame(() => this._syncCreatedKeySegmentedIndicator(this._createdKeyOpenSeq));
    },

    setCreatedExampleLang(lang) {
      const next = ['curl', 'python', 'node'].includes(lang) ? lang : 'curl';
      this._createdKeyExampleLang = next;
      document.querySelectorAll('#apiKeyCreatedModal .ak-created-lang').forEach(btn => {
        const active = btn.dataset.createdLang === next;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      this._renderCreatedKeyExamples();
    },

    _renderCreatedKeyExamples() {
      const info = this._createdApiKey;
      if (!info?.key) return;
      const format = ['openai_chat', 'openai_responses', 'anthropic_messages', 'gemini'].includes(this._createdKeyFormat)
        ? this._createdKeyFormat : 'openai_chat';
      const lang = ['curl', 'python', 'node'].includes(this._createdKeyExampleLang) ? this._createdKeyExampleLang : 'curl';
      const baseUrl = info.baseUrl || window.location.origin;
      const presets = window.CrewRouterClientConfig?.connectExamples?.({
        baseUrl,
        apiKey: info.key,
        model: info.model || undefined,
      });
      const fallbackLabel = {
        openai_chat: 'OpenAI Chat Completions',
        openai_responses: 'OpenAI Responses',
        anthropic_messages: 'Anthropic Messages',
        gemini: 'Gemini generateContent',
      }[format];
      const preset = presets?.[format] || {};
      const endpointEl = document.getElementById('apiKeyCreatedEndpoint');
      const codeEl = document.getElementById('apiKeyCreatedExampleCode');
      const protocolEl = document.getElementById('apiKeyCreatedProtocolName');
      if (endpointEl) {
        endpointEl.textContent = preset.endpoint || baseUrl;
        endpointEl.title = preset.endpoint || baseUrl;
      }
      if (codeEl) codeEl.textContent = preset[lang] || preset.curl || '';
      if (protocolEl) protocolEl.textContent = preset.label || fallbackLabel;
    },

    _syncCreatedKeySegmentedIndicator(seq, attempt = 0) {
      const modal = document.getElementById('apiKeyCreatedModal');
      if (!modal?.hasAttribute('open') || (seq != null && seq !== this._createdKeyOpenSeq)) return;
      const track = modal.querySelector('#apiKeyCreatedFormat > .blora-segmented');
      const active = track?.querySelector('.blora-segmented__item[data-active]');
      if (!track || !active || !track.offsetWidth) return;
      if (Math.abs(active.getBoundingClientRect().width - active.offsetWidth) > 1 && attempt < 90) {
        requestAnimationFrame(() => this._syncCreatedKeySegmentedIndicator(seq, attempt + 1));
        return;
      }
      const indicator = track.querySelector(':scope > .blora-segmented__indicator');
      if (indicator) {
        const trackRect = track.getBoundingClientRect();
        const activeRect = active.getBoundingClientRect();
        indicator.style.left = `${activeRect.left - trackRect.left}px`;
        indicator.style.width = `${activeRect.width}px`;
      }
      if (window.CrewRouterLiquid?.updateIndicators) window.CrewRouterLiquid.updateIndicators(track);
      else window.CrewRouterLiquid?.requestScan?.(modal);
    },

    openCreatedKeyClientConfig() {
      const keyId = this._createdApiKey?.id;
      const modal = document.getElementById('apiKeyCreatedModal');
      if (modal?.hasAttribute('open')) {
        if (typeof modal.close === 'function') modal.close('api');
        else modal.removeAttribute('open');
      }
      if (keyId != null && keyId !== '') {
        this.generateClaudeConfig(keyId);
      } else {
        this.showToast(t('请在密钥列表中点击「生成配置」选择客户端'), 'info');
      }
    },

    async showKeyMembers(keyId) {
      this._currentMembersKeyId = keyId;
      const identity = document.getElementById('keyMemberIdentity');
      if (identity) identity.value = '';
      this.showModal('keyMembersModal');
      await this.loadKeyMembers();
    },

    async loadKeyMembers() {
      const list = document.getElementById('keyMembersList');
      if (!list || !this._currentMembersKeyId) return;
      setHTML(list, pageLoadingHtml(t('加载成员...')));
      try {
        const res = await fetch(`/api/user/api-keys/${this._currentMembersKeyId}/members`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        const members = Array.isArray(data.members) ? data.members : [];
        setHTML(list, members.length ? members.map(member => `
          <div class="ak-member-row">
            <div class="ak-member-id"><span class="ak-member-name">${escapeHtml(member.username || '—')}</span><span class="ak-member-email">${escapeHtml(member.email || '—')}</span></div>
            <button type="button" class="blora-button" onclick="app.removeKeyMember(${member.id})" data-variant="secondary" data-size="sm">${t('移除')}</button>
          </div>`).join('') : `<div class="blora-empty" role="status"><div class="blora-empty__icon"><span data-fluent-icon="mail-inbox-32-regular" data-fluent-size="32"></span></div><div class="blora-empty__title">${t('暂无共同成员')}</div></div>`);
        window.FluentIcons?.mount(list);
      } catch (error) {
        setHTML(list, `<div class="ak-dialog-error" role="alert">${escapeHtml(error.message)}</div>`);
      }
    },

    async addKeyMember() {
      const input = document.getElementById('keyMemberIdentity');
      const identity = input?.value?.trim();
      if (!identity || !this._currentMembersKeyId) return this.showToast(t('请输入完整用户名或邮箱'), 'error');
      try {
        const res = await fetch(`/api/user/api-keys/${this._currentMembersKeyId}/members`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identity })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('添加失败'));
        input.value = '';
        this.showToast(t('共同成员已添加'), 'success');
        await Promise.all([this.loadKeyMembers(), this.loadApiKeys()]);
      } catch (error) { this.showToast(error.message, 'error'); }
    },

    async removeKeyMember(userId) {
      if (!await Dialog.confirm(t('移除成员'), t('确定移除此共同成员？'), { danger: true, size: 'sm', confirmText: t('移除') })) return;
      try {
        const res = await fetch(`/api/user/api-keys/${this._currentMembersKeyId}/members/${userId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('移除失败'));
        this.showToast(t('共同成员已移除'), 'success');
        await Promise.all([this.loadKeyMembers(), this.loadApiKeys()]);
      } catch (error) { this.showToast(error.message, 'error'); }
    },

    async leaveCoKey(keyId) {
      const confirmed = await Dialog.confirm(t('退出 Co-Key'), t('退出后将立即失去此 Co-Key 的查看、复制和配置权限。若要重新加入，必须由发起者再次邀请。确定退出吗？'), { danger: true, size: 'sm', confirmText: t('退出') });
      if (!confirmed) return;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/members/me`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        // owner 并发移除时，成员实际上已无权访问；刷新列表给出一致结果。
        if (res.status === 404) {
          this.showToast(t('您已退出或已被移除 Co-Key'), 'success');
          this.closeApiKeyMoreMenus();
          await this.loadApiKeys();
          return;
        }
        if (!res.ok) throw new Error(data.error || t('退出失败'));
        this.showToast(t('已退出 Co-Key'), 'success');
        this.closeApiKeyMoreMenus();
        this.hideModal('keyMembersModal');
        await this.loadApiKeys();
      } catch (error) {
        this.showToast(error.message || t('退出失败'), 'error');
      }
    },

    async deleteApiKey(id) {
      if (!await Dialog.confirm(t('删除 API Key'), t('确定要删除此 API 密钥吗？此操作不可撤销。'), { danger: true, size: 'sm', confirmText: t('删除') })) return;
      try {
        const res = await fetch(`/api/user/api-keys/${id}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('删除失败'));
        this.showToast(t('密钥已删除'), 'success');
        this.closeApiKeyMoreMenus?.();
        await this.loadApiKeys();
      } catch (error) {
        this.showToast(error.message || t('删除失败'), 'error');
      }
    },

    startApiKeyInlineRename(keyId, nameEl) {
      if (!nameEl || nameEl.dataset.editing === '1') return;
      // 若已有其它编辑中的名称，先取消
      if (this._inlineRename && this._inlineRename.input) {
        this._cancelApiKeyInlineRename(false);
      }

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const current = (key?.name || nameEl.textContent || 'API Key').trim() || 'API Key';

      nameEl.dataset.editing = '1';
      nameEl.classList.add('is-editing');
      nameEl.removeAttribute('title');
      nameEl.setAttribute('aria-hidden', 'true');

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'api-key-name-input';
      input.maxLength = 100;
      input.value = current;
      input.setAttribute('aria-label', t('重命名 API Key'));
      input.placeholder = t('输入名称');
      // 用当前显示宽度作起点，避免布局跳动过大
      const w = Math.max(nameEl.offsetWidth || 0, 96);
      input.style.width = Math.min(Math.max(w + 16, 96), 240) + 'px';

      nameEl.replaceWith(input);
      this._inlineRename = {
        keyId: Number(keyId),
        input,
        original: current,
        finished: false
      };

      const finish = (save) => this._finishApiKeyInlineRename(save);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      });
      // mousedown 选中文字时 blur 会误触发：延迟一帧再绑 blur
      setTimeout(() => {
        if (this._inlineRename?.input !== input) return;
        input.addEventListener('blur', () => finish(true));
      }, 0);

      input.focus();
      input.select();
    },

    _cancelApiKeyInlineRename(restoreUi = true) {
      const state = this._inlineRename;
      if (!state) return;
      state.finished = true;
      this._inlineRename = null;
      if (restoreUi) {
        // 重新渲染列表恢复文案
        this.loadApiKeys().catch(() => {});
      }
    },

    async _finishApiKeyInlineRename(save) {
      const state = this._inlineRename;
      if (!state || state.finished) return;
      state.finished = true;
      this._inlineRename = null;

      const { keyId, input, original } = state;
      const name = (input?.value || '').trim();

      if (!save) {
        await this.loadApiKeys();
        return;
      }
      if (!name) {
        this.showToast(t('名称不能为空'), 'error');
        await this.loadApiKeys();
        return;
      }
      if (name === original) {
        await this.loadApiKeys();
        return;
      }

      if (input) input.disabled = true;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          this.showToast(data.error || t('重命名失败'), 'error');
          await this.loadApiKeys();
          return;
        }
        // 同步本地缓存，避免闪一下旧名
        const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
        if (key) key.name = name;
        this.showToast(t('重命名成功'), 'success');
        await this.loadApiKeys();
      } catch (e) {
        this.showToast(t('重命名失败'), 'error');
        await this.loadApiKeys();
      }
    },

    renameApiKey(id) {
      const el = document.querySelector(`.api-key-card[data-key-id="${id}"] .api-key-name-editable`);
      if (el) this.startApiKeyInlineRename(id, el);
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
