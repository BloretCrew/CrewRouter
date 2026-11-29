// public/js/app/model-library-04-render.js — extracted model library methods.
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
        if (!handle || !this.libraryReorderMode) { e.preventDefault(); return; }
        const type = handle.getAttribute('data-drag-type');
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
    },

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
        const resetCredits = q.rateLimitResetCredits?.available_count;
        const creditsHtml = (credits.hasCredits || credits.unlimited || credits.balance !== undefined || resetCredits !== undefined) ? `
          <div class="model-quota-credits">
            <span>Credits：${escapeHtml(credits.unlimited ? t('无限') : String(credits.balance ?? '0'))}</span>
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
                    ${periodPct == null ? t('未知') : usageBadge(periodPct)}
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
                  ${kTotal > 0 ? `<div style="font-size:11px;color:var(--muted-foreground);">${escapeHtml(String(kq.remaining ?? t('未知')))} / ${escapeHtml(String(kTotal))}</div>` : ''}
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
              <span class="ml-model-quota-remaining">${escapeHtml(String((agg || q).remaining ?? t('未知')))}</span>
              <span class="ml-model-quota-total">/ ${escapeHtml(String((agg || q).total ?? t('未知')))}</span>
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
              <span class="ml-collapse-icon" data-icon="chevron-down" aria-hidden="true"></span>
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
                    <span class="ml-collapse-icon" data-icon="chevron-down" aria-hidden="true"></span>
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
                    <button type="button" class="blora-button model-action-icon" data-variant="ghost" data-size="icon" data-icon="radio-tower" title="${t('检测连通性')}" aria-label="${t('检测连通性')}" onclick="event.stopPropagation();app.pingLibraryProvider('${this._jsString(provider.provider_id)}')"></button>
                    ${this._renderLibraryMoreMenu(providerMoreItems)}
                    <span class="ml-provider-model-count">${displayCount} 个模型</span>
                  </div>
                </div>
                <div class="model-library-list">
                    ${hasModels
                      ? `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">
                          <span class="placeholder-text">${provider.models.length} 个模型</span>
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
      // data-icon 按钮（测速等）在动态渲染后补上 Blora 图标
      window.bloraHydrateIcons?.(container);
      // page2-step2b：供应商默认展开，进页即加载模型卡片
      this._expandLibraryProvidersInitial(container);
    },

    async _expandLibraryProvidersInitial(container) {
      if (!container) return;
      const providerEls = Array.from(container.querySelectorAll('.model-library-provider:not(.collapsed)'));
      await Promise.all(providerEls.map(async (providerEl) => {
        const teamId = providerEl.getAttribute('data-team-id');
        const providerId = providerEl.getAttribute('data-provider-id');
        const { team, provider } = this._findLibraryTeamProvider(teamId, providerId);
        if (!team || !provider) return;
        if (!provider.models_loaded || provider.models_query_key !== this._getProviderModelsQueryKey(team, provider)) {
          await this._loadProviderModels(team, provider, providerEl, { page: 1, force: true });
        } else {
          this._renderProviderModelsInto(providerEl, provider, team);
        }
      }));
    },

    // 渲染单个模型库条目（供 renderModelLibrary 与按需加载复用）
    // Key 选择器沿用原 Blora 样式；控制台模型库走下面的原生版本

    _renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isKeyPicker = options.mode === 'keyPicker';
      let queueIndex = -1;
      let inQueue = false;
      if (isKeyPicker && this._keyModelPicker) {
        const assigned = this._keyModelPicker.assignedModelIds;
        if (assigned && typeof assigned.has === 'function') {
          inQueue = assigned.has(String(modelId));
        }
        if (Array.isArray(this._keyModelPicker.queue)) {
          queueIndex = this._keyModelPicker.queue.findIndex(m => String(m?.id) === String(modelId));
          if (queueIndex >= 0) inQueue = true;
        }
      }
      const isCurrent = (currentModel && String(currentModel.id) === String(modelId)) || inQueue;
      const modelMult = parseFloat(model.model_multiplier || 1.0);
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = options.onClick || `app.selectModel('${this._jsString(modelId)}')`;
      const providerTagHtml = options.showProvider === false
        ? ''
        : renderProviderNameTag(model.provider_name || model.provider, { tag: true });
      const subtitleHtml = options.subtitle || '';

      const testOk = model.test_ok;
      const testLatency = model.test_latency_ms;
      const testTps = model.test_tokens_per_second;
      const testTestedAt = model.test_tested_at;

      const testTpsText = this._formatTestTps(testTps);

      let testBadgeHtml = '';
      if (testOk === true) {
        const tpsText = testTpsText ? ` · ${testTpsText} t/s` : '';
        testBadgeHtml = `<span class="blora-badge model-test-badge pass" data-variant="success" data-tested-at="${escapeHtml(testTestedAt || '')}">${testLatency}ms${tpsText}</span>`;
      } else if (testOk === false) {
        testBadgeHtml = `<span class="blora-badge model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(testTestedAt || '')}">${t('失败')}</span>`;
      }

      const modelMoreItems = isKeyPicker ? [] : [
        { label: t('模型归因'), icon: 'test', onClick: `app.openModelTrace('${this._jsString(modelId)}')` },
        {
          label: t('测试'),
          icon: 'test',
          onClick: `app.testModel('${this._jsString(modelId)}')`
        },
        {
          label: isStarred ? t('取消星标') : t('星标此模型'),
          icon: isStarred ? 'star' : 'star-off',
          onClick: `app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})`
        },
        {
          label: isModelHidden ? t('取消隐藏') : t('隐藏此模型'),
          icon: isModelHidden ? 'eye' : 'eye-off',
          onClick: `app.hideLibraryModel('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isModelHidden ? 'false' : 'true'})`
        },
        ...(isOwner ? [
          { type: 'divider' },
          {
            label: t('编辑'),
            onClick: `app.showEditModelModal('${this._jsString(modelId)}')`
          },
          {
            label: t('发布'),
            onClick: `app.publishModel('${this._jsString(modelId)}')`
          },
          {
            label: t('删除'),
            className: 'danger',
            onClick: `app.deleteUserModel('${this._jsString(modelId)}')`
          }
        ] : [])
      ];

      return `
      <div class="model-library-item ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-variant="hover" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            ${isKeyPicker ? '' : `<button type="button" class="blora-button model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})">${this._libIcon(isStarred ? 'star.fill' : 'star', 14)}</button>`}
            ${safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="this.remove()">` : ''}
            <span>${escapeHtml(model.name)}</span>
            <div class="model-item-badges">
              ${testBadgeHtml}
              ${providerTagHtml}
              ${subtitleHtml}
              ${model.series ? `<span class="blora-badge" data-variant="neutral">${escapeHtml(model.series)}</span>` : ''}
              ${isOwner ? '<span class="blora-badge" data-variant="info">' + t('我的') + '</span>' : ''}
              ${isModelHidden ? '<span class="blora-badge" data-variant="neutral">' + t('已隐藏') + '</span>' : ''}
            </div>
          </div>
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          <div class="model-library-item-price">
            <span class="model-price-item">
              <span class="model-price-label">倍率</span>
              <span class="model-price-value">×${modelMult.toFixed(2)}</span>
            </span>
          </div>
          ${isKeyPicker ? '' : `<div class="trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>`}
          ${this._renderModelUptimeSlot(modelId, model.name)}
        </div>
        <div class="model-library-item-actions">
          ${isKeyPicker ? '' : this._renderLibraryMoveControls('model', team.team_id, providerId)}
          ${isProviderDisabled
            ? '<button type="button" class="blora-button model-action-disabled" data-variant="secondary" data-size="sm" disabled>' + t('供应商已禁用') + '</button>'
            : isKeyPicker
              ? (queueIndex >= 0
                ? `<span class="blora-tag model-action-bound" data-variant="primary" title="${t('再次点击可移出队列')}">${t('队列 #')}${queueIndex + 1}</span>`
                : '<button type="button" class="blora-button model-action-primary" data-variant="secondary" data-size="sm">' + t('加入队列') + '</button>')
            : `
              ${isOwner
                ? ''
                : isCurrent
                  ? '<button type="button" class="blora-button model-action-bound" data-variant="secondary" data-size="sm" disabled>' + t('已绑定') + '</button>'
                  : '<button type="button" class="blora-button model-action-primary" data-variant="primary" data-size="sm">' + t('绑定') + '</button>'}
            `}
          ${isKeyPicker ? '' : this._renderLibraryMoreMenu(modelMoreItems)}
        </div>
      </div>
      `;
    },

    _renderModelLibraryItem(model, team, currentModel, isProviderDisabled, options = {}) {
      if (options.mode === 'keyPicker') return this._renderKeyPickerModelItem(model, team, currentModel, isProviderDisabled, options);
      if (!model) return '';
      const isOwner = !!(team?.is_personal && this.user && model.created_by === this.user.id);
      const modelId = model.model_id || model.id;
      if (modelId == null || modelId === '') return '';
      const isKeyPicker = options.mode === 'keyPicker';
      let queueIndex = -1;
      let inQueue = false;
      if (isKeyPicker && this._keyModelPicker) {
        const assigned = this._keyModelPicker.assignedModelIds;
        if (assigned && typeof assigned.has === 'function') {
          inQueue = assigned.has(String(modelId));
        }
        if (Array.isArray(this._keyModelPicker.queue)) {
          queueIndex = this._keyModelPicker.queue.findIndex(m => String(m?.id) === String(modelId));
          if (queueIndex >= 0) inQueue = true;
        }
      }
      const isCurrent = (currentModel && String(currentModel.id) === String(modelId)) || inQueue;
      const modelMult = parseFloat(model.model_multiplier || 1.0);
      const isModelHidden = !!model.is_hidden;
      const isStarred = !!model.is_starred;
      const providerId = model.provider_id || model.provider || '';
      const teamId = team?.team_id || model.team_id || '';
      const onClick = options.onClick || `app.selectModel('${this._jsString(modelId)}')`;
      const providerTagHtml = options.showProvider === false
        ? ''
        : this._mlClass(renderProviderNameTag(model.provider_name || model.provider, { tag: true }));
      const subtitleHtml = options.subtitle || '';

      const testOk = model.test_ok;
      const testLatency = model.test_latency_ms;
      const testTps = model.test_tokens_per_second;
      const testTestedAt = model.test_tested_at;

      const testTpsText = this._formatTestTps(testTps);

      let testBadgeHtml = '';
      if (testOk === true) {
        const tpsText = testTpsText ? ` · ${testTpsText} t/s` : '';
        testBadgeHtml = `<span class="blora-tag ml-model-test-badge pass" data-variant="neutral" data-tested-at="${escapeHtml(testTestedAt || '')}">${testLatency}ms${tpsText}</span>`;
      } else if (testOk === false) {
        testBadgeHtml = `<span class="blora-tag ml-model-test-badge fail" data-variant="danger" data-tested-at="${escapeHtml(testTestedAt || '')}">${t('失败')}</span>`;
      }

      const modelMoreItems = isKeyPicker ? [] : [
        ...(isProviderDisabled ? [] : [isCurrent ? { label: t('已绑定'), disabled: true } : { label: t('绑定到当前 Key'), onClick }]),
        { label: t('模型归因'), icon: 'test', onClick: `app.openModelTrace('${this._jsString(modelId)}')` },
        {
          label: t('测试'),
          icon: 'test',
          onClick: `app.testModel('${this._jsString(modelId)}')`
        },
        {
          label: isStarred ? t('取消星标') : t('星标此模型'),
          icon: isStarred ? 'star' : 'star-off',
          onClick: `app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})`
        },
        {
          label: isModelHidden ? t('取消隐藏') : t('隐藏此模型'),
          icon: isModelHidden ? 'eye' : 'eye-off',
          onClick: `app.hideLibraryModel('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isModelHidden ? 'false' : 'true'})`
        },
        ...(isOwner ? [
          { type: 'divider' },
          {
            label: t('编辑'),
            onClick: `app.showEditModelModal('${this._jsString(modelId)}')`
          },
          {
            label: t('发布'),
            onClick: `app.publishModel('${this._jsString(modelId)}')`
          },
          {
            label: t('删除'),
            className: 'danger',
            onClick: `app.deleteUserModel('${this._jsString(modelId)}')`
          }
        ] : [])
      ];

      return `
      <div class="model-library-item ${isCurrent ? 'selected' : ''} ${isProviderDisabled ? 'model-disabled' : ''} ${isModelHidden ? 'model-hidden' : ''} ${isStarred ? 'model-starred' : ''}" data-model-id="${escapeHtml(modelId)}" data-team-id="${escapeHtml(teamId)}" data-provider-id="${escapeHtml(providerId)}" data-variant="hover" ${isProviderDisabled ? '' : `onclick="${onClick}"`}>
        <div class="model-library-item-info">
          <div class="model-library-item-name">
            ${isKeyPicker ? '' : `<button type="button" class="blora-button ml-model-star-btn ${isStarred ? 'starred' : ''}" data-variant="ghost" data-size="icon" title="${isStarred ? t('取消星标') : t('星标此模型')}" aria-label="${isStarred ? t('取消星标') : t('星标此模型')}" aria-pressed="${isStarred ? 'true' : 'false'}" onclick="event.stopPropagation();app.toggleLibraryStar('${this._jsString(teamId)}', '${this._jsString(providerId)}', '${this._jsString(modelId)}', ${isStarred ? 'false' : 'true'})" data-icon="star"></button>`}
            ${safeHttpUrl(model.series_icon_url) ? `<img class="ml-model-series-icon" src="${escapeHtml(safeHttpUrl(model.series_icon_url))}" alt="" onerror="this.remove()">` : ''}
            <span class="ml-model-name">${escapeHtml(model.name || model.id || '')}</span>
          </div>
          <div class="ml-model-item-badges">
            ${testBadgeHtml}
            ${providerTagHtml ? `<span class="blora-tag" data-variant="neutral">${providerTagHtml}</span>` : ''}
            ${subtitleHtml ? `<span class="blora-tag" data-variant="neutral">${subtitleHtml}</span>` : ''}
            ${model.series && model.series !== (model.provider_name || model.provider) ? `<span class="blora-tag" data-variant="neutral">${escapeHtml(model.series)}</span>` : ''}
            ${isOwner ? '<span class="blora-tag" data-variant="neutral">' + t('我的') + '</span>' : ''}
            ${isModelHidden ? '<span class="blora-tag" data-variant="warning">' + t('已隐藏') + '</span>' : ''}
          </div>
          ${model.description ? `<div class="model-library-item-desc">${escapeHtml(model.description)}</div>` : ''}
          <div class="model-library-item-price">
            <span class="ml-model-price-item">
              <span class="ml-model-price-label">倍率</span>
              <span class="ml-model-price-value">×${modelMult.toFixed(2)}</span>
            </span>
          </div>
          ${isKeyPicker ? '' : `<div class="ml-trace-latest" data-trace-latest="${escapeHtml(modelId)}"></div>`}
          ${this._renderLibraryUptime(modelId, model.name, null, { compact: true })}
        </div>
        <div class="model-library-item-actions">
          ${isKeyPicker ? '' : this._renderLibraryMoveControls('model', team.team_id, providerId)}
          ${isProviderDisabled
            ? '<button type="button" class="blora-button model-action-disabled" data-variant="ghost" data-size="sm" disabled>' + t('供应商已禁用') + '</button>'
            : isKeyPicker
              ? (queueIndex >= 0
                ? `<button type="button" class="model-action-bound" title="${t('再次点击可移出队列')}">${t('队列 #')}${queueIndex + 1}</button>`
                : '<button type="button" class="model-action-primary">' + t('加入队列') + '</button>')
            : ''}
          ${isKeyPicker ? '' : this._renderLibraryMoreMenu(modelMoreItems)}
        </div>
      </div>
      `;
    },

    _formatUptimeSlotLabel(dateStr, granularity) {
      if (!dateStr) return '';
      try {
        const d = new Date(dateStr);
        if (Number.isNaN(d.getTime())) return String(dateStr);
        if (granularity === '15m' || granularity === 'hour') {
          return CRTime.formatTime(d);
        }
        return CRTime.formatDate(d);
      } catch (_) {
        return String(dateStr);
      }
    },

    _isUptimeTimeGranularity(granularity, slotLen) {
      return granularity === '15m' || granularity === 'hour' || (slotLen != null && slotLen > 31);
    },

    _purgeStaleUptimeCache() {
      if (!this._uptimeCacheFetchedAt) return;
      if (Date.now() - this._uptimeCacheFetchedAt > this._uptimeCacheTtlMs) {
        this._uptimeCache = {};
        this._uptimeCacheFetchedAt = 0;
      }
    },

    _renderModelUptimeSlot(modelId, modelName) {
      this._purgeStaleUptimeCache();
      const cached = this._uptimeCache && this._uptimeCache[modelId];
      const nameAttr = escapeHtml(modelName || modelId || '');
      const idAttr = escapeHtml(modelId || '');
      if (cached) {
        return this._renderModelUptimeCompact(modelId, modelName, cached);
      }
      const n = this._uptimeSlotCount || 96;
      return `<div class="model-uptime" data-uptime-model="${idAttr}" data-uptime-name="${nameAttr}" title="${t('加载调用状态...')}" onclick="event.stopPropagation();app.showModelUptimeDetailFromEl(this)">
        <div class="model-uptime-spark">${Array(n).fill('<span class="model-uptime-bar none"></span>').join('')}</div>
        <span class="model-uptime-pct">—</span>
      </div>`;
    },

    // 在线率 → fill 变体；Outage / &lt;99% 破例用 ml-uptime-danger 覆盖（不用 Blora danger 变体）

    _libraryUptimeFillState(summary) {
      const label = summary?.label || '';
      if (label === 'Normal') return { variant: 'success', danger: false };
      if (label === 'Degraded') return { variant: 'info', danger: false };
      if (label === 'Outage') return { variant: '', danger: true };
      if (label === 'No data' || !summary || summary.uptime_pct == null) return { variant: 'neutral', danger: false };
      const pct = Number(summary.uptime_pct);
      if (!Number.isFinite(pct)) return { variant: 'neutral', danger: false };
      if (pct >= 99.5) return { variant: 'success', danger: false };
      if (pct >= 99.0) return { variant: 'info', danger: false };
      return { variant: '', danger: true };
    },

    // 控制台模型库：细进度条 + 右侧数值

    _renderLibraryUptime(modelId, modelName, summary, opts = {}) {
      // page2-step2b：在线率是 24h 时间线（每 15 分钟一格），不是单条进度条
      const pctNum = summary?.uptime_pct == null ? null : Number(summary.uptime_pct);
      const pct = pctNum == null ? '—' : `${pctNum.toFixed(2)}%`;
      const n = this._uptimeSlotCount || 96;
      const spark = Array.isArray(summary?.spark) ? summary.spark.slice(-n) : [];
      let slots = spark.length < n ? Array(n - spark.length).fill('none').concat(spark) : spark;
      // 模型卡宽度有限：每 4 格（1 小时）合并成一格，取最差状态
      const group = opts.compact ? 4 : 1;
      if (group > 1) {
        const rank = { none: 0, ok: 1, degraded: 2, outage: 3 };
        const merged = [];
        for (let i = 0; i < slots.length; i += group) {
          const chunk = slots.slice(i, i + group);
          const real = chunk.filter(x => x && x !== 'none');
          merged.push(real.length ? real.reduce((a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a)) : 'none');
        }
        slots = merged;
      }
      const allowed = new Set(['ok', 'degraded', 'outage', 'none']);
      const slotMs = 15 * 60 * 1000;
      const end = Math.floor(Date.now() / slotMs) * slotMs;
      const label = { ok: t('正常'), degraded: t('降级'), outage: t('故障'), none: t('无数据') };
      const hhmm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const segs = slots.map((st, i) => {
        const k = allowed.has(st) ? st : 'none';
        const span = slotMs * group;
        const from = new Date(end + slotMs - (slots.length - i) * span);
        const to = new Date(from.getTime() + span);
        return `<span class="blora-tooltip ml-uptime-seg-wrap" tabindex="-1"><span class="ml-uptime-seg" data-status="${k}"></span><span class="blora-tooltip__bubble" role="tooltip">${hhmm(from)}–${hhmm(to)} · ${escapeHtml(label[k])}</span></span>`;
      }).join('');
      const { danger } = this._libraryUptimeFillState(summary);
      return `<div class="ml-model-uptime ml-uptime-timeline${danger ? ' is-danger' : ''}" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" onclick="event.stopPropagation();app.showModelUptimeDetailFromEl(this)">
        <div class="ml-uptime-track" role="img" aria-label="${escapeHtml(t('近 24 小时调用状态'))} ${escapeHtml(pct)}">${segs}</div>
        <div class="ml-uptime-axis"><span>${escapeHtml(t('24 小时前'))}</span><span class="ml-uptime-axis-end">${!opts.compact && this._libraryIsDemo ? `<span class="blora-tag ml-demo-tag" data-variant="neutral">${t('示例数据')}</span>` : ''}<span>${escapeHtml(t('现在'))}</span></span></div>
        <span class="ml-uptime-meta"><span class="ml-model-uptime-pct">${escapeHtml(pct)}</span></span>
      </div>`;
    },

    _renderModelUptimeCompact(modelId, modelName, summary) {
      const spark = Array.isArray(summary?.spark) ? summary.spark : [];
      const n = this._uptimeSlotCount || 96;
      const bars = spark.length ? spark.slice(-n) : Array(n).fill('none');
      const barHtml = bars
        .map(s => `<span class="model-uptime-bar ${escapeHtml(s || 'none')}"></span>`)
        .join('');
      const pct = summary?.uptime_pct == null ? '—' : `${Number(summary.uptime_pct).toFixed(2)}%`;
      const label = summary?.label || 'No data';
      let checkClass = 'muted';
      if (label === 'Normal') checkClass = '';
      else if (label === 'Degraded') checkClass = 'warn';
      else if (label === 'Outage') checkClass = 'bad';
      const checkSvg = label === 'No data'
        ? ''
        : `<span class="model-uptime-check ${checkClass}" title="${escapeHtml(label)}">${this._libIcon('checkmark', 10)}</span>`;
      return `<div class="model-uptime" data-uptime-model="${escapeHtml(modelId)}" data-uptime-name="${escapeHtml(modelName || modelId || '')}" title="${t('近 24 小时调用可用率（每 15 分钟）· 点击查看详情')}" onclick="event.stopPropagation();app.showModelUptimeDetailFromEl(this)">
        <div class="model-uptime-spark">${barHtml}</div>
        <span class="model-uptime-pct">${escapeHtml(pct)}</span>
        ${checkSvg}
      </div>`;
    },

    showModelUptimeDetailFromEl(el) {
      if (!el) return;
      const modelId = el.getAttribute('data-uptime-model') || '';
      const modelName = el.getAttribute('data-uptime-name') || modelId;
      return this.showModelUptimeDetail(modelId, modelName);
    },

    async _loadModelUptimeForIds(modelIds) {
      const ids = [...new Set((modelIds || []).filter(Boolean).map(String))];
      if (!ids.length) return;
      this._purgeStaleUptimeCache();
      if (!this._uptimeCache) this._uptimeCache = {};
      const missing = ids.filter(id => !this._uptimeCache[id]);
      if (!missing.length) {
        this._applyUptimeCacheToDom(ids);
        return;
      }
      const batchSize = 50;
      for (let i = 0; i < missing.length; i += batchSize) {
        const batch = missing.slice(i, i + batchSize);
        try {
          const res = await fetch(`/api/user/models/uptime?ids=${encodeURIComponent(batch.join(','))}&days=${this._uptimeDays}`);
          if (!res.ok) continue;
          const data = await res.json();
          const items = data.items || {};
          for (const id of batch) {
            this._uptimeCache[id] = items[id] || {
              uptime_pct: null, label: 'No data', total_success: 0, total_fail: 0, spark: []
            };
          }
          this._uptimeCacheFetchedAt = Date.now();
        } catch (e) {
          console.warn(t('[uptime] 批量加载失败'), e);
        }
      }
      this._applyUptimeCacheToDom(ids);
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
