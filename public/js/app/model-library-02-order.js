// public/js/app/model-library-02-order.js — extracted model library methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _canUseLibraryReorderMode() {
      return !this.librarySearch &&
        this.libraryProviderFilter === 'all' &&
        this.librarySeriesFilter === 'all' &&
        this.libraryTestFilter === 'all' &&
        this.librarySort === 'default';
    },

    _ensureLibraryReorderControls() {
      // 排序/隐藏控件已放入「更多」菜单（console.html），此处仅同步状态
      const sortSelect = document.getElementById('librarySort');
      const defaultOption = sortSelect?.querySelector('blora-option[value="default"]');
      if (defaultOption) defaultOption.textContent = t('默认 / 自定义排序');
      this._updateLibraryHiddenButtons();
      this._updateLibraryReorderButtons();
    },

    toggleLibraryMoreDropdown(event) {
      event?.stopPropagation();
      document.querySelector('#libraryMoreDropdown blora-dropdown')?.toggle?.();
    },

    closeLibraryMoreDropdown() {
      document.querySelector('#libraryMoreDropdown blora-dropdown')?.close?.();
    },

    toggleLibraryMoreFilters() {
      const panel = document.getElementById('libraryAdvancedFilters');
      const stickyPanel = document.getElementById('libraryStickyAdvancedFilters');
      // 以主面板当前状态为准（若缺失则看悬浮栏）
      const currentlyOpen = panel
        ? panel.style.display !== 'none'
        : (stickyPanel?.classList.contains('is-open') || stickyPanel?.style.display === 'flex');
      this._setLibraryMoreFiltersOpen(!currentlyOpen);
    },

    _setLibraryMoreFiltersOpen(open) {
      const shouldOpen = !!open;
      const panel = document.getElementById('libraryAdvancedFilters');
      const stickyPanel = document.getElementById('libraryStickyAdvancedFilters');
      if (panel) panel.style.display = shouldOpen ? 'flex' : 'none';
      if (stickyPanel) {
        stickyPanel.style.display = shouldOpen ? 'flex' : 'none';
        stickyPanel.classList.toggle('is-open', shouldOpen);
        stickyPanel.setAttribute('aria-hidden', shouldOpen ? 'false' : 'true');
      }
      for (const id of ['libraryMoreFiltersBtn', 'libraryStickyMoreFiltersBtn']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        const highlight = shouldOpen || this._hasLibraryAdvancedFiltersActive();
        btn.setAttribute('aria-pressed', highlight ? 'true' : 'false');

        this._setLibraryMoreFiltersLabel(btn, shouldOpen ? t('收起筛选') : t('更多筛选'));
        btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
      }
    },

    _hasLibraryAdvancedFiltersActive() {
      return (this.librarySeriesFilter && this.librarySeriesFilter !== 'all')
        || (this.libraryTestFilter && this.libraryTestFilter !== 'all')
        || (this.libraryProviderTagFilter && this.libraryProviderTagFilter !== 'all')
        || (this.librarySort && this.librarySort !== 'default');
    },

    _updateLibraryMoreFiltersButtons() {
      const open = document.getElementById('libraryAdvancedFilters')?.style.display !== 'none'
        || document.getElementById('libraryStickyAdvancedFilters')?.classList.contains('is-open');
      for (const id of ['libraryMoreFiltersBtn', 'libraryStickyMoreFiltersBtn']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        const highlight = open || this._hasLibraryAdvancedFiltersActive();
        // Blora 按钮没有自定义高亮 class：用 aria-pressed + variant 表达筛选生效态
        btn.setAttribute('aria-pressed', highlight ? 'true' : 'false');

        if (!open) this._setLibraryMoreFiltersLabel(btn, t('更多筛选'));
      }
    },

    _countLibraryHidden() {
      let providers = 0;
      let models = 0;
      for (const team of this._libraryData?.teams || []) {
        for (const p of team.providers || []) {
          if (p.is_hidden) providers++;
          if (p.hidden_model_count != null) models += p.hidden_model_count;
          else if (p.models_loaded) models += (p.models || []).filter(m => m.is_hidden).length;
        }
      }
      return { providers, models, total: providers + models };
    },

    _updateLibraryHiddenButtons() {
      // 「更多」菜单为 blora-dropdown，标签随状态整体重绘
      this._renderLibraryHeaderMoreMenu();
    },

    toggleLibraryShowHidden() {
      this.libraryShowHidden = !this.libraryShowHidden;
      this._updateLibraryHiddenButtons();
      // 切换后已加载供应商的查询键变化，需要强制重载模型列表
      for (const team of this._libraryData?.teams || []) {
        for (const p of team.providers || []) {
          if (p.models_loaded) {
            p.models_loaded = false;
            p.models_query_key = null;
          }
        }
      }
      this.filterAndRenderModelLibrary();
    },

    async clearLibraryHidden() {
      if (!await confirm(t('确定清除全部隐藏偏好吗？已隐藏的供应商和模型将全部恢复显示。'))) return;
      try {
        const res = await fetch('/api/user/model-library/hidden?scope=all', { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('清除失败'));
        this.libraryShowHidden = false;
        await this.loadModelLibrary();
        this.showToast(t('已清除全部隐藏偏好'), 'success');
      } catch (e) {
        this.showToast(e.message || t('清除失败'), 'error');
      }
    },

    async _setLibraryHidden(scope, payload) {
      const res = await fetch('/api/user/model-library/hidden', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, ...payload })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('操作失败'));
      return data;
    },

    async hideLibraryProvider(teamId, providerId, hidden = true) {
      if (this._librarySavingHidden) return;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      if (!provider) return;

      const prevHidden = !!provider.is_hidden;
      provider.is_hidden = !!hidden;
      this._librarySavingHidden = true;
      this.filterAndRenderModelLibrary();
      this._updateLibraryHiddenButtons();
      try {
        await this._setLibraryHidden('provider', { teamId, providerId, hidden: !!hidden });
        this.showToast(hidden ? `${t('已隐藏供应商「')}${provider.provider_name}」` : `${t('已显示供应商「')}${provider.provider_name}」`, 'success');
      } catch (e) {
        provider.is_hidden = prevHidden;
        this.filterAndRenderModelLibrary();
        this._updateLibraryHiddenButtons();
        this.showToast(e.message || t('操作失败'), 'error');
      } finally {
        this._librarySavingHidden = false;
      }
    },

    async hideLibraryModel(teamId, providerId, modelId, hidden = true) {
      if (this._librarySavingHidden) return;

      // 全局搜索结果中的模型可能尚未进入树状缓存
      let team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      let provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      let model = provider?.models?.find(m => String(m.model_id || m.id) === String(modelId));
      if (!model && this._libraryGlobalSearchResults?.models) {
        model = this._libraryGlobalSearchResults.models.find(m => String(m.model_id || m.id) === String(modelId));
      }
      // 树状缓存未命中时，直接调接口（搜索结果场景）
      if (!provider || !model) {
        this._librarySavingHidden = true;
        try {
          await this._setLibraryHidden('model', { teamId, providerId, modelId, hidden: !!hidden });
          const name = model?.name || modelId;
          this.showToast(hidden ? `${t('已隐藏模型「')}${name}」` : `${t('已显示模型「')}${name}」`, 'success');
          this.filterAndRenderModelLibrary();
          this._updateLibraryHiddenButtons();
        } catch (e) {
          this.showToast(e.message || t('操作失败'), 'error');
        } finally {
          this._librarySavingHidden = false;
        }
        return;
      }

      const prevHidden = !!model.is_hidden;
      const prevHiddenCount = provider.hidden_model_count || 0;
      const prevVisibleCount = provider.visible_model_count != null
        ? provider.visible_model_count
        : Math.max((provider.model_count || 0) - prevHiddenCount, 0);

      model.is_hidden = !!hidden;
      if (hidden && !prevHidden) {
        provider.hidden_model_count = prevHiddenCount + 1;
        provider.visible_model_count = Math.max(prevVisibleCount - 1, 0);
      } else if (!hidden && prevHidden) {
        provider.hidden_model_count = Math.max(prevHiddenCount - 1, 0);
        provider.visible_model_count = prevVisibleCount + 1;
      }

      this._librarySavingHidden = true;
      this.filterAndRenderModelLibrary();
      this._updateLibraryHiddenButtons();
      try {
        await this._setLibraryHidden('model', { teamId, providerId, modelId, hidden: !!hidden });
        this.showToast(hidden ? `${t('已隐藏模型「')}${model.name}」` : `${t('已显示模型「')}${model.name}」`, 'success');
      } catch (e) {
        model.is_hidden = prevHidden;
        provider.hidden_model_count = prevHiddenCount;
        provider.visible_model_count = prevVisibleCount;
        this.filterAndRenderModelLibrary();
        this._updateLibraryHiddenButtons();
        this.showToast(e.message || t('操作失败'), 'error');
      } finally {
        this._librarySavingHidden = false;
      }
    },

    _starredModelKey(teamId, providerId, modelId) {
      return `${teamId}::${providerId}::${modelId}`;
    },

    _applyLibraryStarState(teamId, providerId, modelId, starred, snapshot = null) {
      const match = (m) => String(m.model_id || m.id) === String(modelId)
        && String(m.provider_id || m.provider || providerId) === String(providerId)
        && String(m.team_id || teamId) === String(teamId);

      for (const team of this._libraryData?.teams || []) {
        if (String(team.team_id) !== String(teamId)) continue;
        for (const provider of team.providers || []) {
          if (String(provider.provider_id) !== String(providerId)) continue;
          for (const m of provider.models || []) {
            if (String(m.model_id || m.id) === String(modelId)) m.is_starred = !!starred;
          }
        }
      }

      if (this._libraryGlobalSearchResults?.models) {
        for (const m of this._libraryGlobalSearchResults.models) {
          if (match(m) || String(m.model_id || m.id) === String(modelId)) {
            if (String(m.team_id || teamId) === String(teamId)) m.is_starred = !!starred;
          }
        }
      }

      if (!this._libraryData) return;
      const list = Array.isArray(this._libraryData.starred_models) ? this._libraryData.starred_models : [];
      const key = this._starredModelKey(teamId, providerId, modelId);
      const next = list.filter(m => this._starredModelKey(m.team_id, m.provider_id || m.provider, m.model_id || m.id) !== key);
      if (starred) {
        const src = snapshot || list.find(m => this._starredModelKey(m.team_id, m.provider_id || m.provider, m.model_id || m.id) === key) || {};
        next.unshift({
          ...src,
          model_id: src.model_id || modelId,
          team_id: src.team_id || teamId,
          provider_id: src.provider_id || src.provider || providerId,
          is_starred: true
        });
      }
      this._libraryData.starred_models = next;
    },

    async toggleLibraryStar(teamId, providerId, modelId, starred) {
      if (this._librarySavingStar) return;
      const wantStar = !!starred;

      let snapshot = null;
      const team = (this._libraryData?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      const cached = provider?.models?.find(m => String(m.model_id || m.id) === String(modelId));
      const searched = this._libraryGlobalSearchResults?.models?.find(m =>
        String(m.model_id || m.id) === String(modelId)
        && String(m.team_id || teamId) === String(teamId)
      );
      const existingStar = (this._libraryData?.starred_models || []).find(m =>
        this._starredModelKey(m.team_id, m.provider_id || m.provider, m.model_id || m.id)
        === this._starredModelKey(teamId, providerId, modelId)
      );
      snapshot = cached || searched || existingStar || null;

      this._applyLibraryStarState(teamId, providerId, modelId, wantStar, snapshot ? {
        ...snapshot,
        team_id: teamId,
        team_name: snapshot.team_name || team?.team_name,
        provider_id: providerId,
        provider_name: snapshot.provider_name || provider?.provider_name
      } : {
        model_id: modelId,
        name: modelId,
        team_id: teamId,
        team_name: team?.team_name,
        provider_id: providerId,
        provider_name: provider?.provider_name
      });

      this._librarySavingStar = true;
      this.filterAndRenderModelLibrary();
      try {
        const res = await fetch('/api/user/model-library/star', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId, providerId, modelId, starred: wantStar })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('操作失败'));
        const name = snapshot?.name || modelId;
        this.showToast(wantStar ? `${t('已星标「')}${name}」` : `${t('已取消星标「')}${name}」`, 'success');
      } catch (e) {
        this._applyLibraryStarState(teamId, providerId, modelId, !wantStar, snapshot);
        this.filterAndRenderModelLibrary();
        this.showToast(e.message || t('操作失败'), 'error');
      } finally {
        this._librarySavingStar = false;
      }
    },

    _renderStarredModelsSection(starredModels, currentModel) {
      if (!starredModels || !starredModels.length) return '';
      const items = starredModels.map(model => {
        const team = {
          team_id: model.team_id,
          team_name: model.team_name,
          is_personal: model.is_personal
        };
        const isDisabled = model.provider_enabled === false;
        const subtitle = model.team_name ? `<span>${escapeHtml(model.team_name)}</span>` : '';
        return this._renderModelLibraryItem(model, team, currentModel, isDisabled, { subtitle });
      }).join('');

      return `
        <div class="model-library-team model-library-starred" data-starred-section="1">
          <div class="model-library-team-header ml-starred-header" onclick="this.parentElement.classList.toggle('collapsed')">
            <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            <span class="ml-model-star-heading-icon" data-fluent-icon="star-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            <h3>${t('已收藏')}</h3>
            <span class="blora-badge" data-variant="neutral">${starredModels.length}</span>
            <span class="ml-header-spacer"></span>
            <span class="ml-provider-model-count">${starredModels.length} ${t('个模型')}</span>
          </div>
          <div class="model-library-list ml-model-search-list">${items}</div>
        </div>`;
    },

    _updateLibraryReorderButtons() {
      this._renderLibraryHeaderMoreMenu();
      const toolbar = document.getElementById('libraryReorderToolbar');
      if (toolbar) toolbar.style.display = this.libraryReorderMode ? 'flex' : 'none';
      this._setLibraryReorderToolbarBusy(!!this._librarySavingOrder || !!this._libraryApplyingTestOrder);
    },

    _setLibraryReorderToolbarBusy(busy) {
      const toolbar = document.getElementById('libraryReorderToolbar');
      if (!toolbar) return;
      toolbar.querySelectorAll('button').forEach(btn => {
        btn.disabled = !!busy;
      });
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
