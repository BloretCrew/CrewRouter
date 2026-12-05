// public/js/admin/provider-tags.js — 23 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadProviderTags() {
      try {
        const resp = await fetch('/api/admin/provider-tags');
        if (resp.ok) this._providerTags = await resp.json();
        else this._providerTags = [];
        this.renderProviderTagBar();
      } catch (_) {
        this._providerTags = [];
        this.renderProviderTagBar();
      }
    },

    renderProviderTagBar() {
      const bar = document.getElementById('providerTagBar');
      const chips = document.getElementById('providerTagChips');
      const stickyChips = document.getElementById('adminProvidersStickyTags');
      if (!chips && !stickyChips) return;
      if (bar) bar.style.display = 'flex';
      const activeId = this.activeProviderTagId;
      const html = this._providerTags.map(tag => {
        const selected = Number(activeId) === Number(tag.id);
        const color = tag.color || 'var(--info)';
        return `<div class="key-tag-chip provider-tag-chip ${selected ? 'active' : ''}"
             style="border-color:${color};${selected ? `background:${color};color:#fff;` : ''}"
             draggable="true"
             data-tag-id="${tag.id}"
             ondragstart="adminApp.handleProviderTagDragStart(event, ${tag.id})"
             ondragend="adminApp.handleProviderTagDragEnd(event)"
             onclick="adminApp.filterProvidersByTag(${tag.id})"
             title="${t('点击筛选 · 拖拽到供应商分配 · 铅笔编辑')}">
          <span style="color:${selected ? '#fff' : color};">●</span>
          ${escapeHtml(tag.name)}
          <span class="edit-tag-def" onclick="event.stopPropagation();adminApp.showEditProviderTagPopover(${tag.id}, this)" title="${t('编辑标签')}">✎</span>
          <span class="remove-tag-def" onclick="event.stopPropagation();adminApp.deleteProviderTag(${tag.id})" title="${t('删除标签')}">&times;</span>
        </div>`;
      }).join('') + `${'<div class="key-tag-chip key-tag-add-btn" onclick="adminApp.showCreateProviderTagPopover(this)" title="' + t('添加标签') + '">' + '+'}</div>`;
      if (chips) setHTML(chips, html);
      if (stickyChips) setHTML(stickyChips, html);
      this._updateAdminProvidersStickyMoreBtn();
    },

    _renderProviderTagChips(tags, providerId) {
      const list = Array.isArray(tags) ? tags : [];
      const safePid = String(providerId || '').replace(/'/g, "\\'");
      const chips = list.map(tag => {
        const color = tag.color || 'var(--info)';
        return `<span class="key-tag-chip-sm" data-tag-id="${tag.id}"
          style="border-color:${color};color:${color};background:${color}18;">
          ${escapeHtml(tag.name)}
          <span class="remove-tag" title="${t('移除')}"
            onclick="event.stopPropagation();adminApp.removeTagFromProvider('${safePid}',${tag.id})">&times;</span>
        </span>`;
      }).join('');
      const addBtn = providerId != null
        ? `<span class="key-tag-chip-sm key-tag-add-tag-btn provider-tag-add-btn"
             onclick="event.stopPropagation();adminApp.showProviderTagAssignDropdown('${safePid}', this)"
             title="${t('管理标签')}">+</span>`
        : '';
      if (!list.length && !addBtn) {
        return '<span class="provider-tag-empty">-</span>';
      }
      return `<div class="provider-entity-tags">${chips}${addBtn}</div>`;
    },

    _readDraggedProviderTagId(event) {
      let raw = '';
      try { raw = event?.dataTransfer?.getData('text/tag-id') || ''; } catch (_) { /* ignore */ }
      if (!raw) {
        try { raw = event?.dataTransfer?.getData('text/plain') || ''; } catch (_) { /* ignore */ }
      }
      let tagId = parseInt(raw, 10);
      if (!Number.isFinite(tagId) || tagId <= 0) {
        tagId = Number(this._providerTagDragId);
      }
      return Number.isFinite(tagId) && tagId > 0 ? tagId : null;
    },

    handleProviderTagDragStart(event, tagId) {
      const tid = Number(tagId);
      this._providerTagDragActive = true;
      this._providerTagDragId = Number.isFinite(tid) ? tid : null;
      try {
        // 同时写入 text/plain：部分浏览器 drop 时读不到自定义 MIME
        event.dataTransfer.setData('text/tag-id', String(tid));
        event.dataTransfer.setData('text/plain', String(tid));
        event.dataTransfer.effectAllowed = 'copy';
      } catch (_) { /* ignore */ }
      document.getElementById('adminProvidersList')?.classList.add('providers-compact-drag');
      // 悬浮顶栏内拖拽时，提示列表可投放
      document.getElementById('adminProvidersPage')?.classList.add('is-tag-dragging');
    },

    handleProviderTagDragEnd() {
      this._providerTagDragActive = false;
      this._providerTagDragId = null;
      document.getElementById('adminProvidersList')?.classList.remove('providers-compact-drag');
      document.getElementById('adminProvidersPage')?.classList.remove('is-tag-dragging');
      document.querySelectorAll('.provider-drag-over').forEach(el => el.classList.remove('provider-drag-over'));
    },

    handleProviderDragOver(event) {
      const types = event.dataTransfer?.types;
      const hasTagType = types && (
        (typeof types.includes === 'function' && (types.includes('text/tag-id') || types.includes('text/plain')))
        || (typeof types.contains === 'function' && (types.contains('text/tag-id') || types.contains('text/plain')))
        || Array.from(types || []).some(t => t === 'text/tag-id' || t === 'text/plain')
      );
      if (!hasTagType && !this._providerTagDragActive) return;
      event.preventDefault();
      try { event.dataTransfer.dropEffect = 'copy'; } catch (_) { /* ignore */ }
      const target = event.currentTarget;
      if (target) target.classList.add('provider-drag-over');
    },

    handleProviderDragLeave(event) {
      const target = event.currentTarget;
      if (!target) return;
      // 仅在真正离开目标时去掉高亮
      if (target.contains(event.relatedTarget)) return;
      target.classList.remove('provider-drag-over');
    },

    handleProviderDrop(event, providerId) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget?.classList.remove('provider-drag-over');
      document.getElementById('adminProvidersList')?.classList.remove('providers-compact-drag');
      document.getElementById('adminProvidersPage')?.classList.remove('is-tag-dragging');
      const tagId = this._readDraggedProviderTagId(event);
      const wasDragging = this._providerTagDragActive || this._providerTagDragId != null;
      this._providerTagDragActive = false;
      this._providerTagDragId = null;
      if (!tagId || !providerId) {
        if (wasDragging) this.showToast(t('未能识别拖拽的标签，请重试'), 'error');
        return;
      }
      this.toggleProviderTag(providerId, tagId);
    },

    async toggleProviderTag(providerId, tagId) {
      const pid = String(providerId);
      const tid = Number(tagId);
      if (!pid || !Number.isFinite(tid) || tid <= 0) return;
      try {
        const provider = (this.providersData || []).find(p => String(p.id) === pid);
        // 内存无数据时从 DOM 兜底，避免覆盖已有标签
        let existing = Array.isArray(provider?.tags) ? provider.tags.map(t => Number(t.id)).filter(n => Number.isFinite(n)) : [];
        if (!provider || !Array.isArray(provider.tags)) {
          const card = document.querySelector(`.provider-drop-target[data-provider-id="${CSS.escape(pid)}"]`);
          if (card) {
            existing = [...card.querySelectorAll('.key-tag-chip-sm[data-tag-id]')]
              .map(el => parseInt(el.getAttribute('data-tag-id'), 10))
              .filter(n => Number.isFinite(n) && n > 0);
          }
        }
        const hasTag = existing.includes(tid);
        const newTagIds = hasTag ? existing.filter(id => id !== tid) : [...existing, tid];

        const res = await fetch(`/api/admin/providers/${encodeURIComponent(pid)}/tags`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tagIds: newTagIds })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || t('操作失败'), 'error');
          return;
        }
        const data = await res.json().catch(() => ({}));
        const tags = data.tags || (this._providerTags || []).filter(t => newTagIds.includes(Number(t.id)));
        if (provider) {
          provider.tags = tags;
        } else if (Array.isArray(this.providersData)) {
          // 列表尚未命中时仍刷新 UI
          const idx = this.providersData.findIndex(p => String(p.id) === pid);
          if (idx >= 0) this.providersData[idx].tags = tags;
        }
        this.renderProviders();
        this.showToast(hasTag ? t('标签已移除') : t('标签已添加'), 'success');
      } catch (e) {
        console.error(t('[供应商标签] toggle 失败:'), e);
        this.showToast(t('操作失败'), 'error');
      }
    },

    async removeTagFromProvider(providerId, tagId) {
      await this.toggleProviderTag(providerId, tagId);
    },

    showProviderTagAssignDropdown(providerId, btnEl) {
      const existing = document.getElementById('providerTagAssignDropdown');
      if (existing) existing.remove();

      const pid = String(providerId);
      const provider = (this.providersData || []).find(p => String(p.id) === pid);
      const currentTagIds = new Set((provider?.tags || []).map(t => Number(t.id)));
      const safePid = pid.replace(/'/g, "\\'");

      const dropdown = document.createElement('div');
      dropdown.id = 'providerTagAssignDropdown';
      dropdown.className = 'provider-tag-assign-dropdown';

      const rect = btnEl.getBoundingClientRect();
      dropdown.style.top = (rect.bottom + 4) + 'px';
      dropdown.style.left = Math.max(8, rect.left) + 'px';

      if (!this._providerTags.length) {
        setHTML(dropdown, '<div class="provider-tag-assign-empty">' + t('暂无标签，请先在上方创建') + '</div>');
      } else {
        setHTML(dropdown, this._providerTags.map(tag => {
          const has = currentTagIds.has(Number(tag.id));
          const color = tag.color || 'var(--info)';
          return `<div class="provider-tag-assign-item ${has ? 'is-on' : ''}"
                       onclick="adminApp.toggleProviderTagFromDropdown('${safePid}',${tag.id})">
            <span style="color:${color};">${has ? '<span data-fluent-icon="checkmark-circle-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="circle-16-regular" data-fluent-size="16" aria-hidden="true"></span>'}</span>
            <span>${escapeHtml(tag.name)}</span>
          </div>`;
        }).join(''));
      }

      document.body.appendChild(dropdown);
      const closer = (e) => {
        if (!dropdown.contains(e.target) && e.target !== btnEl) {
          dropdown.remove();
          document.removeEventListener('click', closer);
        }
      };
      setTimeout(() => document.addEventListener('click', closer), 0);
    },

    async toggleProviderTagFromDropdown(providerId, tagId) {
      await this.toggleProviderTag(providerId, tagId);
      const dropdown = document.getElementById('providerTagAssignDropdown');
      if (dropdown) {
        const btnEl = document.querySelector(
          `.provider-entity-tags .provider-tag-add-btn[onclick*="${String(providerId).replace(/"/g, '')}"]`
        ) || document.querySelector(`.provider-drop-target[data-provider-id="${CSS.escape(String(providerId))}"] .provider-tag-add-btn`);
        dropdown.remove();
        if (btnEl) this.showProviderTagAssignDropdown(providerId, btnEl);
      }
    },

    _openProviderTagPopover(btnEl, { title, name, color, submitLabel }) {
      const popover = document.getElementById('createProviderTagPopover');
      if (!popover || !btnEl) return;
      const titleEl = document.getElementById('providerTagPopoverTitle');
      const submitBtn = document.getElementById('providerTagPopoverSubmit');
      if (titleEl) titleEl.textContent = title || t('创建标签');
      if (submitBtn) submitBtn.textContent = submitLabel || t('创建');
      const rect = btnEl.getBoundingClientRect();
      popover.style.display = 'block';
      popover.style.left = Math.max(8, rect.left) + 'px';
      popover.style.top = (rect.bottom + 4) + 'px';
      const nameInput = document.getElementById('newProviderTagName');
      if (nameInput) {
        nameInput.value = name || '';
        nameInput.focus();
      }
      const pickColor = color || 'var(--info)';
      this._providerTagColor = pickColor;
      document.querySelectorAll('#providerTagColorPicker .provider-tag-color-dot').forEach(d => {
        d.style.borderColor = d.dataset.color === pickColor ? 'var(--foreground)' : 'transparent';
      });
      setTimeout(() => {
        const handler = (e) => {
          if (!popover.contains(e.target) && e.target !== btnEl && !e.target.closest?.('.edit-tag-def')) {
            this.hideCreateProviderTagPopover();
            document.removeEventListener('click', handler);
          }
        };
        document.addEventListener('click', handler);
      }, 0);
    },

    showCreateProviderTagPopover(btnEl) {
      this._editingProviderTagId = null;
      this._openProviderTagPopover(btnEl, {
        title: t('创建标签'),
        name: '',
        color: 'var(--info)',
        submitLabel: t('创建')
      });
    },

    showEditProviderTagPopover(tagId, btnEl) {
      const tag = (this._providerTags || []).find(t => Number(t.id) === Number(tagId));
      if (!tag) return;
      this._editingProviderTagId = Number(tagId);
      this._openProviderTagPopover(btnEl, {
        title: t('编辑标签'),
        name: tag.name || '',
        color: tag.color || 'var(--info)',
        submitLabel: t('保存')
      });
    },

    hideCreateProviderTagPopover() {
      this._editingProviderTagId = null;
      const popover = document.getElementById('createProviderTagPopover');
      if (popover) popover.style.display = 'none';
    },

    selectProviderTagColor(el) {
      document.querySelectorAll('#providerTagColorPicker .provider-tag-color-dot').forEach(d => d.style.borderColor = 'transparent');
      if (el) { el.style.borderColor = 'var(--foreground)'; this._providerTagColor = el.dataset.color; }
    },

    async saveProviderTag() {
      const nameInput = document.getElementById('newProviderTagName');
      if (!nameInput || !nameInput.value.trim()) { this.showToast(t('请输入标签名称'), 'error'); return; }
      const name = nameInput.value.trim();
      const color = this._providerTagColor || 'var(--info)';
      const editingId = this._editingProviderTagId;
      try {
        const resp = editingId
          ? await fetch(`/api/admin/provider-tags/${editingId}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, color })
            })
          : await fetch('/api/admin/provider-tags', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, color })
            });
        const data = await resp.json();
        if (!resp.ok) { this.showToast(data.error || (editingId ? t('保存失败') : t('创建失败')), 'error'); return; }
        if (editingId) {
          const idx = this._providerTags.findIndex(t => Number(t.id) === Number(editingId));
          if (idx >= 0) this._providerTags[idx] = { ...this._providerTags[idx], ...data };
          // 同步列表中供应商实体上的标签展示
          for (const p of (this.providersData || [])) {
            if (!Array.isArray(p.tags)) continue;
            p.tags = p.tags.map(t => Number(t.id) === Number(editingId) ? { ...t, name: data.name || name, color: data.color || color } : t);
          }
          this.renderProviders();
        } else {
          this._providerTags.push(data);
        }
        this.renderProviderTagBar();
        this.hideCreateProviderTagPopover();
        this.showToast(editingId ? t('标签已更新') : t('标签已创建'), 'success');
      } catch (e) {
        this.showToast(t('网络错误'), 'error');
      }
    },

    async createProviderTag() {
      return this.saveProviderTag();
    },

    async deleteProviderTag(tagId) {
      const ok = await Dialog.confirm(t('删除标签'), t('确定删除此标签？供应商上已有的该标签也会被移除。'), { confirmText: t('删除'), danger: true });
      if (!ok) return;
      try {
        const res = await fetch(`/api/admin/provider-tags/${tagId}`, { method: 'DELETE' });
        if (!res.ok) { this.showToast(t('删除失败'), 'error'); return; }
        this._providerTags = this._providerTags.filter(t => t.id !== tagId);
        if (Number(this.activeProviderTagId) === Number(tagId)) this.activeProviderTagId = null;
        // 同步本地供应商数据
        for (const p of (this.providersData || [])) {
          if (Array.isArray(p.tags)) p.tags = p.tags.filter(t => Number(t.id) !== Number(tagId));
        }
        this.renderProviderTagBar();
        this.renderProviders();
        this.showToast(t('标签已删除'), 'success');
      } catch (e) { this.showToast(t('删除失败'), 'error'); }
    },

    renderProviderTagAssignment(selectedTags) {
      const container = document.getElementById('providerTagAssignment');
      if (!container) return;
      const selectedIds = new Set((selectedTags || []).map(t => t.id));
      setHTML(container, this._providerTags.map(t => {
        const selected = selectedIds.has(t.id);
        const color = t.color || 'var(--info)';
        return `<span data-tag-id="${t.id}" class="provider-modal-tag ${selected ? 'is-on' : ''}"
          style="--tag-color:${color};"
          onclick="this.dataset.selected=this.dataset.selected==='1'?'0':'1';this.classList.toggle('is-on',this.dataset.selected==='1')"
          data-selected="${selected ? '1' : '0'}">${escapeHtml(t.name)}</span>`;
      }).join('') || '<span style="font-size:12px;color:var(--muted-foreground);">' + t('暂无标签，请先在列表上方创建') + '</span>');
    },

    _getSelectedProviderTagIds() {
      const container = document.getElementById('providerTagAssignment');
      if (!container) return [];
      return [...container.querySelectorAll('[data-tag-id][data-selected="1"]')].map(el => parseInt(el.dataset.tagId, 10));
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
