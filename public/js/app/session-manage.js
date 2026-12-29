// public/js/app/session-manage.js — 会话导出与重命名/收藏/归档元数据
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _currentSessionKey() {
      return String(this._detailSessionKey || '').trim();
    },

    async loadSessionMetadata(sessionKey) {
      if (!sessionKey) return null;
      try {
        const res = await fetch(`/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, { credentials: 'same-origin' });
        if (!res.ok) return null;
        const data = await res.json();
        this._detailSessionMeta = data;
        this._renderSessionMetadataButtons(data);
        const title = document.getElementById('sessionDetailTitle');
        if (title && data?.display_name && sessionKey === this._detailSessionKey) title.textContent = data.display_name;
        return data;
      } catch (_) { return null; }
    },

    _renderSessionMetadataButtons(meta) {
      const star = document.getElementById('sessionDetailStarLabel');
      const archive = document.getElementById('sessionDetailArchiveLabel');
      if (star) star.textContent = meta?.starred ? t('已收藏') : t('收藏');
      if (archive) archive.textContent = meta?.archived ? t('已归档') : t('归档');
    },

    async toggleSessionDetailStarred() {
      const key = this._currentSessionKey();
      if (!key) return;
      const next = !this._detailSessionMeta?.starred;
      await this._saveSessionMetadata(key, { starred: next, archived: this._detailSessionMeta?.archived === true, displayName: this._detailSessionMeta?.display_name || null });
    },

    async toggleSessionDetailArchived() {
      const key = this._currentSessionKey();
      if (!key) return;
      const next = !this._detailSessionMeta?.archived;
      await this._saveSessionMetadata(key, { starred: this._detailSessionMeta?.starred === true, archived: next, displayName: this._detailSessionMeta?.display_name || null });
    },

    async renameSessionDetail() {
      const key = this._currentSessionKey();
      if (!key) return;
      const current = this._detailSessionMeta?.display_name || '';
      const name = window.prompt(t('会话名称（留空清除）'), current);
      if (name === null) return;
      await this._saveSessionMetadata(key, { displayName: String(name).trim() || null, starred: this._detailSessionMeta?.starred === true, archived: this._detailSessionMeta?.archived === true });
    },

    async _saveSessionMetadata(sessionKey, body) {
      try {
        const res = await fetch(`/api/user/sessions/${encodeURIComponent(sessionKey)}/metadata`, {
          method: 'PUT', credentials: 'same-origin',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('保存失败'));
        this._detailSessionMeta = data;
        this._renderSessionMetadataButtons(data);
        const title = document.getElementById('sessionDetailTitle');
        if (title && this._currentSessionKey() === sessionKey) title.textContent = data.display_name || t('会话详情');
        this.showToast?.(t('已保存'), 'success');
        return data;
      } catch (error) {
        this.showToast?.(error.message || t('保存失败'), 'error');
        return null;
      }
    },

    exportSessionDetail() {
      const key = this._currentSessionKey();
      if (!key) return;
      const url = `/api/user/sessions/${encodeURIComponent(key)}/export?format=markdown&include_tools=1`;
      window.open(url, '_blank', 'noopener');
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
