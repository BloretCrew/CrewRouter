// public/js/app/model-library-04-render.js — extracted model-render methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadProviderQuota() {
      setBloraState('providerQuotaGrid', 'loading');
      const grid = document.getElementById('providerQuotaGrid');
      if (grid && !(this._providerQuotaLoadedOnce)) {
        setHTML(grid, '<div class="model-quota-loading library-inline-loading" role="status"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>' + t('正在加载供应商额度缓存...') + '</span></div>');
      }
      const section = document.getElementById('providerQuotaSection');
      if (section && !(this._providerQuotaLoadedOnce)) section.style.display = 'block';
      try {
        const quotaRes = await fetch('/api/user/providers/quota');
        if (!quotaRes.ok) throw new Error(`${t('额度接口异常 (')}${quotaRes.status})`);
        const quotaData = await quotaRes.json();
        this._providerQuotaLoadedOnce = true;
        this.renderProviderQuota(quotaData.providers || []);
        setBloraState('providerQuotaGrid', (quotaData.providers || []).length ? 'success' : 'empty');
      } catch (e) {
        setBloraState('providerQuotaGrid', 'error');
        console.warn(t('加载供应商额度失败:'), e);
      }
    },

    _setQuotaRefreshLoading(loading) {
      const button = document.getElementById('providerQuotaRefreshBtn');
      if (!button) return;
      button.classList.toggle('is-loading', loading);
      if (loading) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
      button.disabled = loading;
      const label = loading ? t('正在刷新供应商额度，请稍候...') : t('刷新额度');
      button.setAttribute('aria-label', label);
      button.title = label;
    },

    async refreshProviderQuota() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      this._setQuotaRefreshLoading(true);
      const section = document.getElementById('providerQuotaSection');
      if (section) section.style.display = 'block';
      try {
        const quotaRes = await fetch('/api/user/providers/quota/refresh', { method: 'POST' });
        if (!quotaRes.ok) throw new Error(`${t('额度接口异常 (')}${quotaRes.status})`);
        const quotaData = await quotaRes.json();
        this._providerQuotaLoadedOnce = true;
        this.renderProviderQuota(quotaData.providers || []);
        setBloraState('providerQuotaGrid', (quotaData.providers || []).length ? 'success' : 'empty');
      } catch (e) {
        console.warn(t('刷新供应商额度失败:'), e);
      } finally {
        this._setQuotaRefreshLoading(false);
      }
    },

    _startQuotaBackgroundRefresh() {
      if (this._quotaRefreshPromise) return this._quotaRefreshPromise;
      if (!document.getElementById('providerQuotaGrid')) return null;
      this._setQuotaRefreshLoading(true);
      this._quotaRefreshPromise = fetch('/api/user/providers/quota/refresh', { method: 'POST' })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          const data = await res.json();
          this._providerQuotaLoadedOnce = true;
          this.renderProviderQuota(data.providers || []);
        })
        .catch((e) => { console.warn(t('后台刷新供应商额度失败:'), e); })
        .finally(() => {
          this._setQuotaRefreshLoading(false);
          this._quotaRefreshPromise = null;
        });
      return this._quotaRefreshPromise;
    },

    formatQuotaResetTime(resetAt) {
      if (!resetAt) return '';
      const target = new Date(resetAt);
      if (Number.isNaN(target.getTime())) return `${t('重置于')}${resetAt}`;
      const diff = target.getTime() - Date.now();
      if (diff <= 0) return t('即将重置');
      const minutes = Math.floor(diff / 60000);
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      const restMinutes = minutes % 60;
      if (days > 0) return `${days}${t('天')}${hours}${t('小时后重置')}`;
      if (hours > 0) return `${hours}${t('小时')}${restMinutes}${t('分钟后重置')}`;
      return `${Math.max(1, restMinutes)}${t('分钟后重置')}`;
    },

    renderProviderQuota(providers) {
      const section = document.getElementById('providerQuotaSection');
      const grid = document.getElementById('providerQuotaGrid');
      if (!section || !grid) return;

      if (!providers.length) {
        section.style.display = 'none';
        return;
      }

      const usageBadge = (pct) => {
        const variant = pct >= 90 ? 'danger' : pct >= 70 ? 'warning' : 'success';
        return `<span>${t('已用')} ${pct}%</span>`;
      };
      const progressBar = (pct, label) => `<progress class="model-quota-progress" max="100" value="${Math.max(0, Math.min(100, Number(pct) || 0))}" aria-label="${escapeHtml(label)}"></progress>`;

      section.style.display = 'block';
      setHTML(grid, providers.map(p => {
        const providerId = escapeHtml(String(p.id ?? p.provider_id ?? ''));
        const historyLink = `<button type="button" class="ml-model-quota-name quota-history-title" data-quota-provider="${providerId}" aria-label="${escapeHtml(t('查看额度历史：{name}', { name: p.name }))}">${escapeHtml(p.name)}</button>`;
        const latest = p.latest_valid_quota || p.last_valid_quota || p.latest_valid?.quota;
        const lastValidAt = p.last_valid_at || p.latest_valid?.observed_at || p.observed_at;
        const quota = latest || p.quota;
        const failed = !!p.error || ['failed', 'error'].includes(p.status);
        const stateHtml = `<div class="ml-model-quota-updated">${failed ? t('最近查询失败，保留上次有效值') : p.status === 'stale' ? t('已过期') : p.status === 'partial' ? t('部分成功') : ''}${lastValidAt ? ' · ' + t('最后有效观测') + ' ' + escapeHtml(this._formatQuotaCheckedAt(lastValidAt)) : ''}</div>`;
        if (failed && !quota) {
          return `
            <article class="ml-model-quota-card error">
              <div class="ml-model-quota-header">
                ${historyLink}
                <span>${t('查询失败')}</span>
              </div>
              ${historyLink}
            </article>`;
        }

        const q = quota || {};
        const keyEntries = Array.isArray(p.keys) ? p.keys.filter(k => k && (k.ok || k.error || k.quota)) : [];
        const agg = p.aggregated || q.aggregated || null;
        const total = parseFloat(q.total) || 0;
        const used = parseFloat(q.used) || 0;
        const periods = Array.isArray(q.periods) ? q.periods : [];
        const rawPercent = q.currentPercent ?? periods.find(period => period.key === 'current_period')?.percent;
        const currentPercent = rawPercent == null || rawPercent === '' ? NaN : Number(rawPercent);
        const pct = Number.isFinite(currentPercent)
          ? Math.round(currentPercent)
          : (total > 0 && q.used != null ? Math.round(used / total * 100) : null);

        const credits = q.credits || {};
        const formatQuotaNumber = (value) => {
          if (value == null || value === '') return t('未知');
          const number = Number(value);
          return Number.isFinite(number) ? number.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : String(value);
        };
        const resetCredits = q.rateLimitResetCredits?.available_count;
        const creditsHtml = (credits.hasCredits || credits.unlimited || credits.balance !== undefined || resetCredits !== undefined) ? `
          <div class="model-quota-credits">
            <span>Credits：${escapeHtml(credits.unlimited ? t('无限') : formatQuotaNumber(credits.balance ?? '0'))}</span>
            ${resetCredits !== undefined ? `${'<span>' + t('可手动重置：')}${escapeHtml(String(resetCredits))}${t('次')}</span>` : ''}
          </div>` : '';

        const periodHtml = periods.length ? `
          <div class="model-quota-periods">
            ${periods.map(period => {
              const periodPct = period.percent == null || period.percent === '' ? null : Math.max(0, Math.min(100, Number(period.percent)));
              const periodLabel = period.label || period.key || t('额度');
              const resetTitle = period.resetsAt ? CRTime.formatTime(period.resetsAt) : '';
              const periodRange = period.startsAt || period.resetsAt
                ? `${period.startsAt ? this.formatQuotaResetTime(period.startsAt) : ''}${period.startsAt && period.resetsAt ? t(' 至 ') : ''}${period.resetsAt ? this.formatQuotaResetTime(period.resetsAt) : t('未知')}`
                : '';
              return `
                <div class="model-quota-period">
                  <div class="ml-model-quota-period-header">
                    <span>${escapeHtml(periodLabel)}</span>
                    ${periodPct == null ? t('未知') : usageBadge(Math.round(periodPct))}
                  </div>
                  ${periodPct == null ? '' : progressBar(periodPct, periodLabel)}
                  ${periodRange ? `<div class="model-quota-period-reset" title="${escapeHtml(resetTitle)}">${t('周期：')}${escapeHtml(periodRange)}</div>` : ''}
                </div>`;
            }).join('')}
          </div>` : `
          <div class="model-quota-period">
            <div class="ml-model-quota-period-header">
              <span>${t('额度')}</span>
              ${pct == null ? `<span>${t('未知')}</span>` : usageBadge(Math.min(pct, 100))}
            </div>
            ${pct == null ? '' : progressBar(pct, t('额度'))}
          </div>`;

        // 多 Key 供应商：逐 Key 分块展示；balance 单位优先用服务端聚合值
        const keysHtml = keyEntries.length > 1 ? `
          <div class="model-quota-keys">
            ${keyEntries.map(key => {
              const kq = key.quota || {};
              const kTotal = parseFloat(kq.total) || 0;
              const kUsed = parseFloat(kq.used) || 0;
              const kPct = kTotal > 0 && kq.used != null ? Math.min(100, Math.round(kUsed / kTotal * 100)) : null;
              const keyLabel = key.label || key.masked_key || `${t('Key')} ${key.index + 1}`;
              if (!key.ok && !key.quota) {
                return `
                  <div class="model-quota-key" style="opacity:0.75;">
                    <div class="ml-model-quota-period-header">
                      <span><code style="font-size:11px;">${escapeHtml(keyLabel)}</code></span>
                      <span>${t('查询失败')}</span>
                    </div>
                    ${key.error ? `<div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;" title="${escapeHtml(key.error)}">${escapeHtml(key.error.length > 60 ? key.error.slice(0, 60) + '…' : key.error)}</div>` : ''}
                  </div>`;
              }
              const kRaw = kq.currentPercent ?? kPct;
              const kCurrent = kRaw == null || kRaw === '' ? null : Number(kRaw);
              return `
                <div class="model-quota-key">
                  <div class="ml-model-quota-period-header">
                    <span><code style="font-size:11px;">${escapeHtml(keyLabel)}</code></span>
                    ${!key.ok ? `<span>${t('最近查询失败，保留上次有效值')}</span>` : ''}${kCurrent == null ? t('未知') : usageBadge(Math.max(0, Math.min(100, kCurrent)))}
                  </div>
                  ${kCurrent == null ? '' : progressBar(Math.max(0, Math.min(100, kCurrent)), keyLabel)}
                  ${kTotal > 0 ? `<div style="font-size:11px;color:var(--muted-foreground);">${escapeHtml(formatQuotaNumber(kq.remaining))} / ${escapeHtml(formatQuotaNumber(kTotal))}</div>` : ''}
                </div>`;
            }).join('')}
          </div>` : '';

        return `
          <article class="ml-model-quota-card">
            <div class="ml-model-quota-header">
              ${historyLink}
              ${q.planName ? `<span class="ml-model-quota-plan">${escapeHtml(q.planName)}</span>` : ''}
              ${keyEntries.length > 1 ? `<span class="ml-model-quota-plan">${t('共')} ${keyEntries.length} ${t('个 Key')}</span>` : ''}
            </div>
            ${periods.length ? periodHtml : `
            <div class="ml-model-quota-numbers">
              <span class="ml-model-quota-remaining">${escapeHtml(formatQuotaNumber((agg || q).remaining))}</span>
              <span class="ml-model-quota-total">/ ${escapeHtml(formatQuotaNumber((agg || q).total))}</span>
            </div>
            ${periodHtml}`}
            ${keysHtml}
            ${creditsHtml}
            ${stateHtml}

          </article>`;
      }).join(''));
      grid.querySelectorAll('[data-quota-provider]').forEach(button => button.addEventListener('click', () => {
        window.CrewRouterQuotaStats?.open('user', button.dataset.quotaProvider);
      }));
      window.CrewRouterQuotaStats?.refresh('user');
    },

    _formatQuotaCheckedAt(value) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      return d.toLocaleString('zh-CN', { hour12: false });
    },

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
              <div class="model-library-provider collapsed ${isProviderDisabled ? 'provider-disabled' : ''} ${isProviderHidden ? 'provider-hidden' : ''}" data-provider-index="${teamIndex}-${providerIndex}" data-team-id="${escapeHtml(String(team.team_id))}" data-provider-id="${escapeHtml(String(provider.provider_id))}" style="${isProviderDisabled ? 'position:relative;' : ''}">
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
                <div class="model-library-list" aria-hidden="true">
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
      // 供应商默认折叠；模型明细仅在用户展开时加载。
      this.refreshModelTestResults?.();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
