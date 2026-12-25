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
      window.CrewRouterQuotaStats?.setProviderSummaries?.('user', providers || []);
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
        const quota = latest || p.quota;
        const failed = !!p.error || ['failed', 'error'].includes(p.status);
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
                    ${kCurrent == null ? t('未知') : usageBadge(Math.max(0, Math.min(100, kCurrent)))}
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
          </article>`;
      }).join(''));
      grid.querySelectorAll('[data-quota-provider]').forEach(button => button.addEventListener('click', () => {
        window.CrewRouterQuotaStats?.open('user', button.dataset.quotaProvider);
      }));
      window.CrewRouterQuotaStats?.refresh('user');
    },

    _mlCreateFromHtml(markup) {
      if (!this._mlTemplate) this._mlTemplate = document.createElement('template');
      this._mlTemplate.innerHTML = markup;
      return this._mlTemplate.content.firstElementChild;
    },

    // Keyed 子节点协调：签名未变的节点原样保留，避免 innerHTML 整树重建、回流与图标重复挂载
    _mlBatchCreateNodes(markups) {
      if (!this._mlTemplate) this._mlTemplate = document.createElement('template');
      this._mlTemplate.innerHTML = markups.join('');
      return Array.from(this._mlTemplate.content.children);
    },

    _mlReconcileList(parent, specs) {
      if (!parent || typeof parent.insertBefore !== 'function') return [];
      const oldChildren = Array.from(parent.children || []);
      const pools = new Map();
      for (let i = 0; i < oldChildren.length; i++) {
        const el = oldChildren[i];
        const key = el._mlKey || `__other:${i}`;
        let list = pools.get(key);
        if (!list) { list = []; pools.set(key, list); }
        list.push(el);
      }

      const resolved = new Array(specs.length);
      const kept = new Set();
      const pending = [];
      for (let i = 0; i < specs.length; i++) {
        const spec = specs[i];
        if (!spec) { resolved[i] = null; continue; }
        const pool = pools.get(spec.key);
        let node = pool && pool.length ? pool.shift() : null;
        if (node && node._mlSig !== spec.sig) node = null;
        if (!node) {
          pending.push(i);
          continue;
        }
        kept.add(node);
        resolved[i] = node;
      }

      if (pending.length) {
        const markups = pending.map(i => {
          const h = specs[i].html;
          return typeof h === 'function' ? h() : h;
        });
        const created = this._mlBatchCreateNodes(markups);
        for (let k = 0; k < pending.length; k++) {
          const i = pending[k];
          const node = created[k];
          if (!node) continue;
          node._mlKey = specs[i].key;
          node._mlSig = specs[i].sig;
          kept.add(node);
          resolved[i] = node;
        }
      }

      for (const el of oldChildren) {
        if (!kept.has(el) && el.parentNode === parent) el.remove();
      }
      let nextNode = null;
      for (let i = resolved.length - 1; i >= 0; i--) {
        const node = resolved[i];
        if (!node) continue;
        if (node.parentNode !== parent || node.nextSibling !== nextNode) {
          parent.insertBefore(node, nextNode);
        }
        nextNode = node;
      }
      if (pending.length && window.FluentIcons?.mount) window.FluentIcons.mount(parent);
      return resolved;
    },

    _renderLibraryProviderTitleHtml(provider, isProviderDisabled, isProviderHidden, team) {
      return `
                    <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                    ${this._mlClass(renderProviderNameTag(provider.provider_name, { tag: false }))}
                    ${this._renderLibraryTestSummaryTag(provider)}
                    ${(provider.tags || []).map(tg =>
                      `<span class="blora-tag" data-variant="info">${escapeHtml(tg.name)}</span>`
                    ).join('')}
                    ${this._renderLibraryMoveControls('provider', team.team_id, provider.provider_id)}
                    ${isProviderDisabled ? '<span class="blora-tag" data-variant="danger">' + t('已禁用') + '</span>' : ''}
                    ${isProviderHidden ? '<span class="blora-tag" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
                `;
    },

    _renderLibraryProviderBlockHtml(team, provider, teamIndex, providerIndex) {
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
      return `
              <div class="model-library-provider collapsed ${isProviderDisabled ? 'provider-disabled' : ''} ${isProviderHidden ? 'provider-hidden' : ''}" data-provider-index="${teamIndex}-${providerIndex}" data-team-id="${escapeHtml(String(team.team_id))}" data-provider-id="${escapeHtml(String(provider.provider_id))}" style="${isProviderDisabled ? 'position:relative;' : ''}">
                ${isProviderDisabled ? '<div class="provider-disabled-overlay"></div>' : ''}
                <div class="model-library-provider-header" onclick="app.toggleProvider(${teamIndex}, ${providerIndex})">
                  <div class="model-library-provider-title">
                    ${this._renderLibraryProviderTitleHtml(provider, isProviderDisabled, isProviderHidden, team)}
                  </div>
                  <div class="model-library-provider-actions">
                    <span class="lib-ping" data-provider-id="${escapeHtml(String(provider.provider_id))}"></span>
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" title="${t('检测连通性')}" aria-label="${t('检测连通性')}" onclick="event.stopPropagation();app.pingLibraryProvider('${this._jsString(provider.provider_id)}')"><span data-fluent-icon="plug-connected-20-regular" data-fluent-size="20" aria-hidden="true"></span></button>
                    ${this._renderLibraryMoreMenuTrigger({ kind: 'provider' })}
                    <span class="ml-provider-model-count">${displayCount} ${t('个模型')}</span>
                  </div>
                </div>
                <div class="ml-provider-quota-summary" data-provider-quota-summary data-provider-id="${escapeHtml(String(provider.provider_id))}" hidden></div>
                <div class="model-library-list" aria-hidden="true">
                    <div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                        <span class="placeholder-text">${hasModels ? `${provider.models.length} ${t('个模型')}` : (provider.models_loaded ? t('该供应商下暂无模型') : t('加载中…'))}</span>
                    </div>
                </div>
              </div>`;
    },

    _syncProviderHeaderDom(providerEl, team, provider, teamIndex, providerIndex) {
      const providerIndexText = `${teamIndex}-${providerIndex}`;
      if (providerEl.dataset.providerIndex !== providerIndexText) providerEl.dataset.providerIndex = providerIndexText;
      const header = providerEl.querySelector(':scope > .model-library-provider-header');
      const onclickText = `app.toggleProvider(${teamIndex}, ${providerIndex})`;
      if (header && header.getAttribute('onclick') !== onclickText) header.setAttribute('onclick', onclickText);

      const isProviderDisabled = provider.provider_enabled === false;
      const isProviderHidden = !!provider.is_hidden;
      const displayCount = this.libraryShowHidden
        ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
        : (provider.visible_model_count != null ? provider.visible_model_count
          : (provider.model_count != null
            ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
            : (provider.models ? provider.models.length : 0)));
      const summary = provider.test_summary || {};
      const headerSig = [
        provider.provider_name, isProviderDisabled ? 1 : 0, isProviderHidden ? 1 : 0,
        displayCount, this.libraryReorderMode ? 1 : 0, this.libraryShowHidden ? 1 : 0,
        (provider.tags || []).map(tg => `${tg.id}:${tg.name}`).join(','),
        summary.tested, summary.success, summary.failed, summary.untested, summary.total,
        summary.avg_latency_ms, summary.avg_tokens_per_second, summary.latest_tested_at
      ].join('|');
      if (providerEl._mlHeaderSig !== headerSig) {
        const title = providerEl.querySelector('.model-library-provider-title');
        if (title) {
          setHTML(title, this._renderLibraryProviderTitleHtml(provider, isProviderDisabled, isProviderHidden, team));
          if (window.FluentIcons?.mount) window.FluentIcons.mount(title);
        }
        providerEl.classList.toggle('provider-disabled', isProviderDisabled);
        providerEl.classList.toggle('provider-hidden', isProviderHidden);
        if (isProviderDisabled) {
          if (!providerEl.querySelector(':scope > .provider-disabled-overlay')) {
            providerEl.insertAdjacentHTML('afterbegin', '<div class="provider-disabled-overlay"></div>');
          }
        } else {
          providerEl.querySelector(':scope > .provider-disabled-overlay')?.remove();
        }
        providerEl._mlHeaderSig = headerSig;
      }

      const countEl = providerEl.querySelector('.ml-provider-model-count');
      if (countEl) {
        const text = `${displayCount} ${t('个模型')}`;
        if (countEl.textContent !== text) countEl.textContent = text;
      }
    },

    _mlProviderCount(provider) {
      return this.libraryShowHidden
        ? (provider.model_count != null ? provider.model_count : (provider.models ? provider.models.length : 0))
        : (provider.visible_model_count != null ? provider.visible_model_count
          : (provider.model_count != null
            ? Math.max((provider.model_count || 0) - (provider.hidden_model_count || 0), 0)
            : (provider.models ? provider.models.length : 0)));
    },

    _mlRenderProviderListPlaceholder(pEl, provider, teamId, providerId) {
      const listEl = pEl.querySelector('.model-library-list');
      if (!listEl) return;
      const text = provider.models_loaded
        ? (this.librarySearch || this.librarySeriesFilter !== 'all' || this.libraryTestFilter !== 'all' ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型'))
        : t('加载中…');
      const html = `<div class="model-library-placeholder" data-placeholder="${escapeHtml(`${teamId}::${providerId}`)}"><span class="placeholder-text">${escapeHtml(text)}</span></div>`;
      if (listEl._mlPlaceholderHtml === html && listEl.querySelector('.model-library-placeholder')) return;
      setHTML(listEl, html);
      listEl._mlPlaceholderHtml = html;
      listEl._mlListSig = '';
    },

    _mlSyncProviderContent(pEl, filteredTeam, filteredProvider, teamIndex, providerIndex) {
      const teamId = filteredTeam.team_id;
      const providerId = filteredProvider.provider_id;
      this._syncProviderHeaderDom(pEl, filteredTeam, filteredProvider, teamIndex, providerIndex);
      const orig = this._findLibraryTeamProvider ? this._findLibraryTeamProvider(teamId, providerId) : null;
      const srcTeam = orig?.team || filteredTeam;
      const srcProvider = orig?.provider || filteredProvider;
      if (filteredProvider.models_loaded && srcProvider.models_loaded) {
        this._renderProviderModelsInto(pEl, { ...srcProvider, models: filteredProvider.models }, srcTeam);
      } else if (!srcProvider.models_loaded) {
        this._mlRenderProviderListPlaceholder(pEl, filteredProvider, teamId, providerId);
      } else {
        this._renderProviderModelsInto(pEl, filteredProvider, srcTeam);
      }
    },

    _mlStarredCardSpecs(starredModels, currentModel) {
      return (starredModels || []).map(model => {
        const team = {
          team_id: model.team_id,
          team_name: model.team_name,
          is_personal: model.is_personal
        };
        const isDisabled = model.provider_enabled === false;
        const subtitle = model.team_name ? `<span>${escapeHtml(model.team_name)}</span>` : '';
        const sig = this._mlCardSig(model, team, currentModel, isDisabled, { subtitle });
        return {
          key: `m:${model.team_id}::${model.model_id || model.id}`,
          sig,
          html: () => this._renderModelLibraryItem(model, team, currentModel, isDisabled, { subtitle })
        };
      });
    },

    _mlSyncStarredSection(sectionEl, starredModels, currentModel) {
      if (!sectionEl) return;
      sectionEl._mlKey = '__starred__';
      sectionEl._mlSig = '__starred__';
      const specs = this._mlStarredCardSpecs(starredModels, currentModel);
      const listEl = sectionEl.querySelector('.model-library-list');
      if (listEl) this._mlReconcileList(listEl, specs);
      const badge = sectionEl.querySelector('.blora-badge');
      if (badge && badge.textContent !== String(starredModels.length)) badge.textContent = String(starredModels.length);
      const countEl = sectionEl.querySelector('.ml-provider-model-count');
      const countText = `${starredModels.length} ${t('个模型')}`;
      if (countEl && countEl.textContent !== countText) countEl.textContent = countText;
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
        this._syncLibraryLazyMenuRestore?.();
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
        this._syncLibraryLazyMenuRestore?.();
        return;
      }

      // 无真实 DOM 环境（单元测试桩）时走原有字符串整体写入
      if (!container || typeof container.insertBefore !== 'function' || typeof document?.createElement !== 'function' || typeof this._mlReconcileList !== 'function') {
        setHTML(container, (starredModels.length ? this._renderStarredModelsSection(starredModels, currentModel) : '') + (libraryData.teams || []).map((team, teamIndex) => {
          if (!team.providers || team.providers.length === 0) return '';
          return `
          <div class="model-library-team" data-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleTeam(${teamIndex})">
              <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              ${this._renderLibraryMoveControls('team', team.team_id)}
              <span class="ml-header-spacer"></span>
              ${this._renderLibraryMoreMenu([{ label: t('测试全部'), icon: 'test', onClick: `app.testTeamModels('${this._jsString(team.team_id)}')` }], { variant: 'secondary' })}
            </div>
            <div class="model-library-team-content">
              ${team.providers.map((provider, providerIndex) => this._renderLibraryProviderBlockHtml(team, provider, teamIndex, providerIndex)).join('')}
            </div>
          </div>`;
        }).join(''));
        window.FluentIcons?.mount(container);
        window.CrewRouterQuotaStats?.syncSummaries?.('user');
        this.refreshModelTestResults?.();
        return;
      }

      // 增量结构协调：按 key 复用 Team / 供应商外框，折叠态与已渲染列表自然保留
      const teams = (libraryData.teams || []).filter(team => team.providers && team.providers.length > 0);
      const sectionSpecs = [];
      if (starredModels.length) {
        sectionSpecs.push({
          key: '__starred__',
          sig: '__starred__',
          html: () => this._renderStarredModelsSection(starredModels, currentModel)
        });
      }
      teams.forEach((team, teamIndex) => {
        const teamHeaderInner = () => `
              <span class="ml-collapse-icon" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge" data-variant="neutral">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
              ${this._renderLibraryMoveControls('team', team.team_id)}
              <span class="ml-header-spacer"></span>
              ${this._renderLibraryMoreMenuTrigger({ kind: 'team' })}
          `;
        sectionSpecs.push({
          key: `team:${team.team_id}`,
          sig: '__team_outer__',
          team,
          teamIndex,
          teamHeaderInner,
          html: () => `
          <div class="model-library-team" data-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleTeam(${teamIndex})">${teamHeaderInner()}</div>
            <div class="model-library-team-content"></div>
          </div>`
        });
      });

      const resolvedSections = this._mlReconcileList(container, sectionSpecs);
      let starredEl = null;
      for (let i = 0; i < resolvedSections.length; i++) {
        const sectionEl = resolvedSections[i];
        const spec = sectionSpecs[i];
        if (spec.key === '__starred__') {
          starredEl = sectionEl;
          this._mlSyncStarredSection(sectionEl, starredModels, currentModel);
          continue;
        }
        const { team, teamIndex } = spec;
        if (sectionEl.dataset.teamIndex !== String(teamIndex)) sectionEl.dataset.teamIndex = String(teamIndex);
        const header = sectionEl.querySelector(':scope > .model-library-team-header');
        if (header) {
          const onclickText = `app.toggleTeam(${teamIndex})`;
          if (header.getAttribute('onclick') !== onclickText) header.setAttribute('onclick', onclickText);
          const teamHeaderSig = `${team.team_name}|${team.is_personal ? 1 : 0}|${team.is_default ? 1 : 0}|${this.libraryReorderMode ? 1 : 0}`;
          if (sectionEl._mlTeamHeaderSig !== teamHeaderSig) {
            setHTML(header, spec.teamHeaderInner());
            window.FluentIcons?.mount?.(header);
            sectionEl._mlTeamHeaderSig = teamHeaderSig;
          }
        }
        const content = sectionEl.querySelector(':scope > .model-library-team-content');
        if (content) {
          const providerSpecs = team.providers.map((provider, providerIndex) => ({
            key: `${team.team_id}::${provider.provider_id}`,
            sig: '__provider_outer__',
            provider,
            providerIndex,
            html: () => this._renderLibraryProviderBlockHtml(team, provider, teamIndex, providerIndex)
          }));
          const resolvedProviders = this._mlReconcileList(content, providerSpecs);
          for (let j = 0; j < resolvedProviders.length; j++) {
            this._mlSyncProviderContent(resolvedProviders[j], team, providerSpecs[j].provider, teamIndex, providerSpecs[j].providerIndex);
          }
        }
      }
      this._mlStarredEl = starredEl;
      this._syncLibraryLazyMenuRestore?.();
      this._scheduleIdleMultiplierBubbles?.();
      window.CrewRouterQuotaStats?.syncSummaries?.('user');
      this.refreshModelTestResults?.();
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
