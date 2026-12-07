// public/js/app/sessions.js — 18 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadSessions(page = 1) {
      this._sessionsPage = Math.max(parseInt(page, 10) || 1, 1);
      const seq = this._sessionsLoadSeq = (this._sessionsLoadSeq || 0) + 1;
      const container = document.getElementById('sessionsList');
      if (!container) return;
      // 正常列表加载时退出内容搜索视图（清空搜索框 = 恢复列表）
      const searchWrap = document.getElementById('sessionsSearchResultsWrap');
      if (searchWrap) {
        searchWrap.style.display = 'none';
        const input = document.getElementById('sessionsSearchInput');
        if (input) input.value = '';
      }
      setBloraState('sessionsList', 'loading');
      setHTML(container, this._sessionLoadingHtml(t('加载会话...')));

      const days = (document.getElementById('sessionDaysFilter')?.value || '7').trim();
      const source = (document.getElementById('sessionSourceFilter')?.value || '').trim();
      const params = new URLSearchParams({ days, page: String(this._sessionsPage), pageSize: '20' });
      if (source) params.set('source', source);

      try {
        const res = await fetch(`/api/user/sessions?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._sessionsLoadSeq) return;

        const total = Number(data.total || 0);
        const totalPages = Math.ceil(total / (data.pageSize || 20)) || 1;
        const countEl = document.getElementById('sessionsCountInfo');
        if (countEl) countEl.textContent = `${t('共')} ${total} ${t('个会话')}`;
        this._syncSessionsPagination(this._sessionsPage, totalPages);

        if (!data.items || !data.items.length) {
          setBloraState('sessionsList', 'empty');
          setHTML(container, `<div class="session-list__notice"><blora-empty title="${escapeHtml(t('所选时间范围内暂无会话'))}"></blora-empty></div>`);
          return;
        }
        setHTML(container, data.items.map(item => this.renderSessionCard(item)).join(''));
        setBloraState('sessionsList', 'success');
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
        ? `<span class="blora-badge" data-variant="success" title="${t('最近更新')} ${escapeHtml(CRTime.formatTime(item.summaryCreatedAt))}">${t('缓存摘要')} · ${escapeHtml(this.formatRelativeTime(item.summaryCreatedAt))}</span>`
        : '';
      const previewSource = item.summary || item.lastMessagePreview || '';
      const previewText = String(previewSource).split(/[。.!！？?\n]/)[0].slice(0, 60);
      const preview = previewText ? `<div class="session-card__preview" title="${escapeHtml(previewSource)}">${escapeHtml(previewText)}</div>` : '';
      const pressureBadge = item.pressureLevel === 'critical'
        ? `<span class="blora-badge" data-variant="danger" title="${t('上下文压力')}">${t('高压')}</span>`
        : item.pressureLevel === 'warning'
          ? `<span class="blora-badge" data-variant="warning" title="${t('上下文压力')}">${t('注意')}</span>`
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
              <span class="session-card__key" title="${escapeHtml(key)}">${escapeHtml(key.slice(0, 18))}…</span>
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
      const seq = this._sessionsSearchSeq = (this._sessionsSearchSeq || 0) + 1;
      const container = document.getElementById('sessionsSearchResults');
      const wrap = document.getElementById('sessionsSearchResultsWrap');
      const listEl = document.getElementById('sessionsList');
      if (!container || !wrap) return;
      const q = (document.getElementById('sessionsSearchInput')?.value || '').trim();
      // 空关键词 = 清空搜索，恢复列表
      if (!q) { this.clearSessionsSearch(); return; }

      const days = (document.getElementById('sessionDaysFilter')?.value || '7').trim();
      wrap.style.display = '';
      if (listEl) listEl.style.display = 'none';
      const pagerWrap = document.getElementById('sessionsPager');
      if (pagerWrap) pagerWrap.style.display = 'none';
      setHTML(container, this._sessionLoadingHtml(t('搜索中...')));
      const infoEl = document.getElementById('sessionsSearchInfo');

      try {
        const params = new URLSearchParams({ q, days });
        const res = await fetch(`/api/user/sessions/search?${params}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        if (seq !== this._sessionsSearchSeq) return;
        const results = Array.isArray(data.results) ? data.results : [];
        if (infoEl) infoEl.textContent = `${t('共')} ${Number(data.totalSessions || 0)} ${t('个匹配会话')}`;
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
              <span class="session-card__key" title="${escapeHtml(key)}">${escapeHtml(key.slice(0, 18))}…</span>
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
      this._detailRequestSeq = (this._detailRequestSeq || 0) + 1;
      this._detailLoading = false;
      this._detailSessionKey = String(sessionKey || '');
      this._ensureSessionAutoLoad();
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
      this._setSummaryRegenDisabled(false);
      // 清空上一会话的顶部内联总结容器，避免串会话
      const inlineEl = document.getElementById('sessionSummaryInline');
      if (inlineEl) { inlineEl.innerHTML = ''; inlineEl.style.display = 'none'; delete inlineEl.dataset.built; }
      // 总结按钮缓存状态：已知命中直接置为「查看总结」，否则异步探测一次避免重复查询
      this._applySummaryBtnText(this._detailSessionKey, this._summaryCachedKeys.has(this._detailSessionKey));
      this._renderInlineCachedSummary(this._detailSessionKey);
      this._probeSessionSummaryCache(this._detailSessionKey);
      const listWrap = document.getElementById('sessionsListWrap');
      const detailWrap = document.getElementById('sessionDetailWrap');
      const detailTitle = document.getElementById('sessionDetailTitle');
      if (!listWrap || !detailWrap) return;
      if (detailTitle) {
        detailTitle.textContent = t('会话详情');
        detailTitle.title = this._detailSessionKey;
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
      setHTML(document.getElementById('sessionTimeline'), '');
      setHTML(document.getElementById('sessionDetailMetaBar'), `<span class="session-loading session-loading--inline" role="status"><span class="blora-spinner" data-size="sm" aria-hidden="true"></span><span>${escapeHtml(t('加载会话...'))}</span></span>`);
      const moreBtn = document.getElementById('sessionMoreBtn');
      this._updateSessionMoreButton(moreBtn, 'more');
      window.scrollTo({ top: 0 });
      this.loadSessionMessages(this._detailSessionKey, 1);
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
        if (!res.ok) throw new Error(data.error || t('加载失败'));

        if (requestSeq !== this._detailRequestSeq || sessionKey !== this._detailSessionKey) return;
        this._detailMsgPage = page;
        this._detailTotal = Number(data.total || 0);

        if (page === 1) {
          // 详情元信息条（首条与末条记录覆盖时间范围）
          const records = Array.isArray(data.records) ? data.records : [];
          let totalTokens = 0, totalCached = 0;
          const models = new Set();
          for (const r of records) { totalTokens += Number(r.tokens || 0); totalCached += Number(r.cachedTokens || 0); models.add(r.model); }
          const harnessMeta = this._usageRequestSourceMeta(records[0]?.harness || 'unknown');
          setHTML(metaBar, `
            <span>${this._harnessIconHtml(records[0]?.harness || 'unknown', 14)} ${escapeHtml(harnessMeta.label)}</span>
            <span class="blora-badge" data-variant="neutral">${records[0]?.model ? escapeHtml(String(records[0].model).slice(0, 24)) : t('未知模型')}</span>
            <span>${this._detailTotal} ${t('次请求')}</span>
            <span class="blora-badge" data-variant="neutral" title="${t('本页 Token 合计')}">${t('Token')} ${this._formatBigNumber(totalTokens)}</span>
            ${totalCached ? `<span class="blora-badge" data-variant="success">${t('缓存')} ${this._formatBigNumber(totalCached)}</span>` : ''}
            ${records.length ? `<span class="session-card__range">${escapeHtml(CRTime.formatTime(records[0].ts))} ${this._libIcon('arrow.right', 10)} ${escapeHtml(CRTime.formatTime(records[records.length - 1].ts))}</span>` : ''}
          `);
          setHTML(timeline, '');
          // refresh / 首次加载都从空白时间线开始。
          this._detailCursor = null;
          this._detailFirstRecord = null;
        }

        const records = Array.isArray(data.records) ? data.records : [];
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
        const moreBtn = document.getElementById('sessionMoreBtn');
        this._updateSessionMoreButton(moreBtn, data.nextCursor ? 'more' : 'done');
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
          timeline.insertAdjacentHTML('beforeend', `<li class="session-timeline__notice session-detail-load-error"><div class="blora-message" data-variant="danger" role="alert">${escapeHtml(error.message || t('会话详情加载失败'))}</div>${retry}</li>`);
        } else {
          setHTML(timeline, `<li class="session-timeline__notice"><div class="blora-message" data-variant="danger" role="alert">${escapeHtml(error.message || t('会话详情加载失败'))}</div>${retry}</li>`);
        }
      } finally {
        if (requestSeq === this._detailRequestSeq) this._detailLoading = false;
        if (requestSeq === this._detailRequestSeq && moreBtn) {
          if (requestSucceeded) {
            moreBtn.disabled = false;
            if (!this._detailCursor) this._updateSessionMoreButton(moreBtn, 'done');
          } else {
            this._updateSessionMoreButton(moreBtn, 'more');
          }
        }
        if (requestSucceeded && requestSeq === this._detailRequestSeq && page >= 1 && this._detailSessionKey === sessionKey && this._detailCursor && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 240) {
          queueMicrotask(() => this.loadSessionMessages(sessionKey, page + 1));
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
        <li>
          <div class="timeline-record-head">
            <span title="${escapeHtml(new Date(record.ts).toISOString())}">${escapeHtml(CRTime.formatTime(record.ts, { mode: 'time' }))}</span>
            <span>${this._libIcon('text.bubble', 12)} ${escapeHtml(record.model ? String(record.model).slice(0, 20) : '-')}</span>
            <span>${this._formatBigNumber(Number(record.tokens || 0))} Token</span>
            ${Number(record.cachedTokens || 0) ? `<span class="timeline-record-cached">${t('缓存')} ${this._formatBigNumber(Number(record.cachedTokens || 0))}</span>` : ''}
            ${record.latencyMs != null ? `<span>${(record.latencyMs / 1000).toFixed(1)}s</span>` : ''}
            ${record.eventsTruncated ? `<span class="merged-tag">${t('已折叠 {count} 个旧事件', { count: suppressed })}</span>` : suppressed > 0 ? `<span class="merged-tag">${t('上下文重放')} +${suppressed}</span>` : `${evts.length} ${t('个事件')}`}${Number(record.repeatCount || 0) > 1 ? ` · <span class="merged-tag">${t('重复')} ×${record.repeatCount}</span>` : ''}
          </div>
          ${ModelIdentity.session(record)}
          ${eventsHtml}
        </li>`;
    },

    _updateSessionMoreButton(button, state) {
      if (!button) return;
      button.style.display = '';
      button.disabled = state === 'loading' || state === 'done';
      button.querySelector('[data-i18n]')?.replaceChildren(document.createTextNode(t(
        state === 'loading' ? '加载中...' : state === 'done' ? '已到最早消息' : '加载更多（向上翻更早）'
      )));
      button.title = t(state === 'done' ? '已到最早消息' : '加载更多（向上翻更早）');
      button.classList.toggle('session-more-done', state === 'done');
    },

    renderToolSummaryRow(group) {
      const sentence = summarySentence(group.groups, group.hashes, t, group.thinkingCount || 0);
      const count = (group.events || []).length;
      return `
        <li class="timeline-event type-tool_summary">
          <details class="tool-block">
            <summary class="tool-call-line"><span class="tool-dot">${this._libIcon('circle.fill', 10)}</span> <span class="tool-summary-text">${sentence}</span><span class="tool-args">${count} ${t('次操作')}</span></summary>
            ${group.events.map(e => this.renderTimelineEvent(e)).join('')}
          </details>
        </li>`;
    },

    renderThinkingSummaryRow(group) {
      const count = (group.events || []).length;
      return `
        <li class="timeline-event type-thinking_summary">
          <details class="thinking-block">
            <summary title="${t('点击展开全部')}" aria-label="${t('点击展开全部')}">${this._libIcon('brain.head.profile', 12)} ${t('已深度思考')}<span class="tool-args">${count} ${t('段思考')} · ${t('展开全部')}</span></summary>
            ${group.events.map(e => this.renderTimelineEvent(e)).join('')}
          </details>
        </li>`;
    },

    renderTimelineEvent(evt) {
      if (!evt || typeof evt !== 'object') return '';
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
      // —— 正文：user 高亮气泡 / assistant 常规 / system 弱化 ——
      const roleMap = {
        user: { label: `${this._libIcon('person.crop.circle', 12)} ${t('用户')}` },
        assistant: { label: `${this._libIcon('text.bubble', 12)} ${t('助手')}` },
        system: { label: `${this._libIcon('gearshape.fill', 12)} ${t('系统')}` },
      };
      const meta = roleMap[evt.role] || roleMap.system;
      // assistant 正文渲染 Markdown（白名单清洗）；user/system 保持纯文本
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
        <li class="timeline-event role-${escapeHtml(evt.role || 'system')}">
          <span class="timeline-event-tag">${meta.label}</span>
          <div class="timeline-event-text timeline-md-body role-${escapeHtml(evt.role || 'system')}-text">${bodyHtml}${attachmentsHtml}</div>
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

    _ensureSessionAutoLoad() {
      if (this._sessionAutoLoadBound) return;
      this._sessionAutoLoadBound = true;
      window.addEventListener('scroll', () => {
        if (this.currentPage !== 'sessions' || !this._detailSessionKey || this._detailLoading) return;
        const moreBtn = document.getElementById('sessionMoreBtn');
        if (moreBtn?.style.display === 'none') return;
        if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 240 && this._detailCursor) {
          this.loadSessionMessages(this._detailSessionKey, (this._detailMsgPage || 1) + 1);
        }
      }, { passive: true });
    },

    _removeDetailLoadError() {
      document.querySelectorAll('#sessionTimeline .session-detail-load-error').forEach(el => el.remove());
    },

    closeSessionDetail() {
      this._detailRequestSeq = (this._detailRequestSeq || 0) + 1;
      this._detailLoading = false;
      this._detailCursor = null;
      this._detailMsgPage = 0;
      this._detailLoaded = 0;
      this._detailTotal = 0;
      this._summaryPending = false;
      this._summaryModalSessionKey = null;
      this._summaryTaskSessionKey = null;
      const listWrap = document.getElementById('sessionsListWrap');
      const detailWrap = document.getElementById('sessionDetailWrap');
      if (listWrap) listWrap.style.display = '';
      if (detailWrap) detailWrap.style.display = 'none';
      this._detailSessionKey = null;
      const mobileTitle = document.getElementById('mobilePageTitle');
      if (mobileTitle && document.getElementById('sessionsPage')?.classList.contains('active')) {
        mobileTitle.textContent = t('会话');
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
