(function () {
  Object.assign(PlaygroundApp.prototype, {
  safeAvatarHtml(value) {
    try {
      const parsed = new URL(String(value || ''), window.location.origin);
      if (!['https:', 'http:'].includes(parsed.protocol)) return '';
      return `<img src="${this.escapeHtml(parsed.href)}" alt="" class="pg-msg-avatar-icon">`;
    } catch (_) { return ''; }
  },

  escapeHtml(value) {
    return Dom.escapeHtml(value);
  },

  _fmtBig(num) {
    if (!num && num !== 0) return '-';
    if (num >= 1000000000) return Number((num / 1000000000).toFixed(2)) + 'B';
    if (num >= 1000000) return Number((num / 1000000).toFixed(2)) + 'M';
    if (num >= 1000) return Number((num / 1000).toFixed(1)) + 'K';
    return Number(num).toLocaleString();
  },

  bindEvents() {
    const input = document.getElementById('pgInput');
    const sendBtn = document.getElementById('pgSendBtn');
    const stopBtn = document.getElementById('pgStopBtn');
    const clearBtn = document.getElementById('pgClearBtn');
    const tempSlider = document.getElementById('pgTemperature');
    const newChatBtn = document.getElementById('pgNewChatBtn');
    const toggleBtn = document.getElementById('pgToggleSidebar');
    const overlay = document.getElementById('pgOverlay');
    const historyPanel = document.getElementById('pgHistoryPanel');
    const thinkingToggle = document.getElementById('pgThinkingToggle');
    const thinkingBudget = document.getElementById('pgThinkingBudget');

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.send();
      }
    });

    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 200) + 'px';
    });

    sendBtn.addEventListener('click', () => this.send());
    stopBtn.addEventListener('click', () => this.stop());
    clearBtn.addEventListener('click', () => this.clear());
    newChatBtn.addEventListener('click', () => this.newChat());

    tempSlider.addEventListener('input', () => {
      document.getElementById('pgTempVal').textContent = tempSlider.value;
    });

    // Thinking toggle
    thinkingToggle.addEventListener('change', () => {
      document.getElementById('pgThinkingLabel').textContent = thinkingToggle.checked ? t('已启用') : t('已禁用');
    });

    // Thinking budget slider
    thinkingBudget.addEventListener('input', () => {
      document.getElementById('pgThinkingBudgetVal').textContent = thinkingBudget.value;
    });

    // Reply bar cancel
    const cancelReplyBtn = document.getElementById('pgCancelReply');
    if (cancelReplyBtn) {
      cancelReplyBtn.addEventListener('click', () => this.cancelReply());
    }

    // Mobile sidebar toggle
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        historyPanel.classList.add('open');
        overlay.classList.add('active');
      });
    }
    if (overlay) {
      overlay.addEventListener('click', () => {
        historyPanel.classList.remove('open');
        overlay.classList.remove('active');
      });
    }

    // History panel toggle
    const historyToggleBtn = document.getElementById('pgHistoryToggleBtn');
    const historyDetailPanel = document.getElementById('pgHistoryDetailPanel');
    const settingsPanel = document.getElementById('pgSettingsPanel');
    const historyBackBtn = document.getElementById('pgHistoryBackBtn');

    if (historyToggleBtn) {
      historyToggleBtn.addEventListener('click', () => {
        settingsPanel.style.display = 'none';
        historyDetailPanel.style.display = 'flex';
        this.loadHistory();
      });
    }

    if (historyBackBtn) {
      historyBackBtn.addEventListener('click', () => {
        historyDetailPanel.style.display = 'none';
        settingsPanel.style.display = 'flex';
      });
    }

    // History modal close
    const modalClose = document.getElementById('pgHistoryModalClose');
    const modalOverlay = document.getElementById('pgHistoryModalOverlay');
    const modal = document.getElementById('pgHistoryModal');

    if (modalClose) modalClose.addEventListener('click', () => { modal?.close?.(); });
    if (modalOverlay) modalOverlay.addEventListener('click', () => { modal?.close?.(); });
  },

  async loadHistory() {
    try {
      const res = await fetch('/api/playground/history?limit=50');
      if (!res.ok) throw new Error(t('请求失败'));
      const data = await res.json();
      this.renderHistoryDetailList(data.records || []);
    } catch (error) {
      console.error(t('加载历史失败:'), error);
      const list = document.getElementById('pgHistoryDetailList');
      if (list) setHTML(list, '<div class="pg-history-detail-empty"><span>' + t('加载失败') + '</span></div>');
    }
  },

  renderHistoryDetailList(records) {
    const list = document.getElementById('pgHistoryDetailList');
    if (!list) return;

    if (records.length === 0) {
      setHTML(list, '<div class="pg-history-detail-empty"><img src="https://img.bloret.net/SF/clock?color=white" alt="" width="32" height="32" class="sf-icon" data-sf-name="clock" style="display:inline-block;vertical-align:middle;opacity:0.3;margin-bottom:8px;"><span>' + t('暂无历史记录') + '</span></div>');
      return;
    }

    setHTML(list, records.map(r => {
      const time = CRTime.formatTime(r.createdAt);
      const hasThinking = r.requestParams?.thinking !== false && r.reasoningContent;
      const preview = r.messages?.[0]?.content?.substring(0, 50) || '';
      const recordId = Number(r.id);
      return `<div class="pg-history-item" data-id="${Number.isSafeInteger(recordId) ? recordId : ''}">
        <div class="pg-history-item-header">
          <span class="pg-history-item-model">${this.escapeHtml(r.model)}${hasThinking ? '<span class="pg-history-item-thinking-badge">' + this.escapeHtml(t('思考')) + '</span>' : ''}</span>
          <span class="pg-history-item-time">${this.escapeHtml(time)}</span>
        </div>
        <div class="pg-history-item-stats">
          <span>📝 ${this.escapeHtml(r.totalTokens?.toLocaleString() || 0)} tokens</span>
          <span>💰 ${this.escapeHtml(r.cost?.toFixed(4) || '0.0000')}${this.escapeHtml(t(' 积分'))}</span>
        </div>
        <div class="pg-history-item-preview">${this.escapeHtml(preview)}</div>
      </div>`;
    }).join(''));

    list.querySelectorAll('.pg-history-item').forEach(item => {
      item.addEventListener('click', () => {
        const id = item.dataset.id;
        this.showHistoryDetail(id);
      });
    });
  },

  async showHistoryDetail(id) {
    try {
      const res = await fetch(`/api/playground/history/${id}`);
      if (!res.ok) throw new Error(t('请求失败'));
      const r = await res.json();
      this.renderHistoryModal(r);
    } catch (error) {
      console.error(t('加载详情失败:'), error);
    }
  },

  renderHistoryModal(r) {
    const modal = document.getElementById('pgHistoryModal');
    const title = document.getElementById('pgHistoryModalTitle');
    const body = document.getElementById('pgHistoryModalBody');
    if (!modal || !title || !body) return;

    const time = CRTime.formatTime(r.createdAt);
    title.textContent = `${String(r.model || '')} - ${time}`;

    let html = '';

    // Stats section
    html += '<div class="pg-detail-section">';
    html +=  + '<div class="pg-detail-section-title">' + t('统计信息') + '</div>';
    html += '<div class="pg-detail-stats">';
    html += `<div class="pg-detail-stat"><div class="pg-detail-stat-label">${t('输入 Tokens')}</div><div class="pg-detail-stat-value">${r.promptTokens?.toLocaleString() || 0}</div></div>`;
    html += `<div class="pg-detail-stat"><div class="pg-detail-stat-label">${t('输出 Tokens')}</div><div class="pg-detail-stat-value">${r.completionTokens?.toLocaleString() || 0}</div></div>`;
    html += `<div class="pg-detail-stat"><div class="pg-detail-stat-label">${t('总计 Tokens')}</div><div class="pg-detail-stat-value">${r.totalTokens?.toLocaleString() || 0}</div></div>`;
    html += `<div class="pg-detail-stat"><div class="pg-detail-stat-label">${t('积分')}</div><div class="pg-detail-stat-value">${r.cost?.toFixed(4) || '0.0000'}</div></div>`;
    if (r.finishReason) {
      html += `<div class="pg-detail-stat"><div class="pg-detail-stat-label">${this.escapeHtml(t('结束原因'))}</div><div class="pg-detail-stat-value">${this.escapeHtml(r.finishReason)}</div></div>`;
    }
    html += '</div></div>';

    // Request params section
    if (r.requestParams) {
      html += '<div class="pg-detail-section">';
      html +=  + '<div class="pg-detail-section-title">' + t('请求参数') + '</div>';
      html += '<div class="pg-detail-params">';
      const params = r.requestParams;
      if (params.temperature !== undefined) html += `<span class="pg-detail-param"><span class="pg-detail-param-label">temp:</span> ${this.escapeHtml(params.temperature)}</span>`;
      if (params.max_tokens) html += `<span class="pg-detail-param"><span class="pg-detail-param-label">max:</span> ${this.escapeHtml(params.max_tokens)}</span>`;
      if (params.top_p !== undefined) html += `<span class="pg-detail-param"><span class="pg-detail-param-label">top_p:</span> ${this.escapeHtml(params.top_p)}</span>`;
      if (params.thinking !== undefined) html += `<span class="pg-detail-param"><span class="pg-detail-param-label">thinking:</span> ${this.escapeHtml(params.thinking ? 'on' : 'off')}</span>`;
      if (params.thinking_budget) html += `<span class="pg-detail-param"><span class="pg-detail-param-label">budget:</span> ${this.escapeHtml(params.thinking_budget)}</span>`;
      if (params.reasoning_effort) html += `<span class="pg-detail-param"><span class="pg-detail-param-label">effort:</span> ${this.escapeHtml(params.reasoning_effort)}</span>`;
      html += '</div></div>';
    }

    // Messages section
    html += '<div class="pg-detail-section">';
    html +=  + '<div class="pg-detail-section-title">' + t('对话内容') + '</div>';
    html += '<div class="pg-detail-messages">';

    if (r.messages && Array.isArray(r.messages)) {
      r.messages.forEach(msg => {
        if (msg.role === 'system') return;
        html += `<div class="pg-detail-msg ${msg.role}">`;
        html += `<div class="pg-detail-msg-role">${msg.role === 'user' ? t('👤 用户') : t('🤖 助手')}</div>`;
        html += `<div class="pg-detail-msg-content">${this.escapeHtml(msg.content || '')}</div>`;
        html += '</div>';
      });
    }

    // Reasoning content
    if (r.reasoningContent) {
      html += '<div class="pg-detail-msg reasoning">';
      html +=  + '<div class="pg-detail-msg-role">' + t('💭 思考过程') + '</div>';
      html += `<div class="pg-detail-msg-content">${this.escapeHtml(r.reasoningContent)}</div>`;
      html += '</div>';
    }

    html += '</div></div>';

    setHTML(body, html);
    if (typeof modal.show === 'function') modal.show();
    else modal.setAttribute('open', '');
  },

  escapeHtml(value) {
    return Dom.escapeHtml(value);
  }
  });
})();
