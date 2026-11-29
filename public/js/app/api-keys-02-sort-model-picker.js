// public/js/app/api-keys-02-sort-model-picker.js — extracted API key methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async createKeyTag() {
      return this.saveKeyTag();
    },

    async deleteKeyTag(tagId) {
      if (!await Dialog.confirm(t('删除标签'), t('确定删除此标签？将从所有 API Key 上移除。'), { danger: true, size: 'sm', confirmText: t('删除') })) return;
      try {
        const res = await fetch('/api/user/key-tags/' + tagId, { method: 'DELETE' });
        if (!res.ok) { this.showToast(t('删除失败'), 'error'); return; }
        this._keyTags = this._keyTags.filter(t => t.id !== tagId);
        this.renderKeyTagBar();
        await this.loadApiKeys();
        this.showToast(t('标签已删除'), 'success');
      } catch (e) {
        this.showToast(t('删除标签失败'), 'error');
      }
    },

    renderApiKeyTags(key) {
      const tags = key.tags || [];
      const isOwner = key.is_owner !== false;
      return `<div class="api-key-inline-tags" data-key-id="${key.id}">
        <div class="api-key-inline-tags-track">
          ${tags.map(tag => `
            <span class="key-tag-chip-sm" data-tag-id="${tag.id}" style="border-color:${safeColor(tag.color)};color:${safeColor(tag.color)};background:${safeColor(tag.color)}10;">
              ${escapeHtml(tag.name)}
              ${isOwner ? `<span class="remove-tag" onclick="event.stopPropagation();app.removeTagFromKey(${key.id},${tag.id})" title="${t('移除')}">&times;</span>` : ''}
            </span>`).join('')}
        </div>
        <button type="button" class="api-key-tags-more" style="display:none;"
          data-key-id="${key.id}"
          title="${t('查看更多标签')}"
          onmouseenter="app.onApiKeyTagsMoreEnter(event, ${key.id})"
          onmouseleave="app.onApiKeyTagsMoreLeave(event)"
          onclick="event.stopPropagation();app.toggleApiKeyTagsOverflow(${key.id}, this)">…</button>
        ${isOwner ? `<span class="key-tag-chip-sm key-tag-add-tag-btn" onclick="event.stopPropagation();app.showTagAssignDropdown(${key.id}, this)" title="${t('管理标签')}">+</span>` : ''}
      </div>`;
    },

    _getKeyTagIds(keyId) {
      const fromData = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      if (fromData && Array.isArray(fromData.tags)) {
        return fromData.tags.map(t => Number(t.id)).filter(n => Number.isFinite(n));
      }
      const card = document.querySelector(`.api-key-card[data-key-id="${keyId}"]`);
      if (!card) return [];
      return [...card.querySelectorAll('.key-tag-chip-sm[data-tag-id]')]
        .map(el => parseInt(el.getAttribute('data-tag-id'), 10))
        .filter(n => Number.isFinite(n));
    },

    _bindApiKeyTagsResizeObserver() {
      const list = document.getElementById('apiKeysList');
      if (!list) return;
      if (this._apiKeyTagsResizeObserver) {
        this._apiKeyTagsResizeObserver.disconnect();
      }
      if (typeof ResizeObserver === 'undefined') {
        if (!this._apiKeyTagsResizeBound) {
          this._apiKeyTagsResizeBound = true;
          window.addEventListener('resize', () => this._fitAllApiKeyTags());
        }
        return;
      }
      let timer = null;
      this._apiKeyTagsResizeObserver = new ResizeObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => this._fitAllApiKeyTags(), 50);
      });
      this._apiKeyTagsResizeObserver.observe(list);
    },

    _fitAllApiKeyTags() {
      document.querySelectorAll('.api-key-inline-tags').forEach(wrap => this._fitApiKeyTags(wrap));
    },

    _fitApiKeyTags(wrap) {
      if (!wrap) return;
      const track = wrap.querySelector('.api-key-inline-tags-track');
      const moreBtn = wrap.querySelector('.api-key-tags-more');
      const addBtn = wrap.querySelector('.key-tag-add-tag-btn');
      if (!track || !moreBtn || !addBtn) return;

      const chips = [...track.querySelectorAll('.key-tag-chip-sm[data-tag-id]')];
      chips.forEach(c => { c.hidden = false; c.style.display = ''; });
      moreBtn.style.display = 'none';
      moreBtn.textContent = '…';
      delete moreBtn.dataset.hiddenCount;

      if (!chips.length) return;

      // 先全部显示测量
      const wrapStyle = getComputedStyle(wrap);
      const gap = parseFloat(wrapStyle.columnGap || wrapStyle.gap) || 4;
      const addW = addBtn.offsetWidth;
      const wrapW = wrap.clientWidth;
      if (wrapW <= 0) return;

      // 测量 more 按钮宽度（临时显示）
      moreBtn.style.display = 'inline-flex';
      moreBtn.textContent = `+${chips.length}`;
      const moreW = moreBtn.offsetWidth || 28;
      moreBtn.style.display = 'none';
      moreBtn.textContent = '…';

      // 不需要 more 时的可用宽度
      let avail = wrapW - addW - gap;
      let used = 0;
      let overflowFrom = chips.length;
      for (let i = 0; i < chips.length; i++) {
        const w = chips[i].offsetWidth + (i > 0 ? gap : 0);
        if (used + w <= avail + 0.5) {
          used += w;
        } else {
          overflowFrom = i;
          break;
        }
      }

      if (overflowFrom >= chips.length) {
        // 全部放得下
        chips.forEach(c => { c.hidden = false; });
        moreBtn.style.display = 'none';
        return;
      }

      // 需要 more：预留 more 按钮空间重新计算
      avail = wrapW - addW - moreW - gap * 2;
      used = 0;
      overflowFrom = chips.length;
      for (let i = 0; i < chips.length; i++) {
        const w = chips[i].offsetWidth + (i > 0 ? gap : 0);
        if (used + w <= avail + 0.5) {
          used += w;
        } else {
          overflowFrom = i;
          break;
        }
      }
      // 至少一个 more 可见时，确保至少显示 0 个 tag 也能露出 more
      if (overflowFrom === 0 && chips.length > 0) {
        // 若连 1 个都放不下，仍隐藏全部，只显示 more
        overflowFrom = 0;
      }

      chips.forEach((c, i) => {
        c.hidden = i >= overflowFrom;
        c.style.display = i >= overflowFrom ? 'none' : '';
      });
      const hiddenCount = chips.length - overflowFrom;
      moreBtn.style.display = 'inline-flex';
      moreBtn.textContent = hiddenCount > 0 ? `+${hiddenCount}` : '…';
      moreBtn.dataset.hiddenCount = String(hiddenCount);
      moreBtn.title = `${t('还有')}${hiddenCount}${t('个标签，点击或悬停查看')}`;
    },

    _closeApiKeyTagsOverflow() {
      const el = document.getElementById('apiKeyTagsOverflowPopover');
      if (el) el.remove();
      if (this._apiKeyTagsOverflowCloser) {
        document.removeEventListener('click', this._apiKeyTagsOverflowCloser, true);
        this._apiKeyTagsOverflowCloser = null;
      }
      if (this._apiKeyTagsOverflowLeaveTimer) {
        clearTimeout(this._apiKeyTagsOverflowLeaveTimer);
        this._apiKeyTagsOverflowLeaveTimer = null;
      }
    },

    onApiKeyTagsMoreEnter(event, keyId) {
      if (this._apiKeyTagsOverflowLeaveTimer) {
        clearTimeout(this._apiKeyTagsOverflowLeaveTimer);
        this._apiKeyTagsOverflowLeaveTimer = null;
      }
      this.showApiKeyTagsOverflow(keyId, event.currentTarget, { fromHover: true });
    },

    onApiKeyTagsMoreLeave(event) {
      // 若移入浮层则不关
      const related = event.relatedTarget;
      const pop = document.getElementById('apiKeyTagsOverflowPopover');
      if (pop && related && pop.contains(related)) return;
      this._apiKeyTagsOverflowLeaveTimer = setTimeout(() => {
        const p = document.getElementById('apiKeyTagsOverflowPopover');
        if (p && p.matches(':hover')) return;
        // 仅关闭 hover 打开的（带 data-hover）
        if (p && p.dataset.mode === 'hover') this._closeApiKeyTagsOverflow();
      }, 180);
    },

    toggleApiKeyTagsOverflow(keyId, btnEl) {
      const existing = document.getElementById('apiKeyTagsOverflowPopover');
      if (existing && Number(existing.dataset.keyId) === Number(keyId)) {
        this._closeApiKeyTagsOverflow();
        return;
      }
      this.showApiKeyTagsOverflow(keyId, btnEl, { fromHover: false });
    },

    showApiKeyTagsOverflow(keyId, anchorEl, options = {}) {
      const fromHover = !!options.fromHover;
      const existing = document.getElementById('apiKeyTagsOverflowPopover');
      if (existing && Number(existing.dataset.keyId) === Number(keyId)) {
        // 点击升级为 sticky
        if (!fromHover) existing.dataset.mode = 'click';
        return;
      }
      this._closeApiKeyTagsOverflow();

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const tags = key?.tags || [];
      const isOwner = key?.is_owner !== false;
      const pop = document.createElement('div');
      pop.id = 'apiKeyTagsOverflowPopover';
      pop.dataset.keyId = String(keyId);
      pop.dataset.mode = fromHover ? 'hover' : 'click';
      pop.className = 'api-key-tags-overflow-popover';

      const listHtml = tags.length
        ? tags.map(tag => `
            <div class="api-key-tags-overflow-item" data-tag-id="${tag.id}">
              <span class="key-tag-chip-sm" style="border-color:${escapeHtml(tag.color)};color:${escapeHtml(tag.color)};background:${escapeHtml(tag.color)}10;">
                ${escapeHtml(tag.name)}
              </span>
              ${isOwner ? `<button type="button" class="api-key-tags-overflow-remove" title="${t('移除标签')}"
                onclick="event.stopPropagation();app.removeTagFromKey(${keyId},${tag.id})">${t('移除')}</button>` : ''}
            </div>`).join('')
        : '<div class="api-key-tags-overflow-empty">' + t('暂无标签') + '</div>';

      setHTML(pop, `
        <div class="api-key-tags-overflow-title">已绑定标签（${tags.length}）</div>
        <div class="api-key-tags-overflow-list">${listHtml}</div>
        ${isOwner ? '<button type="button" class="blora-button api-key-tags-overflow-manage" data-variant="secondary" data-size="sm">' + t('管理全部标签') + '</button>' : ''}
      `);

      pop.querySelector('.api-key-tags-overflow-manage')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this._closeApiKeyTagsOverflow();
        const b = document.querySelector(`.api-key-card[data-key-id="${keyId}"] .key-tag-add-tag-btn`);
        if (b) this.showTagAssignDropdown(keyId, b);
      });

      pop.addEventListener('mouseenter', () => {
        if (this._apiKeyTagsOverflowLeaveTimer) {
          clearTimeout(this._apiKeyTagsOverflowLeaveTimer);
          this._apiKeyTagsOverflowLeaveTimer = null;
        }
      });
      pop.addEventListener('mouseleave', () => {
        if (pop.dataset.mode === 'hover') {
          this._apiKeyTagsOverflowLeaveTimer = setTimeout(() => this._closeApiKeyTagsOverflow(), 120);
        }
      });

      document.body.appendChild(pop);
      const rect = anchorEl.getBoundingClientRect();
      const popW = pop.offsetWidth || 220;
      const left = Math.min(Math.max(8, rect.left), window.innerWidth - popW - 8);
      let top = rect.bottom + 6;
      if (top + pop.offsetHeight > window.innerHeight - 8) {
        top = Math.max(8, rect.top - pop.offsetHeight - 6);
      }
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;

      this._apiKeyTagsOverflowCloser = (e) => {
        if (pop.contains(e.target) || anchorEl.contains?.(e.target) || e.target === anchorEl) return;
        this._closeApiKeyTagsOverflow();
      };
      setTimeout(() => document.addEventListener('click', this._apiKeyTagsOverflowCloser, true), 0);
    },

    showTagAssignDropdown(keyId, btnEl) {
      // 先关闭已有浮层
      const existing = document.getElementById('tagAssignDropdown');
      if (existing) existing.remove();
      this._closeApiKeyTagsOverflow();

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const currentTagIds = new Set((key?.tags || []).map(t => Number(t.id)));

      const dropdown = document.createElement('div');
      dropdown.id = 'tagAssignDropdown';
      dropdown.className = 'api-key-tag-assign-dropdown';

      const rect = btnEl.getBoundingClientRect();
      dropdown.style.top = (rect.bottom + 4) + 'px';
      dropdown.style.left = Math.max(8, rect.left) + 'px';

      if (this._keyTags.length === 0) {
        setHTML(dropdown, '<div class="api-key-tag-assign-empty">' + t('暂无标签，请先在上方创建') + '</div>');
      } else {
        setHTML(dropdown, this._keyTags.map(tag => {
          const has = currentTagIds.has(Number(tag.id));
          return `<div class="api-key-tag-assign-item${has ? ' is-on' : ''}"
                       onclick="app.toggleTagInDropdown(${keyId},${tag.id})">
            <span style="color:${escapeHtml(tag.color)};">${has ? '✓' : '○'}</span>
            <span>${escapeHtml(tag.name)}</span>
          </div>`;
        }).join(''));
      }

      document.body.appendChild(dropdown);

      // 点击外部关闭
      const closer = (e) => {
        if (!dropdown.contains(e.target) && e.target !== btnEl) {
          dropdown.remove();
          document.removeEventListener('click', closer);
        }
      };
      setTimeout(() => document.addEventListener('click', closer), 0);
    },

    async toggleTagInDropdown(keyId, tagId) {
      await this.toggleKeyTag(keyId, tagId);
      // loadApiKeys 已刷新；若浮层还在则重开
      const dropdown = document.getElementById('tagAssignDropdown');
      if (dropdown) {
        const btnEl = document.querySelector(`.api-key-card[data-key-id="${keyId}"] .key-tag-add-tag-btn`);
        if (btnEl) {
          dropdown.remove();
          this.showTagAssignDropdown(keyId, btnEl);
        }
      }
    },

    handleApiKeyDragOver(event) {
      if (!event.dataTransfer?.types?.includes('text/tag-id') && !this._keyTagDragActive) return;
      event.preventDefault();
      try { event.dataTransfer.dropEffect = 'copy'; } catch (_) { /* ignore */ }
      event.currentTarget.closest('.api-key-card')?.classList.add('api-key-drag-over');
    },

    handleApiKeyDragLeave(event) {
      const card = event.currentTarget.closest('.api-key-card');
      if (!card) return;
      if (card.contains(event.relatedTarget)) return;
      card.classList.remove('api-key-drag-over');
    },

    handleApiKeyDrop(event, keyId) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.closest('.api-key-card')?.classList.remove('api-key-drag-over');
      const tagId = parseInt(event.dataTransfer.getData('text/tag-id'));
      if (!tagId) return;
      this.toggleKeyTag(keyId, tagId);
    },

    // ===== API Key 卡片拖拽排序 =====

    handleApiKeySortStart(event, handleEl) {
      const card = handleEl.closest('.api-key-card');
      if (!card) return;
      // 与标签拖拽（text/tag-id）区分
      try {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/key-sort', card.dataset.keyId);
      } catch (_) { /* ignore */ }
      this._keySortDragId = Number(card.dataset.keyId);
      card.classList.add('api-key-sort-dragging');
    },

    handleApiKeySortEnd() {
      this._keySortDragId = null;
      document.querySelectorAll('.api-key-card.api-key-sort-dragging, .api-key-card.api-key-sort-over-top, .api-key-card.api-key-sort-over-bottom')
        .forEach(el => el.classList.remove('api-key-sort-dragging', 'api-key-sort-over-top', 'api-key-sort-over-bottom'));
    },

    _isApiKeySortDrag(event) {
      return this._keySortDragId != null || (event.dataTransfer?.types || []).includes('text/key-sort');
    },

    handleApiKeySortOver(event) {
      if (!this._isApiKeySortDrag(event)) return;
      const card = event.currentTarget.closest('.api-key-card');
      if (!card || Number(card.dataset.keyId) === this._keySortDragId) return;
      event.preventDefault();
      try { event.dataTransfer.dropEffect = 'move'; } catch (_) { /* ignore */ }
      const rect = card.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      this._keySortDropBefore = before;
      card.classList.toggle('api-key-sort-over-top', before);
      card.classList.toggle('api-key-sort-over-bottom', !before);
    },

    handleApiKeySortLeave(event) {
      if (!this._isApiKeySortDrag(event)) return;
      const card = event.currentTarget.closest('.api-key-card');
      if (!card || card.contains(event.relatedTarget)) return;
      card.classList.remove('api-key-sort-over-top', 'api-key-sort-over-bottom');
    },

    async handleApiKeySortDrop(event, targetKeyId) {
      if (!this._isApiKeySortDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const fromId = this._keySortDragId ?? Number(event.dataTransfer.getData('text/key-sort'));
      this.handleApiKeySortEnd();
      const toId = Number(targetKeyId);
      if (!fromId || !toId || fromId === toId) return;

      const list = document.querySelectorAll('#apiKeysList .api-key-card');
      const idsInOrder = Array.from(list).map(el => Number(el.dataset.keyId)).filter(Boolean);
      const fromIdx = idsInOrder.indexOf(fromId);
      const toIdx = idsInOrder.indexOf(toId);
      if (fromIdx < 0 || toIdx < 0) return;
      idsInOrder.splice(fromIdx, 1);
      const before = this._keySortDropBefore !== false;
      let insertIdx = idsInOrder.indexOf(toId);
      if (!before) insertIdx += 1;
      idsInOrder.splice(insertIdx, 0, fromId);

      try {
        const res = await fetch('/api/user/api-keys/reorder', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderedIds: idsInOrder })
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('保存失败'));
        this.showToast(t('顺序已保存'), 'success');
      } catch (e) {
        this.showToast(e.message || t('保存顺序失败'), 'error');
      }
      await this.loadApiKeys();
    },

    async toggleKeyTag(keyId, tagId) {
      try {
        const tid = Number(tagId);
        const existingIds = this._getKeyTagIds(keyId);
        const hasTag = existingIds.includes(tid);
        const newTagIds = hasTag ? existingIds.filter(id => id !== tid) : [...existingIds, tid];

        const res = await fetch('/api/user/api-keys/' + keyId + '/tags', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tagIds: newTagIds })
        });
        if (!res.ok) { this.showToast(t('操作失败'), 'error'); return; }
        this.showToast(hasTag ? t('标签已移除') : t('标签已添加'), 'success');
        await this.loadApiKeys();
      } catch (e) {
        this.showToast(t('操作失败'), 'error');
      }
    },

    async removeTagFromKey(keyId, tagId) {
      if (!await Dialog.confirm(t('移除标签'), t('确定移除此标签？'), { danger: true, size: 'sm', confirmText: t('移除') })) return;
      try {
        const tid = Number(tagId);
        const newTagIds = this._getKeyTagIds(keyId).filter(id => id !== tid);
        const res = await fetch('/api/user/api-keys/' + keyId + '/tags', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tagIds: newTagIds })
        });
        if (!res.ok) { this.showToast(t('移除标签失败'), 'error'); return; }
        this.showToast(t('标签已移除'), 'success');
        await this.loadApiKeys();
      } catch (e) {
        this.showToast(t('移除标签失败'), 'error');
      }
    },

    copyKeyPrefix(prefix, btnEl) {
      if (!prefix) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(prefix);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = prefix;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then(ok => {
        if (ok) {
          const btn = btnEl || event?.target?.closest('.copy-btn');
          if (btn) {
            btn.classList.add('copied');
            setHTML(btn, `${this.getSFIcon('checkmark', 14)}${t('已复制')}`);
            setTimeout(() => {
              btn.classList.remove('copied');
              setHTML(btn, `${this.getSFIcon('document.on.document', 14)}${t('复制')}`);
            }, 2000);
          }
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {
        this.showToast(t('复制失败，请手动复制'), 'error');
      });
    },

    _maskApiKey(fullKey) {
      if (!fullKey) return '—';
      if (fullKey.length > 16) return fullKey.slice(0, 10) + ' ··· ' + fullKey.slice(-4);
      return fullKey.slice(0, 12) + '····';
    },

    toggleKeyVisibility(el) {
      if (!el) return;
      const isVisible = el.dataset.visible === 'true';
      if (isVisible) {
        el.textContent = this._maskApiKey(el.dataset.fullkey || '');
        el.dataset.visible = 'false';
      } else {
        el.dataset.visible = 'true';
        el.textContent = el.dataset.fullkey || el.textContent;
      }
      // 更新同区域的眼睛按钮图标状态
      const prefix = el.closest('.api-key-prefix');
      if (prefix) {
        const eyeBtn = prefix.querySelector('.copy-btn[title="显示/隐藏"], .copy-btn[data-i18n-title="显示/隐藏"]');
        if (eyeBtn) {
          const iconName = el.dataset.visible === 'true' ? 'eye-off' : 'eye';
          setHTML(eyeBtn, `<span data-icon="${iconName}" aria-hidden="true"></span>`);
        }
      }
    },

    copyFullKey(key, btnEl) {
      if (!key) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(key);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = key;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then(ok => {
        if (ok) {
          const btn = btnEl || event?.target?.closest('.copy-btn');
          if (btn) {
            const origChildren = [...btn.childNodes].map(node => node.cloneNode(true));
            setHTML(btn, raw(`<span data-icon="check" aria-hidden="true"></span><span>${t('已复制')}</span>`));
            setTimeout(() => {
              clearChildren(btn);
              origChildren.forEach(node => btn.appendChild(node.cloneNode(true)));
            }, 2000);
          }
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {
        this.showToast(t('复制失败，请手动复制'), 'error');
      });
    },

    async showKeyModels(keyId) {
      const container = setBloraState('keyModelsContent', 'loading');
      this._configureKeyModelsModal({
        title: t('模型队列（失败按顺序回退）'),
        picker: true,
        saveVisible: true,
        saveText: t('保存队列'),
        cancelText: t('关闭')
      });
      this._editingKeyModelsId = keyId;
      this._saveKeyModelsOverride = null;
      this._keyModelPicker = null;
      setHTML(container, pageLoadingHtml(t('加载中...')));
      this.showModal('keyModelsModal');

      try {
        const [libraryRes, assignedRes, tagsRes] = await Promise.all([
          fetch('/api/user/model-library'),
          fetch(`/api/user/api-keys/${keyId}/models`),
          fetch('/api/user/provider-tags').catch(() => null)
        ]);
        if (!libraryRes.ok || !assignedRes.ok) {
          setBloraState('keyModelsContent', 'error');
          setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:32px;">' + t('加载失败') + '</p>');
          return;
        }

        const libraryData = await libraryRes.json();
        const assignedPayload = await assignedRes.json();
        const assignedModels = this._normalizeKeyModelsPayload(assignedPayload);
        const queue = this._normalizeKeyModelQueue(assignedPayload);
        const selectedModel = queue[0] || assignedModels.find(m => m.assigned);
        const tags = tagsRes && tagsRes.ok ? await tagsRes.json().catch(() => []) : [];

        this._keyModelPicker = {
          keyId,
          data: libraryData,
          queue: queue.map(m => ({
            id: String(m.model_id || m.id),
            name: m.name || m.model_id || m.id
          })),
          currentModel: selectedModel
            ? { id: selectedModel.id || selectedModel.model_id, name: selectedModel.name || selectedModel.id || selectedModel.model_id }
            : null,
          assignedModelIds: new Set(queue.map(m => String(m.model_id || m.id))),
          providerTags: Array.isArray(tags) ? tags : [],
          search: '',
          providerFilter: 'all',
          seriesFilter: 'all',
          testFilter: 'all',
          providerTagFilter: 'all',
          sort: 'default',
          loadingProviders: new Set(),
          loadingPromises: new Map(),
          searchRafPending: false
        };

        this._renderKeyModelPickerShell();
        setBloraState('keyModelsContent', 'success');
        this._populateKeyModelPickerFilters();
        this.filterAndRenderKeyModelPicker();
      } catch (error) {
        console.error(t('加载密钥模型列表失败:'), error);
        setBloraState('keyModelsContent', 'error');
        setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:32px;">' + t('加载失败') + '</p>');
      }
    },

    async saveKeyModels() {
      // Fusion 配置有独立的保存逻辑
      if (this._saveKeyModelsOverride) {
        await this._saveKeyModelsOverride();
        return;
      }

      const keyId = this._editingKeyModelsId;
      if (!keyId) return;

      // 有序模型队列
      if (this._keyModelPicker?.keyId) {
        const modelIds = (this._keyModelPicker.queue || []).map(m => m.id);
        try {
          const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelIds })
          });
          if (res.ok) {
            this.closeModals();
            await this.loadApiKeys();
            this.showToast(modelIds.length ? `${t('已保存模型队列（')}${modelIds.length}${t('个）')}` : t('已清空模型绑定'), 'success');
          } else {
            const err = await res.json().catch(() => ({}));
            this.showToast(err.error || t('保存失败'), 'error');
          }
        } catch (error) {
          console.error(t('保存密钥模型队列失败:'), error);
          this.showToast(t('保存失败'), 'error');
        }
        return;
      }

      const selected = document.querySelector('input[name="keyModelRadio"]:checked');
      const modelId = selected ? selected.value : null;

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId })
        });
        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存密钥模型失败:'), error);
        alert(t('保存失败'));
      }
    },

    _normalizeKeyModelsPayload(payload) {
      if (Array.isArray(payload)) return payload;
      if (!Array.isArray(payload?.models)) return [];
      return payload.models.map(item => {
        if (item && typeof item === 'object') return item;
        return { id: item, model_id: item, name: item, assigned: true };
      });
    },

    _normalizeKeyModelQueue(payload) {
      const pickName = (item, id) => {
        const n = item?.name || item?.alias || item?.upstream_model_id || '';
        if (n && String(n).trim() && String(n) !== String(id)) return String(n).trim();
        return String(id);
      };
      if (Array.isArray(payload?.queue) && payload.queue.length) {
        return payload.queue.map((item, idx) => {
          const id = item.model_id || item.id;
          return {
            model_id: id,
            id,
            name: pickName(item, id),
            sort_order: item.sort_order != null ? item.sort_order : idx
          };
        });
      }
      // 兼容旧数组响应：用 assigned 项作为队列
      const models = this._normalizeKeyModelsPayload(payload);
      const assigned = models.filter(m => m.assigned);
      assigned.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      return assigned.map((m, idx) => {
        const id = m.model_id || m.id;
        return {
          model_id: id,
          id,
          name: pickName(m, id),
          sort_order: m.sort_order != null ? m.sort_order : idx
        };
      });
    },

    _configureKeyModelsModal({ title, picker = false, saveVisible = true, saveText = t('保存'), cancelText = t('取消') }) {
      const dialog = document.getElementById('keyModelsModal');
      const titleEl = document.getElementById('keyModelsTitle');
      const saveBtn = document.getElementById('keyModelsSaveBtn');
      const cancelBtn = document.getElementById('keyModelsCancelBtn');
      if (dialog) dialog.toggleAttribute('data-picker', picker);
      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (titleEl) titleEl.textContent = title || t('管理可用模型');
      if (saveBtn) {
        saveBtn.style.display = saveVisible ? '' : 'none';
        saveBtn.textContent = saveText;
      }
    },

    _jsString(value) {
      return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');
    },

    _renderKeyModelPickerShell() {
      const container = document.getElementById('keyModelsContent');
      if (!container) return;
      setHTML(container, `
        <div class="model-picker key-model-picker kp-stack">
          <div class="kp-filters">
            <blora-search id="keyModelPickerSearch" class="kp-filters__search" label="${escapeHtml(t('搜索模型'))}" placeholder="${escapeHtml(t('搜索模型、供应商、Team...'))}"></blora-search>
            <blora-select id="keyModelPickerProvider"><blora-option value="all">全部供应商</blora-option></blora-select>
            <blora-select id="keyModelPickerSeries"><blora-option value="all">全部系列</blora-option></blora-select>
            <blora-select id="keyModelPickerProviderTag"><blora-option value="all">全部标签</blora-option></blora-select>
            <blora-select id="keyModelPickerTest" value="all">
              <blora-option value="all">全部状态</blora-option>
              <blora-option value="pass">测试通过</blora-option>
              <blora-option value="fail">测试失败</blora-option>
              <blora-option value="untested">未测试</blora-option>
            </blora-select>
            <blora-select id="keyModelPickerSort" value="default">
              <blora-option value="default">默认排序</blora-option>
              <blora-option value="price_asc">价格低→高</blora-option>
              <blora-option value="price_desc">价格高→低</blora-option>
              <blora-option value="name_asc">名称 A-Z</blora-option>
              <blora-option value="name_desc">名称 Z-A</blora-option>
              <blora-option value="test_latency_asc">测试最快</blora-option>
              <blora-option value="test_latency_desc">测试最慢</blora-option>
              <blora-option value="test_tps_desc">吞吐最高</blora-option>
            </blora-select>
          </div>
          <section class="kp-queue" aria-labelledby="kpQueueTitle">
            <div class="kp-queue__head">
              <span id="kpQueueTitle" class="kp-queue__title">${t('请求队列')}</span>
              <span class="kp-queue__hint">${t('拖拽排序 · 从左到右依次尝试，失败自动回退（最多 10 个）')}</span>
            </div>
            <div id="keyModelQueueList" class="kp-queue__list"></div>
          </section>
          <div id="keyModelPickerCount" class="kp-count" hidden></div>
          <div id="keyModelPickerContent" class="model-library-grid model-picker-scroll key-model-picker-grid kp-list"></div>
        </div>
      `);
      this._renderKeyModelQueueList();
      this._ensureKeyModelQueueDragBound();

      document.getElementById('keyModelPickerSearch')?.addEventListener('input', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.search = e.target.value;
        if (this._keyModelPicker.searchTimer) clearTimeout(this._keyModelPicker.searchTimer);
        this._keyModelPicker.searchTimer = setTimeout(() => this.filterAndRenderKeyModelPicker(), 280);
      });
      document.getElementById('keyModelPickerProvider')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.providerFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerSeries')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.seriesFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerProviderTag')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.providerTagFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerTest')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.testFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerSort')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.sort = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
    },

    _populateKeyModelPickerFilters() {
      const ctx = this._keyModelPicker;
      if (!ctx?.data?.teams) return;
      const providers = new Set();
      for (const team of ctx.data.teams || []) {
        for (const provider of team.providers || []) providers.add(provider.provider_name);
      }
      const providerSelect = document.getElementById('keyModelPickerProvider');
      if (providerSelect) {
        setHTML(providerSelect, '<blora-option value="all">' + t('全部供应商') + '</blora-option>' +
          [...providers].sort().map(p => `<blora-option value="${escapeHtml(p)}">${escapeHtml(p)}</blora-option>`).join(''));
        providerSelect.value = providers.has(ctx.providerFilter) ? ctx.providerFilter : 'all';
        ctx.providerFilter = providerSelect.value;
      }

      const tagSelect = document.getElementById('keyModelPickerProviderTag');
      if (tagSelect) {
        const tags = ctx.providerTags || [];
        setHTML(tagSelect, '<blora-option value="all">' + t('全部标签') + '</blora-option>' +
          tags.map(t => `<blora-option value="tag:${t.id}">${escapeHtml(t.name)}</blora-option>`).join(''));
        const values = ['all', ...tags.map(t => `tag:${t.id}`)];
        tagSelect.value = values.includes(ctx.providerTagFilter) ? ctx.providerTagFilter : 'all';
        ctx.providerTagFilter = tagSelect.value;
      }

      this._rebuildKeyModelPickerSeriesFilter();
    },

    _rebuildKeyModelPickerSeriesFilter() {
      const ctx = this._keyModelPicker;
      const series = new Set();
      if (ctx?.data) {
        for (const team of ctx.data.teams || []) {
          for (const provider of team.providers || []) {
            if (!provider.models_loaded) continue;
            for (const model of provider.models || []) {
              if (model.series) series.add(model.series);
            }
          }
        }
      }
      const select = document.getElementById('keyModelPickerSeries');
      if (!select) return;
      const prev = ctx?.seriesFilter || 'all';
      setHTML(select, '<blora-option value="all">' + t('全部系列') + '</blora-option>' +
        [...series].sort().map(s => `<blora-option value="${escapeHtml(s)}">${escapeHtml(s)}</blora-option>`).join(''));
      select.value = prev === 'all' || series.has(prev) ? prev : 'all';
      if (ctx) ctx.seriesFilter = select.value;
    },

    _shouldUseKeyPickerGlobalSearch(ctx) {
      return !!(ctx.search || '').trim() ||
        (ctx.seriesFilter && ctx.seriesFilter !== 'all') ||
        (ctx.testFilter && ctx.testFilter !== 'all');
    },

    async filterAndRenderKeyModelPicker() {
      const ctx = this._keyModelPicker;
      if (!ctx?.data) return;
      const search = (ctx.search || '').toLowerCase();
      const providerFilter = ctx.providerFilter;
      const seriesFilter = ctx.seriesFilter;
      const testFilter = ctx.testFilter;
      const tagFilter = ctx.providerTagFilter;
      const sort = ctx.sort;

      // 搜索/系列/测试状态：服务端全局搜索（与模型库同接口）
      if (this._shouldUseKeyPickerGlobalSearch(ctx)) {
        await this._runKeyPickerGlobalSearch(ctx);
        return;
      }

      if (providerFilter !== 'all') this._ensureKeyPickerProviderModelsLoadedByName(providerFilter);

      const filtered = {
        ...ctx.data,
        teams: (ctx.data.teams || []).map(team => ({
          ...team,
          providers: (team.providers || [])
            .filter(provider => {
              if (providerFilter !== 'all' && provider.provider_name !== providerFilter) return false;
              if (tagFilter !== 'all' && tagFilter.startsWith('tag:')) {
                const filterTagId = parseInt(tagFilter.replace('tag:', ''), 10);
                if (!(provider.tags || []).some(t => t.id === filterTagId)) return false;
              }
              return true;
            })
            .map(provider => ({
              ...provider,
              models: provider.models_loaded ? (provider.models || []) : []
            }))
        })).filter(team => team.providers && team.providers.length > 0)
      };

      if (sort !== 'default') {
        filtered.teams.forEach(team => {
          this._sortKeyPickerProviders(team.providers, sort);
          team.providers.forEach(provider => this._sortKeyPickerModels(provider.models, sort));
        });
      }

      const countEl = document.getElementById('keyModelPickerCount');
      if (countEl) {
        const hasFilter = providerFilter !== 'all' || tagFilter !== 'all';
        countEl.hidden = !hasFilter;
        if (hasFilter) {
          let totalModels = 0;
          filtered.teams.forEach(team => team.providers.forEach(provider => {
            totalModels += provider.model_count ?? provider.models?.length ?? 0;
          }));
          countEl.textContent = `${t('共')}${totalModels}${t('个模型（骨架统计）')}`;
        }
      }

      const expandedState = this._captureKeyPickerExpandedState();
      setBloraState('keyModelsContent', filtered.teams.some(team => team.providers?.some(provider => (provider.models || []).length)) ? 'success' : 'empty');
      this._renderKeyModelPickerLibrary(filtered);
      this._restoreKeyPickerExpandedState(expandedState);
    },

    async _runKeyPickerGlobalSearch(ctx) {
      const seq = (ctx.globalSearchSeq = (ctx.globalSearchSeq || 0) + 1);
      const container = document.getElementById('keyModelPickerContent');
      const countEl = document.getElementById('keyModelPickerCount');
      if (container) {
        setHTML(container, '<div class="empty-state" style="padding:32px 16px;text-align:center;"><p style="color:var(--muted-foreground);margin:0;">' + t('搜索中...') + '</p></div>');
      }
      try {
        const params = new URLSearchParams();
        params.set('page', '1');
        params.set('limit', '40');
        const q = (ctx.search || '').trim();
        if (q) params.set('q', q);
        if (ctx.providerFilter && ctx.providerFilter !== 'all') params.set('provider', ctx.providerFilter);
        if (ctx.seriesFilter && ctx.seriesFilter !== 'all') params.set('series', ctx.seriesFilter);
        if (ctx.testFilter && ctx.testFilter !== 'all') params.set('test', ctx.testFilter);
        if (ctx.providerTagFilter && ctx.providerTagFilter !== 'all') params.set('tag', ctx.providerTagFilter);
        if (ctx.sort && ctx.sort !== 'default') params.set('sort', ctx.sort);

        const res = await fetch(`/api/user/model-library/search?${params.toString()}`);
        if (!res.ok) throw new Error(t('搜索失败'));
        const data = await res.json();
        if (!data || typeof data !== 'object' || !Array.isArray(data.models)) throw new Error(t('搜索失败'));
        if (seq !== ctx.globalSearchSeq || this._keyModelPicker !== ctx) return;
        if (!this._shouldUseKeyPickerGlobalSearch(ctx)) return;

        const models = data.models || [];
        // 缓存搜索结果，供加入队列时解析展示名
        ctx._globalSearchModels = models;
        if (countEl) {
          countEl.hidden = false;
          countEl.textContent = `${t('找到')}${data.pagination?.total ?? models.length}${t('个模型')}`;
        }
        if (!models.length) {
          setBloraState('keyModelsContent', 'empty');
          if (container) {
            setHTML(container, `<blora-empty title="${escapeHtml(t('没有符合条件的模型'))}"></blora-empty>`);
          }
          return;
        }

        // 扁平结果：按 team 分组后直接列模型（不走供应商展开）
        const teamMap = new Map();
        for (const model of models) {
          const tid = model.team_id;
          if (!teamMap.has(tid)) {
            teamMap.set(tid, {
              team_id: tid,
              team_name: model.team_name || 'Team',
              is_personal: model.is_personal,
              is_default: model.is_default,
              models: []
            });
          }
          teamMap.get(tid).models.push(model);
        }

        if (!container) return;
        setBloraState('keyModelsContent', 'success');
        setHTML(container, [...teamMap.values()].map(team => `
          <div class="model-library-team model-search-team">
            <div class="model-library-team-header" style="cursor:default;">
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="team-badge">' + t('个人') + '</span>' : ''}
            </div>
            <div class="model-library-list model-search-list">
              ${team.models.map(model => this._renderModelLibraryItem(model, team, ctx.currentModel, model.provider_enabled === false, {
                mode: 'keyPicker',
                onClick: `app.selectKeyModelFromPicker('${this._jsString(model.model_id || model.id)}','${this._jsString(model.name || model.alias || model.upstream_model_id || '')}')`,
                subtitle: ''
              })).join('')}
            </div>
          </div>
        `).join(''));
      } catch (e) {
        if (seq !== ctx.globalSearchSeq) return;
        setBloraState('keyModelsContent', 'error');
        console.warn(t('[API Key 模型选择] 全局搜索失败:'), e);
        if (container) {
          setHTML(container, '<div class="empty-state" style="padding:32px 16px;text-align:center;"><p style="color:var(--destructive);margin:0;">' + t('搜索失败，请重试') + '</p></div>');
        }
      }
    },

    _modelMatchesKeyPickerSearch(model, search) {
      return (model.name || '').toLowerCase().includes(search) ||
        (model.description || '').toLowerCase().includes(search) ||
        (model.alias || '').toLowerCase().includes(search) ||
        (model.series || '').toLowerCase().includes(search) ||
        (model.upstream_model_id || '').toLowerCase().includes(search);
    },

    _sortKeyPickerProviders(providers, sort) {
      if (!providers || providers.length < 2) return;
      if (sort === 'name_asc') providers.sort((a, b) => (a.provider_name || '').localeCompare(b.provider_name || ''));
      else if (sort === 'name_desc') providers.sort((a, b) => (b.provider_name || '').localeCompare(a.provider_name || ''));
      else if (sort === 'price_asc' || sort === 'price_desc') {
        const minPrice = provider => {
          const prices = (provider.models || []).map(model => model.input_price_per_1k_tokens ?? Infinity);
          return prices.length ? Math.min(...prices) : Infinity;
        };
        providers.sort((a, b) => sort === 'price_asc' ? minPrice(a) - minPrice(b) : minPrice(b) - minPrice(a));
      }
    },

    _sortKeyPickerModels(models, sort) {
      if (!models || models.length < 2) return;
      if (sort === 'price_asc') models.sort((a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0));
      else if (sort === 'price_desc') models.sort((a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0));
      else if (sort === 'name_asc') models.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      else if (sort === 'name_desc') models.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
      else if (sort === 'test_latency_asc') this._sortTestModels(models, 'latency', 'asc');
      else if (sort === 'test_latency_desc') this._sortTestModels(models, 'latency', 'desc');
      else if (sort === 'test_tps_desc') this._sortTestModels(models, 'tps');
    },

    _renderKeyModelPickerLibrary(libraryData) {
      const container = document.getElementById('keyModelPickerContent');
      if (!container) return;
      if (!libraryData.teams || libraryData.teams.length === 0) {
        setBloraState('keyModelsContent', 'empty');
        setHTML(container, '<div class="empty-state" style="padding:48px 20px;text-align:center;"><p style="font-size:15px;color:var(--muted-foreground);margin:0;">' + t('暂无可用模型') + '</p></div>');
        return;
      }

      const hasProviders = libraryData.teams.some(team => team.providers && team.providers.length > 0);
      if (!hasProviders) {
        setBloraState('keyModelsContent', 'empty');
        setHTML(container, '<div class="empty-state" style="padding:48px 20px;text-align:center;"><p style="font-size:15px;color:var(--muted-foreground);margin:0;">' + t('请尝试调整筛选条件') + '</p></div>');
        return;
      }

      setHTML(container, libraryData.teams.map((team, teamIndex) => {
        if (!team.providers || team.providers.length === 0) return '';
        return `
          <div class="model-library-team" data-picker-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleKeyModelPickerTeam(${teamIndex})">
              <svg class="collapse-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge team-badge" data-variant="info">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge team-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
            </div>
            <div class="model-library-team-content">
              ${team.providers.map((provider, providerIndex) => this._renderKeyPickerProvider(team, provider, teamIndex, providerIndex)).join('')}
            </div>
          </div>
        `;
      }).join(''));
    },

    _renderKeyPickerProvider(team, provider, teamIndex, providerIndex) {
      const isProviderDisabled = provider.provider_enabled === false;
      const providerKey = this._keyPickerProviderKey(team, provider);
      const hasModels = provider.models_loaded && provider.models && provider.models.length > 0;
      const totalCount = provider.model_count != null ? provider.model_count : (provider.pagination?.total ?? (provider.models ? provider.models.length : 0));
      return `
        <div class="blora-card model-library-provider collapsed ${isProviderDisabled ? 'provider-disabled' : ''}" data-variant="hover"
             data-picker-provider-index="${teamIndex}-${providerIndex}"
             data-team-id="${escapeHtml(String(team.team_id))}"
             data-provider-id="${escapeHtml(String(provider.provider_id))}"
             style="${isProviderDisabled ? 'position:relative;' : ''}">
          ${isProviderDisabled ? '<div class="provider-disabled-overlay"></div>' : ''}
          <div class="model-library-provider-header" onclick="app.toggleKeyModelPickerProvider(${teamIndex}, ${providerIndex})">
            <div class="model-library-provider-title">
              <svg class="collapse-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
              ${renderProviderNameTag(provider.provider_name)}
              ${this._renderProviderTestSummary(provider)}
              ${(provider.tags || []).map(t =>
                `<span class="blora-badge model-item-badge" data-variant="neutral" style="--badge-accent:${safeColor(t.color)};">${escapeHtml(t.name)}</span>`
              ).join('')}
              ${isProviderDisabled ? '<span class="blora-badge" data-variant="danger">' + t('已禁用') + '</span>' : ''}
            </div>
            <div class="model-library-provider-actions">
              <span class="provider-model-count">${totalCount} 个模型</span>
            </div>
          </div>
          <div class="model-library-list">
            ${hasModels
              ? `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}"><span class="placeholder-text">${provider.models.length}${t('个模型')}</span></div>`
              : `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}"><span class="placeholder-text">${provider.models_loaded ? t('该供应商下暂无模型') : t('点击展开以加载模型')}</span></div>`}
          </div>
        </div>
      `;
    },

    toggleKeyModelPickerTeam(teamIndex) {
      const root = document.getElementById('keyModelPickerContent');
      const teamEl = root?.querySelector(`[data-picker-team-index="${teamIndex}"]`);
      if (teamEl) teamEl.classList.toggle('collapsed');
    },

    async toggleKeyModelPickerProvider(teamIndex, providerIndex) {
      const root = document.getElementById('keyModelPickerContent');
      const providerEl = root?.querySelector(`[data-picker-provider-index="${teamIndex}-${providerIndex}"]`);
      if (!providerEl) return;
      if (!providerEl.classList.contains('collapsed')) {
        providerEl.classList.add('collapsed');
        return;
      }

      const teamId = providerEl.getAttribute('data-team-id');
      const providerId = providerEl.getAttribute('data-provider-id');
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      providerEl.classList.remove('collapsed');
      if (!provider.models_loaded || provider.models_query_key !== this._getKeyPickerProviderModelsQueryKey(team, provider)) {
        await this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
      } else {
        this._renderKeyPickerProviderModelsInto(providerEl, provider, team);
      }
    },

    _findKeyPickerTeamProvider(teamId, providerId) {
      const team = (this._keyModelPicker?.data?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      return { team, provider };
    },

    _keyPickerProviderKey(team, provider) {
      return `keyPicker::${team.team_id}::${provider.provider_id}`;
    },

    _getKeyPickerProviderModelsQuery(team, provider, page = 1) {
      const ctx = this._keyModelPicker || {};
      const rawSearch = (ctx.search || '').trim();
      const normalizedSearch = rawSearch.toLowerCase();
      const teamMatch = normalizedSearch && (team.team_name || '').toLowerCase().includes(normalizedSearch);
      const providerMatch = normalizedSearch && (provider.provider_name || '').toLowerCase().includes(normalizedSearch);
      return {
        page: Math.max(parseInt(page, 10) || 1, 1),
        limit: this._libraryProviderPageSize,
        search: teamMatch || providerMatch ? '' : rawSearch,
        series: ctx.seriesFilter || 'all',
        test: ctx.testFilter || 'all',
        sort: ctx.sort || 'default'
      };
    },

    _getKeyPickerProviderModelsQueryKey(team, provider) {
      const query = this._getKeyPickerProviderModelsQuery(team, provider, 1);
      return JSON.stringify({
        search: query.search,
        series: query.series,
        test: query.test,
        sort: query.sort
      });
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
