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
      this._fitApiKeyTagWraps([...document.querySelectorAll('.api-key-inline-tags')]);
    },

    _fitApiKeyTags(wrap) {
      this._fitApiKeyTagWraps(wrap ? [wrap] : []);
    },

    _fitApiKeyTagWraps(wraps) {
      if (!wraps.length) return;
      const items = [];
      // 阶段 1：仅重置已收敛过的卡片状态，不读取布局
      for (const wrap of wraps) {
        if (!wrap) continue;
        const track = wrap.querySelector('.api-key-inline-tags-track');
        const moreBtn = wrap.querySelector('.api-key-tags-more');
        const addBtn = wrap.querySelector('.key-tag-add-tag-btn');
        if (!track || !moreBtn || !addBtn) continue;
        const chips = [...track.querySelectorAll('.key-tag-chip-sm[data-tag-id]')];
        if (!chips.length) continue;
        const needsReset = chips.some(c => c.hidden || c.style.display === 'none')
          || moreBtn.style.display !== 'none'
          || moreBtn.textContent !== '…'
          || Object.prototype.hasOwnProperty.call(moreBtn.dataset, 'hiddenCount');
        if (needsReset) {
          chips.forEach(c => { c.hidden = false; c.style.display = ''; });
          moreBtn.style.display = 'none';
          moreBtn.textContent = '…';
          delete moreBtn.dataset.hiddenCount;
        }
        items.push({ wrap, track, moreBtn, addBtn, chips });
      }
      if (!items.length) return;

      // 阶段 2：统一读取；more 按钮宽度用画布按同字体测量，避免再触发一次布局
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const moreWidths = new Map();
      const measureMoreWidth = (btn, count) => {
        if (!ctx) return 28;
        const cs = getComputedStyle(btn);
        const font = cs.font || `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
          + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
        const minW = parseFloat(cs.minWidth) || 0;
        const cacheKey = `${font}|${pad}|${minW}|${count}`;
        if (moreWidths.has(cacheKey)) return moreWidths.get(cacheKey);
        ctx.font = font;
        const w = Math.round(Math.max(minW, ctx.measureText(`+${count}`).width + pad)) || 28;
        moreWidths.set(cacheKey, w);
        return w;
      };
      for (const it of items) {
        const wrapStyle = getComputedStyle(it.wrap);
        it.gap = parseFloat(wrapStyle.columnGap || wrapStyle.gap) || 4;
        it.addW = it.addBtn.offsetWidth;
        it.wrapW = it.wrap.clientWidth;
        if (it.wrapW <= 0) { it.skip = true; continue; }
        it.chipW = it.chips.map(c => c.offsetWidth);
        it.moreW = measureMoreWidth(it.moreBtn, it.chips.length);
        let avail = it.wrapW - it.addW - it.gap;
        let used = 0;
        let overflowFrom = it.chips.length;
        for (let i = 0; i < it.chips.length; i++) {
          const w = it.chipW[i] + (i > 0 ? it.gap : 0);
          if (used + w <= avail + 0.5) used += w;
          else { overflowFrom = i; break; }
        }
        it.overflowFrom = overflowFrom;
      }

      // 阶段 3：统一写入最终展示状态
      for (const it of items) {
        if (it.skip) continue;
        const chips = it.chips;
        if (it.overflowFrom >= chips.length) {
          chips.forEach(c => { c.hidden = false; c.style.display = ''; });
          it.moreBtn.style.display = 'none';
          continue;
        }
        const avail = it.wrapW - it.addW - it.moreW - it.gap * 2;
        let used = 0;
        let overflowFrom = chips.length;
        for (let i = 0; i < chips.length; i++) {
          const w = it.chipW[i] + (i > 0 ? it.gap : 0);
          if (used + w <= avail + 0.5) used += w;
          else { overflowFrom = i; break; }
        }
        chips.forEach((c, i) => {
          const hide = i >= overflowFrom;
          c.hidden = hide;
          c.style.display = hide ? 'none' : '';
        });
        const hiddenCount = chips.length - overflowFrom;
        it.moreBtn.style.display = 'inline-flex';
        it.moreBtn.textContent = hiddenCount > 0 ? `+${hiddenCount}` : '…';
        it.moreBtn.dataset.hiddenCount = String(hiddenCount);
        it.moreBtn.title = `${t('还有')}${hiddenCount}${t('个标签，点击或悬停查看')}`;
      }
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
