// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    renderModelLibrary(libraryData, currentModel) {
      const container = document.getElementById('modelLibraryContent');

      // 无 API Key 时优先引导创建（仍展示模型列表时在绑定栏提示）
      const noKeys = !this._libraryKeys || this._libraryKeys.length === 0;
      // Key 全部被关闭时，引导动作是去启用而不是去创建
      const keyCtaHtml = noKeys
        ? `<button type="button" onclick="app.navigateTo('apiKeys')">${this._libraryNoAiKeys ? t('去配置 AI 权限') : this._libraryAllKeysClosed ? t('去启用 API Key') : t('创建 API Key')}</button>`
        : '';

      const starredModels = libraryData.starred_models || [];
      const starredHtml = this._renderStarredModelsSection(starredModels, currentModel);

      // 检查是否有 Team
      if ((!libraryData.teams || libraryData.teams.length === 0) && !starredModels.length) {
        setHTML(container, `
          <div class="model-library-empty">
            <blora-empty title="${escapeHtml(t('暂无可用模型'))}" description="${escapeHtml(t('请联系管理员添加模型或加入 Team，也可添加自己的供应商'))}"></blora-empty>
            <div class="model-library-empty-actions">
              ${keyCtaHtml}
              <button type="button" onclick="app.showAddProviderModal()">${t('添加供应商')}</button>
              <button type="button" onclick="app.navigateTo('myUpstream')">${t('管理我的上游')}</button>
            </div>
          </div>
        `);
        return;
      }

      // 检查是否有模型
      const hasModels = (libraryData.teams || []).some(t => t.providers && t.providers.length > 0);
      if (!hasModels && !starredModels.length) {
        setHTML(container, `
          <div class="model-library-empty">
            <blora-empty title="${escapeHtml(t('暂无可用模型'))}" description="${escapeHtml(t('可调整筛选，或添加自己的上游供应商导入模型'))}"></blora-empty>
            <div class="model-library-empty-actions">
              ${keyCtaHtml}
              <button type="button" onclick="app.showAddProviderModal()">${t('添加供应商')}</button>
            </div>
          </div>
        `);
        return;
      }

      // 渲染 Team/Provider/Model 层级结构
      // 默认折叠所有供应商，模型明细在展开供应商时按需加载
      setHTML(container, starredHtml + (libraryData.teams || []).map((team, teamIndex) => {
        if (!team.providers || team.providers.length === 0) {
          return '';
        }

        return `
          <div class="model-library-team" data-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleTeam(${teamIndex})">
              <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              ${this._renderLibraryMoveControls('team', team.team_id)}
              <span class="ml-header-spacer"></span>
              ${this._renderLibraryMoreMenu([
                {
                  label: t('测试全部'),
                  icon: 'test',
                  onClick: `app.testTeamModels('${this._jsString(team.team_id)}')`
                }
              ], { variant: 'secondary' })}
            </div>

            <div class="model-library-team-content">
            ${team.providers.map((provider, providerIndex) => {
              const isProviderDisabled = provider.provider_enabled === false;
              const isProviderHidden = !!provider.is_hidden;
              const providerKey = `${team.team_id}::${provider.provider_id}`;
              const hasModels = provider.models_loaded && provider.models && provider.models.length > 0;
              const displayCount = this.libraryShowHidden
                ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
                : (provider.visible_model_count != null ? provider.visible_model_count
                  : (provider.model_count != null
                    ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
                    : (provider.models ? provider.models.length : 0)));
              const providerMoreItems = [
                {
                  label: t('测试'),
                  icon: 'test',
                  onClick: `app.testProviderModels('${this._jsString(team.team_id)}', '${this._jsString(provider.provider_id)}')`
                },
                {
                  label: isProviderHidden ? t('取消隐藏') : t('隐藏此供应商'),
                  icon: isProviderHidden ? 'eye' : 'eye-off',
                  onClick: `app.hideLibraryProvider('${this._jsString(team.team_id)}', '${this._jsString(provider.provider_id)}', ${isProviderHidden ? 'false' : 'true'})`
                }
              ];
              return `
              <div class="model-library-provider ${isProviderDisabled ? 'provider-disabled' : ''} ${isProviderHidden ? 'provider-hidden' : ''}" data-provider-index="${teamIndex}-${providerIndex}" data-team-id="${escapeHtml(String(team.team_id))}" data-provider-id="${escapeHtml(String(provider.provider_id))}" style="${isProviderDisabled ? 'position:relative;' : ''}">
                ${isProviderDisabled ? '<div class="provider-disabled-overlay"></div>' : ''}
                <div class="model-library-provider-header" onclick="app.toggleProvider(${teamIndex}, ${providerIndex})">
                  <div class="model-library-provider-title">
                    <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                    ${this._mlClass(renderProviderNameTag(provider.provider_name, { tag: false }))}
                    ${this._renderLibraryTestSummaryTag(provider)}
                    ${(provider.tags || []).map(t =>
                      `<span class="blora-tag" data-variant="info">${escapeHtml(t.name)}</span>`
                    ).join('')}
                    ${this._renderLibraryMoveControls('provider', team.team_id, provider.provider_id)}
                    ${isProviderDisabled ? '<span class="blora-tag" data-variant="danger">' + t('已禁用') + '</span>' : ''}
                    ${isProviderHidden ? '<span class="blora-tag" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
                  </div>
                  <div class="model-library-provider-actions">
                    ${this._providerHasFailures(provider) ? `<span class="ml-provider-fail-text">${t('失败')}</span>` : ''}
                    <span class="lib-ping" data-provider-id="${escapeHtml(String(provider.provider_id))}"></span>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('检测连通性')}" aria-label="${t('检测连通性')}" onclick="event.stopPropagation();app.pingLibraryProvider('${this._jsString(provider.provider_id)}')"><span data-fluent-icon="plug-connected-20-regular" data-fluent-size="20" aria-hidden="true"></span></button>
                    ${this._renderLibraryMoreMenu(providerMoreItems)}
                    <span class="ml-provider-model-count">${displayCount} ${t('个模型')}</span>
                  </div>
                </div>
                <div class="ml-provider-quota-summary" data-provider-quota-summary data-provider-id="${escapeHtml(String(provider.provider_id))}" hidden></div>
                <div class="model-library-list">
                    ${hasModels
                      ? `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                          <span class="placeholder-text">${provider.models.length} ${t('个模型')}</span>
                        </div>`
                      : `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                          <span class="placeholder-text">${provider.models_loaded ? t('该供应商下暂无模型') : t('加载中…')}</span>
                        </div>`}
                </div>
              </div>
            `;}).join('')}
            </div>
          </div>
        `;
      }).join(''));
      // 动态渲染后补齐 Fluent 图标
      window.FluentIcons?.mount(container);
      window.CrewRouterQuotaStats?.syncSummaries?.('user');
      // page2-step2b：供应商默认展开，进页即加载模型卡片
      this._expandLibraryProvidersInitial(container);
      this.refreshModelTestResults?.();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
