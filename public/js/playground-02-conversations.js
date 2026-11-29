(function () {
  Object.assign(PlaygroundApp.prototype, {
  async createConversation() {
    try {
      const model = document.getElementById('pgModel').value;
      const firstUserMsg = this.messages.find(m => m.role === 'user');
      const title = firstUserMsg ? this.generateTitle(firstUserMsg.content) : t('新对话');
      const res = await fetch('/api/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          model,
          system_prompt: document.getElementById('pgSystemPrompt').value,
          temperature: parseFloat(document.getElementById('pgTemperature').value),
          max_tokens: parseInt(document.getElementById('pgMaxTokens').value) || 4096,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        this.activeConvId = data.id;
        await this.loadConversations();
        return data.id;
      } else {
        console.error(t('创建对话失败:'), res.status, await res.text());
      }
    } catch (err) {
      console.error(t('创建对话异常:'), err);
    }
    return null;
  },

  async updateConversationTitle(convId, title) {
    try {
      await fetch(`/api/conversations/${convId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
    } catch {}
  },

  async saveMessagesToConv(convId) {
    try {
      const res = await fetch(`/api/conversations/${convId}/messages`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: this.messages }),
      });
      if (!res.ok) {
        console.error(t('保存消息失败:'), res.status, await res.text());
      } else {
        await this.loadConversations();
      }
    } catch (err) {
      console.error(t('保存消息异常:'), err);
    }
  },

  async loadConversation(convId) {
    const seq = this._conversationLoadSeq = (this._conversationLoadSeq || 0) + 1;
    const messagesEl = document.getElementById('pgMessages');
    if (messagesEl) setHTML(messagesEl, typeof pageLoadingHtml === 'function' ? pageLoadingHtml(t('加载对话...'), { compact: true }) : '<div class="page-loading page-loading-compact"><div class="loading-spinner md" role="status"></div></div>');
    try {
      const res = await fetch(`/api/conversations/${convId}`);
      if (res.ok) {
        const data = await res.json();
        if (seq !== this._conversationLoadSeq) return;
        this.activeConvId = convId;
        this.messages = data.messages || [];
        if (data.model) document.getElementById('pgModel').value = data.model;
        if (data.system_prompt !== undefined) document.getElementById('pgSystemPrompt').value = data.system_prompt;
        if (data.temperature !== undefined) {
          document.getElementById('pgTemperature').value = data.temperature;
          document.getElementById('pgTempVal').textContent = data.temperature;
        }
        if (data.max_tokens !== undefined) document.getElementById('pgMaxTokens').value = data.max_tokens;
        this.totalCost = 0;
        this.totalTokens = 0;
        document.getElementById('pgTokens').textContent = '0';
        document.getElementById('pgCost').textContent = t('0 积分');
        this.replyTo = null;
        this.hideReplyBar();
        this.renderMessages();
        this.renderHistoryList();
      } else if (seq === this._conversationLoadSeq && messagesEl) {
        setHTML(messagesEl, `<div class="pg-history-empty">${this.escapeHtml(t('加载对话失败'))}</div>`);
      }
    } catch (error) {
      if (seq === this._conversationLoadSeq && messagesEl) setHTML(messagesEl, `<div class="pg-history-empty">${this.escapeHtml(error.message || t('加载对话失败'))}</div>`);
    }
  },

  async deleteConversation(convId) {
    if (!confirm(t('确定删除这个对话？'))) return;
    try {
      await fetch(`/api/conversations/${convId}`, { method: 'DELETE' });
      if (this.activeConvId === convId) {
        this.activeConvId = null;
        this.messages = [];
        this.renderMessages();
      }
      await this.loadConversations();
    } catch {}
  },

  async forkConversation(convId) {
    try {
      const res = await fetch(`/api/conversations/${convId}/fork`, { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        await this.loadConversations();
        this.loadConversation(data.id);
      }
    } catch {}
  },

  startRename(convId) {
    const item = document.querySelector(`.pg-history-item[data-id="${convId}"]`);
    if (!item) return;
    const titleEl = item.querySelector('.pg-history-item-title');
    const conv = this.conversations.find(c => c.id === convId);
    if (!conv) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'pg-rename-input';
    input.value = conv.title;
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    const doConfirm = async () => {
      const newTitle = input.value.trim() || conv.title;
      try {
        await fetch(`/api/conversations/${convId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: newTitle }),
        });
        await this.loadConversations();
      } catch {}
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doConfirm();
      if (e.key === 'Escape') this.renderHistoryList();
    });
    input.addEventListener('blur', doConfirm);
  },

  newChat() {
    this.activeConvId = null;
    this.messages = [];
    this.totalCost = 0;
    this.totalTokens = 0;
    this.replyTo = null;
    this.hideReplyBar();
    document.getElementById('pgTokens').textContent = '0';
    document.getElementById('pgCost').textContent = t('0 积分');
    this.renderMessages();
    this.renderHistoryList();
  },

  setReplyTo(msgIndex) {
    if (msgIndex < 0 || msgIndex >= this.messages.length) return;
    this.replyTo = msgIndex;
    const msg = this.messages[msgIndex];
    const bar = document.getElementById('pgReplyBar');
    const preview = document.getElementById('pgReplyPreview');
    preview.textContent = (msg.role === 'user' ? t('你: ') : t('助手: ')) + msg.content.substring(0, 100) + (msg.content.length > 100 ? '...' : '');
    bar.style.display = 'flex';
    document.getElementById('pgInput').focus();
  },

  hideReplyBar() {
    const bar = document.getElementById('pgReplyBar');
    if (bar) bar.style.display = 'none';
  },

  cancelReply() {
    this.replyTo = null;
    this.hideReplyBar();
  }
  });
})();
