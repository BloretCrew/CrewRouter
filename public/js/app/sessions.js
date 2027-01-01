// public/js/app/sessions.js — 18 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _ensureSessionControlsBound() {
      if (this._sessionsFilterBar) return this._sessionsFilterBar;
      const host = document.getElementById('sessionsFilterHost');
      if (!host || typeof window.PageFilterBar !== 'function') return null;
      const bar = new window.PageFilterBar({
        container: host,
        t: (k) => t(k),
        sticky: false,
        hashPrefix: '#sessions',
        searchLabel: '搜索会话内容',
        searchPlaceholder: '搜索会话内容（消息全文与回复）...',
        defaults: { q: '', days: '7', source: '', pressure: '', sort: 'recent' },
        labels: { days: '时间', source: '客户端', pressure: '上下文压力' },
        quickChips: [
          { id: 'ss-1', key: 'days', value: '1', label: '最近 1 天', groupLabel: '时间' },
          { id: 'ss-7', key: 'days', value: '7', label: '最近 7 天', groupLabel: '时间' },
          { id: 'ss-30', key: 'days', value: '30', label: '最近 30 天', groupLabel: '时间' },
          { id: 'ss-crit', key: 'pressure', value: 'critical', label: '高压会话', groupLabel: '上下文压力' }
        ],
        sortOptions: [
          { value: 'recent', label: '最近活跃' },
          { value: 'tokens', label: 'Token 最多' },
          { value: 'requests', label: '请求最多' }
        ],
        advancedFields: [
          {
            key: 'source',
            label: '客户端来源',
            allLabel: '全部客户端',
            options: [
              { value: 'grok', label: 'Grok' },
              { value: 'codex', label: 'Codex' },
              { value: 'claude_code', label: 'Claude Code' },
              { value: 'opencode', label: 'OpenCode' },
              { value: 'qwen_code', label: 'Qwen Code' },
              { value: 'hermes', label: 'Hermes' },
              { value: 'openclaw', label: 'OpenClaw' },
              { value: 'deepseek_harness', label: 'DeepSeek Harness' },
              { value: 'blora_agent', label: 'Blora Agent' },
              { value: 'unknown', label: '未知/其他' }
            ]
          },
          {
            key: 'pressure',
            label: '上下文压力',
            allLabel: '全部压力',
            options: [
              { value: 'critical', label: '高压' },
              { value: 'warning', label: '注意' }
            ]
          }
        ],
        primaryExtraHtml: `<button type="button" class="blora-button" data-variant="outline" data-size="sm" onclick="app.loadSessions(app._sessionsPage || 1)" title="${t('刷新会话列表')}"><span data-fluent-icon="arrow-clockwise-16-regular" data-fluent-size="16" aria-hidden="true"></span><span>${t('刷新')}</span></button>`,
        onChange: (state, meta) => {
          const q = (state.q || '').trim();
          if (q) {
            this.runSessionsSearch();
          } else if (meta?.source === 'sort' || meta?.source === 'chip' && meta.key === 'pressure' || meta?.key === 'pressure') {
            this._renderCurrentSessionsList?.();
          } else {
            this.loadSessions(1);
          }
        }
      });
      bar.mount();
      this._sessionsFilterBar = bar;
      return bar;
    },

    _renderCurrentSessionsList() {
      const container = document.getElementById('sessionsList');
      if (!container || !Array.isArray(this._sessionsRawItems)) return;
      const st = this._sessionsFilterBar?.getState?.() || {};
      const pressure = st.pressure || '';
      const sort = st.sort || 'recent';
      let items = this._sessionsRawItems.filter(it => !pressure || it.pressureLevel === pressure);
      if (sort === 'tokens') items = [...items].sort((a, b) => Number(b.totalTokens || 0) - Number(a.totalTokens || 0));
      else if (sort === 'requests') items = [...items].sort((a, b) => Number(b.requestCount || 0) - Number(a.requestCount || 0));
      if (!items.length) {
        setBloraState('sessionsList', 'empty');
        setHTML(container, `<div class="session-list__notice"><blora-empty title="${escapeHtml(t('所选条件下暂无会话'))}"></blora-empty></div>`);
        return;
      }
      setHTML(container, items.map(item => this.renderSessionCard(item)).join(''));
      setBloraState('sessionsList', 'success');
    },

    async loadSessions(page = 1) {
      this._ensureSessionControlsBound();
      const st = this._sessionsFilterBar?.getState?.() || { q: '', days: '7', source: '' };
      if ((st.q || '').trim()) {
        await this.runSessionsSearch();
        return;
      }
      this._sessionsPage = Math.max(parseInt(page, 10) || 1, 1);
      const seq = this._sessionsLoadSeq = (this._sessionsLoadSeq || 0) + 1;
      const container = document.getElementById('sessionsList');
      if (!container) return;
      const searchWrap = document.getElementById('sessionsSearchResultsWrap');
      if (searchWrap) searchWrap.style.display = 'none';
      container.style.display = '';
      setBloraState('sessionsList', 'loading');
      setHTML(container, this._sessionLoadingHtml(t('加载会话...')));

      const days = (st.days || '7').trim();
      const source = (st.source || '').trim();
      const params = new URLSearchParams({ days, page: String(this._sessionsPage), pageSize: '20' });
      if (source) params.set('source', source);

      try {
        const res = await fetch(`/api/user/sessions?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._sessionsLoadSeq) return;

        const total = Number(data.total || 0);
        const totalPages = Math.ceil(total / (data.pageSize || 20)) || 1;
        this._sessionsFilterBar?.setResultCount(`${t('共')} ${total} ${t('个会话')}`);
        this._syncSessionsPagination(this._sessionsPage, totalPages);
        this._sessionsRawItems = data.items || [];
        this._renderCurrentSessionsList();
      } catch (error) {
        if (seq !== this._sessionsLoadSeq) return;
        setBloraState('sessionsList', 'error');
        setHTML(container, `<div class="session-list__notice"><blora-empty title="${escapeHtml(error.message || t('会话加载失败'))}"></blora-empty><button type="button" class="blora-button" onclick="app.loadSessions(${this._sessionsPage || 1})" data-variant="secondary" data-size="sm">${t('重试')}</button></div>`);
      }
    },

    _syncSessionsPagination(page, totalPages) {
      const pager = document.getElementById('sessionsPagination');
      const wrap = document.getElementById('sessionsPager');
      if (!pager) return;
      if (!pager.dataset.bound) {
        pager.dataset.bound = '1';
        pager.addEventListener('blora-change', (event) => {
          const next = Number(event.detail?.page);
          if (Number.isFinite(next) && next >= 1 && next !== this._sessionsPage) this.loadSessions(next);
        });
      }
      pager.setAttribute('total', String(Math.max(totalPages, 1)));
      pager.setAttribute('page', String(Math.max(page, 1)));
      if (wrap) wrap.hidden = totalPages <= 1;
    },

    _sessionLoadingHtml(text) {
      return `<div class="session-list__notice session-loading" role="status"><span class="blora-spinner" data-size="lg" aria-hidden="true"></span><span>${escapeHtml(text || t('加载中...'))}</span></div>`;
    },

    renderSessionCard(item) {
      const key = String(item.sessionKey || '');
      const keyAttr = key.replace(/'/g, '\\&#39;');
      const harnessMeta = this._usageRequestSourceMeta(item.harness);
      const cached = Number(item.totalCachedTokens || 0);
      const summaryBadge = item.summaryCreatedAt
        ? (item.summaryStale
          ? `<span class="blora-badge" data-variant="warning" title="${t('会话有新消息，点击查看并重新生成摘要')}">${t('摘要已过期')}${item.summaryNewRecords ? ` · +${item.summaryNewRecords}` : ''}</span>`
          : `<span class="blora-badge" data-variant="success" title="${t('最近更新')} ${escapeHtml(CRTime.formatTime(item.summaryCreatedAt))}">${t('缓存摘要')} · ${escapeHtml(this.formatRelativeTime(item.summaryCreatedAt))}</span>`)
        : '';
      const previewSource = item.summary || item.lastMessagePreview || '';
      const previewText = String(previewSource).split(/[。.!！？?\n]/)[0].slice(0, 60);
      const preview = previewText ? `<div class="session-card__preview" title="${escapeHtml(previewSource)}">${escapeHtml(previewText)}</div>` : '';
      const heading = String(item.title || '').trim() || `${key.slice(0, 18)}…`;
      const headingHtml = `<span class="session-card__key" title="${escapeHtml(key)}">${escapeHtml(heading)}</span>`;
      const pressureTitle = `${t('上下文压力')}${item.pressurePercent != null ? `: ${item.pressurePercent}%` : ''}${item.pressureWindow ? ` / ${item.pressureWindow}` : ''}${item.pressureWindowKnown === false ? ' (窗口未知，按默认值估算)' : ''}`;
      const pressureBadge = item.pressureLevel === 'critical'
        ? `<span class="blora-badge" data-variant="danger" title="${escapeHtml(pressureTitle)}">${t('高压')}${item.pressurePercent != null ? ` ${item.pressurePercent}%` : ''}${item.pressureWindowKnown === false ? ` <span class="session-window-unknown">${t('窗口未知')}</span>` : ''}</span>`
        : item.pressureLevel === 'warning'
          ? `<span class="blora-badge" data-variant="warning" title="${escapeHtml(pressureTitle)}">${t('注意')}${item.pressurePercent != null ? ` ${item.pressurePercent}%` : ''}${item.pressureWindowKnown === false ? ` <span class="session-window-unknown">${t('窗口未知')}</span>` : ''}</span>`
          : '';
      const range = `${escapeHtml(this.formatRelativeTime(item.firstSeen))} ${this._libIcon('arrow.right', 10)} ${escapeHtml(this.formatRelativeTime(item.lastSeen))}`;
      const cwdText = item.cwd ? `<div class="session-card__cwd" title="${escapeHtml(item.cwd)}">${this._libIcon('folder.fill', 12)} <span>${escapeHtml(String(item.cwd).slice(-80))}</span></div>` : '';
      const lastTool = item.lastToolName ? ` · ${t('最近')}: ${item.lastToolName}` : '';
      return `
        <button type="button" class="blora-card session-card" data-variant="hover" data-session-key="${escapeHtml(key)}" onclick="app.showSessionDetail('${keyAttr}')">
          <div class="session-card__body">
            <div class="session-card__title">
              ${this._harnessIconHtml(item.harness, 16)}
              <span class="session-card__harness">${escapeHtml(harnessMeta.label)}</span>
              ${headingHtml}
            </div>
            ${cwdText}
            ${preview}
            <div class="session-card-meta">
              <span class="session-card__range">${range}</span>
              <span>${Number(item.requestCount || 0)} ${t('次请求')} · ${Number(item.toolCallCount || 0)} ${t('工具调用')}${escapeHtml(lastTool)}</span>
            </div>
          </div>
          <div class="session-card__badges">
            <span class="blora-badge" data-variant="neutral" title="${t('总 Token')}">${this._formatBigNumber(Number(item.totalTokens || 0))}</span>
            ${cached ? `<span class="blora-badge" data-variant="success" title="${t('缓存命中 Token')}">${t('缓存')} ${this._formatBigNumber(cached)}</span>` : ''}
            ${summaryBadge}
            ${pressureBadge}
          </div>
        </button>`;
    },

    async runSessionsSearch() {
      this._ensureSessionControlsBound();
      const seq = this._sessionsSearchSeq = (this._sessionsSearchSeq || 0) + 1;
      const container = document.getElementById('sessionsSearchResults');
      const wrap = document.getElementById('sessionsSearchResultsWrap');
      const listEl = document.getElementById('sessionsList');
      if (!container || !wrap) return;
      const st = this._sessionsFilterBar?.getState?.() || {};
      const q = (st.q || '').trim();
      if (!q) { this.clearSessionsSearch(); return; }

      const days = (st.days || '7').trim();
      const source = (st.source || '').trim();
      wrap.style.display = '';
      if (listEl) listEl.style.display = 'none';
      const pagerWrap = document.getElementById('sessionsPager');
      if (pagerWrap) pagerWrap.style.display = 'none';
      setHTML(container, this._sessionLoadingHtml(t('搜索中...')));
      const infoEl = document.getElementById('sessionsSearchInfo');

      try {
        const params = new URLSearchParams({ q, days });
        if (source) params.set('source', source);
        const res = await fetch(`/api/user/sessions/search?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._sessionsSearchSeq) return;
        const results = Array.isArray(data.results) ? data.results : [];
        const totalMsg = `${t('共')} ${Number(data.totalSessions || 0)} ${t('个匹配会话')}`;
        if (infoEl) infoEl.textContent = totalMsg;
        this._sessionsFilterBar?.setResultCount(totalMsg);
        if (!results.length) {
          setHTML(container, `<div class="session-list__notice"><blora-empty title="${escapeHtml(t('无匹配结果'))}"></blora-empty></div>`);
          return;
        }
        setHTML(container, results.map(item => this.renderSessionSearchResult(item)).join(''));
      } catch (error) {
        if (seq !== this._sessionsSearchSeq) return;
        setHTML(container, `<div class="session-list__notice"><blora-empty title="${escapeHtml(error.message || t('搜索失败'))}"></blora-empty></div>`);
      }
    },

    _renderSearchExcerpt(excerpt) {
      return escapeHtml(String(excerpt || ''))
        .replace(/&lt;&lt;&lt;MARK&gt;&gt;&gt;/g, '<mark class="search-hit">')
        .replace(/&lt;&lt;&lt;END&gt;&gt;&gt;/g, '</mark>');
    },

    renderSessionSearchResult(item) {
      const key = String(item.sessionKey || '');
      const keyAttr = key.replace(/'/g, '\\&#39;');
      const harnessMeta = this._usageRequestSourceMeta(item.harness);
      const heading = String(item.title || '').trim() || `${key.slice(0, 18)}…`;
      const headingHtml = `<span class="session-card__key" title="${escapeHtml(key)}">${escapeHtml(heading)}</span>`;
      const range = `${escapeHtml(this.formatRelativeTime(item.firstSeen))} ${this._libIcon('arrow.right', 10)} ${escapeHtml(this.formatRelativeTime(item.lastSeen))}`;
      const previews = (Array.isArray(item.previews) ? item.previews : [])
        .map(p => `
          <div class="session-search-excerpt">
            <span class="session-search-excerpt__time">${escapeHtml(CRTime.formatTime(p.ts))} · </span>${this._renderSearchExcerpt(p.excerpt)}
          </div>`).join('');
      return `
        <button type="button" class="blora-card session-card" data-variant="hover" data-session-key="${escapeHtml(key)}" onclick="app.showSessionDetail('${keyAttr}')">
          <div class="session-card__body">
            <div class="session-card__title">
              ${this._harnessIconHtml(item.harness, 16)}
              <span class="session-card__harness">${escapeHtml(harnessMeta.label)}</span>
              ${headingHtml}
            </div>
            <div class="session-card-meta">
              <span class="session-card__range">${range}</span>
            </div>
            ${previews}
          </div>
          <div class="session-card__badges">
            <span class="blora-badge" data-variant="warning" title="${t('命中请求数')}">${Number(item.matchCount || 0)} ${t('条命中')}</span>
          </div>
        </button>`;
    },

    clearSessionsSearch() {
      const input = document.getElementById('sessionsSearchInput');
      if (input) input.value = '';
      const wrap = document.getElementById('sessionsSearchResultsWrap');
      if (wrap) wrap.style.display = 'none';
      const listEl = document.getElementById('sessionsList');
      if (listEl) listEl.style.display = '';
      const pagerWrap = document.getElementById('sessionsPager');
      if (pagerWrap) pagerWrap.style.display = '';
      this.loadSessions(this._sessionsPage || 1);
    },

    showSessionDetail(sessionKey) {
      this._ensureSessionControlsBound();
      this._detailRequestSeq = (this._detailRequestSeq || 0) + 1;
      this._detailLoading = false;
      this._detailSessionKey = String(sessionKey || '');
      this._detailMsgPage = 0;
      this._detailLoaded = 0;
      this._detailTotal = 0;
      this._renderedEventSigs = [];
      // 切换会话时的状态隔离：清空上一会话的总结状态与分页指纹，避免串会话
      this._summaryPending = false;
      this._sessionSummaryText = '';
      this._summaryDoneFor = null;
      this._summaryModalSessionKey = null;
      this._summaryError = null;
      this._detailCursor = null;
      this._detailFirstRecord = null;
      this._detailOverview = null;
      this._detailStats = { tokens: 0, cachedTokens: 0, firstTs: null, lastTs: null, harness: 'unknown', model: null };
      this._setSummaryRegenDisabled(false);
      // 清空上一会话的顶部内联总结容器，避免串会话
      const inlineEl = document.getElementById('sessionSummaryInline');
      if (inlineEl) { inlineEl.innerHTML = ''; inlineEl.style.display = 'none'; delete inlineEl.dataset.built; }
      // 总结按钮缓存状态：已知命中直接置为「查看总结」，否则异步探测一次避免重复查询
      this._applySummaryBtnText(this._detailSessionKey, this._summaryCachedKeys.has(this._detailSessionKey));
      this._renderInlineCachedSummary(this._detailSessionKey);
      this._probeSessionSummaryCache(this._detailSessionKey);
      this.loadSessionMetadata?.(this._detailSessionKey);
      const listWrap = document.getElementById('sessionsListWrap');
      const detailWrap = document.getElementById('sessionDetailWrap');
      const detailTitle = document.getElementById('sessionDetailTitle');
      if (!listWrap || !detailWrap) return;
      if (detailTitle) {
        detailTitle.textContent = t('会话详情');
        detailTitle.title = this._detailSessionKey;
      }
      const keyBtn = document.getElementById('sessionDetailKeyBtn');
      if (keyBtn) {
        keyBtn.textContent = this._detailSessionKey.length > 18 ? `${this._detailSessionKey.slice(0, 18)}…` : this._detailSessionKey;
        keyBtn.title = `${this._detailSessionKey} (${t('点击复制')})`;
        keyBtn.style.display = this._detailSessionKey ? '' : 'none';
      }
      const mobileTitle = document.getElementById('mobilePageTitle');
      if (mobileTitle && document.getElementById('sessionsPage')?.classList.contains('active')) {
        mobileTitle.textContent = t('会话详情');
      }
      if (window.matchMedia?.('(max-width: 640px)').matches) {
        document.body.dataset.mobileNavDir = 'push';
      }
      listWrap.style.display = 'none';
      detailWrap.style.display = '';
      document.getElementById('sessionsPage')?.dispatchEvent(new CustomEvent('crewrouter:glass-content', { bubbles: true, detail: { roots: [document.getElementById('sessionsPage')].filter(Boolean) } }));
      setHTML(document.getElementById('sessionTimeline'), '');
      setHTML(document.getElementById('sessionDetailMetaBar'), `<span class="session-loading session-loading--inline" role="status"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>${escapeHtml(t('加载会话...'))}</span></span>`);
      const moreBtn = document.getElementById('sessionMoreBtn');
      this._updateSessionMoreButton(moreBtn, 'more', true);
      window.scrollTo({ top: 0 });
      this.loadSessionMessages(this._detailSessionKey, 1);
    },

    async copySessionDetailKey() {
      const key = this._detailSessionKey;
      const keyBtn = document.getElementById('sessionDetailKeyBtn');
      if (!key || !navigator.clipboard?.writeText) return;
      try {
        await navigator.clipboard.writeText(key);
        if (keyBtn) {
          const prev = keyBtn.textContent;
          keyBtn.textContent = t('已复制');
          setTimeout(() => {
            if (this._detailSessionKey === key && keyBtn) keyBtn.textContent = prev;
          }, 1200);
        }
      } catch (_) {}
    },

    _renderDetailMetaBar(metaBar) {
      if (!metaBar || !this._detailStats) return;
      const stats = this._detailStats;
      const overview = this._detailOverview || null;
      const harnessMeta = this._usageRequestSourceMeta(stats.harness || 'unknown');
      const firstTs = overview?.firstSeen || stats.firstTs;
      const lastTs = overview?.lastSeen || stats.lastTs;
      const totalTokens = overview ? Number(overview.totalTokens || 0) : stats.tokens;
      const cachedTokens = overview ? Number(overview.totalCachedTokens || 0) : stats.cachedTokens;
      const totalRequests = overview ? Number(overview.requestCount || 0) : this._detailTotal;
      const modelList = overview?.models?.length ? overview.models : (stats.model ? [stats.model] : []);
      const cost = overview ? Number(overview.totalCost || 0) : null;
      const rangeHtml = firstTs && lastTs
        ? `<span class="session-card__range" title="服务端全会话首末时间">${escapeHtml(CRTime.formatTime(firstTs))} ${this._libIcon('arrow.right', 10)} ${escapeHtml(CRTime.formatTime(lastTs))}</span>`
        : '';
      const modelsHtml = modelList.length
        ? modelList.slice(0, 4).map(model => `<span class="blora-badge" data-variant="neutral">${escapeHtml(String(model).slice(0, 24))}</span>`).join('') + (modelList.length > 4 ? `<span class="blora-badge" data-variant="neutral">+${modelList.length - 4}</span>` : '')
        : `<span class="blora-badge" data-variant="neutral">${t('未知模型')}</span>`;
      setHTML(metaBar, `
        <span>${this._harnessIconHtml(stats.harness || 'unknown', 14)} ${escapeHtml(harnessMeta.label)}</span>
        ${modelsHtml}
        <span title="服务端全会话请求数">${totalRequests} ${t('次请求')}</span>
        <span class="blora-badge" data-variant="neutral" title="全会话 Token 合计">${t('Token')} ${this._formatBigNumber(totalTokens)}</span>
        ${cachedTokens ? `<span class="blora-badge" data-variant="success" title="全会话缓存命中 Token">${t('缓存')} ${this._formatBigNumber(cachedTokens)}</span>` : ''}
        ${cost != null ? `<span class="blora-badge" data-variant="neutral" title="全会话积分成本">${t('成本')} ${cost.toFixed(4)}</span>` : ''}
        ${rangeHtml}
      `);
    },

    async loadSessionMessages(sessionKey, page = 1) {
      const timeline = document.getElementById('sessionTimeline');
      const metaBar = document.getElementById('sessionDetailMetaBar');
      const requestSeq = this._detailRequestSeq;
      if (!timeline || !sessionKey || this._detailLoading || sessionKey !== this._detailSessionKey) return;
      const cursor = page > 1 ? this._detailCursor : null;
      this._detailLoading = true;
      const moreBtn = document.getElementById('sessionMoreBtn');
      const previousHeight = page > 1 ? document.documentElement.scrollHeight : 0;
      const previousScrollY = page > 1 ? window.scrollY : 0;
      let requestSucceeded = false;
      if (page === 1) {
        setHTML(timeline, `<li class="session-detail-skeleton" aria-busy="true"><div class="blora-skeleton" data-variant="text" style="width:65%"></div><div class="blora-skeleton" data-variant="text" style="width:90%"></div><div class="blora-skeleton" data-variant="text" style="width:78%"></div></li>`);
      } else if (moreBtn) {
        this._updateSessionMoreButton(moreBtn, 'loading');
      }

      try {
        if (page > 1 && !cursor) return;
        const cursorParams = cursor
          ? `&beforeCreatedAt=${encodeURIComponent(cursor.beforeCreatedAt)}&beforeId=${encodeURIComponent(cursor.beforeId)}`
          : '';
        const res = await fetch(`/api/user/sessions/${encodeURIComponent(sessionKey)}/messages?page=${encodeURIComponent(page)}&pageSize=40${cursorParams}`);
        const data = await res.json().catch(() => ({}));
        if (page === 1) {
          try {
            const ovRes = await fetch(`/api/user/sessions/${encodeURIComponent(sessionKey)}/overview`);
            if (ovRes.ok) {
              const ov = await ovRes.json();
              if (requestSeq === this._detailRequestSeq && sessionKey === this._detailSessionKey) {
                this._detailOverview = ov.overview || null;
                this._detailModelWindows = ov.modelWindows || {};
              }
            }
          } catch (_) { /* overview optional */ }
        }
        if (!res.ok) throw new Error(data.error || t('加载失败'));

        if (requestSeq !== this._detailRequestSeq || sessionKey !== this._detailSessionKey) return;
        this._detailMsgPage = page;
        this._detailTotal = Number(data.total || 0);
        if (page === 1 && data.overview) this._detailOverview = data.overview;

        const records = Array.isArray(data.records) ? data.records : [];
        if (this._detailModelWindows) {
          for (const record of records) {
            if (record.contextWindow == null && record.model && this._detailModelWindows[record.model]) {
              record.contextWindow = Number(this._detailModelWindows[record.model]);
              if (record.promptTokens != null) {
                const pct = record.promptTokens / record.contextWindow * 100;
                record.contextPercent = Math.round(pct * 10) / 10;
                record.contextWindowKnown = true;
                record.pressureLevel = pct >= 93 ? 'critical' : pct >= 85 ? 'warning' : 'ok';
                record.contextPressure = { level: record.pressureLevel, percent: record.contextPercent, window: record.contextWindow, windowKnown: true };
              }
            }
          }
        }
        if (page === 1) {
          setHTML(timeline, '');
          // refresh / 首次加载都从空白时间线开始。
          this._detailCursor = null;
          this._detailFirstRecord = null;
          this._detailStats = {
            tokens: 0,
            cachedTokens: 0,
            firstTs: records[0]?.ts || null,
            lastTs: records[records.length - 1]?.ts || null,
            harness: records[0]?.harness || 'unknown',
            model: records.find(r => r.model)?.model || null,
          };
        }
        if (this._detailStats && records.length) {
          for (const r of records) {
            this._detailStats.tokens += Number(r.tokens || 0);
            this._detailStats.cachedTokens += Number(r.cachedTokens || 0);
          }
          if (!this._detailStats.harness || this._detailStats.harness === 'unknown') {
            this._detailStats.harness = records[0]?.harness || 'unknown';
          }
          if (!this._detailStats.model) this._detailStats.model = records.find(r => r.model)?.model || null;
          if (records[0]?.ts) this._detailStats.firstTs = records[0].ts;
          if (!this._detailStats.lastTs && records[records.length - 1]?.ts) this._detailStats.lastTs = records[records.length - 1].ts;
        }
        this._renderDetailMetaBar(metaBar);

        // buildDetailRecords 只在当前页内按相邻记录去除上下文前缀；游标保证记录不重复。
        // 翻页加载更早一页时，旧页已完整渲染截至该页末尾的上下文，需要把原首条记录中重叠的前缀裁掉。
        if (page > 1 && records.length && this._detailFirstRecord && Array.isArray(this._detailFirstRecord.events) && this._detailFirstRecord.events.length) {
          this._dedupBoundaryRecord(timeline, records, this._detailFirstRecord);
        }
        if (records.length) {
          const first = records[0];
          this._detailFirstRecord = { ...first, events: Array.isArray(first.events) ? first.events.slice() : [] };
        }
        const frag = records.map(record => this._renderTimelineRecord(record)).join('');
        if (page === 1) timeline.insertAdjacentHTML('beforeend', frag);
        else if (frag) timeline.insertAdjacentHTML('afterbegin', frag);
        this._removeDetailLoadError();
        requestSucceeded = true;

        this._detailLoaded += records.length;
        this._detailCursor = data.nextCursor || null;
        this._updateSessionMoreButton(moreBtn, data.nextCursor ? 'more' : 'done', page === 1 && !data.nextCursor);
        if (page > 1) {
          const heightDelta = document.documentElement.scrollHeight - previousHeight;
          window.scrollTo({ top: previousScrollY + heightDelta });
        }

        if (page === 1 && !records.length) {
          setHTML(timeline, `<li class="session-timeline__notice"><blora-empty title="${escapeHtml(t('该会话暂无消息明细'))}"></blora-empty></li>`);
        }
      } catch (error) {
        if (requestSeq !== this._detailRequestSeq || sessionKey !== this._detailSessionKey) return;
        const retry = `<button type="button" class="blora-button" onclick="app.loadSessionMessages('${this._jsString(sessionKey)}', ${page})" data-variant="secondary" data-size="sm">${t('重试')}</button>`;
        if (page > 1 && timeline.children.length) {
          this._removeDetailLoadError();
          timeline.insertAdjacentHTML('afterbegin', `<li class="session-timeline__notice session-detail-load-error"><div class="blora-message" data-variant="danger" role="alert">${escapeHtml(error.message || t('会话详情加载失败'))}</div>${retry}</li>`);
        } else {
          setHTML(timeline, `<li class="session-timeline__notice"><div class="blora-message" data-variant="danger" role="alert">${escapeHtml(error.message || t('会话详情加载失败'))}</div>${retry}</li>`);
        }
      } finally {
        if (requestSeq === this._detailRequestSeq) this._detailLoading = false;
        if (requestSeq === this._detailRequestSeq && moreBtn) {
          if (requestSucceeded) {
            moreBtn.disabled = !this._detailCursor;
            if (!this._detailCursor) this._updateSessionMoreButton(moreBtn, 'done', page === 1);
          } else {
            this._updateSessionMoreButton(moreBtn, 'more');
          }
        }
      }
    },

    _dedupBoundaryRecord(timeline, olderRecords, boundaryRecord) {
      const olderSigs = olderRecords.flatMap(r => (Array.isArray(r.events) ? r.events : [])).map(e => JSON.stringify(e));
      const boundaryEvents = boundaryRecord.events;
      const boundarySigs = boundaryEvents.map(e => JSON.stringify(e));
      if (!olderSigs.length || !boundarySigs.length) return;

      let overlap = 0;
      while (overlap < olderSigs.length && overlap < boundarySigs.length && olderSigs[overlap] === boundarySigs[overlap]) {
        overlap++;
      }
      // 当 boundaryRecord 因超长被截断时，其首条事件可能衔接在 olderSigs 尾部而非起点。
      if (overlap === 0 && boundaryRecord.eventsTruncated) {
        const anchor = olderSigs.indexOf(boundarySigs[0]);
        if (anchor >= 0) {
          let tailMatch = 0;
          while (anchor + tailMatch < olderSigs.length && tailMatch < boundarySigs.length &&
              olderSigs[anchor + tailMatch] === boundarySigs[tailMatch]) {
            tailMatch++;
          }
          if (anchor + tailMatch === olderSigs.length) overlap = tailMatch;
        }
      }
      const singleSystemOnly = overlap === 1 && boundaryEvents[0]?.type === 'text' && boundaryEvents[0]?.role === 'system' && olderSigs.length > 1;
      if (overlap <= 0 || singleSystemOnly) return;

      boundaryRecord.events = boundaryEvents.slice(overlap);
      boundaryRecord.eventsTruncated = false;
      const firstEl = timeline.firstElementChild;
      if (firstEl && firstEl.tagName === 'LI' && !firstEl.classList.contains('session-timeline__notice')) {
        firstEl.outerHTML = this._renderTimelineRecord(boundaryRecord);
      }
    },

    _renderTimelineRecord(record) {
      const evts = Array.isArray(record.events) ? record.events : [];
      if (!evts.length && Number(record.repeatCount || 0) <= 1) return '';
      // eventsCount 为原始事件数；被抑制的重放数 = 原始数 - 实际渲染数
      const suppressed = Math.max(Number(record.eventsCount || 0) - evts.length, 0);
      // 连续工具折叠：≥3 个连续工具事件合并为客户端风格摘要行（可展开明细）
      const groups = groupToolRuns(evts);
      const eventsHtml = groups.map(g => {
        if (g.type === 'single') return this.renderTimelineEvent(g.event);
        if (g.type === 'thinking_summary') return this.renderThinkingSummaryRow(g);
        return this.renderToolSummaryRow(g);
      }).join('');
      return `
        <li class="timeline-record">
          <div class="timeline-record-head">
            <span title="${escapeHtml(new Date(record.ts).toISOString())}">${escapeHtml(CRTime.formatTime(record.ts, { mode: 'time' }))}</span>
            <span>${this._libIcon('text.bubble', 12)} ${escapeHtml(record.model ? String(record.model).slice(0, 20) : '-')}</span>
            <span>${this._formatBigNumber(Number(record.tokens || 0))} Token</span>
            ${Number(record.cachedTokens || 0) ? `<span class="timeline-record-cached">${t('缓存')} ${this._formatBigNumber(Number(record.cachedTokens || 0))}</span>` : ''}
            ${record.latencyMs != null ? `<span>${(record.latencyMs / 1000).toFixed(1)}s</span>` : ''}
            ${record.eventsTruncated ? `<span class="merged-tag">${t('已折叠 {count} 个旧事件', { count: suppressed })}</span>` : suppressed > 0 ? `<span class="merged-tag">${t('上下文重放')} +${suppressed}</span>` : `${evts.length} ${t('个事件')}`}${Number(record.repeatCount || 0) > 1 ? ` · <span class="merged-tag">${t('重复')} ×${record.repeatCount}</span>` : ''}
          </div>
          <div class="timeline-record-diagnostics">
            ${record.cost != null ? `<span class="tl-diag" title="${t('成本')}">${t('成本')} ${Number(record.cost).toFixed(4)}</span>` : ''}
            ${record.providerId || record.providerName ? `<span class="tl-diag" title="${t('供应商')}">${escapeHtml(record.providerName || record.providerId)}</span>` : ''}
            ${record.requestType ? `<span class="tl-diag" title="${t('请求类型')}">${escapeHtml(record.requestType)}</span>` : ''}
            ${record.ttftMs != null ? `<span class="tl-diag" title="${t('首字延迟')}">TTFT ${escapeHtml(String(record.ttftMs))}ms</span>` : ''}
            ${Number(record.cacheCreationTokens || 0) ? `<span class="tl-diag" title="${t('缓存写')}">${t('缓存写')} ${this._formatBigNumber(Number(record.cacheCreationTokens))}</span>` : ''}
            ${Number(record.reasoningTokens || 0) ? `<span class="tl-diag" title="${t('思考 Token')}">${t('思考')} ${this._formatBigNumber(Number(record.reasoningTokens))}</span>` : ''}
            ${record.contextPressure || record.pressureLevel ? `<span class="tl-diag" title="${t('上下文压力')}">${record.contextPercent != null ? `${record.contextPercent}%` : ''}${record.contextWindowKnown === false ? ' (窗口未知)' : (record.contextWindow ? ` / ${this._formatBigNumber(record.contextWindow)}` : '')}</span>` : ''}
            ${record.requestSemantics?.type ? `<span class="tl-diag purpose" title="${escapeHtml(record.requestSemantics.type)}">${escapeHtml(record.requestSemantics.type)}${record.requestSemantics.confidence ? ` · ${escapeHtml(record.requestSemantics.confidence)}` : ''}</span>` : ''}
            ${record.callPurpose ? `<span class="tl-diag" title="${t('调用来源')}">${escapeHtml(record.callPurpose)}</span>` : ''}
            ${record.errorMessage ? `<span class="tl-diag error" title="${escapeHtml(record.errorMessage)}">${t('错误')}: ${escapeHtml(record.errorMessage)}</span>` : ''}
          </div>
          ${ModelIdentity.session(record)}
          ${eventsHtml ? `<ul class="timeline-record-events">${eventsHtml}</ul>` : ''}
        </li>`;
    },

    _updateSessionMoreButton(button, state, hideWhenSinglePageDone = false) {
      if (!button) return;
      if (state === 'done' && hideWhenSinglePageDone) {
        button.style.display = 'none';
        return;
      }
      button.style.display = '';
      button.disabled = state === 'loading' || state === 'done';
      button.querySelector('[data-i18n]')?.replaceChildren(document.createTextNode(t(
        state === 'loading' ? t('加载中...') : state === 'done' ? t('已到最早消息') : t('加载更早消息')
      )));
      button.title = t(state === 'done' ? t('已到最早消息') : t('加载更早消息'));
      button.classList.toggle('session-more-done', state === 'done');
    },

    renderToolSummaryRow(group) {
      const sentence = summarySentence(group.groups, group.hashes, t, group.thinkingCount || 0);
      const count = group.toolCallCount || (group.events || []).filter(e => e.type === 'tool_call').length;
      const errorTag = group.errorCount > 0 ? `<span class="tool-error-tag">${group.errorCount} ${t('项失败')}</span>` : '';
      return `
        <li class="timeline-event type-tool_summary">
          <details class="tool-block">
            <summary class="tool-call-line"><span class="tool-dot">${this._libIcon('circle.fill', 10)}</span> <span class="tool-summary-text">${sentence}</span>${errorTag}<span class="tool-args">${count} ${t('次操作')}</span></summary>
            <ul class="timeline-record-events">${group.events.map(e => this.renderTimelineEvent(e)).join('')}</ul>
          </details>
        </li>`;
    },

    renderThinkingSummaryRow(group) {
      const count = (group.events || []).length;
      return `
        <li class="timeline-event type-thinking_summary">
          <details class="thinking-block">
            <summary title="${t('点击展开全部')}" aria-label="${t('点击展开全部')}">${this._libIcon('brain.head.profile', 12)} ${t('已深度思考')}<span class="tool-args">${count} ${t('段思考')} · ${t('展开全部')}</span></summary>
            <ul class="timeline-record-events">${group.events.map(e => this.renderTimelineEvent(e)).join('')}</ul>
          </details>
        </li>`;
    },

    renderTimelineEvent(evt) {
      if (!evt || typeof evt !== 'object') return '';
      // —— 生命周期 / 客户端钩子事件：紧凑单行徽章 ——
      if (['session_start', 'session_end', 'compact', 'subagent', 'response_stop', 'client_event'].includes(evt.type)) {
        const labelMap = {
          session_start: t('会话开始'),
          session_end: t('会话结束'),
          compact: t('上下文压缩'),
          subagent: t('子代理'),
          response_stop: t('响应结束'),
          client_event: t('客户端事件'),
        };
        const detailText = evt.text && evt.text !== evt.event ? evt.text : (evt.event && evt.event !== evt.type ? evt.event : '');
        return `
          <li class="timeline-event type-lifecycle type-${escapeHtml(evt.type)}">
            <span class="timeline-event-badge">${escapeHtml(labelMap[evt.type] || evt.type)}</span>
            ${detailText ? `<span class="timeline-lifecycle-text">${escapeHtml(detailText)}</span>` : ''}
          </li>`;
      }
      // —— 工具调用：Claude Code 终端风格一行式 ⏺ Tool(args 摘要) + 可折叠参数/结果 ——
      if (evt.type === 'tool_call') {
        const name = evt.name || 'unknown';
        let argsLine = '';
        try {
          const argsObj = (evt.argsObj && typeof evt.argsObj === 'object') ? evt.argsObj : null;
          argsLine = summarizeToolCall(name, argsObj, evt.argsPreview || '');
        } catch (_) { /* 摘要失败时保持空 */ }
        return `
          <li class="timeline-event type-tool_call">
            <details class="tool-block">
              <summary class="tool-call-line"><span class="tool-dot">${this._libIcon('hammer.fill', 12)}</span> <span class="tool-name">${escapeHtml(name)}</span><span class="tool-args">${escapeHtml(argsLine)}</span></summary>
              ${evt.argsPreview ? `<pre class="tool-args-full">${escapeHtml(evt.argsPreview)}${evt.truncated ? '\n…' : ''}</pre>` : ''}
            </details>
          </li>`;
      }
      // —— 工具结果：缩进折叠块，错误红标 ——
      if (evt.type === 'tool_result') {
        const errCls = evt.is_error ? ' tool-result-error' : '';
        const errTag = evt.is_error ? `<span class="tool-error-tag">${t('错误')}</span>` : '';
        return `
          <li class="timeline-event type-tool_result${errCls}">
            <details class="tool-block tool-result-block" ${evt.is_error ? 'open' : ''}>
              <summary class="tool-result-line"><span class="tool-result-icon">${this._libIcon('arrow.turn.down.right', 12)}</span> ${errTag}<span class="tool-result-owner">${escapeHtml(evt.name || t('工具结果'))}</span></summary>
              ${evt.resultPreview ? `<pre class="tool-result-text">${escapeHtml(evt.resultPreview)}${evt.resultPreview.length >= 800 ? '\n…' : ''}</pre>` : ''}
            </details>
          </li>`;
      }
      // —— thinking：斜体灰字，默认折叠 ——
      if (evt.type === 'thinking') {
        return `
          <li class="timeline-event type-thinking">
            <details class="thinking-block">
              <summary>${this._libIcon('brain.head.profile', 12)} ${t('思考')}</summary>
              <div class="timeline-event-text thinking-text">${escapeHtml(evt.preview || '')}${evt.truncated ? '\n…' : ''}</div>
            </details>
          </li>`;
      }
      // —— system 消息：默认折叠，避免超长系统提示词占据首屏 ——
      if (evt.role === 'system') {
        const text = String(evt.text || '');
        const firstLine = text.split('\n')[0].trim().slice(0, 80);
        return `
          <li class="timeline-event role-system">
            <details class="system-block">
              <summary>${this._libIcon('gearshape.fill', 12)} ${t('系统提示词')}<span class="tool-args">${text.length} ${t('字符')}${firstLine ? ` · ${escapeHtml(firstLine)}` : ''}</span></summary>
              <div class="timeline-event-text role-system-text">${escapeHtml(text)}${evt.truncated ? '\n…' : ''}</div>
            </details>
          </li>`;
      }
      // —— 正文：user 高亮气泡 / assistant Markdown ——
      const roleMap = {
        user: { label: `${this._libIcon('person.crop.circle', 12)} ${t('用户')}` },
        assistant: { label: `${this._libIcon('text.bubble', 12)} ${t('助手')}` },
      };
      const meta = roleMap[evt.role] || roleMap.assistant;
      // assistant 正文渲染 Markdown（白名单清洗）；user 保持纯文本
      let bodyHtml;
      if (evt.role === 'assistant' && typeof marked !== 'undefined') {
        bodyHtml = this._renderSafeMarkdown(String(evt.text || '')) + (evt.truncated ? '\n…' : '');
      } else {
        bodyHtml = escapeHtml(evt.text || '') + (evt.truncated ? '\n…' : '');
      }
      const attachmentsHtml = (Array.isArray(evt.attachments) ? evt.attachments : []).filter(item => item?.type === 'image').map(item => {
        const url = typeof item.url === 'string' && item.url.length <= 2 * 1024 * 1024 && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(item.url) ? item.url : '';
        return url ? `<details class="session-image-attachment"><summary>${t('图片')}</summary><img src="${escapeHtml(url)}" alt="${t('图片')}" loading="lazy"></details>` : `<span class="blora-badge" data-variant="neutral">${t('图片')}</span>`;
      }).join('');
      return `
        <li class="timeline-event role-${escapeHtml(evt.role || 'assistant')}">
          <span class="timeline-event-tag">${meta.label}</span>
          <div class="timeline-event-text timeline-md-body role-${escapeHtml(evt.role || 'assistant')}-text">${bodyHtml}${attachmentsHtml}</div>
        </li>`;
    },

    _renderSafeMarkdown(text) {
      try {
        const raw = marked.parse(text);
        const tpl = document.createElement('template');
        tpl.innerHTML = raw;
        const ALLOWED = new Set(['P','H1','H2','H3','H4','H5','H6','UL','OL','LI','CODE','PRE','BLOCKQUOTE','STRONG','EM','DEL','S','A','TABLE','THEAD','TBODY','TFOOT','TR','TH','TD','BR','HR','SPAN']);
        const walk = (node) => {
          [...node.children].forEach(child => {
            if (!ALLOWED.has(child.tagName)) { child.remove(); return; }
            [...child.attributes].forEach(attr => {
              const n = attr.name.toLowerCase();
              if (n.startsWith('on') || !['href', 'title', 'target', 'rel'].includes(n)) child.removeAttribute(attr.name);
              else if (n === 'href' && !/^https?:\/\//i.test(attr.value)) child.removeAttribute(attr.name);
            });
            if (child.tagName === 'A') {
              child.setAttribute('target', '_blank');
              child.setAttribute('rel', 'noopener noreferrer nofollow');
            }
            walk(child);
          });
        };
        walk(tpl.content);
        return tpl.innerHTML;
      } catch (_) {
        return escapeHtml(text);
      }
    },

    _removeDetailLoadError() {
      document.querySelectorAll('#sessionTimeline .session-detail-load-error').forEach(el => el.remove());
    },

    closeSessionDetail() {
      this._detailRequestSeq = (this._detailRequestSeq || 0) + 1;
      this._detailLoading = false;
      this._detailCursor = null;
      this._detailFirstRecord = null;
      this._detailStats = null;
      this._detailMsgPage = 0;
      this._detailLoaded = 0;
      this._detailTotal = 0;
      this._summaryPending = false;
      this._summaryModalSessionKey = null;
      this._summaryTaskSessionKey = null;
      const keyBtn = document.getElementById('sessionDetailKeyBtn');
      if (keyBtn) keyBtn.style.display = 'none';
      const timeline = document.getElementById('sessionTimeline');
      if (timeline) setHTML(timeline, '');
      const listWrap = document.getElementById('sessionsListWrap');
      const detailWrap = document.getElementById('sessionDetailWrap');
      if (listWrap) listWrap.style.display = '';
      if (detailWrap) detailWrap.style.display = 'none';
      document.getElementById('sessionsPage')?.dispatchEvent(new CustomEvent('crewrouter:glass-content', { bubbles: true, detail: { roots: [document.getElementById('sessionsPage')].filter(Boolean) } }));
      this._detailSessionKey = null;
      const mobileTitle = document.getElementById('mobilePageTitle');
      if (mobileTitle && document.getElementById('sessionsPage')?.classList.contains('active')) {
        mobileTitle.textContent = t('会话');
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
