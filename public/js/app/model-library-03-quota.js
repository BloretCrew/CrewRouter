// public/js/app/model-library-03-quota.js — extracted model library methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    toggleLibraryReorderMode() {
      if (!this.libraryReorderMode && !this._canUseLibraryReorderMode()) {
        this.showToast(t('请先清空搜索和筛选，并选择“默认 / 自定义排序”后再调整排序'), 'error');
        return;
      }
      if (!this.libraryReorderMode && this.librarySectionEditMode) {
        this.librarySectionEditMode = false;
        this._preSectionEditExpandedState = null;
      }
      this.libraryReorderMode = !this.libraryReorderMode;
      this._updateLibraryReorderButtons();
      this.filterAndRenderModelLibrary();
    },

    toggleLibrarySectionEditMode() {
      if (!this.librarySectionEditMode) {
        if (!this._canUseLibraryReorderMode()) {
          this.showToast(t('请先清空搜索和筛选，并选择“默认 / 自定义排序”后再调整排序'), 'error');
          return;
        }
        this._preSectionEditExpandedState = this._captureLibraryExpandedState();
        this.librarySectionEditMode = true;
        if (this.libraryReorderMode) this.libraryReorderMode = false;
        this._updateLibraryReorderButtons();
        this.closeLibraryMoreMenus?.();
        this.filterAndRenderModelLibrary();
        this._applyLibrarySectionEditCollapse();
        this.showToast(t('已折叠所有卡片，可拖拽或用箭头排序，点击眼睛图标切换显隐'), 'info');
        return;
      }
      this.librarySectionEditMode = false;
      this._updateLibraryReorderButtons();
      this.filterAndRenderModelLibrary();
      const prevState = this._preSectionEditExpandedState;
      this._preSectionEditExpandedState = null;
      if (prevState) this._restoreLibraryExpandedState(prevState);
    },

    _applyLibrarySectionEditCollapse() {
      if (!this.librarySectionEditMode) return;
      const root = document.getElementById('modelLibraryContent') || document;
      root.querySelectorAll('.model-library-starred').forEach(el => {
        this._collapseLibrarySection(el, 'starred');
      });
      root.querySelectorAll('.model-library-team:not(.model-library-starred)').forEach(el => {
        this._expandLibrarySection(el, 'team');
      });
      root.querySelectorAll('.model-library-provider').forEach(el => {
        if (el._libraryCollapseTimer) {
          clearTimeout(el._libraryCollapseTimer);
          el._libraryCollapseTimer = null;
          el.classList.remove('collapsing');
          el.classList.add('collapsed');
        }
        this._collapseLibrarySection(el, 'provider');
      });
    },

    async applyLibraryOrderByTest(sort = 'test_latency_asc') {
      if (!this.libraryReorderMode) {
        this.showToast(t('请先进入排序模式'), 'error');
        return;
      }
      if (!this._canUseLibraryReorderMode()) {
        this.showToast(t('请先清空搜索和筛选，并选择“默认 / 自定义排序”'), 'error');
        return;
      }
      if (this._librarySavingOrder || this._libraryApplyingTestOrder) return;

      const sortLabels = {
        test_latency_asc: t('测试延迟（快→慢）'),
        test_latency_desc: t('测试延迟（慢→快）'),
        test_tps_desc: t('测试吞吐（高→低）')
      };
      if (!sortLabels[sort]) {
        this.showToast(t('无效的排序方式'), 'error');
        return;
      }

      const confirmed = await confirm(
        `${t('将按「')}${sortLabels[sort]}${t('」重写当前账号的模型库自定义排序：\n')}` +
        `${t('• 各 Team 内供应商顺序\n')}` +
        `${t('• 各供应商内模型顺序\n\n')}` +
        `${t('通过测试的优先，未测试/失败靠后。是否继续？')}`
      );
      if (!confirmed) return;

      this._libraryApplyingTestOrder = true;
      this._librarySavingOrder = true;
      this._setLibraryReorderToolbarBusy(true);
      try {
        const res = await fetch('/api/user/model-library/order/by-test', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sort })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('按测试结果排序失败'));

        const expandedState = this._captureLibraryExpandedState();
        await this.loadModelLibrary();
        // loadModelLibrary 会重绘，需保持排序模式并恢复展开状态
        this.libraryReorderMode = true;
        this._updateLibraryReorderButtons();
        this.filterAndRenderModelLibrary();
        this._restoreLibraryExpandedState(expandedState);

        const modelN = data.models ?? 0;
        const providerN = data.providers ?? 0;
        this.showToast(`${t('已按')}${sortLabels[sort]}${t('排序（')}${providerN}${t('个供应商，')}${modelN}${t('个模型）')}`, 'success');
      } catch (e) {
        this.showToast(e.message || t('按测试结果排序失败'), 'error');
      } finally {
        this._libraryApplyingTestOrder = false;
        this._librarySavingOrder = false;
        this._setLibraryReorderToolbarBusy(false);
      }
    },

    _captureLibraryExpandedState() {
      return {
        collapsedTeams: new Set([...document.querySelectorAll('.model-library-team.collapsed')].map(el => String(el.getAttribute('data-team-id')))),
        expandedProviders: new Set([...document.querySelectorAll('.model-library-provider:not(.collapsed)')].map(el => `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`)),
        starredCollapsed: !!document.querySelector('#modelLibraryContent .model-library-starred.collapsed')
      };
    },

    _restoreLibraryExpandedState(state) {
      if (this.librarySectionEditMode) {
        this._applyLibrarySectionEditCollapse();
        return;
      }
      if (!state) return;
      const root = document.getElementById('modelLibraryContent') || document;
      const collapsedTeams = state.collapsedTeams || new Set();
      const expandedProviders = state.expandedProviders || new Set();
      const settleCollapsed = (el, listSelector) => {
        if (el.classList.contains('collapsed') && !el.classList.contains('collapsing')) return;
        if (el._libraryCollapseTimer) clearTimeout(el._libraryCollapseTimer);
        el._libraryCollapseTimer = null;
        el.classList.remove('collapsing');
        el.classList.add('collapsed');
        el.querySelector(listSelector)?.setAttribute('aria-hidden', 'true');
        el.querySelector(':scope > .model-library-team-header[aria-expanded]')?.setAttribute?.('aria-expanded', 'false');
      };
      const starredSection = root.querySelector('.model-library-starred');
      if (starredSection) {
        if (state.starredCollapsed) settleCollapsed(starredSection, ':scope > .model-library-list');
        else if (starredSection.classList.contains('collapsed')) this._expandLibrarySection(starredSection, 'starred');
      }
      root.querySelectorAll('.model-library-team:not(.model-library-starred):not(.model-search-team)').forEach(el => {
        if (collapsedTeams.has(String(el.getAttribute('data-team-id')))) settleCollapsed(el, '.model-library-team-content');
      });
      const teamMap = new Map();
      for (const t of this._libraryData?.teams || []) teamMap.set(String(t.team_id), t);
      root.querySelectorAll('.model-library-provider').forEach(el => {
        const key = `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`;
        if (!expandedProviders.has(key)) {
          settleCollapsed(el, '.model-library-list');
          return;
        }
        this._expandLibrarySection(el, 'provider');
        const team = teamMap.get(String(el.getAttribute('data-team-id')));
        const provider = team?.providers?.find(p => String(p.provider_id) === String(el.getAttribute('data-provider-id')));
        if (team && provider) this._renderProviderModelsInto(el, provider, team);
      });
    },

    _renderLibraryMoveControls(type, id1, id2) {
      const enabled = this.libraryReorderMode || (this.librarySectionEditMode && (type === 'team' || type === 'provider'));
      if (!enabled) return '';
      const draggableAttr = `draggable="true" data-drag-type="${type}"`;
      const handle = this._libIcon('line.3.horizontal', 14);
      const label = escapeHtml(t('拖拽调整顺序'));
      if (type === 'team') {
        return `<span class="library-drag-handle" ${draggableAttr} data-team-id="${escapeHtml(String(id1))}" title="${label}" onclick="event.stopPropagation()">${handle}</span>`;
      }
      if (type === 'provider') {
        return `<span class="library-drag-handle" ${draggableAttr} data-team-id="${escapeHtml(String(id1))}" data-provider-id="${escapeHtml(String(id2))}" title="${label}" onclick="event.stopPropagation()">${handle}</span>`;
      }
      if (type === 'model') {
        return `<span class="library-drag-handle" ${draggableAttr} data-team-id="${escapeHtml(String(id1))}" data-provider-id="${escapeHtml(String(id2))}" title="${label}" onclick="event.stopPropagation()">${handle}</span>`;
      }
      return '';
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
