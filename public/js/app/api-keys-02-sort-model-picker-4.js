// public/js/app/api-keys-02-sort-model-picker.js — extracted key-tools methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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

      const routingGroups = (ctx.routingGroups || []).filter(group => {
        if (providerFilter !== 'all' && providerFilter !== '虚拟模型' && providerFilter !== t('虚拟模型') && providerFilter !== 'virtual-model') return false;
        if (search && !`${group.name} ${group.id}`.toLowerCase().includes(search)) return false;
        return true;
      });
      const filtered = {
        ...ctx.data,
        routingGroups,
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
      setBloraState('keyModelsContent', (filtered.routingGroups || []).length || filtered.teams.some(team => team.providers?.some(provider => (provider.models || []).length)) ? 'success' : 'empty');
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
        if (ctx.providerFilter && ctx.providerFilter !== 'all' && ctx.providerFilter !== '虚拟模型' && ctx.providerFilter !== t('虚拟模型') && ctx.providerFilter !== 'virtual-model') params.set('provider', ctx.providerFilter);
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
        const ql = (ctx.search || '').trim().toLowerCase();
        const matchedGroups = (ctx.routingGroups || []).filter(group => {
          if (ctx.providerFilter && ctx.providerFilter !== 'all' && ctx.providerFilter !== '虚拟模型' && ctx.providerFilter !== t('虚拟模型') && ctx.providerFilter !== 'virtual-model') return false;
          if (!ql) return true;
          return `${group.name} ${group.id}`.toLowerCase().includes(ql);
        });
        if (countEl) {
          countEl.hidden = false;
          countEl.textContent = `${t('找到')}${(data.pagination?.total ?? models.length) + matchedGroups.length}${t('个模型')}`;
        }
        if (!models.length && !matchedGroups.length) {
          setBloraState('keyModelsContent', 'empty');
          if (container) {
            setHTML(container, `<blora-empty title="${escapeHtml(t('没有符合条件的模型'))}"></blora-empty>`);
          }
          return;
        }
        const matchedGroupTeam = matchedGroups.length ? [{
          team_id: '__virtual_models__',
          team_name: t('虚拟模型'),
          models: matchedGroups
        }] : [];

        // 扁平结果：按 team 分组后直接列模型（不走供应商展开）
        const teamMap = new Map();
        if (matchedGroupTeam.length) teamMap.set('__virtual_models__', matchedGroupTeam[0]);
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
      const routingGroups = Array.isArray(libraryData.routingGroups) ? libraryData.routingGroups : [];
      const hasProviders = (libraryData.teams || []).some(team => team.providers && team.providers.length > 0);
      if ((!libraryData.teams || libraryData.teams.length === 0) && routingGroups.length === 0) {
        setBloraState('keyModelsContent', 'empty');
        setHTML(container, '<div class="empty-state" style="padding:48px 20px;text-align:center;"><p style="font-size:15px;color:var(--muted-foreground);margin:0;">' + t('暂无可用模型') + '</p></div>');
        return;
      }

      if (!hasProviders && routingGroups.length === 0) {
        setBloraState('keyModelsContent', 'empty');
        setHTML(container, '<div class="empty-state" style="padding:48px 20px;text-align:center;"><p style="font-size:15px;color:var(--muted-foreground);margin:0;">' + t('请尝试调整筛选条件') + '</p></div>');
        return;
      }

      const routingGroupsHtml = routingGroups.length
        ? `<div class="model-library-team rg-key-picker-team">
            <div class="model-library-team-header" style="cursor:default;">
              <span class="collapse-icon" data-fluent-icon="navigation-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3>${t('虚拟模型')}</h3>
              <span class="blora-badge team-badge" data-variant="info">${escapeHtml(t('虚拟模型'))}</span>
            </div>
            <div class="model-library-list">${routingGroups.map(group => {
              const queueIndex = (this._keyModelPicker?.queue || []).findIndex(m => String(m?.id) === String(group.id));
              const meta = group.routing_group || {};
              const autoBindMode = this._keyModelPicker?.autoBind === true;
              const badge = autoBindMode
                ? (queueIndex === 0
                  ? `<span class="blora-tag model-action-bound" data-variant="primary">${escapeHtml(t('当前绑定'))}</span>`
                  : `<button type="button" class="blora-button model-action-primary" data-variant="${queueIndex > 0 ? 'secondary' : 'primary'}" data-size="sm">${escapeHtml(t('绑定'))}</button>`)
                : (queueIndex >= 0
                  ? `<span class="blora-tag model-action-bound" data-variant="primary" title="${escapeHtml(t('再次点击可移出队列'))}">${escapeHtml(t('队列 #'))}${queueIndex + 1}</span>`
                  : `<button type="button" class="blora-button model-action-primary" data-variant="secondary" data-size="sm">${escapeHtml(t('加入队列'))}</button>`);
              return `<div class="model-library-item rg-key-picker-item ${queueIndex >= 0 ? 'selected' : ''}" data-model-id="${escapeHtml(group.id)}" onclick="app.selectKeyModelFromPicker('${this._jsString(group.id)}','${this._jsString(group.name || group.id)}')">
                  <div class="model-library-item-info">
                    <div class="model-library-item-name">
                      <span class="rg-key-picker-badge" data-fluent-icon="navigation-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                      <span>${escapeHtml(group.name || group.id)}</span>
                      <div class="model-item-badges">
                        <span class="blora-badge" data-variant="info">${escapeHtml(t('虚拟模型'))}</span>
                        <span class="blora-badge" data-variant="neutral">${escapeHtml(group.id)}</span>
                        <span class="blora-badge" data-variant="neutral">${escapeHtml(String(meta.member_count || 0))} ${escapeHtml(t('个成员'))}</span>
                      </div>
                    </div>
                    <div class="model-library-item-desc">${escapeHtml(group.description || '')}</div>
                  </div>
                  <div class="model-library-item-actions">${badge}</div>
                </div>`;
            }).join('')}</div>
          </div>`
        : '';

      setHTML(container, routingGroupsHtml + (libraryData.teams || []).map((team, teamIndex) => {
        if (!team.providers || team.providers.length === 0) return '';
        return `
          <div class="model-library-team" data-picker-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleKeyModelPickerTeam(${teamIndex})">
              <span class="collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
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
              <span class="collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              ${renderProviderNameTag(provider.provider_name)}
              ${this._renderProviderTestSummary(provider)}
              ${(provider.tags || []).map(t =>
                `<span class="blora-badge model-item-badge" data-variant="neutral" style="--badge-accent:${safeColor(t.color)};">${escapeHtml(t.name)}</span>`
              ).join('')}
              ${isProviderDisabled ? '<span class="blora-badge" data-variant="danger">' + t('已禁用') + '</span>' : ''}
            </div>
            <div class="model-library-provider-actions">
              <span class="provider-model-count">${totalCount} ${t('个模型')}</span>
            </div>
          </div>
          <div class="model-library-list">
            ${hasModels
              ? `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}"><span class="placeholder-text">${provider.models.length}${t('个模型')}</span></div>`
              : `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}"><span class="placeholder-text">${provider.models_loaded ? t('该供应商下暂无模型') : t('点击展开以加载模型')}</span></div>`}
          </div>
        </div>
      `;
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
