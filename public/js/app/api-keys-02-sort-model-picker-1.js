// public/js/app/api-keys-02-sort-model-picker.js — extracted key-tools methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
            <span style="color:${escapeHtml(tag.color)};">${has ? '<span data-fluent-icon="checkmark-circle-16-regular" data-fluent-size="16" aria-hidden="true"></span>' : '<span data-fluent-icon="circle-16-regular" data-fluent-size="16" aria-hidden="true"></span>'}</span>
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
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
