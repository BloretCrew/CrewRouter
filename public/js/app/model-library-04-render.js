// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
_moveArrayItem(list, index, direction) {
      const targetIndex = index + direction;
      if (!Array.isArray(list) || index < 0 || targetIndex < 0 || targetIndex >= list.length) return false;
      const [item] = list.splice(index, 1);
      list.splice(targetIndex, 0, item);
      return true;
    },

    async _saveLibraryOrder(scope, payload) {
      const res = await fetch('/api/user/model-library/order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, ...payload })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('保存排序失败'));
      return data;
    },

    async moveLibraryTeam(teamId, direction) {
      if (!this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
      const teams = this._libraryData?.teams || [];
      const index = teams.findIndex(t => String(t.team_id) === String(teamId));
      const state = this._captureLibraryExpandedState();
      if (!this._moveArrayItem(teams, index, direction)) return;
      this._librarySavingOrder = true;
      this.filterAndRenderModelLibrary();
      this._restoreLibraryExpandedState(state);
      try {
        await this._saveLibraryOrder('team', { orderedIds: teams.map(t => t.team_id) });
      } catch (e) {
        this._moveArrayItem(teams, index + direction, -direction);
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);
        this.showToast(e.message || t('保存排序失败'), 'error');
      } finally {
        this._librarySavingOrder = false;
      }
    },

    async moveLibraryProvider(teamId, providerId, direction) {
      if (!this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const providers = team?.providers || [];
      const index = providers.findIndex(p => String(p.provider_id) === String(providerId));
      const state = this._captureLibraryExpandedState();
      if (!this._moveArrayItem(providers, index, direction)) return;
      this._librarySavingOrder = true;
      this.filterAndRenderModelLibrary();
      this._restoreLibraryExpandedState(state);
      try {
        await this._saveLibraryOrder('provider', { teamId, orderedIds: providers.map(p => p.provider_id) });
      } catch (e) {
        this._moveArrayItem(providers, index + direction, -direction);
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);
        this.showToast(e.message || t('保存排序失败'), 'error');
      } finally {
        this._librarySavingOrder = false;
      }
    },

    async moveLibraryModel(teamId, providerId, modelId, direction) {
      if (!this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      const models = provider?.models || [];
      if (provider?.pagination && provider.pagination.total > models.length) {
        this.showToast(t('分页加载时暂不支持调整模型顺序'), 'error');
        return;
      }
      const index = models.findIndex(m => String(m.model_id) === String(modelId));
      const state = this._captureLibraryExpandedState();
      if (!this._moveArrayItem(models, index, direction)) return;
      this._librarySavingOrder = true;
      this.filterAndRenderModelLibrary();
      this._restoreLibraryExpandedState(state);
      try {
        await this._saveLibraryOrder('model', { teamId, providerId, orderedIds: models.map(m => m.model_id) });
      } catch (e) {
        this._moveArrayItem(models, index + direction, -direction);
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);
        this.showToast(e.message || t('保存排序失败'), 'error');
      } finally {
        this._librarySavingOrder = false;
      }
    },

    _initLibraryDragDrop() {
      if (this._libraryDragInited) return;
      this._libraryDragInited = true;
      const container = document.getElementById('modelLibraryContent');
      if (!container) return;

      container.addEventListener('dragstart', (e) => {
        const handle = e.target.closest('.library-drag-handle');
        const type = handle?.getAttribute('data-drag-type');
        const allowed = this.libraryReorderMode || (this.librarySectionEditMode && (type === 'team' || type === 'provider'));
        if (!handle || !allowed) { e.preventDefault(); return; }
        const teamId = handle.getAttribute('data-team-id');
        const providerId = handle.getAttribute('data-provider-id');
        this._dragData = { type, teamId, providerId };

        // 让被拖动项高亮
        const item = type === 'team'
          ? handle.closest('.model-library-team')
          : type === 'provider'
            ? handle.closest('.model-library-provider')
            : handle.closest('.model-library-item');
        if (item) item.classList.add('library-dragging');
        e.dataTransfer.effectAllowed = 'move';
      });

      container.addEventListener('dragover', (e) => {
        if (!this._dragData || this._librarySavingOrder) return;
        const target = e.target.closest('.model-library-team, .model-library-provider, .model-library-item');
        if (!target || target.classList.contains('library-dragging')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        // 清除其他高亮
        container.querySelectorAll('.library-drag-over').forEach(el => el.classList.remove('library-drag-over'));
        target.classList.add('library-drag-over');
      });

      container.addEventListener('drop', (e) => {
        e.preventDefault();
        if (!this._dragData || !this._canUseLibraryReorderMode() || this._librarySavingOrder) return;
        container.querySelectorAll('.library-drag-over').forEach(el => el.classList.remove('library-drag-over'));

        const target = e.target.closest('.model-library-team, .model-library-provider, .model-library-item');
        const src = document.querySelector('.library-dragging');
        if (!target || !src || target === src) return;

        const type = this._dragData.type;
        const { teamId, providerId } = this._dragData;
        const state = this._captureLibraryExpandedState();

        let list;
        let getKey;
        let scope;
        let payload;

        if (type === 'team') {
          list = this._libraryData?.teams;
          getKey = item => String(item.team_id);
          scope = 'team';
          payload = { orderedIds: null };
        } else if (type === 'provider') {
          const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
          list = team?.providers;
          getKey = item => String(item.provider_id);
          scope = 'provider';
          payload = { teamId };
        } else if (type === 'model') {
          const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
          const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
          list = provider?.models;
          if (provider?.pagination && provider.pagination.total > (provider.models || []).length) {
            this.showToast(t('分页加载时暂不支持调整模型顺序'), 'error');
            this._cleanupDragDrop();
            return;
          }
          getKey = item => String(item.model_id);
          scope = 'model';
          payload = { teamId, providerId };
        } else {
          this._cleanupDragDrop();
          return;
        }

        if (!Array.isArray(list)) { this._cleanupDragDrop(); return; }

        // 确定源索引和目标索引
        const srcKey = src.getAttribute('data-' + (type === 'team' ? 'team-id' : type === 'provider' ? 'provider-id' : type === 'model' ? 'model-id' : ''));
        const tgtKey = type === 'team' ? target.getAttribute('data-team-id')
          : type === 'provider' ? target.getAttribute('data-provider-id')
          : target.getAttribute('data-model-id');

        const fromIdx = list.findIndex(item => getKey(item) === srcKey);
        let toIdx = list.findIndex(item => getKey(item) === tgtKey);
        if (fromIdx < 0 || toIdx < 0) { this._cleanupDragDrop(); return; }

        // 判断 drop 到目标的上方还是下方
        const rect = target.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (e.clientY > mid) toIdx++;

        if (fromIdx === toIdx || fromIdx === toIdx - 1) { this._cleanupDragDrop(); return; }

        // 执行移动
        const [item] = list.splice(fromIdx, 1);
        const insertAt = fromIdx < toIdx ? toIdx - 1 : toIdx;
        list.splice(insertAt, 0, item);
        payload.orderedIds = list.map(getKey);

        this._librarySavingOrder = true;
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(state);

        this._saveLibraryOrder(scope, payload)
          .then(() => { /* 成功，不弹 toast */ })
          .catch(e => {
            // 回滚
            const [lost] = list.splice(insertAt, 1);
            const rollbackIdx = list.findIndex(item => getKey(item) === srcKey);
            list.splice(rollbackIdx >= 0 ? rollbackIdx : fromIdx, 0, lost);
            this.filterAndRenderModelLibrary();
            this._restoreLibraryExpandedState(state);
            this.showToast(e.message || t('保存排序失败'), 'error');
          })
          .finally(() => { this._librarySavingOrder = false; });
      });

      container.addEventListener('dragend', () => this._cleanupDragDrop());
    },

    _cleanupDragDrop() {
      this._dragData = null;
      document.querySelectorAll('.library-dragging, .library-drag-over').forEach(el => {
        el.classList.remove('library-dragging', 'library-drag-over');
      });
    },

    async resetLibraryOrder() {
      if (!await confirm(t('确定恢复模型库默认排序吗？这会清除当前账号的 Team、供应商和模型自定义排序。'))) return;
      try {
        const res = await fetch('/api/user/model-library/order?scope=all', { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('重置排序失败'));
        this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
        await this.loadModelLibrary();
        this.showToast(t('已恢复默认排序'), 'success');
      } catch (e) {
        this.showToast(e.message || t('重置排序失败'), 'error');
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
