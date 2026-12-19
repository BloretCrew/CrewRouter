(function () {
  Object.assign(PlaygroundApp.prototype, {
  async init() {
    await this.loadUserInfo();
    await this.loadModels();
    await this.loadThinkingCapabilities();
    await this.loadBalance();
    await this.loadConversations();
    this.bindEvents();
    this.initContextMenu();
  },

  async loadUserInfo() {
    try {
      const res = await fetch('/auth/me');
      if (res.ok) {
        const data = await res.json();
        this.userInfo = data;
      }
    } catch {}
  },

  async loadModels() {
    try {
      const res = await fetch('/api/user/models');
      if (!res.ok) throw new Error(t('请求失败'));
      const data = await res.json();
      this.models = (Array.isArray(data) ? data : []).filter(model => model.output_kind !== 'image');
      const select = document.getElementById('pgModel');
      if (this.models.length === 0) {
        select?.setAttribute('data-blora-state', 'empty');
        setHTML(select, '<blora-option value="" disabled selected>' + this.escapeHtml(t('暂无可用模型')) + '</blora-option>');
        return;
      }
      const grouped = {};
      this.models.forEach(m => {
        if (!grouped[m.provider]) grouped[m.provider] = [];
        grouped[m.provider].push(m);
      });
      let html = '';
      for (const [provider, models] of Object.entries(grouped)) {
        models.forEach(m => {
          const id = this.escapeHtml(String(m.id || ''));
          const label = this.escapeHtml(String(m.name || m.id || ''));
          const providerLabel = this.escapeHtml(String(provider || t('其他')));
          const mult = window.ModelMultiplier.format(
            window.ModelMultiplier.expected(m.expected_multiplier, m.model_multiplier));
          const iconAttr = window.ModelIcon?.modelIconOptionAttr(m, this.escapeHtml)
            || (() => {
              const rawIconUrl = String(m.series_icon_url || '').trim();
              const iconUrl = /^(?:https?:\/\/[^\s]+|\/icons\/[a-z0-9_./-]+)$/i.test(rawIconUrl)
                && !rawIconUrl.includes('\\')
                && !/[?#]/.test(rawIconUrl)
                && !rawIconUrl.split('/').some(segment => segment === '.' || segment === '..')
                ? rawIconUrl : '';
              return iconUrl ? ` data-icon="${this.escapeHtml(iconUrl)}"` : '';
            })();
          html += `<blora-option value="${id}"${iconAttr}>${label} · ${providerLabel} (${mult})</blora-option>`;
        });
      }
      setHTML(select, html);
      if (select) {
        select.value = String(this.models[0]?.id || '');
      }
      select?.setAttribute('data-blora-state', 'success');

      // Store model pricing and info for cost calculation
      this.modelPricing = {};
      this.modelInfo = {};
      this.models.forEach(m => {
        this.modelPricing[m.id] = {
          multiplier: window.ModelMultiplier.number(m.model_multiplier),
          cacheMultiplier: m.cache_multiplier == null || m.cache_multiplier === ''
            ? 1
            : window.ModelMultiplier.number(m.cache_multiplier)
        };
        this.modelInfo[m.id] = {
          id: m.id,
          model_id: m.model_id || m.id,
          name: m.name,
          series: m.series || '',
          alias: m.alias || '',
          upstream_model_id: m.upstream_model_id || '',
          provider_name: m.provider_name || '',
          provider_base_url: m.provider_base_url || '',
          icon_url: m.icon_url || '',
          series_icon_url: m.series_icon_url || '',
          seriesIconUrl: window.ModelIcon?.resolveModelIconUrl(m) || m.series_icon_url || ''
        };
      });

      // Add model change handler
      select.addEventListener('change', () => this.updateThinkingControls());
      const reasoningSelect = document.getElementById('pgReasoningEffort');
      if (reasoningSelect) reasoningSelect.value = 'medium';
      this.updateThinkingControls();
    } catch (error) {
      console.error(t('加载模型失败:'), error);
      const select = document.getElementById('pgModel');
      if (select) { select.setAttribute('data-blora-state', 'error'); setHTML(select, '<blora-option value="" disabled selected>' + this.escapeHtml(t('加载失败')) + '</blora-option>'); }
    }
  },

  async loadThinkingCapabilities() {
    try {
      const res = await fetch('/api/playground/thinking-capabilities');
      if (res.ok) {
        this.thinkingCapabilities = await res.json();
      }
    } catch {}
  },

  updateThinkingControls() {
    const model = document.getElementById('pgModel').value;
    const caps = this.thinkingCapabilities[model] || {};
    const thinkingToggle = document.getElementById('pgThinkingToggle');
    const thinkingLabel = document.getElementById('pgThinkingLabel');
    const budgetGroup = document.getElementById('pgThinkingBudgetGroup');
    const reasoningGroup = document.getElementById('pgReasoningEffortGroup');

    const thinkingInput = thinkingToggle?.querySelector?.('input') || thinkingToggle;
    if (caps.supportsThinking) {
      if (thinkingInput) thinkingInput.disabled = false;
      thinkingToggle?.removeAttribute?.('disabled');
      thinkingLabel.textContent = thinkingToggle.checked ? t('已启用') : t('已禁用');
    } else {
      thinkingToggle.checked = true;
      if (thinkingInput) thinkingInput.disabled = true;
      thinkingToggle?.setAttribute?.('disabled', '');
      thinkingLabel.textContent = t('不支持');
    }

    budgetGroup.style.display = caps.supportsThinkingBudget ? '' : 'none';
    reasoningGroup.style.display = (caps.supportsThinkingBudget && /^(o1|o3|o4)/.test(model)) ? '' : 'none';
  },

  async loadBalance() {
    try {
      const res = await fetch('/api/user/balance');
      const data = await res.json();
      const balance = Number(data.balance || 0);
      document.getElementById('pgBalanceBadge').textContent = `${balance.toFixed(0)}${t('积分')}`;
    } catch {}
  },

  async loadConversations() {
    const seq = this._conversationsLoadSeq = (this._conversationsLoadSeq || 0) + 1;
    const list = document.getElementById('pgHistoryList');
    if (list) {
      if (typeof pageLoadingHtml === 'function') {
        setHTML(list, pageLoadingHtml(t('加载对话...'), { size: 'md', compact: true, minHeight: '120px' }));
      } else {
        setHTML(list, '<div class="page-loading page-loading-compact"><div class="loading-spinner md"></div><div class="page-loading-text">' + t('加载对话...') + '</div></div>');
      }
    }
    try {
      const res = await fetch('/api/conversations');
      if (res.ok) {
        const data = await res.json();
        if (seq !== this._conversationsLoadSeq) return;
        this.conversations = Array.isArray(data) ? data : [];
        this.renderHistoryList();
      } else {
        if (seq !== this._conversationsLoadSeq) return;
        console.error(t('加载对话历史失败:'), res.status, await res.text());
        this.conversations = [];
        this.renderHistoryList();
      }
    } catch (err) {
      if (seq !== this._conversationsLoadSeq) return;
      console.error(t('加载对话历史异常:'), err);
      this.conversations = [];
      this.renderHistoryList();
    }
  },

  renderHistoryList() {
    const list = document.getElementById('pgHistoryList');
    if (this.conversations.length === 0) {
      setHTML(list, `
        <div class="pg-history-empty">
          <span data-fluent-icon="chat-32-regular" data-fluent-size="32" style="opacity:0.3;margin-bottom:8px;" aria-hidden="true"></span>
          <span>${t('暂无对话记录')}</span>
        </div>`);
      return;
    }

    setHTML(list, this.conversations.map(conv => {
      const date = new Date(conv.updated_at);
      const dateStr = `${date.getMonth() + 1}${this.escapeHtml(t('月'))}${date.getDate()}${this.escapeHtml(t('日'))}${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
      const isActive = conv.id === this.activeConvId;
      const convId = Number(conv.id);
      return `
        <div class="pg-history-item${isActive ? ' active' : ''}" data-id="${Number.isSafeInteger(convId) ? convId : ''}">
          <div class="pg-history-item-icon">
            <span data-fluent-icon="chat-16-regular" data-fluent-size="16" aria-hidden="true"></span>
          </div>
          <div class="pg-history-item-info">
            <div class="pg-history-item-title">${this.escapeHtml(conv.title)}</div>
            <div class="pg-history-item-date">${dateStr}</div>
          </div>
          <div class="pg-history-item-actions">
            <button type="button" class="rename-btn" data-id="${Number.isSafeInteger(convId) ? convId : ''}" title="${this.escapeHtml(t('重命名'))}">
              <span data-fluent-icon="edit-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            </button>
            <button type="button" class="delete-btn" data-id="${Number.isSafeInteger(convId) ? convId : ''}" title="${this.escapeHtml(t('删除'))}">
              <span data-fluent-icon="delete-16-regular" data-fluent-size="16" aria-hidden="true"></span>
            </button>
          </div>
        </div>`;
    }).join(''));

    list.querySelectorAll('.pg-history-item').forEach(el => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('.pg-history-item-actions')) return;
        this.loadConversation(parseInt(el.dataset.id));
      });
    });

    list.querySelectorAll('.delete-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deleteConversation(parseInt(btn.dataset.id));
      });
    });

    list.querySelectorAll('.rename-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.startRename(parseInt(btn.dataset.id));
      });
    });
  },

  generateTitle(text) {
    const clean = text.replace(/\n/g, ' ').trim();
    return clean.length > 30 ? clean.substring(0, 30) + '...' : clean;
  }
  });
})();
