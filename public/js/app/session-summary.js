// public/js/app/session-summary.js — 14 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    _setSummaryRegenDisabled(disabled) {
      const btn = document.getElementById('sessionSummaryRegenBtn');
      const topBtn = document.getElementById('sessionSummaryRegenTopBtn');
      if (btn) btn.disabled = !!disabled;
      if (topBtn) topBtn.disabled = !!disabled;
    },

    async generateSessionSummary(force = false, sessionKey = '') {
      const key = String(sessionKey || this._detailSessionKey || '');
      if (!key) return;
      const bodyEl = document.getElementById('sessionSummaryBody');

      // 后台任务进行中：按会话恢复弹窗目标、已收增量与当前阶段，不重复发起
      if (this._summaryPendingKeys.has(key)) {
        const text = this._summaryCacheTextMap[key] || '';
        const phase = this._summaryPhaseMap[key] || 'reading';
        this._summaryModalSessionKey = key;
        this._summaryDoneFor = key;
        this._applySummaryModalMeta(key, this._summaryCacheTimeMap[key]);
        if (key === this._detailSessionKey) this._sessionSummaryText = text;
        this._renderSummaryLoading(bodyEl, phase, text);
        this.showModal('sessionSummaryModal');
        return;
      }

      // 非强制时先读缓存，命中直接展示
      if (!force) {
        try {
          const cached = await fetch(`/api/user/sessions/${encodeURIComponent(key)}/summary`);
          if (!cached.ok) throw new Error(t('总结缓存读取失败'));
          const cj = await cached.json();
          if (cj.summary) {
            this._summaryCachedKeys.add(key);
            this._summaryCacheTextMap[key] = cj.summary;
            this._summaryCacheTimeMap[key] = cj.createdAt || null;
            this._summaryStaleMap = this._summaryStaleMap || {};
            this._summaryStaleMap[key] = { stale: cj.summaryStale === true, newRecords: Number(cj.summaryNewRecords || 0) };
            if (bodyEl) setHTML(bodyEl, this._renderSafeMarkdown(cj.summary));
            this._sessionSummaryText = cj.summary;
            this._summaryDoneFor = key;
            this._applySummaryModalMeta(key, cj.createdAt, this._summaryStaleMap?.[key] || null);
            this._renderSessionSummaryInline(key, cj.summary, 'done', null, cj.createdAt, this._summaryStaleMap?.[key] || null);
            this._applySummaryBtnText(key, true);
            this.showModal('sessionSummaryModal');
            return;
          }
        } catch (_) { /* 缓存读取失败则直接生成 */ }
      }

      // 记录本次请求归属：会话 key + 请求序号，供切换会话后的状态隔离与回调校验
      const reqKey = key;
      const reqSeq = ++this._summarySeq;
      // 弹窗显示加载提示；用户可关闭弹窗让任务在后台继续
      this._summaryModalSessionKey = reqKey;
      this._renderSummaryLoading(bodyEl);
      this.showModal('sessionSummaryModal');
      this._summaryPending = true;
      this._summaryPendingKeys.add(reqKey);
      this._setSummaryRegenDisabled(true);
      // 模型库顶部任务条：进入后台生成即亮出加载环（与弹窗是否开着无关，用户可能已切走）
      this._updateTaskBar('loading', { sessionKey: reqKey });

      // 后台执行：SSE 流式读取，实时渲染；await 不阻塞用户浏览
      try {
        const res = await fetch(`/api/user/sessions/${encodeURIComponent(key)}/summary?stream=1`, { method: 'POST' });
        if (!res.ok) {
          const j = await res.json().catch(()=>({}));
          throw new Error(j.error || t('总结生成失败'));
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let acc = '';
        let buf = '';
        let summaryPhase = 'reading';
        this._summaryPhaseMap[reqKey] = summaryPhase;
        const renderSummaryPhase = (phase) => {
          if (this._summarySeq !== reqSeq || this._summaryModalSessionKey !== reqKey) return;
          const liveBody = document.getElementById('sessionSummaryBody');
          if (liveBody && document.getElementById('sessionSummaryModal')?.style.display !== 'none') {
            this._renderSummaryLoading(liveBody, phase);
          }
        };
        let dataLines = [];
        const handleEvent = (data) => {
          if (!data) return;
          const obj = JSON.parse(data);
          if (obj.type === 'delta' && obj.text) {
            if (summaryPhase !== 'generating') {
              summaryPhase = 'generating';
              this._summaryPhaseMap[reqKey] = summaryPhase;
              renderSummaryPhase(summaryPhase);
            }
            acc += obj.text;
            renderAcc();
          }
          else if (obj.type === 'done') { if (obj.summary) acc = obj.summary; if (obj.createdAt) createdAt = obj.createdAt; renderAcc(); }
          else if (obj.type === 'error') throw new Error(obj.error || t('总结生成失败'));
        };
        let createdAt = null;
        const renderAcc = () => {
          this._summaryCacheTextMap[reqKey] = acc;
          if (this._detailSessionKey === reqKey) this._renderSessionSummaryInline(reqKey, acc, 'loading');
          const liveBody = document.getElementById('sessionSummaryBody');
          if (this._summarySeq === reqSeq && this._summaryModalSessionKey === reqKey && liveBody && document.getElementById('sessionSummaryModal')?.style.display !== 'none') {
            setHTML(liveBody, this._renderSafeMarkdown(acc));
            liveBody.scrollTop = liveBody.scrollHeight;
          }
          if (this._summarySeq === reqSeq) this._updateTaskBar('loading', { chars: acc.length, sessionKey: reqKey });
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const raw of lines) {
            const line = raw.replace(/\r$/, '');
            if (line === '') {
              if (!dataLines.length) continue;
              handleEvent(dataLines.join('\n').trim());
              dataLines = [];
            } else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
          }
        }
        buf += decoder.decode();
        if (buf) {
          const tail = buf.replace(/\r$/, '');
          if (tail.startsWith('data:')) dataLines.push(tail.slice(5).replace(/^ /, ''));
        }
        if (dataLines.length) handleEvent(dataLines.join('\n').trim());
        renderAcc();
        this._summaryCachedKeys.add(reqKey);
        this._summaryCacheTextMap[reqKey] = acc;
        this._summaryCacheTimeMap[reqKey] = createdAt || new Date().toISOString();
        if (this._summaryStaleMap) delete this._summaryStaleMap[reqKey];
        if (this._detailSessionKey === reqKey) {
          this._summaryDoneFor = reqKey;
          this._sessionSummaryText = acc;
          this._setSummaryRegenDisabled(false);
          this._applySummaryBtnText(reqKey, true);
          this._renderSessionSummaryInline(reqKey, acc, 'done', null, this._summaryCacheTimeMap[reqKey]);
        }
        if (this._summarySeq === reqSeq) {
          this._summaryTaskSessionKey = reqKey;
          this._summaryTaskText = acc;
          this._setSummaryRegenDisabled(false);
          this._updateTaskBar('done', { summary: acc, sessionKey: reqKey });
          this.showToast(t('总结已生成'), 'success');
        }
        return;
      } catch (error) {
        const summaryError = error.message || t('总结生成失败');
        if (this._summarySeq === reqSeq) this._summaryError = summaryError;
        if (this._detailSessionKey === reqKey) {
          this._renderSessionSummaryInline(reqKey, '', 'error', summaryError);

          const live = document.getElementById('sessionSummaryBody');
          if (this._summaryModalSessionKey === reqKey && live && document.getElementById('sessionSummaryModal')?.style.display !== 'none') {
            setHTML(live, `<span style="color:var(--danger);">${escapeHtml(summaryError)}</span>`);
          }
        }
        // 生成失败时收起加载条，避免留下无限旋转的进行中提示
        if (this._summarySeq === reqSeq) this._updateTaskBar('hidden');
        this.showToast(t('总结生成失败'), 'error');
      } finally {
        this._summaryPendingKeys.delete(reqKey);
        if (this._summarySeq === reqSeq) {
          this._summaryPending = false;
          this._setSummaryRegenDisabled(false);
        }
      }
    },

    _updateTaskBar(state, payload = {}) {
      const parent = document.getElementById('modelLibraryTaskBar');
      const bar = document.getElementById('sessionSummaryTaskBar');
      if (!bar || !parent) return;
      if (state === 'hidden') {
        bar.style.display = 'none';
        setHTML(bar, '');
        parent.style.display = (document.getElementById('modelTraceTaskBar')?.childElementCount
          || document.getElementById('modelTestTaskBar')?.childElementCount) ? '' : 'none';
        return;
      }
      parent.style.display = '';
      if (state === 'loading') {
        bar.style.display = '';
        if (payload.sessionKey) this._summaryTaskSessionKey = payload.sessionKey;
        const sessionKey = String(payload.sessionKey || this._summaryTaskSessionKey || '');
        if (sessionKey) this._summaryTaskSessionKey = sessionKey;
        setHTML(bar, `
          <div class="blora-card session-task-bar" data-variant="flat">
            <span class="blora-spinner" data-size="sm" aria-hidden="true"></span>
            <span class="session-task-bar__text">${t('正在生成会话总结...')}<small>${t('可离开此页，完成后在此查看')}</small></span>
            ${sessionKey ? `<button type="button" class="blora-button" onclick="app.openSessionSummaryModal('${this._jsString(sessionKey)}')" data-variant="secondary" data-size="sm">${t('查看总结')}</button>` : ''}
          </div>`);
        window.CrewRouterLiquid?.requestScan?.(bar);
        return;
      }
      if (state === 'done') {
        const text = String(payload.summary || '');
        const sessionKey = String(payload.sessionKey || this._summaryTaskSessionKey || '');
        this._summaryTaskSessionKey = sessionKey;
        this._summaryTaskText = text;
        bar.dataset.sessionKey = sessionKey;
        bar.style.display = '';
        setHTML(bar, `
          <div class="blora-card session-task-bar session-task-bar--done" data-variant="flat">
            <div class="session-task-bar__head">
              <strong>${t('会话总结已生成')}</strong>
              <button type="button" class="blora-button" onclick="app.dismissModelLibraryTaskBar()" title="${t('关闭')}" aria-label="${t('关闭')}" data-variant="ghost" data-size="icon">${this._libIcon('xmark', 12)}</button>
            </div>
            <div class="session-summary-md session-task-bar__body">${this._renderSafeMarkdown(text)}</div>
            <div class="session-task-bar__actions">
              <button type="button" class="blora-button" onclick="app.openSessionSummaryModal('${this._jsString(sessionKey)}')" data-variant="primary" data-size="sm">${t('查看总结')}</button>
              <button type="button" class="blora-button" onclick="app.showSessionDetail('${this._jsString(sessionKey)}')" data-variant="secondary" data-size="sm">${t('跳到该会话')}</button>
              <button type="button" class="blora-button" onclick="app.copySessionSummary('${this._jsString(sessionKey)}')" data-variant="secondary" data-size="sm">${t('复制')}</button>
            </div>
          </div>`);
        window.CrewRouterLiquid?.requestScan?.(bar);
        return;
      }
    },

    dismissModelLibraryTaskBar() { this._updateTaskBar('hidden'); },

    openSessionSummaryModal(sessionKey = '') {
      const key = String(sessionKey || '');
      if (!key) return;
      this._summaryModalSessionKey = key;
      const text = this._summaryCacheTextMap[key] || (key === this._summaryTaskSessionKey ? this._summaryTaskText : '');
      const bodyEl = document.getElementById('sessionSummaryBody');
      if (this._summaryPendingKeys.has(key)) {
        this._summaryDoneFor = key;
        this._applySummaryModalMeta(key, this._summaryCacheTimeMap[key]);
        if (key === this._detailSessionKey) this._sessionSummaryText = text;
        this._renderSummaryLoading(bodyEl, this._summaryPhaseMap[key] || 'reading', text);
      } else {
        if (bodyEl) setHTML(bodyEl, text ? this._renderSafeMarkdown(text) : '');
        if (key === this._detailSessionKey) this._sessionSummaryText = text;
        this._summaryDoneFor = key;
        this._applySummaryModalMeta(key, this._summaryCacheTimeMap[key]);
      }
      this.showModal('sessionSummaryModal');
      this._updateTaskBar('hidden');
    },

    _renderSummaryLoading(bodyEl, phase = 'reading', text = '') {
      if (!bodyEl) return;
      const content = text ? `<div class="session-summary-md" style="margin-top:12px;">${this._renderSafeMarkdown(text)}</div>` : '';
      setHTML(bodyEl, `
        <div class="summary-loading">
          <span class="blora-spinner" data-size="sm" aria-hidden="true"></span>
          <span class="summary-loading-stage">${t(phase === 'generating' ? t('正在生成...') : t('正在阅读会话...'))}</span>
        </div>${content}`);
    },

    async regenerateSessionSummary() {
      const key = String(this._summaryModalSessionKey || this._detailSessionKey || '');
      if (!key) return;
      // 防重：目标会话后台任务进行中忽略点击，避免并发重复请求
      if (this._summaryPendingKeys.has(key)) {
        const bodyEl = document.getElementById('sessionSummaryBody');
        this._renderSummaryLoading(bodyEl);
        this.showModal('sessionSummaryModal');
        return;
      }
      await this.generateSessionSummary(true, key);
    },

    _summaryPlainText(text) {
      const box = document.createElement('div');
      box.innerHTML = this._renderSafeMarkdown(String(text || ''));
      return String(box.textContent || box.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
    },

    async copySessionSummary(sessionKey = '') {
      const key = String(sessionKey || this._summaryModalSessionKey || this._detailSessionKey || '');
      if (!key) return;
      const text = this._summaryCacheTextMap[key] || (key === this._summaryTaskSessionKey ? this._summaryTaskText : '');
      try {
        await navigator.clipboard.writeText(this._summaryPlainText(text));
        this.showToast(t('已复制到剪贴板'), 'success');
      } catch (_) {
        this.showToast(t('复制失败'), 'error');
      }
    },

    _applySummaryBtnText(sessionKey, hasCache) {
      if (sessionKey !== this._detailSessionKey) return;
      const label = hasCache ? t('查看总结') : t('生成总结');
      document.querySelectorAll('#sessionDetailWrap [data-i18n]').forEach(el => {
        if (el.dataset.i18n === '生成总结' || el.dataset.i18n === '查看总结') {
          el.textContent = label;
          el.dataset.i18n = hasCache ? t('查看总结') : t('生成总结');
        }
      });
    },

    async _probeSessionSummaryCache(sessionKey) {
      if (!sessionKey || this._summaryCheckedKeys.has(sessionKey)) return;
      this._summaryCheckedKeys.add(sessionKey);
      try {
        const res = await fetch(`/api/user/sessions/${encodeURIComponent(sessionKey)}/summary`);
        if (!res.ok) throw new Error(t('总结缓存读取失败'));
        const data = await res.json().catch(() => ({}));
        if (data && data.summary) {
          this._summaryCachedKeys.add(sessionKey);
          this._summaryCacheTextMap[sessionKey] = data.summary;
          this._summaryCacheTimeMap[sessionKey] = data.createdAt || null;
          this._summaryStaleMap = this._summaryStaleMap || {};
          this._summaryStaleMap[sessionKey] = { stale: data.summaryStale === true, newRecords: Number(data.summaryNewRecords || 0) };
          if (sessionKey === this._detailSessionKey) {
            this._applySummaryBtnText(sessionKey, true);
            this._renderSessionSummaryInline(sessionKey, data.summary, 'done', null, data.createdAt, this._summaryStaleMap[sessionKey]);
          }
        }
      } catch (_) { /* 探测失败保持「生成总结」 */ }
    },

    _renderInlineCachedSummary(sessionKey) {
      if (sessionKey !== this._detailSessionKey) return;
      const text = this._summaryCacheTextMap[sessionKey];
      if (text) {
        this._renderSessionSummaryInline(sessionKey, text, 'done', null, this._summaryCacheTimeMap[sessionKey]);
      } else {
        const el = document.getElementById('sessionSummaryInline');
        if (el) { el.innerHTML = ''; el.style.display = 'none'; delete el.dataset.built; }
      }
    },

    _applySummaryModalMeta(sessionKey, createdAt, staleInfo = null) {
      const title = document.getElementById('sessionSummaryTitle');
      const keyEl = document.getElementById('sessionSummaryKey');
      const timeEl = document.getElementById('sessionSummaryTime');
      if (title) title.textContent = t('会话总结');
      if (keyEl) keyEl.textContent = sessionKey ? String(sessionKey).slice(0, 18) + (String(sessionKey).length > 18 ? '…' : '') : '';
      if (timeEl) {
        const staleText = staleInfo?.stale ? ` · ${t('摘要已过期')}${staleInfo.newRecords ? ` (+${staleInfo.newRecords})` : ''}` : '';
        timeEl.textContent = createdAt ? `${t('最近更新')} ${this.formatRelativeTime(createdAt)}${staleText}` : '';
      }
    },

    _renderSessionSummaryInline(sessionKey, text, state, errMsg, createdAt, staleInfo = null) {
      if (sessionKey !== this._detailSessionKey) return;
      const el = document.getElementById('sessionSummaryInline');
      if (!el) return;
      el.style.display = '';
      if (!el.dataset.built) {
        el.dataset.built = '1';
        // 总结卡片：默认常驻展开（流式生成中实时更新），不再手写折叠交互
        const card = document.createElement('section');
        card.className = 'blora-card session-summary-inline';
        card.dataset.variant = 'inset';
        card.setAttribute('aria-live', 'polite');
        const head = document.createElement('div');
        head.className = 'session-summary-inline__head';
        const spinner = document.createElement('span');
        spinner.className = 'blora-spinner';
        spinner.dataset.size = 'sm';
        spinner.setAttribute('aria-hidden', 'true');
        const label = document.createElement('strong');
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'blora-button';
        refresh.dataset.variant = 'secondary';
        refresh.dataset.size = 'sm';
        refresh.textContent = t('重新生成');
        refresh.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); this.generateSessionSummary(true); });
        const body = document.createElement('div');
        body.className = 'summary-inline-body session-summary-md';
        const time = document.createElement('small');
        time.className = 'summary-inline-time';
        head.append(spinner, label, refresh);
        card.append(head, time, body);
        el.append(card);
        el._spinner = spinner;
        el._label = label;
        el._refresh = refresh;
        el._time = time;
        el._body = body;
      }
      if (state === 'error') {
        el._label.textContent = t('总结生成失败');
        el._spinner.style.display = 'none';
        el._refresh.style.display = '';
        el._body.textContent = errMsg || t('总结生成失败');
        return;
      }
      el._label.textContent = state === 'done' ? t('会话总结') : t('正在生成会话总结...');
      el._spinner.style.display = state === 'done' ? 'none' : '';
      el._refresh.style.display = state === 'done' ? '' : 'none';
      const staleText = staleInfo?.stale ? ` · ${t('摘要已过期')}${staleInfo.newRecords ? ` (+${staleInfo.newRecords})` : ''}` : '';
      el._time.textContent = state === 'done' && createdAt ? `${t('最近更新')} ${this.formatRelativeTime(createdAt)}${staleText}` : '';
      el._time.style.color = staleInfo?.stale ? 'var(--warning)' : '';
      if (state === 'done') setHTML(el._body, this._renderSafeMarkdown(text || ''));
      else el._body.textContent = text || '';
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
