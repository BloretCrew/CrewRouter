// public/js/app/api-keys-02-sort-model-picker.js — extracted key-tools methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
          setHTML(eyeBtn, `<span data-fluent-icon="${iconName}-16-regular" data-fluent-size="16" aria-hidden="true"></span>`);
        }
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
