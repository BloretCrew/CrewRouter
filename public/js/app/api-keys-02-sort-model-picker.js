// public/js/app/api-keys-02-sort-model-picker.js — extracted key-tools methods.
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
      if (this._apiKeyTagsResizeTarget === list && this._apiKeyTagsResizeObserver) return;
      if (this._apiKeyTagsResizeObserver) {
        this._apiKeyTagsResizeObserver.disconnect();
        this._apiKeyTagsResizeObserver = null;
      }
      if (typeof ResizeObserver === 'undefined') {
        this._apiKeyTagsResizeTarget = list;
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
      this._apiKeyTagsResizeTarget = list;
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
        <div class="api-key-tags-overflow-title">${t('已绑定标签（')}${tags.length}）</div>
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
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
